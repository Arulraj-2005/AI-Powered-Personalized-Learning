"""End-to-end Stage 2 smoke test running in mock mode (no API keys or network required)."""

from __future__ import annotations

import os
import subprocess
import tempfile
from datetime import date
from pathlib import Path

from backend.agents.assessment_agent import AssessmentAgent
from backend.agents.exercise_agent import ExerciseAgent
from backend.agents.feedback_agent import FeedbackAgent
from backend.database import TEMP_AUDIO_DIR, get_db, init_db
from backend.orchestrator import (
    advance_allowed,
    ensure_window,
    run_window_tests,
    stop_worker,
    wait_for_idle,
)
from backend.spaced_repetition import enqueue_cards_for_module, get_due, record_review, run_self_test
from backend.transcription import check_ffmpeg_installed, probe_video_duration


def _create_test_mp4(output_path: Path) -> None:
    """Generate a tiny 30-second MP4 with video and silent audio using FFmpeg."""
    cmd = [
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=30:size=320x240:rate=15",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=channel_layout=mono:sample_rate=16000",
        "-t",
        "30",
        "-pix_fmt",
        "yuv420p",
        str(output_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise RuntimeError(f"Failed to generate test MP4 via ffmpeg: {proc.stderr[:300]}")


def run_smoke_test() -> None:
    """Run the full Stage 2 pipeline end-to-end in mock mode."""
    ok, msg = check_ffmpeg_installed()
    if not ok:
        raise RuntimeError(f"Cannot run smoke test: {msg}")

    run_self_test()
    run_window_tests()

    os.environ["LLM_MOCK"] = "1"
    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_path = Path(tmpdir)
        db_file = tmp_path / "smoke.db"
        video_file = tmp_path / "smoke_course.mp4"
        os.environ["APP_DB_PATH"] = str(db_file)

        try:
            init_db(db_file)
            _create_test_mp4(video_file)
            duration = probe_video_duration(video_file)
            assert duration >= 29.0, f"Unexpected test video duration: {duration}"

            with get_db(db_file) as conn:
                cur = conn.execute(
                    """
                    INSERT INTO courses (title, description, video_path, duration_seconds)
                    VALUES (?, ?, ?, ?)
                    """,
                    (
                        "Adaptive Systems 101",
                        "Hands-on introduction to deterministic orchestration and active recall.",
                        str(video_file),
                        duration,
                    ),
                )
                course_id = int(cur.lastrowid)

                module_ids: list[int] = []
                for idx, (title, start, end) in enumerate(
                    [
                        ("Module 1: Architecture", 0.0, 10.0),
                        ("Module 2: Recall Engine", 10.0, 20.0),
                        ("Module 3: Adaptation", 20.0, 30.0),
                    ]
                ):
                    m_cur = conn.execute(
                        """
                        INSERT INTO modules (course_id, title, order_index, start_time, end_time, status)
                        VALUES (?, ?, ?, ?, ?, 'pending')
                        """,
                        (course_id, title, idx, start, end),
                    )
                    module_ids.append(int(m_cur.lastrowid))

                conn.execute(
                    """
                    INSERT INTO users (id, full_name, email, password_hash, role, target_role, is_active)
                    VALUES (2, 'Learner One', 'learner@example.com', 'hash', 'student', 'Backend Engineer', 1)
                    """
                )
                conn.execute(
                    """
                    INSERT INTO enrollments (user_id, course_id, mode, current_level, current_module_index)
                    VALUES (2, ?, 'both', 1, 0)
                    """,
                    (course_id,),
                )

            # 1. Baseline Assessment (mock answers [0, 1, 0, 0] -> 2/4 = 50% -> level 3)
            assessment = AssessmentAgent()
            quiz = assessment.get_or_create_quiz(user_id=2, course_id=course_id)
            assert len(quiz["questions"]) == 4
            assert all("correct_index" not in q for q in quiz["questions"])

            graded_quiz = assessment.grade(user_id=2, course_id=course_id, answers=[0, 1, 0, 0])
            assert graded_quiz["baseline_score"] == 50.0
            assert graded_quiz["level"] == 3

            # 2. Sliding-window processing
            window_ids = ensure_window(user_id=2, course_id=course_id)
            assert window_ids == module_ids
            assert wait_for_idle(timeout=30.0), "Orchestrator worker did not finish within 30s"

            with get_db(db_file) as conn:
                for mid in module_ids:
                    mod_row = conn.execute(
                        "SELECT status, concept_sheet FROM modules WHERE id = ?", (mid,)
                    ).fetchone()
                    assert mod_row["status"] == "ready", f"Module {mid} status was {mod_row['status']}"
                    assert mod_row["concept_sheet"]
                    cards = conn.execute(
                        "SELECT id FROM active_recall_cards WHERE module_id = ?", (mid,)
                    ).fetchall()
                    assert 5 <= len(cards) <= 6

            # 3. Flashcards & SM-2 review
            mod1_id, mod2_id, _ = module_ids
            today = date(2026, 12, 9)
            enqueue_cards_for_module(user_id=2, module_id=mod1_id, today=today, db_path=db_file)
            due = get_due(user_id=2, today=today, db_path=db_file)
            assert len(due) >= 5
            record_review(2, due[0]["card_id"], "again", today=today, db_path=db_file)
            record_review(2, due[1]["card_id"], "good", today=today, db_path=db_file)
            record_review(2, due[2]["card_id"], "easy", today=today, db_path=db_file)

            # 4. Exercise + Feedback across all three score bands on Module 1
            ex_agent = ExerciseAgent()
            fb_agent = FeedbackAgent()

            # Band < 50: level 3 -> 2, trigger_retest=True
            ex_low = ex_agent.generate(user_id=2, module_id=mod1_id, is_retest=False)
            assert len(ex_low) >= 1
            g_low = ex_agent.grade(ex_low[0]["attempt_id"], "MOCK_SCORE_LOW brief guess", user_id=2)
            assert g_low["score"] < 50.0
            fb_low = fb_agent.run(
                attempt_id=g_low["attempt_id"],
                user_id=2,
                course_id=course_id,
                module_id=mod1_id,
                task=g_low["task"],
                user_answer=g_low["user_answer"],
                grading_items=g_low["items"],
                score=g_low["score"],
                old_level=g_low["level"],
            )
            assert fb_low["old_level"] == 3
            assert fb_low["new_level"] == 2
            assert fb_low["trigger_retest"] is True
            assert fb_low["advance_allowed"] is False
            assert advance_allowed(2, mod1_id) is False

            # Band 50-79 (retest #1): level 2 -> 2, trigger_retest=True
            ex_mid = ex_agent.generate(user_id=2, module_id=mod1_id, is_retest=True)
            assert len(ex_mid) == 1 and ex_mid[0]["level"] == 2
            g_mid = ex_agent.grade(ex_mid[0]["attempt_id"], "MOCK_SCORE_MID decent explanation", user_id=2)
            assert 50.0 <= g_mid["score"] < 80.0
            fb_mid = fb_agent.run(
                attempt_id=g_mid["attempt_id"],
                user_id=2,
                course_id=course_id,
                module_id=mod1_id,
                task=g_mid["task"],
                user_answer=g_mid["user_answer"],
                grading_items=g_mid["items"],
                score=g_mid["score"],
                old_level=g_mid["level"],
            )
            assert fb_mid["old_level"] == 2
            assert fb_mid["new_level"] == 2
            assert fb_mid["trigger_retest"] is True
            assert fb_mid["advance_allowed"] is False

            # Band >= 80 (retest #2): level 2 -> 3, trigger_retest=False, advance_allowed=True
            ex_high = ex_agent.generate(user_id=2, module_id=mod1_id, is_retest=True)
            assert len(ex_high) == 1 and ex_high[0]["level"] == 2
            g_high = ex_agent.grade(
                ex_high[0]["attempt_id"],
                "Complete explanation covering atomic locking and error recovery edge cases.",
                user_id=2,
            )
            assert g_high["score"] >= 80.0
            fb_high = fb_agent.run(
                attempt_id=g_high["attempt_id"],
                user_id=2,
                course_id=course_id,
                module_id=mod1_id,
                task=g_high["task"],
                user_answer=g_high["user_answer"],
                grading_items=g_high["items"],
                score=g_high["score"],
                old_level=g_high["level"],
            )
            assert fb_high["old_level"] == 2
            assert fb_high["new_level"] == 3
            assert fb_high["trigger_retest"] is False
            assert fb_high["advance_allowed"] is True
            assert advance_allowed(2, mod1_id) is True

            # 5. Verify retest cap (after 2 failed retests on Module 2, advance_allowed becomes True)
            for retest_flag in (False, True, True):
                ex_cap = ex_agent.generate(user_id=2, module_id=mod2_id, is_retest=retest_flag)
                g_cap = ex_agent.grade(ex_cap[0]["attempt_id"], "MOCK_SCORE_MID partial", user_id=2)
                fb_cap = fb_agent.run(
                    attempt_id=g_cap["attempt_id"],
                    user_id=2,
                    course_id=course_id,
                    module_id=mod2_id,
                    task=g_cap["task"],
                    user_answer=g_cap["user_answer"],
                    grading_items=g_cap["items"],
                    score=g_cap["score"],
                    old_level=g_cap["level"],
                )
            assert fb_cap["advance_allowed"] is True
            assert advance_allowed(2, mod2_id) is True

            # 6. Verify no temporary audio files remain on disk
            leftover = list(TEMP_AUDIO_DIR.iterdir())
            assert leftover == [], f"Leftover temp audio files found: {leftover}"
        finally:
            stop_worker()
            os.environ.pop("APP_DB_PATH", None)


if __name__ == "__main__":
    run_smoke_test()
    print("Stage 2 smoke test passed!")
