"""AssessmentAgent: generates a 4-question baseline diagnostic quiz and grades deterministically."""

from __future__ import annotations

import json
from typing import Any

from backend.database import get_db
from backend.llm_client import call_llm
from backend.orchestrator import ensure_window


def _validate_quiz_schema(data: dict[str, Any]) -> None:
    """Validate that the LLM returned exactly 4 well-formed MCQs."""
    questions = data.get("questions")
    if not isinstance(questions, list) or len(questions) != 4:
        raise ValueError("AssessmentAgent must return exactly 4 questions.")
    for q in questions:
        if not isinstance(q, dict):
            raise ValueError("Each question must be an object.")
        if not isinstance(q.get("question"), str) or not q["question"].strip():
            raise ValueError("Question text is missing.")
        options = q.get("options")
        if not isinstance(options, list) or len(options) != 4 or not all(isinstance(o, str) and o.strip() for o in options):
            raise ValueError("Each question must have exactly 4 non-empty string options.")
        idx = q.get("correct_index")
        if not isinstance(idx, int) or idx < 0 or idx > 3:
            raise ValueError("correct_index must be an integer between 0 and 3.")
        if not isinstance(q.get("concept"), str) or not q["concept"].strip():
            raise ValueError("Question concept label is missing.")


class AssessmentAgent:
    """Generates and grades the 4-question baseline diagnostic quiz for a course enrollment."""

    def get_or_create_quiz(self, user_id: int, course_id: int) -> dict[str, Any]:
        """Return the 4-question baseline quiz without exposing correct_index."""
        with get_db() as conn:
            row = conn.execute(
                """
                SELECT e.id AS enrollment_id, e.assessment_json, e.mode,
                       c.title AS course_title, c.description AS course_description,
                       u.target_role
                FROM enrollments e
                JOIN courses c ON c.id = e.course_id
                JOIN users u ON u.id = e.user_id
                WHERE e.user_id = ? AND e.course_id = ?
                """,
                (user_id, course_id),
            ).fetchone()

        if row is None:
            raise LookupError("Enrollment not found for this course.")

        if row["assessment_json"]:
            quiz_data = json.loads(row["assessment_json"])
        else:
            system = (
                "You are an expert technical assessment designer. "
                "Generate a 4-question multiple-choice baseline diagnostic quiz for a course. "
                "Return JSON with key 'questions', an array of exactly 4 objects, each having: "
                "'question' (string), 'options' (array of 4 concise strings), "
                "'correct_index' (integer 0-3), and 'concept' (short concept label)."
            )
            user_prompt = (
                f"Course Title: {row['course_title']}\n"
                f"Course Description: {row['course_description'] or 'General technical curriculum'}\n"
                f"Learner Target Role: {row['target_role'] or 'Practitioner'}\n"
                f"Learning Mode: {row['mode']}\n"
                "Create 4 progressively challenging diagnostic questions covering foundational to applied concepts."
            )
            res = call_llm(
                "AssessmentAgent",
                system,
                user_prompt,
                user_id=user_id,
                json_schema_check=_validate_quiz_schema,
                max_output_tokens=1200,
            )
            quiz_data = res.data
            with get_db() as conn:
                conn.execute(
                    "UPDATE enrollments SET assessment_json = ? WHERE id = ?",
                    (json.dumps(quiz_data, separators=(",", ":")), row["enrollment_id"]),
                )

        public_questions = [
            {
                "index": i,
                "question": q["question"],
                "options": q["options"],
                "concept": q["concept"],
            }
            for i, q in enumerate(quiz_data["questions"])
        ]
        return {
            "course_id": course_id,
            "questions": public_questions,
        }

    def grade(self, user_id: int, course_id: int, answers: list[int]) -> dict[str, Any]:
        """Grade the 4 answers deterministically in Python and assign starting level 1..5."""
        if not isinstance(answers, list) or len(answers) != 4:
            raise ValueError("Exactly 4 answers are required.")
        for ans in answers:
            if not isinstance(ans, int) or ans < 0 or ans > 3:
                raise ValueError("Each answer index must be an integer between 0 and 3.")

        with get_db() as conn:
            row = conn.execute(
                """
                SELECT id, assessment_json
                FROM enrollments
                WHERE user_id = ? AND course_id = ?
                """,
                (user_id, course_id),
            ).fetchone()

        if row is None:
            raise LookupError("Enrollment not found for this course.")
        if not row["assessment_json"]:
            raise ValueError("Baseline quiz has not been generated yet.")

        quiz_data = json.loads(row["assessment_json"])
        questions = quiz_data["questions"]
        correct_flags = [int(answers[i]) == int(questions[i]["correct_index"]) for i in range(4)]
        correct_count = sum(1 for flag in correct_flags if flag)
        baseline_score = round((correct_count / 4.0) * 100.0, 2)
        starting_level = min(5, max(1, correct_count + 1))

        with get_db() as conn:
            conn.execute(
                """
                UPDATE enrollments
                SET baseline_score = ?, current_level = ?
                WHERE id = ?
                """,
                (baseline_score, starting_level, row["id"]),
            )

        ensure_window(user_id, course_id)
        return {
            "baseline_score": baseline_score,
            "level": starting_level,
            "correct": correct_flags,
        }
