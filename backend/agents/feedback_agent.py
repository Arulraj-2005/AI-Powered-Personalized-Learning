"""FeedbackAgent: explains what was missed and why, then applies deterministic level adaptation."""

from __future__ import annotations

import json
from typing import Any

from backend.database import get_db
from backend.llm_client import call_llm
from backend.orchestrator import compute_level_adaptation


def _validate_feedback_schema(data: dict[str, Any]) -> None:
    what_missed = data.get("what_missed")
    if not isinstance(what_missed, list):
        raise ValueError("FeedbackAgent must return a 'what_missed' array.")
    for entry in what_missed:
        if not isinstance(entry, dict) or not entry.get("item") or not entry.get("why"):
            raise ValueError("Each what_missed entry must have 'item' and 'why'.")
    if not isinstance(data.get("root_cause"), str) or not data["root_cause"].strip():
        raise ValueError("FeedbackAgent must return 'root_cause'.")
    if not isinstance(data.get("next_step"), str) or not data["next_step"].strip():
        raise ValueError("FeedbackAgent must return 'next_step'.")


class FeedbackAgent:
    """Produces diagnostic feedback and runs deterministic level adaptation."""

    def run(
        self,
        *,
        attempt_id: int,
        user_id: int,
        course_id: int,
        module_id: int,
        task: str,
        user_answer: str,
        grading_items: list[dict[str, Any]],
        score: float,
        old_level: int,
    ) -> dict[str, Any]:
        """Generate structured feedback and update enrollment level deterministically."""
        system = (
            "You are an insightful mastery tutor. "
            "Given a graded exercise attempt, explain concisely what was missed and why. "
            "Return JSON with keys: "
            "'what_missed' ([{item, why}]), 'root_cause' (string), and 'next_step' (string)."
        )
        user_prompt = (
            f"Task: {task}\n"
            f"Score: {score:.1f}%\n"
            f"Grading Items: {json.dumps(grading_items)}\n"
            f"Learner Answer:\n{user_answer}"
        )

        res = call_llm(
            "FeedbackAgent",
            system,
            user_prompt,
            user_id=user_id,
            json_schema_check=_validate_feedback_schema,
            max_output_tokens=800,
        )
        feedback_data = res.data

        with get_db() as conn:
            retest_row = conn.execute(
                """
                SELECT COUNT(*) AS cnt
                FROM exercise_attempts
                WHERE user_id = ? AND module_id = ? AND is_retest = 1 AND score IS NOT NULL
                """,
                (user_id, module_id),
            ).fetchone()
            completed_retests = int(retest_row["cnt"]) if retest_row is not None else 0

        new_level, trigger_retest, advance_allowed_flag, _ = compute_level_adaptation(
            score=float(score),
            current_level=int(old_level),
            completed_retests=completed_retests,
        )

        with get_db() as conn:
            conn.execute(
                "UPDATE enrollments SET current_level = ? WHERE user_id = ? AND course_id = ?",
                (new_level, user_id, course_id),
            )
            conn.execute(
                "UPDATE exercise_attempts SET feedback_json = ? WHERE id = ?",
                (json.dumps(feedback_data, separators=(",", ":")), attempt_id),
            )

        return {
            "feedback": feedback_data,
            "old_level": int(old_level),
            "new_level": int(new_level),
            "trigger_retest": bool(trigger_retest),
            "advance_allowed": bool(advance_allowed_flag),
        }
