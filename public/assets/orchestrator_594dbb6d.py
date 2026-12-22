"""Deterministic orchestrator: sliding-window controller, single worker queue, and adaptation math."""

from __future__ import annotations

import itertools
import json
import math
import os
import queue
import threading
import time
from typing import Any

from backend.agents.recall_agent import RecallAgent
from backend.database import TEMP_AUDIO_DIR, ensure_storage_dirs, get_db, log_event
from backend.llm_client import LLMUnavailableError
from backend.transcription import RateBudgetError, clean_transcript, transcribe_module

_seq_counter = itertools.count()
_task_queue: queue.PriorityQueue[tuple[int, int, int, int | None]] = queue.PriorityQueue()
_queue_lock = threading.Lock()
_queued_module_ids: set[int] = set()
_active_module_id: int | None = None
_worker_thread: threading.Thread | None = None
_worker_stop_event = threading.Event()
_idle_cond = threading.Condition(_queue_lock)


def compute_window(current_index: int, total_modules: int) -> list[int]:
    """Compute module indices to pre-process from current_index through 2-3 modules ahead."""
    if total_modules <= 0 or current_index < 0 or current_index >= total_modules:
        return []
    ahead = min(3, max(2, math.ceil(0.25 * total_modules)))
    end_idx = min(current_index + ahead, total_modules - 1)
    return list(range(current_index, end_idx + 1))


def compute_level_adaptation(
    score: float,
    current_level: int,
    completed_retests: int,
) -> tuple[int, bool, bool, bool]:
    """Deterministically compute new_level, trigger_retest, advance_allowed, and cap_reached."""
    if score < 50.0:
        new_level = max(1, current_level - 1)
        trigger_retest = True
    elif score < 80.0:
        new_level = current_level
        trigger_retest = True
    else:
        new_level = min(5, current_level + 1)
        trigger_retest = False

    cap_reached = score < 80.0 and completed_retests >= 2
    if cap_reached:
        advance_allowed_flag = True
        trigger_retest = False
    else:
        advance_allowed_flag = score >= 80.0

    return new_level, trigger_retest, advance_allowed_flag, cap_reached


def advance_allowed(user_id: int, module_id: int) -> bool:
    """Return True if the learner is allowed to mark this module complete."""
    with get_db() as conn:
        mod = conn.execute("SELECT course_id FROM modules WHERE id = ?", (module_id,)).fetchone()
        if mod is None:
            raise LookupError(f"Module {module_id} not found.")

        enroll = conn.execute(
            "SELECT mode FROM enrollments WHERE user_id = ? AND course_id = ?",
            (user_id, mod["course_id"]),
        ).fetchone()
        if enroll is None:
            raise LookupError("Learner is not enrolled in this course.")

        if enroll["mode"] == "theory":
            return True

        latest = conn.execute(
            """
            SELECT score
            FROM exercise_attempts
            WHERE user_id = ? AND module_id = ? AND score IS NOT NULL
            ORDER BY id DESC
            LIMIT 1
            """,
            (user_id, module_id),
        ).fetchone()

        if latest is not None and float(latest["score"]) >= 80.0:
            return True

        retest_row = conn.execute(
            """
            SELECT COUNT(*) AS cnt
            FROM exercise_attempts
            WHERE user_id = ? AND module_id = ? AND is_retest = 1 AND score IS NOT NULL
            """,
            (user_id, module_id),
        ).fetchone()
        completed_retests = int(retest_row["cnt"]) if retest_row is not None else 0
        return completed_retests >= 2


def cleanup_temp_audio() -> int:
    """Delete any leftover files in storage/temp_audio/ on startup."""
    ensure_storage_dirs()
    removed = 0
    for item in TEMP_AUDIO_DIR.iterdir():
        if item.is_file():
            try:
                item.unlink()
                removed += 1
            except OSError:
                pass
    return removed


def recover_stuck_modules() -> int:
    """Reset any modules stuck in 'processing' back to 'pending' on server startup."""
    with get_db() as conn:
        cur = conn.execute(
            "UPDATE modules SET status = 'pending' WHERE status = 'processing'"
        )
        return int(cur.rowcount)


def invalidate_module_cache(module_id: int) -> None:
    """Reset a module to pending and remove its generated cards and concept sheet."""
    with get_db() as conn:
        row = conn.execute("SELECT status FROM modules WHERE id = ?", (module_id,)).fetchone()
        if row is None:
            raise LookupError(f"Module {module_id} not found.")
        if row["status"] == "processing":
            raise RuntimeError("Cannot edit or invalidate a module while it is processing.")
        conn.execute("DELETE FROM active_recall_cards WHERE module_id = ?", (module_id,))
        conn.execute(
            "UPDATE modules SET status = 'pending', concept_sheet = NULL WHERE id = ?",
            (module_id,),
        )


def process_module(module_id: int, user_id: int | None = None) -> str:
    """Process one module: check cache, atomically lock, transcribe, run RecallAgent, and commit."""
    with get_db() as conn:
        mod = conn.execute(
            "SELECT id, title, status FROM modules WHERE id = ?",
            (module_id,),
        ).fetchone()
        if mod is None:
            return "missing"
        if mod["status"] == "ready":
            return "ready"

        cur = conn.execute(
            "UPDATE modules SET status = 'processing' WHERE id = ? AND status = 'pending'",
            (module_id,),
        )
        if cur.rowcount == 0:
            return "skipped"
        module_title = mod["title"] or f"Module {module_id}"

    transcript: str | None = None
    cleaned: str | None = None
    try:
        transcript = transcribe_module(module_id, user_id=user_id)
        cleaned = clean_transcript(transcript)
        recall_data = RecallAgent().run(cleaned, module_title=module_title, user_id=user_id)

        compact_sheet = json.dumps(recall_data["concept_sheet"], separators=(",", ":"))
        flashcards = recall_data["flashcards"]

        with get_db() as conn:
            conn.execute("DELETE FROM active_recall_cards WHERE module_id = ?", (module_id,))
            for card in flashcards:
                conn.execute(
                    """
                    INSERT INTO active_recall_cards (module_id, question, answer)
                    VALUES (?, ?, ?)
                    """,
                    (module_id, card["question"].strip(), card["answer"].strip()),
                )
            conn.execute(
                "UPDATE modules SET concept_sheet = ?, status = 'ready' WHERE id = ?",
                (compact_sheet, module_id),
            )

        return "ready"
    except (RateBudgetError, LLMUnavailableError) as exc:
        with get_db() as conn:
            conn.execute(
                "UPDATE modules SET status = 'pending' WHERE id = ? AND status = 'processing'",
                (module_id,),
            )
        log_event(
            agent_name="Orchestrator",
            provider="system",
            status="error",
            latency_ms=0,
            message=f"Module {module_id} deferred: {str(exc)[:220]}",
            user_id=user_id,
        )
        time.sleep(0.5)
        return "deferred"
    except Exception as exc:
        with get_db() as conn:
            conn.execute(
                "UPDATE modules SET status = 'pending' WHERE id = ? AND status = 'processing'",
                (module_id,),
            )
        log_event(
            agent_name="Orchestrator",
            provider="system",
            status="error",
            latency_ms=0,
            message=f"Module {module_id} failed: {type(exc).__name__}: {str(exc)[:220]}",
            user_id=user_id,
        )
        return "error"
    finally:
        del transcript, cleaned
        leftover_audio = TEMP_AUDIO_DIR / f"mod_{module_id}.mp3"
        if leftover_audio.exists():
            try:
                os.remove(leftover_audio)
            except OSError:
                pass


def _worker_loop() -> None:
    """Single background worker loop respecting free-tier concurrency limits."""
    global _active_module_id
    while not _worker_stop_event.is_set():
        try:
            _, _, module_id, user_id = _task_queue.get(timeout=0.5)
        except queue.Empty:
            continue

        with _queue_lock:
            _active_module_id = module_id

        try:
            process_module(module_id, user_id=user_id)
        except Exception as exc:
            log_event(
                agent_name="Orchestrator",
                provider="system",
                status="error",
                message=f"Worker exception on module {module_id}: {str(exc)[:200]}",
                user_id=user_id,
            )
        finally:
            with _queue_lock:
                _queued_module_ids.discard(module_id)
                _active_module_id = None
                _idle_cond.notify_all()
            _task_queue.task_done()


def start_worker() -> None:
    """Start the singleton background processing worker thread if not already running."""
    global _worker_thread
    with _queue_lock:
        if _worker_thread is not None and _worker_thread.is_alive():
            return
        _worker_stop_event.clear()
        _worker_thread = threading.Thread(
            target=_worker_loop,
            name="orchestrator-worker",
            daemon=True,
        )
        _worker_thread.start()


def stop_worker(timeout: float = 5.0) -> None:
    """Signal the background worker thread to stop gracefully."""
    global _worker_thread
    _worker_stop_event.set()
    t = _worker_thread
    if t is not None and t.is_alive():
        t.join(timeout=timeout)
    _worker_thread = None


def _enqueue_module(module_id: int, priority: int, user_id: int | None = None) -> bool:
    """Deduplicate and push a module onto the single-worker priority queue."""
    start_worker()
    with _queue_lock:
        if module_id in _queued_module_ids or _active_module_id == module_id:
            return False
        _queued_module_ids.add(module_id)
        _task_queue.put((priority, next(_seq_counter), module_id, user_id))
        return True


def wait_for_idle(timeout: float = 30.0) -> bool:
    """Wait until the orchestrator queue is empty and no module is actively processing."""
    deadline = time.monotonic() + timeout
    with _queue_lock:
        while _queued_module_ids or _active_module_id is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            _idle_cond.wait(timeout=min(0.25, remaining))
    return True


def ensure_window(user_id: int, course_id: int) -> list[int]:
    """Ensure current + next 2-3 modules for this enrollment are queued for processing."""
    with get_db() as conn:
        enroll = conn.execute(
            "SELECT current_module_index FROM enrollments WHERE user_id = ? AND course_id = ?",
            (user_id, course_id),
        ).fetchone()
        if enroll is None:
            return []

        modules = conn.execute(
            """
            SELECT id, status
            FROM modules
            WHERE course_id = ?
            ORDER BY order_index ASC, id ASC
            """,
            (course_id,),
        ).fetchall()

    if not modules:
        return []

    current_index = int(enroll["current_module_index"])
    window_indices = compute_window(current_index, len(modules))
    window_module_ids: list[int] = []

    for offset, idx in enumerate(window_indices):
        mod = modules[idx]
        mod_id = int(mod["id"])
        window_module_ids.append(mod_id)
        if mod["status"] == "pending":
            priority = 5 if offset == 0 else 10
            _enqueue_module(mod_id, priority=priority, user_id=user_id)

    return window_module_ids


def enqueue_module_priority(module_id: int, user_id: int | None = None) -> str:
    """Priority-enqueue a single module if pending and return its current status."""
    with get_db() as conn:
        mod = conn.execute("SELECT status FROM modules WHERE id = ?", (module_id,)).fetchone()
        if mod is None:
            raise LookupError(f"Module {module_id} not found.")
        status = str(mod["status"])

    if status == "pending":
        _enqueue_module(module_id, priority=1, user_id=user_id)
    return status


def enqueue_all_existing_enrollments() -> None:
    """Enqueue sliding windows for every existing enrollment (used on server startup)."""
    with get_db() as conn:
        rows = conn.execute("SELECT user_id, course_id FROM enrollments").fetchall()
    for row in rows:
        ensure_window(int(row["user_id"]), int(row["course_id"]))


def run_window_tests() -> None:
    """Verify compute_window invariants across 1, 3, 5, 10, and 20 module courses."""
    assert compute_window(0, 1) == [0]
    assert compute_window(0, 3) == [0, 1, 2]
    assert compute_window(1, 3) == [1, 2]
    assert compute_window(0, 5) == [0, 1, 2]
    assert compute_window(3, 5) == [3, 4]
    assert compute_window(0, 10) == [0, 1, 2, 3]
    assert compute_window(8, 10) == [8, 9]
    assert compute_window(0, 20) == [0, 1, 2, 3]
    assert compute_window(18, 20) == [18, 19]

    for total in (1, 3, 5, 10, 20):
        for cur in range(total):
            win = compute_window(cur, total)
            assert cur in win
            assert max(win) < total
            assert win == list(range(win[0], win[-1] + 1))


if __name__ == "__main__":
    run_window_tests()
    print("compute_window unit tests passed!")
