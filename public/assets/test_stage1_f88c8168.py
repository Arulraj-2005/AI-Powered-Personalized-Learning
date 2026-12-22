"""Stage 1 unit tests for SM-2 spaced repetition, regex transcript cleaner, DB, and mock LLM."""

from __future__ import annotations

import os
import tempfile
from datetime import date
from pathlib import Path

from backend.database import get_db, init_db
from backend.llm_client import call_llm
from backend.spaced_repetition import (
    enqueue_cards_for_module,
    get_due,
    record_review,
    review,
    run_self_test,
)
from backend.transcription import clean_transcript


def test_spaced_repetition() -> None:
    """Verify SM-2 review math and level-based initial interval scaling."""
    run_self_test()

    today = date(2026, 12, 9)
    # Level 2 second interval: round(6 * 0.85) = 5
    s_lvl2 = review((1, 2.5, 1), "good", level=2, today=today)
    assert s_lvl2.interval_days == 5
    assert s_lvl2.next_review_date == date(2026, 12, 14)

    # Level 4 second interval: round(6 * 1.2) = 7
    s_lvl4 = review((1, 2.5, 1), "good", level=4, today=today)
    assert s_lvl4.interval_days == 7
    assert s_lvl4.next_review_date == date(2026, 12, 16)


def test_clean_transcript() -> None:
    """Verify timestamp stripping, filler removal, punctuation preservation, and keeping 'like'."""
    raw = (
        "[00:00] Um, I like Python! 00:01:23 Basically, you know, I mean it is "
        "uhh great for learning, erm, concepts. Uh, umbrella and human stay intact."
    )
    cleaned = clean_transcript(raw)

    assert "[00:00]" not in cleaned
    assert "00:01:23" not in cleaned
    assert "I like Python!" in cleaned
    assert "umbrella" in cleaned
    assert "human" in cleaned
    assert "!" in cleaned and "," in cleaned and "." in cleaned

    lowered = cleaned.lower()
    for filler in ("um", "uh", "umm", "uhh", "erm", "you know", "i mean", "basically"):
        assert f" {filler} " not in f" {lowered} ", f"Filler '{filler}' was not removed: {cleaned}"


def test_database_and_mock_llm() -> None:
    """Verify 8-table schema, seeded users, mock LLM calls, and personal SM-2 queues."""
    with tempfile.TemporaryDirectory() as tmpdir:
        db_file = Path(tmpdir) / "test.db"
        os.environ["APP_DB_PATH"] = str(db_file)
        os.environ["LLM_MOCK"] = "1"
        try:
            init_db(db_file)
            with get_db(db_file) as conn:
                tables = {
                    row["name"]
                    for row in conn.execute(
                        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                    ).fetchall()
                }
                expected_tables = {
                    "users",
                    "courses",
                    "modules",
                    "enrollments",
                    "module_progress",
                    "active_recall_cards",
                    "spaced_repetition_queue",
                    "exercise_attempts",
                    "agent_logs",
                    "revoked_tokens",
                }
                assert tables == expected_tables, f"Unexpected tables: {tables}"

                conn.execute(
                    """
                    INSERT INTO users (id, full_name, email, password_hash, role, target_role, is_active)
                    VALUES (2, 'Learner One', 'learner@example.com', 'hash', 'student', 'Backend Engineer', 1)
                    """
                )
                users = conn.execute(
                    "SELECT id, full_name, role FROM users ORDER BY id"
                ).fetchall()
                assert [(u["id"], u["full_name"], u["role"]) for u in users] == [
                    (2, "Learner One", "student"),
                ]

                conn.execute(
                    "INSERT INTO courses (id, title, description) VALUES (1, 'Test Course', 'Desc')"
                )
                conn.execute(
                    "INSERT INTO modules (id, course_id, title, order_index, start_time, end_time, status) "
                    "VALUES (1, 1, 'Mod 1', 0, 0, 30, 'ready')"
                )
                conn.execute(
                    "INSERT INTO enrollments (user_id, course_id, mode, current_level) VALUES (2, 1, 'both', 3)"
                )
                conn.execute(
                    "INSERT INTO active_recall_cards (id, module_id, question, answer) "
                    "VALUES (10, 1, 'Q1?', 'A1')"
                )

            today = date(2026, 12, 9)
            inserted = enqueue_cards_for_module(user_id=2, module_id=1, today=today, db_path=db_file)
            assert inserted == 1
            due = get_due(user_id=2, today=today, db_path=db_file)
            assert len(due) == 1 and due[0]["card_id"] == 10

            res = record_review(user_id=2, card_id=10, rating="good", today=today, db_path=db_file)
            assert res["interval_days"] == 1
            assert get_due(user_id=2, today=today, db_path=db_file) == []

            llm_res = call_llm("AssessmentAgent", "sys", "user", user_id=2)
            assert llm_res.provider_used == "system"
            assert len(llm_res.data["questions"]) == 4
        finally:
            os.environ.pop("APP_DB_PATH", None)


if __name__ == "__main__":
    test_spaced_repetition()
    test_clean_transcript()
    test_database_and_mock_llm()
    print("All Stage 1 unit tests passed!")
