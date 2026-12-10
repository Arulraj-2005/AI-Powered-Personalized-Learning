"""ExerciseAgent: generates level-calibrated practical exercises and grades via rubric."""

from __future__ import annotations

import json
from typing import Any

from backend.database import get_db
from backend.llm_client import call_llm


def _validate_generated_exercises(data: dict[str, Any]) -> None:
    exercises = data.get("exercises")
    if not isinstance(exercises, list) or not (1 <= len(exercises) <= 2):
        raise ValueError("ExerciseAgent must return 1 or 2 exercises.")
    for ex in exercises:
        if not isinstance(ex, dict):
            raise ValueError("Exercise item must be an object.")
        if not str(ex.get("task", "")).strip():
            raise ValueError("Exercise task is missing.")
        if not str(ex.get("type", "")).strip():
            raise ValueError("Exercise type is missing.")
        rubric = ex.get("rubric")
        if not isinstance(rubric, list) or len(rubric) < 1:
            raise ValueError("Exercise rubric must be a non-empty array.")
        for r in rubric:
            if not isinstance(r, dict) or not r.get("item") or not isinstance(r.get("points"), (int, float)):
                raise ValueError("Each rubric entry must have 'item' and numeric 'points'.")


def _validate_grading(data: dict[str, Any]) -> None:
    items = data.get("items")
    if not isinstance(items, list) or len(items) < 1:
        raise ValueError("Exercise grading must return a non-empty 'items' array.")
    for it in items:
        if not isinstance(it, dict):
            raise ValueError("Graded item must be an object.")
        if not str(it.get("item", "")).strip():
            raise ValueError("Graded item name is missing.")
        if not isinstance(it.get("points_awarded"), (int, float)):
            raise ValueError("points_awarded must be numeric.")
        if not isinstance(it.get("max_points"), (int, float)) or float(it["max_points"]) <= 0:
            raise ValueError("max_points must be positive.")
        if not isinstance(it.get("comment"), str):
            raise ValueError("comment must be a string.")


class ExerciseAgent:
    """Generates practical exercises from module concept sheets and grades learner answers."""

    def generate(
        self,
        user_id: int,
        module_id: int,
        *,
        is_retest: bool = False,
    ) -> list[dict[str, Any]]:
        """Generate 1-2 exercises (1 when is_retest=True) calibrated to current_level."""
        with get_db() as conn:
            mod = conn.execute(
                """
                SELECT m.id, m.course_id, m.title, m.status, m.concept_sheet
                FROM modules m
                WHERE m.id = ?
                """,
                (module_id,),
            ).fetchone()
            if mod is None:
                raise LookupError(f"Module {module_id} not found.")
            if mod["status"] != "ready" or not mod["concept_sheet"]:
                raise RuntimeError("Module is not ready for exercises yet.")

            enroll = conn.execute(
                """
                SELECT e.mode, e.current_level, u.target_role
                FROM enrollments e
                JOIN users u ON u.id = e.user_id
                WHERE e.user_id = ? AND e.course_id = ?
                """,
                (user_id, mod["course_id"]),
            ).fetchone()
            if enroll is None:
                raise PermissionError("You are not enrolled in this course.")
            if enroll["mode"] == "theory":
                raise PermissionError("Practical exercises are disabled in theory-only mode.")

        level = int(enroll["current_level"])
        count_hint = "exactly 1 focused retest exercise" if is_retest else "1 or 2 practical exercises"
        system = (
            "You are an adaptive practical skills coach. "
            f"Generate {count_hint} calibrated to mastery level {level} (1=foundational, 5=advanced architecture). "
            "Use ONLY the provided Concept Sheet. "
            "Return JSON with key 'exercises': [{task, type ('scenario'|'short_answer'|'debugging'|'design'), "
            "rubric: [{item, points}]}] where rubric points sum to 100."
        )
        user_prompt = (
            f"Module: {mod['title']}\n"
            f"Learner Level: {level}/5\n"
            f"Target Role: {enroll['target_role'] or 'Practitioner'}\n"
            f"is_retest: {str(is_retest).lower()}\n"
            f"Concept Sheet JSON:\n{mod['concept_sheet']}"
        )

        res = call_llm(
            "ExerciseAgent",
            system,
            user_prompt,
            user_id=user_id,
            json_schema_check=_validate_generated_exercises,
            max_output_tokens=1200,
        )

        exercises_raw = res.data["exercises"]
        if is_retest:
            exercises_raw = exercises_raw[:1]

        created: list[dict[str, Any]] = []
        with get_db() as conn:
            for ex in exercises_raw:
                prompt_payload = {
                    "task": ex["task"],
                    "type": ex["type"],
                    "rubric": ex["rubric"],
                }
                cur = conn.execute(
                    """
                    INSERT INTO exercise_attempts (user_id, module_id, level, prompt, is_retest)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (
                        user_id,
                        module_id,
                        level,
                        json.dumps(prompt_payload, separators=(",", ":")),
                        1 if is_retest else 0,
                    ),
                )
                created.append(
                    {
                        "attempt_id": int(cur.lastrowid),
                        "module_id": module_id,
                        "level": level,
                        "is_retest": is_retest,
                        "task": ex["task"],
                        "type": ex["type"],
                        "rubric": ex["rubric"],
                    }
                )
        return created

    def grade(
        self,
        attempt_id: int,
        answer: str,
        *,
        user_id: int,
    ) -> dict[str, Any]:
        """Grade a learner's exercise answer against the stored rubric and concept sheet."""
        cleaned_answer = (answer or "").strip()
        if not cleaned_answer:
            raise ValueError("Exercise answer cannot be empty.")

        with get_db() as conn:
            row = conn.execute(
                """
                SELECT a.id, a.user_id, a.module_id, a.level, a.prompt, a.is_retest,
                       m.course_id, m.concept_sheet
                FROM exercise_attempts a
                JOIN modules m ON m.id = a.module_id
                WHERE a.id = ?
                """,
                (attempt_id,),
            ).fetchone()

        if row is None:
            raise LookupError(f"Exercise attempt {attempt_id} not found.")
        if int(row["user_id"]) != int(user_id):
            raise PermissionError("You do not have access to this exercise attempt.")

        prompt_data = json.loads(row["prompt"])
        task = prompt_data["task"]
        rubric = prompt_data["rubric"]

        system = (
            "You are a strict, fair rubric grader. "
            "Evaluate the learner's answer against each rubric criterion using the module Concept Sheet. "
            "Return JSON with key 'items': [{item, points_awarded, max_points, comment}]."
        )
        user_prompt = (
            f"Task: {task}\n"
            f"Rubric: {json.dumps(rubric)}\n"
            f"Concept Sheet: {row['concept_sheet'] or '{}'}\n"
            f"Learner Answer:\n{cleaned_answer}"
        )

        res = call_llm(
            "ExerciseAgentGrade",
            system,
            user_prompt,
            user_id=user_id,
            json_schema_check=_validate_grading,
            max_output_tokens=1000,
        )

        items = res.data["items"]
        total_awarded = 0.0
        total_max = 0.0
        normalized_items: list[dict[str, Any]] = []
        for it in items:
            max_pts = float(it["max_points"])
            awarded = min(max_pts, max(0.0, float(it["points_awarded"])))
            total_awarded += awarded
            total_max += max_pts
            normalized_items.append(
                {
                    "item": str(it["item"]),
                    "points_awarded": round(awarded, 2),
                    "max_points": round(max_pts, 2),
                    "comment": str(it["comment"]),
                }
            )

        score = round((total_awarded / max(1.0, total_max)) * 100.0, 2)

        with get_db() as conn:
            conn.execute(
                """
                UPDATE exercise_attempts
                SET user_answer = ?, score = ?
                WHERE id = ?
                """,
                (cleaned_answer, score, attempt_id),
            )

        return {
            "attempt_id": attempt_id,
            "user_id": int(row["user_id"]),
            "course_id": int(row["course_id"]),
            "module_id": int(row["module_id"]),
            "level": int(row["level"] or 1),
            "task": task,
            "user_answer": cleaned_answer,
            "items": normalized_items,
            "score": score,
        }
