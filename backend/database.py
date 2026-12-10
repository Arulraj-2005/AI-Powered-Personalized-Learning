"""SQLite database connection management, 10-table RBAC schema initialization, and logging."""

from __future__ import annotations

import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

BASE_DIR = Path(__file__).resolve().parent.parent
STORAGE_DIR = BASE_DIR / "storage"
VIDEOS_DIR = STORAGE_DIR / "videos"
TEMP_AUDIO_DIR = STORAGE_DIR / "temp_audio"
DEFAULT_DB_PATH = STORAGE_DIR / "app.db"


def get_db_path() -> Path:
    """Return the configured SQLite database path (defaults to ./storage/app.db)."""
    override = os.getenv("APP_DB_PATH")
    if override:
        return Path(override)
    return DEFAULT_DB_PATH


def ensure_storage_dirs() -> None:
    """Create local storage directories if they do not exist."""
    STORAGE_DIR.mkdir(parents=True, exist_ok=True)
    VIDEOS_DIR.mkdir(parents=True, exist_ok=True)
    TEMP_AUDIO_DIR.mkdir(parents=True, exist_ok=True)


def get_connection(db_path: Path | str | None = None) -> sqlite3.Connection:
    """Open a new SQLite connection configured with WAL mode and foreign keys.

    One connection should be used per request or background task; never share
    a connection instance across threads.
    """
    ensure_storage_dirs()
    target = Path(db_path) if db_path is not None else get_db_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(target), timeout=5.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA foreign_keys=ON;")
    conn.execute("PRAGMA busy_timeout=5000;")
    return conn


@contextmanager
def get_db(db_path: Path | str | None = None) -> Iterator[sqlite3.Connection]:
    """Context manager yielding a SQLite connection with commit/rollback/close."""
    conn = get_connection(db_path)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'student')),
    target_role TEXT,
    is_active BOOLEAN NOT NULL DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS courses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    video_path TEXT,
    duration_seconds REAL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS modules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    title TEXT,
    order_index INTEGER,
    start_time REAL,
    end_time REAL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'ready')),
    concept_sheet TEXT
);

CREATE INDEX IF NOT EXISTS idx_modules_course_order
    ON modules(course_id, order_index);

CREATE TABLE IF NOT EXISTS enrollments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('theory', 'practical', 'both')),
    current_level INTEGER NOT NULL DEFAULT 1 CHECK (current_level BETWEEN 1 AND 5),
    baseline_score REAL,
    current_module_index INTEGER NOT NULL DEFAULT 0,
    assessment_json TEXT,
    enrolled_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, course_id)
);

CREATE TABLE IF NOT EXISTS module_progress (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
    last_watched_timestamp REAL NOT NULL DEFAULT 0,
    completion_status TEXT NOT NULL DEFAULT 'not_started'
        CHECK (completion_status IN ('not_started', 'in_progress', 'completed')),
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, module_id)
);

CREATE INDEX IF NOT EXISTS idx_module_progress_user
    ON module_progress(user_id, module_id);

CREATE TABLE IF NOT EXISTS active_recall_cards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
    question TEXT,
    answer TEXT
);

CREATE TABLE IF NOT EXISTS spaced_repetition_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    card_id INTEGER NOT NULL REFERENCES active_recall_cards(id) ON DELETE CASCADE,
    next_review_date DATE NOT NULL,
    interval_days INTEGER NOT NULL DEFAULT 0,
    ease_factor REAL NOT NULL DEFAULT 2.5,
    repetitions INTEGER NOT NULL DEFAULT 0,
    UNIQUE(user_id, card_id)
);

CREATE INDEX IF NOT EXISTS idx_srq_user_date
    ON spaced_repetition_queue(user_id, next_review_date);

CREATE TABLE IF NOT EXISTS exercise_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
    level INTEGER,
    prompt TEXT,
    user_answer TEXT,
    score REAL,
    feedback_json TEXT,
    is_retest BOOLEAN NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS agent_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    agent_name TEXT,
    provider TEXT NOT NULL CHECK (provider IN ('groq', 'gemini', 'system')),
    status TEXT NOT NULL CHECK (status IN ('success', 'retry', 'failover', 'error')),
    latency_ms INTEGER,
    message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_agent_logs_id
    ON agent_logs(id);

CREATE TABLE IF NOT EXISTS revoked_tokens (
    jti TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    revoked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
"""


def init_db(db_path: Path | str | None = None) -> None:
    """Create storage directories and initialize the 10-table RBAC schema."""
    ensure_storage_dirs()
    with get_db(db_path) as conn:
        conn.executescript(SCHEMA_SQL)
        # Optional env-configured initial admin bootstrap (never hardcoded).
        admin_email = os.getenv("ADMIN_EMAIL", "").strip().lower()
        admin_password = os.getenv("ADMIN_PASSWORD", "")
        if admin_email and admin_password:
            existing = conn.execute(
                "SELECT id FROM users WHERE email = ?",
                (admin_email,),
            ).fetchone()
            if existing is None:
                from backend.auth import hash_password

                conn.execute(
                    """
                    INSERT INTO users (full_name, email, password_hash, role, target_role, is_active)
                    VALUES (?, ?, ?, 'admin', NULL, 1)
                    """,
                    (os.getenv("ADMIN_NAME", "Admin").strip() or "Admin", admin_email, hash_password(admin_password)),
                )


def log_event(
    agent_name: str,
    provider: str,
    status: str,
    latency_ms: int = 0,
    message: str = "",
    user_id: int | None = None,
    db_path: Path | str | None = None,
) -> int:
    """Write a single concise event row to agent_logs and return its row id."""
    safe_provider = provider if provider in ("groq", "gemini", "system") else "system"
    safe_status = status if status in ("success", "retry", "failover", "error") else "error"
    short_message = (message or "").strip()[:500]
    with get_db(db_path) as conn:
        cur = conn.execute(
            """
            INSERT INTO agent_logs (user_id, agent_name, provider, status, latency_ms, message)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (user_id, agent_name, safe_provider, safe_status, int(latency_ms), short_message),
        )
        return int(cur.lastrowid)
