"""RecallAgent: synthesizes a compact concept sheet and 5-6 active-recall flashcards."""

from __future__ import annotations

from typing import Any

from backend.llm_client import call_llm


def _validate_recall_schema(data: dict[str, Any]) -> None:
    """Validate concept_sheet structure and 5-6 flashcards."""
    sheet = data.get("concept_sheet")
    if not isinstance(sheet, dict):
        raise ValueError("RecallAgent must return a 'concept_sheet' object.")
    if not isinstance(sheet.get("summary"), str) or not sheet["summary"].strip():
        raise ValueError("concept_sheet.summary is required.")

    concepts = sheet.get("concepts")
    if not isinstance(concepts, list) or len(concepts) < 1:
        raise ValueError("concept_sheet.concepts must be a non-empty list.")
    for c in concepts:
        if not isinstance(c, dict) or not c.get("term") or not c.get("explanation"):
            raise ValueError("Each concept must contain 'term' and 'explanation'.")

    if not isinstance(sheet.get("rules"), list):
        raise ValueError("concept_sheet.rules must be a list.")
    if not isinstance(sheet.get("takeaways"), list):
        raise ValueError("concept_sheet.takeaways must be a list.")

    cards = data.get("flashcards")
    if not isinstance(cards, list) or not (5 <= len(cards) <= 6):
        raise ValueError("RecallAgent must return between 5 and 6 flashcards.")
    for card in cards:
        if not isinstance(card, dict) or not str(card.get("question", "")).strip() or not str(card.get("answer", "")).strip():
            raise ValueError("Each flashcard must have non-empty 'question' and 'answer'.")


class RecallAgent:
    """Synthesizes shared module concept sheets and active-recall flashcards from cleaned transcripts."""

    def run(
        self,
        cleaned_transcript: str,
        *,
        module_title: str = "",
        user_id: int | None = None,
    ) -> dict[str, Any]:
        """Generate concept_sheet and 5-6 flashcards for a module."""
        trimmed = (cleaned_transcript or "").strip()
        if not trimmed:
            raise ValueError("Cannot synthesize recall materials from an empty transcript.")

        # Keep prompt safely bounded for free-tier token budgets.
        excerpt = trimmed[:9000]
        system = (
            "You are an educational knowledge synthesizer. "
            "Given a module transcript, produce JSON with two keys: "
            "'concept_sheet' ({summary: string, concepts: [{term, explanation}], rules: [string], takeaways: [string]}) "
            "and 'flashcards' (an array of 5 to 6 active-recall objects with {question, answer})."
        )
        user_prompt = (
            f"Module Title: {module_title or 'Module'}\n"
            f"Cleaned Transcript:\n{excerpt}"
        )

        res = call_llm(
            "RecallAgent",
            system,
            user_prompt,
            user_id=user_id,
            json_schema_check=_validate_recall_schema,
            max_output_tokens=1500,
        )
        return res.data
