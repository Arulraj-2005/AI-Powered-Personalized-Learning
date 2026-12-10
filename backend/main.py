"""FastAPI application entry point: JWT auth, RBAC, courses, Range video streaming, and mastery routes."""

from __future__ import annotations

import json
import logging
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Iterator, Literal

from dotenv import load_dotenv
from fastapi import BackgroundTasks, Depends, FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from backend.agents.assessment_agent import AssessmentAgent
from backend.agents.exercise_agent import ExerciseAgent
from backend.agents.feedback_agent import FeedbackAgent
from backend.auth import (
    create_access_token,
    get_current_user,
    get_current_user_media,
    get_current_user_with_claims,
    hash_password,
    require_admin,
    require_student,
    revoke_token,
    serialize_user,
    validate_email,
    verify_password,
)
from backend.database import BASE_DIR, VIDEOS_DIR, ensure_storage_dirs, get_db, init_db, log_event
from backend.llm_client import LLMUnavailableError, is_mock_mode
from backend.orchestrator import (
    advance_allowed,
    cleanup_temp_audio,
    enqueue_all_existing_enrollments,
    enqueue_module_priority,
    ensure_window,
    invalidate_module_cache,
    recover_stuck_modules,
    start_worker,
    stop_worker,
)
from backend.spaced_repetition import enqueue_cards_for_module, get_due, record_review
from backend.transcription import MediaProcessingError, check_ffmpeg_installed, probe_video_duration

load_dotenv()

logger = logging.getLogger("adaptive_mastery")
CHUNK_SIZE = 1024 * 1024  # 1 MB
_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


@asynccontextmanager
async def lifespan(_: FastAPI):
    """Initialize storage/DB, recover interrupted modules, and start the orchestrator worker."""
    ensure_storage_dirs()
    init_db()
    cleanup_temp_audio()
    recovered = recover_stuck_modules()
    if recovered:
        log_event(
            agent_name="System",
            provider="system",
            status="success",
            message=f"Recovered {recovered} stuck module(s) back to pending on startup",
        )

    ffmpeg_ok, ffmpeg_msg = check_ffmpeg_installed()
    if not ffmpeg_ok:
        logger.warning(ffmpeg_msg)
        log_event(
            agent_name="System",
            provider="system",
            status="error",
            message=ffmpeg_msg,
        )

    start_worker()
    enqueue_all_existing_enrollments()
    try:
        yield
    finally:
        stop_worker()


app = FastAPI(title="Adaptive Mastery AI", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# Pydantic request schemas
# ---------------------------------------------------------------------------


class RegisterRequest(BaseModel):
    full_name: str = Field(..., min_length=1, max_length=120)
    email: str = Field(..., min_length=3, max_length=200)
    password: str = Field(..., min_length=8, max_length=128)
    target_role: str | None = Field(default=None, max_length=120)
    role: str | None = Field(default=None)


class LoginRequest(BaseModel):
    email: str = Field(..., min_length=3, max_length=200)
    password: str = Field(..., min_length=1, max_length=128)


class StudentCreateRequest(BaseModel):
    full_name: str = Field(..., min_length=1, max_length=120)
    email: str = Field(..., min_length=3, max_length=200)
    password: str = Field(..., min_length=8, max_length=128)
    target_role: str | None = Field(default=None, max_length=120)
    is_active: bool = True


class StudentUpdateRequest(BaseModel):
    full_name: str | None = Field(default=None, min_length=1, max_length=120)
    email: str | None = Field(default=None, min_length=3, max_length=200)
    target_role: str | None = Field(default=None, max_length=120)
    password: str | None = Field(default=None, min_length=8, max_length=128)


class StudentStatusRequest(BaseModel):
    is_active: bool


class CourseCreate(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    description: str = Field(default="", max_length=2000)


class ModuleCreate(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    start: float = Field(..., ge=0)
    end: float = Field(..., gt=0)


class ModuleUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    start: float | None = Field(default=None, ge=0)
    end: float | None = Field(default=None, gt=0)


class ModuleProgressUpdate(BaseModel):
    last_watched_timestamp: float = Field(..., ge=0)
    completion_status: Literal["not_started", "in_progress", "completed"] = "in_progress"


class EnrollRequest(BaseModel):
    course_id: int
    mode: Literal["theory", "practical", "both"]


class AssessmentSubmit(BaseModel):
    answers: list[int] = Field(..., min_length=4, max_length=4)


class CardReviewRequest(BaseModel):
    rating: Literal["again", "good", "easy"]


class ExerciseGenerateRequest(BaseModel):
    is_retest: bool = False


class ExerciseSubmitRequest(BaseModel):
    answer: str = Field(..., min_length=1)


# ---------------------------------------------------------------------------
# Validation helpers
# ---------------------------------------------------------------------------


def _validate_module_bounds(
    start: float,
    end: float,
    course_duration: float | None,
) -> None:
    """Validate module start/end times against video duration and MAX_MODULE_MINUTES."""
    if course_duration is None:
        raise HTTPException(status_code=400, detail="Upload a course MP4 video before adding modules.")
    if start < 0 or end <= start:
        raise HTTPException(status_code=400, detail="Module end time must be greater than start time.")
    if end > float(course_duration) + 0.5:
        raise HTTPException(
            status_code=400,
            detail=f"Module end ({end:.1f}s) exceeds video duration ({float(course_duration):.1f}s).",
        )
    max_minutes = float(os.getenv("MAX_MODULE_MINUTES", "30"))
    if (end - start) > max_minutes * 60.0:
        raise HTTPException(
            status_code=400,
            detail=f"Module duration exceeds MAX_MODULE_MINUTES ({max_minutes:.0f} min).",
        )


def _find_overlap_warning(
    conn,
    course_id: int,
    start: float,
    end: float,
    exclude_module_id: int | None = None,
) -> str | None:
    """Return a friendly overlap warning if timestamps intersect another module."""
    rows = conn.execute(
        "SELECT id, title, start_time, end_time FROM modules WHERE course_id = ?",
        (course_id,),
    ).fetchall()
    overlaps: list[str] = []
    for r in rows:
        if exclude_module_id is not None and int(r["id"]) == exclude_module_id:
            continue
        if float(r["start_time"]) < end and start < float(r["end_time"]):
            overlaps.append(r["title"] or f"Module {r['id']}")
    if not overlaps:
        return None
    return f"Timestamp overlaps with: {', '.join(overlaps)}"


def _resolve_course_video_path(stored_path: str) -> Path:
    """Resolve a stored video path inside project BASE_DIR safely."""
    p = Path(stored_path)
    if p.is_absolute():
        return p
    return (BASE_DIR / p).resolve()


# ---------------------------------------------------------------------------
# Auth routes
# ---------------------------------------------------------------------------


@app.post("/api/auth/register")
def register_student(payload: RegisterRequest) -> dict[str, Any]:
    """Public student registration (never permits admin creation)."""
    if payload.role is not None and payload.role.strip().lower() != "student":
        raise HTTPException(status_code=403, detail="Public registration is limited to student accounts.")

    full_name = payload.full_name.strip()
    if not full_name:
        raise HTTPException(status_code=400, detail="Full name is required.")

    try:
        email = validate_email(payload.email)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    pw_hash = hash_password(payload.password)
    target_role = payload.target_role.strip() if payload.target_role else None

    with get_db() as conn:
        existing = conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
        if existing is not None:
            raise HTTPException(status_code=400, detail="An account with this email already exists.")

        cur = conn.execute(
            """
            INSERT INTO users (full_name, email, password_hash, role, target_role, is_active)
            VALUES (?, ?, ?, 'student', ?, 1)
            """,
            (full_name, email, pw_hash, target_role),
        )
        user_id = int(cur.lastrowid)
        row = conn.execute(
            "SELECT id, full_name, email, role, target_role, is_active, created_at FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()

    token = create_access_token(user_id, "student")
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": serialize_user(row),
    }


@app.post("/api/auth/login")
def login(payload: LoginRequest) -> dict[str, Any]:
    """Authenticate an admin or student account and issue a JWT."""
    email = (payload.email or "").strip().lower()
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT id, full_name, email, password_hash, role, target_role, is_active, created_at
            FROM users
            WHERE email = ?
            """,
            (email,),
        ).fetchone()

    if row is None or not verify_password(payload.password, row["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid email or password.")

    if not bool(row["is_active"]):
        raise HTTPException(status_code=403, detail="Account is deactivated.")

    token = create_access_token(int(row["id"]), str(row["role"]))
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": serialize_user(row),
    }


@app.post("/api/auth/logout")
def logout(auth_data: tuple[dict[str, Any], dict[str, Any]] = Depends(get_current_user_with_claims)) -> dict[str, Any]:
    """Revoke the active JWT token."""
    _, claims = auth_data
    revoke_token(str(claims["jti"]), int(claims["exp"]))
    return {"logged_out": True}


@app.get("/api/auth/me")
def get_me(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    """Return the authenticated caller's profile."""
    return user


# ---------------------------------------------------------------------------
# Admin: Students & Analytics
# ---------------------------------------------------------------------------


@app.get("/api/admin/students")
def list_students(_: dict[str, Any] = Depends(require_admin)) -> list[dict[str, Any]]:
    """List all student accounts with enrollment stats (admin only)."""
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT
                u.id,
                u.full_name,
                u.email,
                u.role,
                u.target_role,
                u.is_active,
                u.created_at,
                COUNT(DISTINCT e.id) AS enrolled_count,
                ROUND(AVG(e.current_level), 2) AS avg_level
            FROM users u
            LEFT JOIN enrollments e ON e.user_id = u.id
            WHERE u.role = 'student'
            GROUP BY u.id
            ORDER BY u.id DESC
            """
        ).fetchall()

    return [
        {
            **serialize_user(r),
            "enrolled_count": int(r["enrolled_count"] or 0),
            "avg_level": float(r["avg_level"]) if r["avg_level"] is not None else None,
        }
        for r in rows
    ]


@app.post("/api/admin/students")
def create_student(
    payload: StudentCreateRequest,
    _: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Create a managed student account (admin only)."""
    full_name = payload.full_name.strip()
    if not full_name:
        raise HTTPException(status_code=400, detail="Full name is required.")
    try:
        email = validate_email(payload.email)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    pw_hash = hash_password(payload.password)
    target_role = payload.target_role.strip() if payload.target_role else None

    with get_db() as conn:
        existing = conn.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
        if existing is not None:
            raise HTTPException(status_code=400, detail="Email is already registered.")
        cur = conn.execute(
            """
            INSERT INTO users (full_name, email, password_hash, role, target_role, is_active)
            VALUES (?, ?, ?, 'student', ?, ?)
            """,
            (full_name, email, pw_hash, target_role, 1 if payload.is_active else 0),
        )
        sid = int(cur.lastrowid)
        row = conn.execute(
            "SELECT id, full_name, email, role, target_role, is_active, created_at FROM users WHERE id = ?",
            (sid,),
        ).fetchone()
    return serialize_user(row)


@app.put("/api/admin/students/{student_id}")
def update_student(
    student_id: int,
    payload: StudentUpdateRequest,
    _: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Update a student's profile details (admin only)."""
    with get_db() as conn:
        existing = conn.execute(
            "SELECT * FROM users WHERE id = ? AND role = 'student'",
            (student_id,),
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Student not found.")

        new_name = payload.full_name.strip() if payload.full_name is not None else existing["full_name"]
        if not new_name:
            raise HTTPException(status_code=400, detail="Full name cannot be empty.")

        new_email = existing["email"]
        if payload.email is not None:
            try:
                new_email = validate_email(payload.email)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
            dup = conn.execute(
                "SELECT id FROM users WHERE email = ? AND id != ?",
                (new_email, student_id),
            ).fetchone()
            if dup is not None:
                raise HTTPException(status_code=400, detail="Email is already registered.")

        new_target = (
            payload.target_role.strip() if payload.target_role is not None else existing["target_role"]
        )
        new_pw_hash = (
            hash_password(payload.password) if payload.password is not None else existing["password_hash"]
        )

        conn.execute(
            """
            UPDATE users
            SET full_name = ?, email = ?, target_role = ?, password_hash = ?
            WHERE id = ? AND role = 'student'
            """,
            (new_name, new_email, new_target, new_pw_hash, student_id),
        )
        updated = conn.execute(
            "SELECT id, full_name, email, role, target_role, is_active, created_at FROM users WHERE id = ?",
            (student_id,),
        ).fetchone()
    return serialize_user(updated)


@app.patch("/api/admin/students/{student_id}/status")
def set_student_status(
    student_id: int,
    payload: StudentStatusRequest,
    _: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Activate or deactivate a student account (admin only)."""
    with get_db() as conn:
        existing = conn.execute(
            "SELECT id FROM users WHERE id = ? AND role = 'student'",
            (student_id,),
        ).fetchone()
        if existing is None:
            raise HTTPException(status_code=404, detail="Student not found.")

        conn.execute(
            "UPDATE users SET is_active = ? WHERE id = ? AND role = 'student'",
            (1 if payload.is_active else 0, student_id),
        )
        updated = conn.execute(
            "SELECT id, full_name, email, role, target_role, is_active, created_at FROM users WHERE id = ?",
            (student_id,),
        ).fetchone()
    return serialize_user(updated)


@app.delete("/api/admin/students/{student_id}")
def delete_student(
    student_id: int,
    _: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Delete a student account (admin only; never deletes admins)."""
    with get_db() as conn:
        cur = conn.execute(
            "DELETE FROM users WHERE id = ? AND role = 'student'",
            (student_id,),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Student not found.")
    return {"deleted": student_id}


@app.get("/api/admin/analytics")
def get_admin_analytics(_: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    """Return platform-wide KPIs, course breakdown, and recent exercise attempts (admin only)."""
    with get_db() as conn:
        kpi_row = conn.execute(
            """
            SELECT
                (SELECT COUNT(*) FROM courses) AS total_courses,
                (SELECT COUNT(*) FROM users WHERE role = 'student') AS total_students,
                (SELECT COUNT(*) FROM users WHERE role = 'student' AND is_active = 1) AS active_students,
                (SELECT COUNT(*) FROM enrollments) AS total_enrollments,
                (SELECT ROUND(AVG(baseline_score), 1) FROM enrollments WHERE baseline_score IS NOT NULL) AS avg_baseline_score,
                (SELECT ROUND(AVG(current_level), 2) FROM enrollments) AS avg_level,
                (SELECT COUNT(*) FROM modules WHERE status = 'ready') AS ready_modules,
                (SELECT COUNT(*) FROM modules) AS total_modules
            """
        ).fetchone()

        course_rows = conn.execute(
            """
            SELECT
                c.id,
                c.title,
                COUNT(DISTINCT m.id) AS module_count,
                SUM(CASE WHEN m.status = 'ready' THEN 1 ELSE 0 END) AS ready_modules,
                COUNT(DISTINCT e.id) AS enrolled_count,
                ROUND(AVG(e.current_level), 2) AS avg_level
            FROM courses c
            LEFT JOIN modules m ON m.course_id = c.id
            LEFT JOIN enrollments e ON e.course_id = c.id
            GROUP BY c.id
            ORDER BY c.id DESC
            """
        ).fetchall()

        attempt_rows = conn.execute(
            """
            SELECT
                a.id,
                u.full_name AS student_name,
                m.title AS module_title,
                a.level,
                a.score,
                a.is_retest,
                a.created_at
            FROM exercise_attempts a
            JOIN users u ON u.id = a.user_id
            JOIN modules m ON m.id = a.module_id
            WHERE a.score IS NOT NULL
            ORDER BY a.id DESC
            LIMIT 10
            """
        ).fetchall()

    return {
        "kpis": {
            "total_courses": int(kpi_row["total_courses"] or 0),
            "total_students": int(kpi_row["total_students"] or 0),
            "active_students": int(kpi_row["active_students"] or 0),
            "total_enrollments": int(kpi_row["total_enrollments"] or 0),
            "avg_baseline_score": (
                float(kpi_row["avg_baseline_score"]) if kpi_row["avg_baseline_score"] is not None else None
            ),
            "avg_level": float(kpi_row["avg_level"]) if kpi_row["avg_level"] is not None else None,
            "ready_modules": int(kpi_row["ready_modules"] or 0),
            "total_modules": int(kpi_row["total_modules"] or 0),
        },
        "courses": [
            {
                "id": int(r["id"]),
                "title": r["title"],
                "module_count": int(r["module_count"] or 0),
                "ready_modules": int(r["ready_modules"] or 0),
                "enrolled_count": int(r["enrolled_count"] or 0),
                "avg_level": float(r["avg_level"]) if r["avg_level"] is not None else None,
            }
            for r in course_rows
        ],
        "recent_attempts": [dict(r) for r in attempt_rows],
    }


# ---------------------------------------------------------------------------
# Student Dashboard & Progress
# ---------------------------------------------------------------------------


@app.get("/api/student/dashboard")
def get_student_dashboard(user: dict[str, Any] = Depends(require_student)) -> dict[str, Any]:
    """Return personalized dashboard stats, enrolled courses, and catalog for the student."""
    with get_db() as conn:
        enrolled_rows = conn.execute(
            """
            SELECT
                c.id AS course_id,
                c.title,
                c.description,
                c.video_path,
                c.duration_seconds,
                e.mode,
                e.current_level,
                e.baseline_score,
                e.current_module_index,
                e.enrolled_at,
                (SELECT COUNT(*) FROM modules m WHERE m.course_id = c.id) AS module_count,
                (
                    SELECT COUNT(*)
                    FROM module_progress mp
                    JOIN modules m2 ON m2.id = mp.module_id
                    WHERE mp.user_id = e.user_id
                      AND m2.course_id = c.id
                      AND mp.completion_status = 'completed'
                ) AS completed_modules
            FROM enrollments e
            JOIN courses c ON c.id = e.course_id
            WHERE e.user_id = ?
            ORDER BY e.enrolled_at DESC, c.id DESC
            """,
            (user["id"],),
        ).fetchall()

        available_rows = conn.execute(
            """
            SELECT
                c.id,
                c.title,
                c.description,
                c.video_path,
                c.duration_seconds,
                COUNT(m.id) AS module_count
            FROM courses c
            LEFT JOIN modules m ON m.course_id = c.id
            WHERE c.id NOT IN (SELECT course_id FROM enrollments WHERE user_id = ?)
            GROUP BY c.id
            ORDER BY c.id DESC
            """,
            (user["id"],),
        ).fetchall()

    due_cards = get_due(user["id"])
    enrolled_courses = [
        {
            "course_id": int(r["course_id"]),
            "title": r["title"],
            "description": r["description"] or "",
            "has_video": bool(r["video_path"]),
            "duration_seconds": r["duration_seconds"],
            "mode": r["mode"],
            "current_level": int(r["current_level"]),
            "baseline_score": r["baseline_score"],
            "current_module_index": int(r["current_module_index"]),
            "module_count": int(r["module_count"] or 0),
            "completed_modules": max(
                int(r["completed_modules"] or 0),
                min(int(r["current_module_index"]), int(r["module_count"] or 0)),
            ),
            "enrolled_at": r["enrolled_at"],
        }
        for r in enrolled_rows
    ]

    available_courses = [
        {
            "id": int(r["id"]),
            "title": r["title"],
            "description": r["description"] or "",
            "has_video": bool(r["video_path"]),
            "duration_seconds": r["duration_seconds"],
            "module_count": int(r["module_count"] or 0),
        }
        for r in available_rows
    ]

    avg_level = (
        round(sum(c["current_level"] for c in enrolled_courses) / len(enrolled_courses), 2)
        if enrolled_courses
        else None
    )
    total_completed = sum(c["completed_modules"] for c in enrolled_courses)

    return {
        "user": user,
        "stats": {
            "enrolled_count": len(enrolled_courses),
            "due_reviews_count": len(due_cards),
            "completed_modules": total_completed,
            "avg_level": avg_level,
        },
        "enrolled_courses": enrolled_courses,
        "available_courses": available_courses,
    }


@app.get("/api/courses/{course_id}/progress")
def get_course_progress(
    course_id: int,
    user: dict[str, Any] = Depends(require_student),
) -> list[dict[str, Any]]:
    """Return watch timestamps and completion status for each module in a course."""
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT mp.module_id, mp.last_watched_timestamp, mp.completion_status, mp.updated_at
            FROM module_progress mp
            JOIN modules m ON m.id = mp.module_id
            WHERE mp.user_id = ? AND m.course_id = ?
            ORDER BY m.order_index ASC
            """,
            (user["id"], course_id),
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/modules/{module_id}/progress")
def upsert_module_progress(
    module_id: int,
    payload: ModuleProgressUpdate,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Persist a student's last watched timestamp and completion status for a module."""
    with get_db() as conn:
        mod = conn.execute("SELECT id, course_id FROM modules WHERE id = ?", (module_id,)).fetchone()
        if mod is None:
            raise HTTPException(status_code=404, detail="Module not found.")
        enroll = conn.execute(
            "SELECT id FROM enrollments WHERE user_id = ? AND course_id = ?",
            (user["id"], mod["course_id"]),
        ).fetchone()
        if enroll is None:
            raise HTTPException(status_code=403, detail="Not enrolled in this course.")

        conn.execute(
            """
            INSERT INTO module_progress (user_id, module_id, last_watched_timestamp, completion_status, updated_at)
            VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(user_id, module_id) DO UPDATE SET
                last_watched_timestamp = excluded.last_watched_timestamp,
                completion_status = CASE
                    WHEN module_progress.completion_status = 'completed' THEN 'completed'
                    ELSE excluded.completion_status
                END,
                updated_at = CURRENT_TIMESTAMP
            """,
            (user["id"], module_id, float(payload.last_watched_timestamp), payload.completion_status),
        )
        saved = conn.execute(
            "SELECT module_id, last_watched_timestamp, completion_status, updated_at FROM module_progress WHERE user_id = ? AND module_id = ?",
            (user["id"], module_id),
        ).fetchone()
    return dict(saved)


# ---------------------------------------------------------------------------
# Courses & Admin course/module management
# ---------------------------------------------------------------------------


@app.get("/api/courses")
def list_courses(user: dict[str, Any] = Depends(get_current_user)) -> list[dict[str, Any]]:
    """List all courses with module counts, duration, video flag, and caller enrollment."""
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT
                c.id,
                c.title,
                c.description,
                c.video_path,
                c.duration_seconds,
                COUNT(m.id) AS module_count,
                e.mode AS enrollment_mode
            FROM courses c
            LEFT JOIN modules m ON m.course_id = c.id
            LEFT JOIN enrollments e ON e.course_id = c.id AND e.user_id = ?
            GROUP BY c.id
            ORDER BY c.id DESC
            """,
            (user["id"],),
        ).fetchall()

    return [
        {
            "id": int(r["id"]),
            "title": r["title"],
            "description": r["description"] or "",
            "module_count": int(r["module_count"]),
            "duration_seconds": r["duration_seconds"],
            "has_video": bool(r["video_path"]),
            "enrolled": r["enrollment_mode"] is not None,
            "enrollment_mode": r["enrollment_mode"],
        }
        for r in rows
    ]


@app.post("/api/courses")
def create_course(
    payload: CourseCreate,
    _: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Create a new course (admin only)."""
    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=400, detail="Course title cannot be empty.")

    with get_db() as conn:
        cur = conn.execute(
            "INSERT INTO courses (title, description) VALUES (?, ?)",
            (title, payload.description.strip()),
        )
        course_id = int(cur.lastrowid)

    return {
        "id": course_id,
        "title": title,
        "description": payload.description.strip(),
        "module_count": 0,
        "duration_seconds": None,
        "has_video": False,
    }


@app.post("/api/courses/{course_id}/video")
async def upload_course_video(
    course_id: int,
    file: UploadFile = File(...),
    _: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Stream an MP4 upload to disk in 1 MB chunks, probe duration via ffprobe, and save path."""
    filename = (file.filename or "").lower()
    if not filename.endswith(".mp4"):
        raise HTTPException(status_code=400, detail="Only .mp4 video files are accepted.")

    with get_db() as conn:
        course = conn.execute("SELECT id FROM courses WHERE id = ?", (course_id,)).fetchone()
        if course is None:
            raise HTTPException(status_code=404, detail="Course not found.")
        processing = conn.execute(
            "SELECT id FROM modules WHERE course_id = ? AND status = 'processing' LIMIT 1",
            (course_id,),
        ).fetchone()
        if processing is not None:
            raise HTTPException(
                status_code=409,
                detail="Cannot replace course video while a module is currently processing.",
            )

    ensure_storage_dirs()
    dest_path = VIDEOS_DIR / f"course_{course_id}.mp4"
    temp_dest = VIDEOS_DIR / f"course_{course_id}.mp4.uploading"
    max_bytes = int(float(os.getenv("MAX_VIDEO_MB", "2048")) * 1024 * 1024)
    total_written = 0

    try:
        with open(temp_dest, "wb") as out:
            while True:
                chunk = await file.read(CHUNK_SIZE)
                if not chunk:
                    break
                total_written += len(chunk)
                if total_written > max_bytes:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Video exceeds MAX_VIDEO_MB ({os.getenv('MAX_VIDEO_MB', '2048')} MB).",
                    )
                out.write(chunk)

        if total_written == 0:
            raise HTTPException(status_code=400, detail="Uploaded video file is empty.")

        duration = probe_video_duration(temp_dest)
        os.replace(temp_dest, dest_path)
    except HTTPException:
        if temp_dest.exists():
            temp_dest.unlink(missing_ok=True)
        raise
    except MediaProcessingError as exc:
        if temp_dest.exists():
            temp_dest.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        if temp_dest.exists():
            temp_dest.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=f"Video upload failed: {str(exc)}") from exc
    finally:
        await file.close()

    rel_path = f"./storage/videos/course_{course_id}.mp4"
    with get_db() as conn:
        conn.execute(
            "UPDATE courses SET video_path = ?, duration_seconds = ? WHERE id = ?",
            (rel_path, duration, course_id),
        )
        mod_rows = conn.execute("SELECT id FROM modules WHERE course_id = ?", (course_id,)).fetchall()
        for mr in mod_rows:
            conn.execute("DELETE FROM active_recall_cards WHERE module_id = ?", (mr["id"],))
        conn.execute(
            "UPDATE modules SET status = 'pending', concept_sheet = NULL WHERE course_id = ?",
            (course_id,),
        )

    return {
        "course_id": course_id,
        "video_path": rel_path,
        "duration_seconds": duration,
        "size_bytes": total_written,
    }


@app.get("/api/courses/{course_id}/modules")
def list_course_modules(
    course_id: int,
    user: dict[str, Any] = Depends(get_current_user),
) -> list[dict[str, Any]]:
    """Return ordered modules for a course (concept_sheet exposed to admin only)."""
    with get_db() as conn:
        course = conn.execute("SELECT id FROM courses WHERE id = ?", (course_id,)).fetchone()
        if course is None:
            raise HTTPException(status_code=404, detail="Course not found.")
        rows = conn.execute(
            """
            SELECT id, course_id, title, order_index, start_time, end_time, status, concept_sheet
            FROM modules
            WHERE course_id = ?
            ORDER BY order_index ASC, id ASC
            """,
            (course_id,),
        ).fetchall()

    is_admin = user["role"] == "admin"
    result: list[dict[str, Any]] = []
    for r in rows:
        item: dict[str, Any] = {
            "id": int(r["id"]),
            "course_id": int(r["course_id"]),
            "title": r["title"],
            "order_index": int(r["order_index"]),
            "start_time": float(r["start_time"]),
            "end_time": float(r["end_time"]),
            "status": r["status"],
        }
        if is_admin:
            item["concept_sheet"] = json.loads(r["concept_sheet"]) if r["concept_sheet"] else None
        result.append(item)
    return result


@app.post("/api/courses/{course_id}/modules")
def create_module(
    course_id: int,
    payload: ModuleCreate,
    _: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Add a timestamped module to a course (admin only)."""
    with get_db() as conn:
        course = conn.execute(
            "SELECT id, duration_seconds FROM courses WHERE id = ?",
            (course_id,),
        ).fetchone()
        if course is None:
            raise HTTPException(status_code=404, detail="Course not found.")

        _validate_module_bounds(payload.start, payload.end, course["duration_seconds"])
        warning = _find_overlap_warning(conn, course_id, payload.start, payload.end)

        max_row = conn.execute(
            "SELECT COALESCE(MAX(order_index), -1) AS max_idx FROM modules WHERE course_id = ?",
            (course_id,),
        ).fetchone()
        next_idx = int(max_row["max_idx"]) + 1

        cur = conn.execute(
            """
            INSERT INTO modules (course_id, title, order_index, start_time, end_time, status)
            VALUES (?, ?, ?, ?, ?, 'pending')
            """,
            (course_id, payload.title.strip(), next_idx, float(payload.start), float(payload.end)),
        )
        mod_id = int(cur.lastrowid)

    return {
        "id": mod_id,
        "course_id": course_id,
        "title": payload.title.strip(),
        "order_index": next_idx,
        "start_time": float(payload.start),
        "end_time": float(payload.end),
        "status": "pending",
        "warning": warning,
    }


@app.put("/api/modules/{module_id}")
def update_module(
    module_id: int,
    payload: ModuleUpdate,
    _: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Edit a module's title or timestamps, invalidating cached cards/sheet on time change."""
    with get_db() as conn:
        mod = conn.execute(
            """
            SELECT m.*, c.duration_seconds
            FROM modules m
            JOIN courses c ON c.id = m.course_id
            WHERE m.id = ?
            """,
            (module_id,),
        ).fetchone()
        if mod is None:
            raise HTTPException(status_code=404, detail="Module not found.")

        new_title = payload.title.strip() if payload.title is not None else mod["title"]
        new_start = float(payload.start) if payload.start is not None else float(mod["start_time"])
        new_end = float(payload.end) if payload.end is not None else float(mod["end_time"])
        timestamps_changed = (
            abs(new_start - float(mod["start_time"])) > 1e-6
            or abs(new_end - float(mod["end_time"])) > 1e-6
        )

        if timestamps_changed and mod["status"] == "processing":
            raise HTTPException(
                status_code=409,
                detail="Cannot modify timestamps while module is currently processing.",
            )

        _validate_module_bounds(new_start, new_end, mod["duration_seconds"])
        warning = _find_overlap_warning(
            conn, int(mod["course_id"]), new_start, new_end, exclude_module_id=module_id
        )

        conn.execute(
            "UPDATE modules SET title = ?, start_time = ?, end_time = ? WHERE id = ?",
            (new_title, new_start, new_end, module_id),
        )

    if timestamps_changed:
        try:
            invalidate_module_cache(module_id)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    with get_db() as conn:
        updated = conn.execute(
            "SELECT id, course_id, title, order_index, start_time, end_time, status FROM modules WHERE id = ?",
            (module_id,),
        ).fetchone()

    return {
        "id": int(updated["id"]),
        "course_id": int(updated["course_id"]),
        "title": updated["title"],
        "order_index": int(updated["order_index"]),
        "start_time": float(updated["start_time"]),
        "end_time": float(updated["end_time"]),
        "status": updated["status"],
        "warning": warning,
    }


@app.delete("/api/modules/{module_id}")
def delete_module(
    module_id: int,
    _: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Delete a module and reorder remaining modules' order_index (admin only)."""
    with get_db() as conn:
        mod = conn.execute(
            "SELECT id, course_id, status FROM modules WHERE id = ?",
            (module_id,),
        ).fetchone()
        if mod is None:
            raise HTTPException(status_code=404, detail="Module not found.")
        if mod["status"] == "processing":
            raise HTTPException(status_code=409, detail="Cannot delete module while processing.")

        course_id = int(mod["course_id"])
        conn.execute("DELETE FROM modules WHERE id = ?", (module_id,))

        remaining = conn.execute(
            "SELECT id FROM modules WHERE course_id = ? ORDER BY order_index ASC, id ASC",
            (course_id,),
        ).fetchall()
        for new_idx, row in enumerate(remaining):
            conn.execute(
                "UPDATE modules SET order_index = ? WHERE id = ?",
                (new_idx, row["id"]),
            )
        conn.execute(
            """
            UPDATE enrollments
            SET current_module_index = MIN(current_module_index, ?)
            WHERE course_id = ?
            """,
            (len(remaining), course_id),
        )

    return {"deleted": module_id, "course_id": course_id}


@app.post("/api/modules/{module_id}/reprocess")
def reprocess_module(
    module_id: int,
    user: dict[str, Any] = Depends(require_admin),
) -> dict[str, Any]:
    """Invalidate cached flashcards/concept sheet and re-enqueue the module."""
    try:
        invalidate_module_cache(module_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    enqueue_module_priority(module_id, user_id=user["id"])
    return {"id": module_id, "status": "pending"}


# ---------------------------------------------------------------------------
# Video HTTP Range Streaming (Authenticated)
# ---------------------------------------------------------------------------


def _iter_file_range(path: Path, start: int, end: int) -> Iterator[bytes]:
    """Stream bytes [start..end] inclusive in 1 MB chunks without buffering the file."""
    remaining = end - start + 1
    with open(path, "rb") as f:
        f.seek(start)
        while remaining > 0:
            to_read = min(CHUNK_SIZE, remaining)
            data = f.read(to_read)
            if not data:
                break
            remaining -= len(data)
            yield data


@app.get("/api/courses/{course_id}/video")
def stream_course_video(
    course_id: int,
    request: Request,
    _: dict[str, Any] = Depends(get_current_user_media),
):
    """Stream the course MP4 with full HTTP 206 Byte-Range support."""
    with get_db() as conn:
        course = conn.execute(
            "SELECT video_path FROM courses WHERE id = ?",
            (course_id,),
        ).fetchone()
    if course is None or not course["video_path"]:
        raise HTTPException(status_code=404, detail="Course video not found.")

    video_path = _resolve_course_video_path(course["video_path"])
    if not video_path.is_file():
        raise HTTPException(status_code=404, detail="Course video file is missing on disk.")

    file_size = video_path.stat().st_size
    if file_size == 0:
        raise HTTPException(status_code=404, detail="Course video file is empty.")

    range_header = request.headers.get("range")
    base_headers = {"Accept-Ranges": "bytes"}

    if not range_header:
        headers = {**base_headers, "Content-Length": str(file_size)}
        return StreamingResponse(
            _iter_file_range(video_path, 0, file_size - 1),
            status_code=200,
            media_type="video/mp4",
            headers=headers,
        )

    match = _RANGE_RE.match(range_header.strip())
    if not match:
        return StreamingResponse(
            iter(()),
            status_code=416,
            media_type="video/mp4",
            headers={**base_headers, "Content-Range": f"bytes */{file_size}"},
        )

    start_str, end_str = match.groups()
    if not start_str and not end_str:
        return StreamingResponse(
            iter(()),
            status_code=416,
            media_type="video/mp4",
            headers={**base_headers, "Content-Range": f"bytes */{file_size}"},
        )

    if not start_str:
        suffix_len = int(end_str)
        if suffix_len <= 0:
            return StreamingResponse(
                iter(()),
                status_code=416,
                media_type="video/mp4",
                headers={**base_headers, "Content-Range": f"bytes */{file_size}"},
            )
        start = max(0, file_size - suffix_len)
        end = file_size - 1
    else:
        start = int(start_str)
        end = int(end_str) if end_str else file_size - 1
        if end >= file_size:
            end = file_size - 1

    if start >= file_size or start > end:
        return StreamingResponse(
            iter(()),
            status_code=416,
            media_type="video/mp4",
            headers={**base_headers, "Content-Range": f"bytes */{file_size}"},
        )

    content_length = end - start + 1
    headers = {
        **base_headers,
        "Content-Range": f"bytes {start}-{end}/{file_size}",
        "Content-Length": str(content_length),
    }
    return StreamingResponse(
        _iter_file_range(video_path, start, end),
        status_code=206,
        media_type="video/mp4",
        headers=headers,
    )


# ---------------------------------------------------------------------------
# Learner routes (Student only)
# ---------------------------------------------------------------------------


@app.post("/api/enroll")
def enroll_learner(
    payload: EnrollRequest,
    background_tasks: BackgroundTasks,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Enroll the active student in a course and trigger sliding-window processing."""
    with get_db() as conn:
        course = conn.execute(
            "SELECT id FROM courses WHERE id = ?",
            (payload.course_id,),
        ).fetchone()
        if course is None:
            raise HTTPException(status_code=404, detail="Course not found.")

        existing = conn.execute(
            """
            SELECT id, user_id, course_id, mode, current_level, baseline_score,
                   current_module_index, enrolled_at
            FROM enrollments
            WHERE user_id = ? AND course_id = ?
            """,
            (user["id"], payload.course_id),
        ).fetchone()

        if existing is None:
            conn.execute(
                """
                INSERT INTO enrollments (user_id, course_id, mode, current_level, current_module_index)
                VALUES (?, ?, ?, 1, 0)
                """,
                (user["id"], payload.course_id, payload.mode),
            )
            existing = conn.execute(
                """
                SELECT id, user_id, course_id, mode, current_level, baseline_score,
                       current_module_index, enrolled_at
                FROM enrollments
                WHERE user_id = ? AND course_id = ?
                """,
                (user["id"], payload.course_id),
            ).fetchone()

    background_tasks.add_task(ensure_window, user["id"], payload.course_id)
    return dict(existing)


@app.get("/api/enrollment/{course_id}")
def get_enrollment(
    course_id: int,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Return the caller's enrollment for a course (excluding assessment answer key)."""
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT id, user_id, course_id, mode, current_level, baseline_score,
                   current_module_index, enrolled_at
            FROM enrollments
            WHERE user_id = ? AND course_id = ?
            """,
            (user["id"], course_id),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Enrollment not found.")
    return dict(row)


@app.get("/api/assessment/{course_id}")
def get_assessment(
    course_id: int,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Return the 4-question baseline quiz without answer keys."""
    try:
        return AssessmentAgent().get_or_create_quiz(user["id"], course_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except LLMUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.post("/api/assessment/{course_id}/submit")
def submit_assessment(
    course_id: int,
    payload: AssessmentSubmit,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Grade the baseline quiz in Python and assign the learner's starting level."""
    try:
        return AssessmentAgent().grade(user["id"], course_id, payload.answers)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/modules/{module_id}/open")
def open_module(
    module_id: int,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Priority-enqueue a module if not yet ready and return its current status."""
    try:
        status = enqueue_module_priority(module_id, user_id=user["id"])
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"module_id": module_id, "status": status}


@app.get("/api/modules/{module_id}/cards")
def get_module_cards(
    module_id: int,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Return shared flashcards for a ready module alongside the caller's SM-2 queue state."""
    with get_db() as conn:
        mod = conn.execute(
            "SELECT id, course_id, status FROM modules WHERE id = ?",
            (module_id,),
        ).fetchone()
        if mod is None:
            raise HTTPException(status_code=404, detail="Module not found.")
        if mod["status"] != "ready":
            raise HTTPException(status_code=409, detail="Module is not ready yet.")

        rows = conn.execute(
            """
            SELECT
                c.id AS card_id,
                c.module_id,
                c.question,
                c.answer,
                q.next_review_date,
                q.interval_days,
                q.ease_factor,
                q.repetitions
            FROM active_recall_cards c
            LEFT JOIN spaced_repetition_queue q
              ON q.card_id = c.id AND q.user_id = ?
            WHERE c.module_id = ?
            ORDER BY c.id ASC
            """,
            (user["id"], module_id),
        ).fetchall()

        can_advance = True
        enroll = conn.execute(
            "SELECT mode FROM enrollments WHERE user_id = ? AND course_id = ?",
            (user["id"], mod["course_id"]),
        ).fetchone()
        if enroll is not None:
            can_advance = advance_allowed(user["id"], module_id)

    return {
        "module_id": module_id,
        "advance_allowed": can_advance,
        "cards": [dict(r) for r in rows],
    }


@app.post("/api/cards/{card_id}/review")
def review_card(
    card_id: int,
    payload: CardReviewRequest,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Record a learner's SM-2 rating (again/good/easy) for a flashcard."""
    try:
        return record_review(user["id"], card_id, payload.rating)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/reviews/due")
def list_due_reviews(user: dict[str, Any] = Depends(require_student)) -> dict[str, Any]:
    """Return all flashcards currently due for review for the active student."""
    cards = get_due(user["id"])
    return {"count": len(cards), "cards": cards}


@app.post("/api/modules/{module_id}/complete")
def complete_module(
    module_id: int,
    background_tasks: BackgroundTasks,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Mark a module complete if advance_allowed, enqueue SM-2 cards, and slide the window."""
    try:
        allowed = advance_allowed(user["id"], module_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    if not allowed:
        raise HTTPException(
            status_code=400,
            detail="Pass the practical exercise (score >= 80) or complete 2 retests before advancing.",
        )

    with get_db() as conn:
        mod = conn.execute(
            "SELECT id, course_id, order_index, end_time FROM modules WHERE id = ?",
            (module_id,),
        ).fetchone()
        course_id = int(mod["course_id"])
        mod_idx = int(mod["order_index"])

        total_row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM modules WHERE course_id = ?",
            (course_id,),
        ).fetchone()
        total_modules = int(total_row["cnt"])

        enroll = conn.execute(
            "SELECT current_module_index FROM enrollments WHERE user_id = ? AND course_id = ?",
            (user["id"], course_id),
        ).fetchone()
        current_idx = int(enroll["current_module_index"])
        new_idx = max(current_idx, min(total_modules, mod_idx + 1))

        conn.execute(
            """
            UPDATE enrollments
            SET current_module_index = ?
            WHERE user_id = ? AND course_id = ?
            """,
            (new_idx, user["id"], course_id),
        )
        conn.execute(
            """
            INSERT INTO module_progress (user_id, module_id, last_watched_timestamp, completion_status, updated_at)
            VALUES (?, ?, ?, 'completed', CURRENT_TIMESTAMP)
            ON CONFLICT(user_id, module_id) DO UPDATE SET
                completion_status = 'completed',
                updated_at = CURRENT_TIMESTAMP
            """,
            (user["id"], module_id, float(mod["end_time"] or 0.0)),
        )

    enqueue_cards_for_module(user["id"], module_id)
    background_tasks.add_task(ensure_window, user["id"], course_id)

    return {
        "completed_module_id": module_id,
        "course_id": course_id,
        "current_module_index": new_idx,
    }


@app.post("/api/modules/{module_id}/exercise")
def generate_module_exercise(
    module_id: int,
    payload: ExerciseGenerateRequest | None = None,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Generate 1-2 practical exercises (1 for retest) using only the module concept sheet."""
    is_retest = payload.is_retest if payload is not None else False
    try:
        exercises = ExerciseAgent().generate(user["id"], module_id, is_retest=is_retest)
        return {"exercises": exercises}
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except LLMUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.post("/api/exercises/{attempt_id}/submit")
def submit_exercise(
    attempt_id: int,
    payload: ExerciseSubmitRequest,
    user: dict[str, Any] = Depends(require_student),
) -> dict[str, Any]:
    """Grade an exercise attempt, generate feedback, and apply deterministic level adaptation."""
    try:
        graded = ExerciseAgent().grade(attempt_id, payload.answer, user_id=user["id"])
        fb = FeedbackAgent().run(
            attempt_id=graded["attempt_id"],
            user_id=graded["user_id"],
            course_id=graded["course_id"],
            module_id=graded["module_id"],
            task=graded["task"],
            user_answer=graded["user_answer"],
            grading_items=graded["items"],
            score=graded["score"],
            old_level=graded["level"],
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except LLMUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    return {
        "score": graded["score"],
        "items": graded["items"],
        "feedback": fb["feedback"],
        "old_level": fb["old_level"],
        "new_level": fb["new_level"],
        "trigger_retest": fb["trigger_retest"],
        "advance_allowed": fb["advance_allowed"],
    }


# ---------------------------------------------------------------------------
# Monitoring
# ---------------------------------------------------------------------------


@app.get("/api/agent-logs")
def get_agent_logs(
    user: dict[str, Any] = Depends(get_current_user),
    user_id: int | None = Query(default=None),
    since_id: int | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
) -> dict[str, Any]:
    """Return newest agent and orchestrator logs scoped by caller role."""
    clauses: list[str] = []
    params: list[Any] = []

    if user["role"] != "admin":
        clauses.append("(user_id = ? OR user_id IS NULL)")
        params.append(user["id"])
    elif user_id is not None:
        clauses.append("(user_id = ? OR user_id IS NULL)")
        params.append(user_id)

    if since_id is not None:
        clauses.append("id > ?")
        params.append(since_id)

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    sql = f"""
        SELECT id, user_id, agent_name, provider, status, latency_ms, message, created_at
        FROM agent_logs
        {where_sql}
        ORDER BY id DESC
        LIMIT ?
    """
    params.append(limit)

    with get_db() as conn:
        rows = conn.execute(sql, params).fetchall()

    ffmpeg_ok, _ = check_ffmpeg_installed()
    return {
        "logs": [dict(r) for r in rows],
        "mock_mode": is_mock_mode(),
        "ffmpeg_ok": ffmpeg_ok,
    }
