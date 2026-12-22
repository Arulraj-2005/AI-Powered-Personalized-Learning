"""RBAC integration tests for JWT authentication and role-protected API routes.

Uses an isolated SQLite file and FastAPI's TestClient. No Groq/Gemini calls.
Run from the project root:

    python -m backend.test_rbac
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

_TMPDIR = tempfile.TemporaryDirectory(prefix="adaptive-rbac-")
os.environ["APP_DB_PATH"] = str(Path(_TMPDIR.name) / "rbac.db")
os.environ["LLM_MOCK"] = "1"
os.environ["JWT_SECRET_KEY"] = "rbac-test-secret-key-not-a-placeholder"
os.environ["JWT_ALGORITHM"] = "HS256"
os.environ["JWT_EXPIRE_MINUTES"] = "120"

from backend.auth import create_access_token  # noqa: E402
from backend.database import init_db  # noqa: E402
from backend.main import app  # noqa: E402

ADMIN_EMAIL = "admin.rbac@example.com"
ADMIN_PASSWORD = "AdminPass123"
STUDENT_EMAIL = "student.rbac@example.com"
STUDENT_PASSWORD = "StudentPass123"


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def _assert_status(response, expected: int, label: str) -> None:
    assert response.status_code == expected, (
        f"{label}: expected {expected}, got {response.status_code}: {response.text}"
    )


def _register_student(client: TestClient, email: str = STUDENT_EMAIL) -> dict:
    response = client.post(
        "/api/auth/register",
        json={
            "full_name": "Rbac Student",
            "email": email,
            "password": STUDENT_PASSWORD,
            "target_role": "Data Analyst",
        },
    )
    _assert_status(response, 200, "register student")
    body = response.json()
    assert body["token_type"] == "bearer"
    assert body["access_token"]
    assert body["user"]["role"] == "student"
    assert body["user"]["email"] == email
    assert "password" not in body["user"]
    assert "password_hash" not in body["user"]
    return body


def _create_admin(client: TestClient) -> dict:
    from backend.auth import hash_password
    from backend.database import get_db

    pw_hash = hash_password(ADMIN_PASSWORD)
    with get_db() as conn:
        cur = conn.execute(
            """
            INSERT INTO users (full_name, email, password_hash, role, target_role, is_active)
            VALUES ('Rbac Admin', ?, ?, 'admin', NULL, 1)
            """,
            (ADMIN_EMAIL, pw_hash),
        )
        admin_id = int(cur.lastrowid)
    login = client.post(
        "/api/auth/login",
        json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD},
    )
    _assert_status(login, 200, "admin login")
    body = login.json()
    assert body["user"]["id"] == admin_id
    assert body["user"]["role"] == "admin"
    return body


def test_public_registration_cannot_create_admin(client: TestClient) -> None:
    blocked = client.post(
        "/api/auth/register",
        json={
            "full_name": "Fake Admin",
            "email": "fake.admin@example.com",
            "password": "AdminPass123",
            "role": "admin",
        },
    )
    _assert_status(blocked, 403, "register as admin")

    weak = client.post(
        "/api/auth/register",
        json={
            "full_name": "Short Pass",
            "email": "short@example.com",
            "password": "short",
        },
    )
    assert weak.status_code in (400, 422), weak.text

    bad_email = client.post(
        "/api/auth/register",
        json={
            "full_name": "Bad Email",
            "email": "not-an-email",
            "password": STUDENT_PASSWORD,
        },
    )
    _assert_status(bad_email, 400, "invalid email")


def test_login_me_and_logout(client: TestClient, student: dict) -> None:
    token = student["access_token"]
    me = client.get("/api/auth/me", headers=_auth(token))
    _assert_status(me, 200, "student me")
    assert me.json()["email"] == STUDENT_EMAIL
    assert me.json()["role"] == "student"

    missing = client.get("/api/auth/me")
    _assert_status(missing, 401, "me without token")

    bad = client.get("/api/auth/me", headers=_auth("not.a.jwt"))
    _assert_status(bad, 401, "me with garbage token")

    expired = create_access_token(student["user"]["id"], "student", expires_delta_seconds=-30)
    expired_res = client.get("/api/auth/me", headers=_auth(expired))
    _assert_status(expired_res, 401, "expired token")

    wrong = client.post(
        "/api/auth/login",
        json={"email": STUDENT_EMAIL, "password": "wrong-password"},
    )
    _assert_status(wrong, 401, "bad password")

    logout = client.post("/api/auth/logout", headers=_auth(token))
    _assert_status(logout, 200, "logout")
    reused = client.get("/api/auth/me", headers=_auth(token))
    _assert_status(reused, 401, "revoked token")

    relogin = client.post(
        "/api/auth/login",
        json={"email": STUDENT_EMAIL, "password": STUDENT_PASSWORD},
    )
    _assert_status(relogin, 200, "relogin")
    student["access_token"] = relogin.json()["access_token"]


def test_role_boundaries(client: TestClient, admin_token: str, student_token: str) -> None:
    admin_only = [
        ("GET", "/api/admin/students"),
        ("GET", "/api/admin/analytics"),
        ("POST", "/api/courses"),
        ("POST", "/api/admin/students"),
    ]
    student_only = [
        ("GET", "/api/student/dashboard"),
        ("GET", "/api/reviews/due"),
        ("POST", "/api/enroll"),
    ]

    for method, path in admin_only + student_only:
        anonymous = client.request(method, path, json={})
        _assert_status(anonymous, 401, f"anonymous {method} {path}")

    for method, path in admin_only:
        denied = client.request(method, path, headers=_auth(student_token), json={})
        _assert_status(denied, 403, f"student {method} {path}")

    for method, path in student_only:
        denied = client.request(method, path, headers=_auth(admin_token), json={})
        _assert_status(denied, 403, f"admin {method} {path}")

    video = client.get("/api/courses/1/video")
    _assert_status(video, 401, "anonymous video stream")


def test_admin_student_lifecycle_and_learning_scope(
    client: TestClient,
    admin_token: str,
    student_token: str,
    student_id: int,
) -> None:
    created = client.post(
        "/api/admin/students",
        headers=_auth(admin_token),
        json={
            "full_name": "Managed Learner",
            "email": "managed.learner@example.com",
            "password": "ManagedPass123",
            "target_role": "QA Engineer",
            "is_active": True,
        },
    )
    _assert_status(created, 200, "admin create student")
    managed_id = created.json()["id"]
    assert created.json()["role"] == "student"
    assert "password_hash" not in created.json()

    listed = client.get("/api/admin/students", headers=_auth(admin_token))
    _assert_status(listed, 200, "list students")
    ids = {row["id"] for row in listed.json()}
    assert managed_id in ids
    assert student_id in ids
    assert all(row["role"] == "student" for row in listed.json())

    updated = client.put(
        f"/api/admin/students/{managed_id}",
        headers=_auth(admin_token),
        json={"full_name": "Managed Learner Updated", "target_role": "SDET"},
    )
    _assert_status(updated, 200, "update student")
    assert updated.json()["full_name"] == "Managed Learner Updated"

    deactivated = client.patch(
        f"/api/admin/students/{managed_id}/status",
        headers=_auth(admin_token),
        json={"is_active": False},
    )
    _assert_status(deactivated, 200, "deactivate student")
    assert deactivated.json()["is_active"] is False

    blocked_login = client.post(
        "/api/auth/login",
        json={"email": "managed.learner@example.com", "password": "ManagedPass123"},
    )
    _assert_status(blocked_login, 403, "deactivated login")

    # Issue a token directly, then confirm an inactive account is rejected.
    stale = create_access_token(managed_id, "student")
    stale_me = client.get("/api/auth/me", headers=_auth(stale))
    _assert_status(stale_me, 403, "inactive token")

    reactivated = client.patch(
        f"/api/admin/students/{managed_id}/status",
        headers=_auth(admin_token),
        json={"is_active": True},
    )
    _assert_status(reactivated, 200, "reactivate student")

    course = client.post(
        "/api/courses",
        headers=_auth(admin_token),
        json={"title": "RBAC Course", "description": "Protected catalog item"},
    )
    _assert_status(course, 200, "admin create course")
    course_id = course.json()["id"]

    student_courses = client.get("/api/courses", headers=_auth(student_token))
    _assert_status(student_courses, 200, "student list courses")
    assert any(item["id"] == course_id for item in student_courses.json())

    enroll = client.post(
        "/api/enroll",
        headers=_auth(student_token),
        json={"course_id": course_id, "mode": "theory"},
    )
    _assert_status(enroll, 200, "student enroll")

    dashboard = client.get("/api/student/dashboard", headers=_auth(student_token))
    _assert_status(dashboard, 200, "student dashboard")
    dash = dashboard.json()
    assert dash["stats"]["enrolled_count"] == 1
    assert dash["enrolled_courses"][0]["course_id"] == course_id
    assert dash["user"]["id"] == student_id

    analytics = client.get("/api/admin/analytics", headers=_auth(admin_token))
    _assert_status(analytics, 200, "admin analytics")
    kpis = analytics.json()["kpis"]
    assert kpis["total_courses"] >= 1
    assert kpis["total_students"] >= 2
    assert kpis["total_enrollments"] >= 1

    missing_student = client.put(
        "/api/admin/students/999999",
        headers=_auth(admin_token),
        json={"full_name": "Nobody"},
    )
    _assert_status(missing_student, 404, "update missing student")

    # Admin accounts are not deletable through the student endpoint.
    from backend.database import get_db

    with get_db() as conn:
        admin_row = conn.execute(
            "SELECT id FROM users WHERE email = ?",
            (ADMIN_EMAIL,),
        ).fetchone()
    delete_admin = client.delete(
        f"/api/admin/students/{int(admin_row['id'])}",
        headers=_auth(admin_token),
    )
    _assert_status(delete_admin, 404, "cannot delete admin as student")

    deleted = client.delete(
        f"/api/admin/students/{managed_id}",
        headers=_auth(admin_token),
    )
    _assert_status(deleted, 200, "delete student")
    assert deleted.json()["deleted"] == managed_id

    gone = client.get("/api/auth/me", headers=_auth(stale))
    _assert_status(gone, 401, "deleted user token")

    logs = client.get("/api/agent-logs?limit=5", headers=_auth(student_token))
    _assert_status(logs, 200, "student agent logs")
    assert "mock_mode" in logs.json()
    assert "ffmpeg_ok" in logs.json()


def main() -> None:
    init_db()
    with TestClient(app) as client:
        test_public_registration_cannot_create_admin(client)
        student = _register_student(client)
        duplicate = client.post(
            "/api/auth/register",
            json={
                "full_name": "Rbac Student",
                "email": STUDENT_EMAIL,
                "password": STUDENT_PASSWORD,
            },
        )
        _assert_status(duplicate, 400, "duplicate email")

        admin = _create_admin(client)
        test_login_me_and_logout(client, student)
        test_role_boundaries(client, admin["access_token"], student["access_token"])
        test_admin_student_lifecycle_and_learning_scope(
            client,
            admin["access_token"],
            student["access_token"],
            student["user"]["id"],
        )
    print("All RBAC tests passed.")


if __name__ == "__main__":
    main()
