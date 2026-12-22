"""Pure Python SM-2 spaced repetition engine with level-aware initial scaling."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from backend.database import get_db

RATING_TO_QUALITY: dict[str, int] = {
    "again": 1,
    "good": 4,
    "easy": 5,
}

LEVEL_MULT: dict[int, float] = {
    1: 0.7,
    2: 0.85,
    3: 1.0,
    4: 1.2,
    5: 1.4,
}


@dataclass(frozen=True)
class SRState:
    """Spaced repetition scheduling state for a single (user, card) pair."""

    interval_days: int
    ease_factor: float
    repetitions: int
    next_review_date: date | None = None


def _coerce_date(today: date | str | None) -> date:
    """Convert date, ISO string, or None into a datetime.date."""
    if today is None:
        return date.today()
    if isinstance(today, date):
        return today
    return date.fromisoformat(today)


def review(
    state: SRState | tuple[int, float, int],
    rating: str,
    level: int = 3,
    today: date | str | None = None,
) -> SRState:
    """Compute the next SM-2 scheduling state given a rating and learner level.

    Args:
        state: Current (interval_days, ease_factor, repetitions) or SRState.
        rating: One of 'again', 'good', or 'easy'.
        level: Learner current_level (1..5); scales the first two intervals only.
        today: Reference date (defaults to date.today()).

    Returns:
        Updated SRState including next_review_date.
    """
    rating_key = rating.strip().lower()
    if rating_key not in RATING_TO_QUALITY:
        raise ValueError(f"Invalid rating '{rating}'. Must be 'again', 'good', or 'easy'.")

    if isinstance(state, SRState):
        prev_interval = state.interval_days
        ease_factor = state.ease_factor
        repetitions = state.repetitions
    else:
        prev_interval, ease_factor, repetitions = state

    quality = RATING_TO_QUALITY[rating_key]
    ref_date = _coerce_date(today)
    clamped_level = min(5, max(1, int(level)))
    mult = LEVEL_MULT[clamped_level]

    if quality < 3:
        new_repetitions = 0
        new_interval = 1
        new_ease = float(ease_factor)
    else:
        if repetitions == 0:
            base_interval = 1
            new_interval = max(1, round(base_interval * mult))
        elif repetitions == 1:
            base_interval = 6
            new_interval = max(1, round(base_interval * mult))
        else:
            new_interval = max(1, round(prev_interval * ease_factor))

        new_repetitions = repetitions + 1
        delta = 0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02)
        new_ease = max(1.3, round(float(ease_factor) + delta, 4))

    next_date = ref_date + timedelta(days=new_interval)
    return SRState(
        interval_days=new_interval,
        ease_factor=new_ease,
        repetitions=new_repetitions,
        next_review_date=next_date,
    )


def enqueue_cards_for_module(
    user_id: int,
    module_id: int,
    today: date | str | None = None,
    db_path: Path | str | None = None,
) -> int:
    """Insert all active recall cards for a module into the user's personal queue."""
    today_iso = _coerce_date(today).isoformat()
    with get_db(db_path) as conn:
        rows = conn.execute(
            "SELECT id FROM active_recall_cards WHERE module_id = ? ORDER BY id ASC",
            (module_id,),
        ).fetchall()
        inserted = 0
        for row in rows:
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO spaced_repetition_queue
                    (user_id, card_id, next_review_date, interval_days, ease_factor, repetitions)
                VALUES (?, ?, ?, 0, 2.5, 0)
                """,
                (user_id, row["id"], today_iso),
            )
            inserted += cur.rowcount
        return inserted


def get_due(
    user_id: int,
    today: date | str | None = None,
    db_path: Path | str | None = None,
) -> list[dict[str, Any]]:
    """Return all due spaced repetition cards for a user ordered by due date then id."""
    today_iso = _coerce_date(today).isoformat()
    with get_db(db_path) as conn:
        rows = conn.execute(
            """
            SELECT
                q.id AS queue_id,
                q.card_id,
                q.next_review_date,
                q.interval_days,
                q.ease_factor,
                q.repetitions,
                c.module_id,
                c.question,
                c.answer,
                m.course_id,
                m.title AS module_title
            FROM spaced_repetition_queue q
            JOIN active_recall_cards c ON c.id = q.card_id
            JOIN modules m ON m.id = c.module_id
            WHERE q.user_id = ? AND q.next_review_date <= ?
            ORDER BY q.next_review_date ASC, q.id ASC
            """,
            (user_id, today_iso),
        ).fetchall()
        return [dict(r) for r in rows]


def record_review(
    user_id: int,
    card_id: int,
    rating: str,
    today: date | str | None = None,
    db_path: Path | str | None = None,
) -> dict[str, Any]:
    """Apply an SM-2 review rating to a card in the learner's personal queue."""
    ref_date = _coerce_date(today)
    today_iso = ref_date.isoformat()

    with get_db(db_path) as conn:
        card_row = conn.execute(
            """
            SELECT c.id, c.module_id, m.course_id
            FROM active_recall_cards c
            JOIN modules m ON m.id = c.module_id
            WHERE c.id = ?
            """,
            (card_id,),
        ).fetchone()
        if card_row is None:
            raise LookupError(f"Card {card_id} not found")

        enroll_row = conn.execute(
            "SELECT current_level FROM enrollments WHERE user_id = ? AND course_id = ?",
            (user_id, card_row["course_id"]),
        ).fetchone()
        level = int(enroll_row["current_level"]) if enroll_row is not None else 1

        conn.execute(
            """
            INSERT OR IGNORE INTO spaced_repetition_queue
                (user_id, card_id, next_review_date, interval_days, ease_factor, repetitions)
            VALUES (?, ?, ?, 0, 2.5, 0)
            """,
            (user_id, card_id, today_iso),
        )

        q_row = conn.execute(
            """
            SELECT interval_days, ease_factor, repetitions
            FROM spaced_repetition_queue
            WHERE user_id = ? AND card_id = ?
            """,
            (user_id, card_id),
        ).fetchone()

        current_state = SRState(
            interval_days=int(q_row["interval_days"]),
            ease_factor=float(q_row["ease_factor"]),
            repetitions=int(q_row["repetitions"]),
        )
        new_state = review(current_state, rating=rating, level=level, today=ref_date)

        conn.execute(
            """
            UPDATE spaced_repetition_queue
            SET next_review_date = ?, interval_days = ?, ease_factor = ?, repetitions = ?
            WHERE user_id = ? AND card_id = ?
            """,
            (
                new_state.next_review_date.isoformat(),
                new_state.interval_days,
                new_state.ease_factor,
                new_state.repetitions,
                user_id,
                card_id,
            ),
        )

        return {
            "card_id": card_id,
            "rating": rating.strip().lower(),
            "next_review_date": new_state.next_review_date.isoformat(),
            "interval_days": new_state.interval_days,
            "ease_factor": new_state.ease_factor,
            "repetitions": new_state.repetitions,
        }


def run_self_test() -> None:
    """Run built-in SM-2 assertions."""
    today = date(2026, 12, 9)

    # 1. Again resets repetitions and sets interval to 1 day with ease unchanged.
    s_again = review((10, 2.3, 3), "again", level=3, today=today)
    assert s_again.repetitions == 0
    assert s_again.interval_days == 1
    assert s_again.ease_factor == 2.3
    assert s_again.next_review_date == date(2026, 12, 10)

    # 2. Good on first repetition (rep=0 -> base=1) and second repetition (rep=1 -> base=6) at level 3.
    s1 = review((0, 2.5, 0), "good", level=3, today=today)
    assert s1.repetitions == 1
    assert s1.interval_days == 1
    assert s1.ease_factor == 2.5

    s2 = review(s1, "good", level=3, today=today)
    assert s2.repetitions == 2
    assert s2.interval_days == 6
    assert s2.ease_factor == 2.5

    # 3. Third repetition uses previous_interval * ease_factor without level scaling.
    s3 = review(s2, "good", level=1, today=today)
    assert s3.repetitions == 3
    assert s3.interval_days == round(6 * 2.5)  # 15 days, NOT scaled by level 1

    # 4. Easy increases ease_factor by +0.1.
    s_easy = review((0, 2.5, 0), "easy", level=3, today=today)
    assert s_easy.ease_factor == 2.6
    assert s_easy.repetitions == 1

    # 5. Level multiplier affects second interval: level 1 (0.7) vs level 5 (1.4).
    s_lvl1 = review((1, 2.5, 1), "good", level=1, today=today)
    s_lvl5 = review((1, 2.5, 1), "good", level=5, today=today)
    assert s_lvl1.interval_days == 4  # round(6 * 0.7)
    assert s_lvl5.interval_days == 8  # round(6 * 1.4)

    # 6. Ease factor never drops below 1.3.
    s_min_ef = review((1, 1.3, 1), "good", level=3, today=today)
    assert s_min_ef.ease_factor >= 1.3


if __name__ == "__main__":
    run_self_test()
    print("spaced_repetition self-test passed!")
