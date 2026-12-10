"""Resilient free-tier LLM client wrapping Groq and Google Gemini with mock support."""

from __future__ import annotations

import json
import os
import re
import threading
import time
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable

from dotenv import load_dotenv

from backend.database import log_event

load_dotenv()

# Free-tier limits and safety thresholds (verified Dec 2026; configurable).
LIMITS: dict[str, float | int] = {
    "GROQ_RPM_LIMIT": 30,
    "GROQ_RPD_LIMIT": 1000,
    "GROQ_TPM_LIMIT": 8000,
    "GROQ_TPD_LIMIT": 200000,
    "GROQ_MAX_TOTAL_TOKENS_PER_CALL": 5500,
    "GROQ_WINDOW_SECONDS": 60,
    "GROQ_WINDOW_MAX_CALLS": 25,
    "GROQ_WINDOW_MAX_TOKENS": 6500,
    "WHISPER_AUDIO_SEC_PER_HOUR_LIMIT": 7200,
    "WHISPER_AUDIO_SEC_SAFE_LIMIT": 6500,
    "GEMINI_MIN_GAP_SEC": 6.0,
    "GEMINI_RETRY_DELAY_CAP_SEC": 20.0,
}

STRICT_JSON_SUFFIX = "\nReturn ONLY valid JSON, no prose, no markdown."

_groq_lock = threading.Lock()
_groq_window: deque[tuple[float, int]] = deque()

_gemini_lock = threading.Lock()
_last_gemini_call_ts: float = 0.0


class LLMUnavailableError(RuntimeError):
    """Raised when both primary and failover LLM providers are unavailable or fail."""


@dataclass
class LLMResult:
    """Structured result returned by call_llm."""

    data: dict[str, Any]
    provider_used: str
    status: str
    latency_ms: int
    retried: bool
    failed_over: bool


def is_mock_mode() -> bool:
    """Return True when LLM_MOCK=1 or both API keys are missing."""
    if os.getenv("LLM_MOCK", "0").strip() == "1":
        return True
    groq_key = os.getenv("GROQ_API_KEY", "").strip()
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    return not groq_key and not gemini_key


def _estimate_tokens(text: str) -> int:
    """Roughly estimate token count as len(text) / 4."""
    return max(1, (len(text) + 3) // 4)


def _strip_json_fences(raw: str) -> str:
    """Strip markdown code fences around JSON if present."""
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text, flags=re.IGNORECASE)
        text = re.sub(r"\s*```$", "", text)
    return text.strip()


def _parse_and_validate_json(
    raw: str,
    json_schema_check: Callable[[dict[str, Any]], Any] | None,
) -> dict[str, Any]:
    """Parse JSON response text and run optional schema check."""
    if not raw or not raw.strip():
        raise ValueError("Empty LLM response")
    cleaned = _strip_json_fences(raw)
    parsed = json.loads(cleaned)
    if not isinstance(parsed, dict):
        raise ValueError("LLM JSON root must be an object")
    if json_schema_check is not None:
        json_schema_check(parsed)
    return parsed


def _can_use_groq_window(est_total_tokens: int) -> bool:
    """Check 60-second sliding window for Groq RPM/TPM limits (thread-safe)."""
    now = time.monotonic()
    window_sec = float(LIMITS["GROQ_WINDOW_SECONDS"])
    with _groq_lock:
        while _groq_window and (now - _groq_window[0][0]) > window_sec:
            _groq_window.popleft()
        current_calls = len(_groq_window)
        current_tokens = sum(tok for _, tok in _groq_window)
        if current_calls + 1 > int(LIMITS["GROQ_WINDOW_MAX_CALLS"]):
            return False
        if current_tokens + est_total_tokens > int(LIMITS["GROQ_WINDOW_MAX_TOKENS"]):
            return False
        _groq_window.append((now, est_total_tokens))
        return True


def _wait_gemini_gap() -> None:
    """Enforce minimum gap between Gemini requests in a thread-safe manner."""
    global _last_gemini_call_ts
    min_gap = float(os.getenv("GEMINI_MIN_GAP_SEC", str(LIMITS["GEMINI_MIN_GAP_SEC"])))
    with _gemini_lock:
        now = time.monotonic()
        elapsed = now - _last_gemini_call_ts
        if _last_gemini_call_ts > 0 and elapsed < min_gap:
            time.sleep(min_gap - elapsed)
        _last_gemini_call_ts = time.monotonic()


def _extract_retry_delay_seconds(exc: Exception) -> float:
    """Extract a suggested retry delay (in seconds) from a 429 error message."""
    msg = str(exc)
    match = re.search(r"retry(?:\s+in|\s+after|Delay['\":\s]+)\s*(\d+(?:\.\d+)?)\s*s?", msg, re.IGNORECASE)
    cap = float(LIMITS["GEMINI_RETRY_DELAY_CAP_SEC"])
    if match:
        return min(cap, max(1.0, float(match.group(1))))
    return min(cap, 6.0)


def _is_rate_or_transient_error(exc: Exception) -> bool:
    """Determine if an exception represents timeout, 429, 5xx, or connection failure."""
    text = f"{type(exc).__name__}: {exc}".lower()
    markers = (
        "429",
        "rate limit",
        "ratelimit",
        "resource_exhausted",
        "quota",
        "timeout",
        "timed out",
        "500",
        "502",
        "503",
        "504",
        "internal server",
        "service unavailable",
        "connection",
        "apiconnectionerror",
        "readerror",
        "connecterror",
    )
    return any(m in text for m in markers)


def _is_param_rejected_error(exc: Exception) -> bool:
    """Return True if Groq rejected an optional parameter like reasoning_effort."""
    text = f"{type(exc).__name__}: {exc}".lower()
    return (
        "reasoning_effort" in text
        or "unexpected keyword" in text
        or ("400" in text and ("unsupported" in text or "unknown" in text or "invalid" in text))
    )


def _call_groq_once(system: str, user: str, max_output_tokens: int, timeout_sec: float) -> str:
    """Execute one Groq chat completion call, retrying without reasoning_effort if rejected."""
    from groq import Groq

    api_key = os.getenv("GROQ_API_KEY", "").strip()
    if not api_key:
        raise ConnectionError("GROQ_API_KEY is not configured")

    model = os.getenv("GROQ_CHAT_MODEL", "openai/gpt-oss-120b").strip() or "openai/gpt-oss-120b"
    client = Groq(api_key=api_key, timeout=timeout_sec)

    kwargs: dict[str, Any] = {
        "model": model,
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        "response_format": {"type": "json_object"},
        "max_completion_tokens": max_output_tokens,
        "reasoning_effort": "low",
        "temperature": 0.2,
    }

    try:
        resp = client.chat.completions.create(**kwargs)
    except Exception as exc:
        if _is_param_rejected_error(exc):
            kwargs.pop("reasoning_effort", None)
            try:
                resp = client.chat.completions.create(**kwargs)
            except Exception as exc2:
                if "max_completion_tokens" in str(exc2).lower():
                    kwargs["max_tokens"] = kwargs.pop("max_completion_tokens")
                    resp = client.chat.completions.create(**kwargs)
                else:
                    raise
        else:
            raise

    if not resp.choices or not resp.choices[0].message:
        return ""
    return resp.choices[0].message.content or ""


def _call_gemini_once(system: str, user: str, max_output_tokens: int, timeout_sec: float) -> str:
    """Execute one Google Gemini call with JSON mode, spacing, and single 429 retry."""
    from google import genai
    from google.genai import types

    api_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise ConnectionError("GEMINI_API_KEY is not configured")

    model = os.getenv("GEMINI_MODEL", "gemini-2.5-flash-lite").strip() or "gemini-2.5-flash-lite"

    try:
        http_options = types.HttpOptions(timeout=int(timeout_sec * 1000))
        client = genai.Client(api_key=api_key, http_options=http_options)
    except TypeError:
        client = genai.Client(api_key=api_key)

    config = types.GenerateContentConfig(
        system_instruction=system,
        response_mime_type="application/json",
        max_output_tokens=max_output_tokens,
        temperature=0.2,
    )

    def _invoke() -> str:
        _wait_gemini_gap()
        resp = client.models.generate_content(
            model=model,
            contents=user,
            config=config,
        )
        return getattr(resp, "text", "") or ""

    try:
        return _invoke()
    except Exception as exc:
        if "429" in str(exc) or "resource_exhausted" in str(exc).lower():
            delay = _extract_retry_delay_seconds(exc)
            time.sleep(delay)
            return _invoke()
        raise


def _mock_response(agent_name: str, system: str, user: str) -> dict[str, Any]:
    """Return deterministic canned JSON matching each agent's schema."""
    name = agent_name.lower()
    combined = f"{system}\n{user}".lower()

    if "assessment" in name:
        return {
            "questions": [
                {
                    "question": "What is the primary purpose of breaking a system into smaller, focused components?",
                    "options": [
                        "To improve maintainability and isolate responsibilities",
                        "To increase the number of external network calls",
                        "To avoid writing automated tests",
                        "To eliminate all documentation",
                    ],
                    "correct_index": 0,
                    "concept": "Modularity",
                },
                {
                    "question": "When handling input validation at an API boundary, which approach is safest?",
                    "options": [
                        "Trust client-side validation completely",
                        "Validate types, ranges, and constraints explicitly on the server",
                        "Ignore invalid fields silently",
                        "Store raw inputs and validate only during backups",
                    ],
                    "correct_index": 1,
                    "concept": "Boundary Validation",
                },
                {
                    "question": "Why should state transitions on shared resources use atomic updates?",
                    "options": [
                        "They compress database storage automatically",
                        "They prevent race conditions when two requests arrive concurrently",
                        "They allow bypassing database indexes",
                        "They remove the need for error handling",
                    ],
                    "correct_index": 1,
                    "concept": "Concurrency Control",
                },
                {
                    "question": "In an iterative feedback workflow, why cap automatic retests before allowing progression?",
                    "options": [
                        "To force learners to memorize exact wording",
                        "To prevent endless loops while still adapting difficulty",
                        "To disable spaced repetition scheduling",
                        "To skip baseline diagnostics",
                    ],
                    "correct_index": 1,
                    "concept": "Adaptive Pacing",
                },
            ]
        }

    if "recall" in name:
        return {
            "concept_sheet": {
                "summary": "This module introduces core principles, explicit constraints, and practical workflows for reliable implementation.",
                "concepts": [
                    {
                        "term": "Separation of Concerns",
                        "explanation": "Keep deterministic rules in code and use AI strictly for synthesis and explanation.",
                    },
                    {
                        "term": "Atomic State Locking",
                        "explanation": "Transition pending work to processing atomically so duplicate triggers do not repeat work.",
                    },
                    {
                        "term": "Active Recall",
                        "explanation": "Retrieving answers from memory before seeing the solution strengthens long-term retention.",
                    },
                ],
                "rules": [
                    "Validate boundaries and constraints before starting expensive work.",
                    "Release temporary artifacts in a finally block.",
                ],
                "takeaways": [
                    "Deterministic logic guarantees predictable state transitions.",
                    "Spaced repetition schedules reviews at expanding intervals.",
                ],
            },
            "flashcards": [
                {
                    "question": "Why should deterministic state transitions remain in code rather than prompts?",
                    "answer": "Code guarantees repeatable, auditable rules without token cost or output drift.",
                },
                {
                    "question": "What problem does an atomic pending-to-processing update solve?",
                    "answer": "It prevents duplicate background workers from processing the same module simultaneously.",
                },
                {
                    "question": "Why must temporary audio files be deleted in a finally block?",
                    "answer": "To ensure ephemeral media is always cleaned up even if transcription raises an error.",
                },
                {
                    "question": "How does active recall improve retention compared to passive re-reading?",
                    "answer": "Forcing retrieval from memory strengthens neural pathways and exposes knowledge gaps immediately.",
                },
                {
                    "question": "What happens in SM-2 when a learner rates a card as Again?",
                    "answer": "Repetitions reset to zero and the next review interval resets to 1 day.",
                },
            ],
        }

    if "exercise" in name:
        if "grade" in name or "points_awarded" in combined:
            if "mock_score_low" in combined:
                p1, p2 = 15, 15
                c1 = "Missing core mechanism explanation."
                c2 = "Boundary cases were not addressed."
            elif "mock_score_mid" in combined:
                p1, p2 = 35, 30
                c1 = "Core mechanism mostly accurate with minor gaps."
                c2 = "Needs clearer handling of failure modes."
            else:
                p1, p2 = 45, 40
                c1 = "Clear and accurate explanation of the core mechanism."
                c2 = "Strong coverage of edge cases and trade-offs."
            return {
                "items": [
                    {
                        "item": "Core concept accuracy",
                        "points_awarded": p1,
                        "max_points": 50,
                        "comment": c1,
                    },
                    {
                        "item": "Edge cases and reasoning",
                        "points_awarded": p2,
                        "max_points": 50,
                        "comment": c2,
                    },
                ]
            }

        is_retest = "retest: true" in combined or "is_retest=true" in combined
        exercises = [
            {
                "task": "Explain how you would apply the module's main concept to prevent duplicate work when two triggers fire at once, including one edge case.",
                "type": "scenario",
                "rubric": [
                    {"item": "Core concept accuracy", "points": 50},
                    {"item": "Edge cases and reasoning", "points": 50},
                ],
            }
        ]
        if not is_retest:
            exercises.append(
                {
                    "task": "Write a short step-by-step plan for validating inputs and cleaning up temporary state on failure.",
                    "type": "short_answer",
                    "rubric": [
                        {"item": "Core concept accuracy", "points": 50},
                        {"item": "Edge cases and reasoning", "points": 50},
                    ],
                }
            )
        return {"exercises": exercises}

    if "feedback" in name:
        return {
            "what_missed": [
                {
                    "item": "Edge cases and reasoning",
                    "why": "The answer outlined the normal path clearly, but did not specify what happens when a step fails mid-flight.",
                }
            ],
            "root_cause": "Focusing on the primary happy path without explicitly tracing error recovery.",
            "next_step": "Review the cleanup and boundary rules in the Concept Sheet, then trace one failure scenario step by step.",
        }

    return {"ok": True}


def _run_provider_with_json_retry(
    provider: str,
    agent_name: str,
    system: str,
    user: str,
    max_output_tokens: int,
    timeout_sec: float,
    user_id: int | None,
    json_schema_check: Callable[[dict[str, Any]], Any] | None,
) -> tuple[dict[str, Any], bool]:
    """Call a single provider and retry once on JSON parsing/schema failure."""
    caller = _call_groq_once if provider == "groq" else _call_gemini_once
    retried = False

    raw = caller(system, user, max_output_tokens, timeout_sec)
    try:
        parsed = _parse_and_validate_json(raw, json_schema_check)
        return parsed, retried
    except (ValueError, json.JSONDecodeError) as first_err:
        retried = True
        log_event(
            agent_name=agent_name,
            provider=provider,
            status="retry",
            latency_ms=0,
            message=f"JSON check failed ({str(first_err)[:120]}); retrying once",
            user_id=user_id,
        )
        strict_system = f"{system}{STRICT_JSON_SUFFIX}"
        raw_retry = caller(strict_system, user, max_output_tokens, timeout_sec)
        parsed = _parse_and_validate_json(raw_retry, json_schema_check)
        return parsed, retried


def call_llm(
    agent_name: str,
    system: str,
    user: str,
    *,
    user_id: int | None = None,
    json_schema_check: Callable[[dict[str, Any]], Any] | None = None,
    max_output_tokens: int = 1200,
    prefer: str = "groq",
) -> LLMResult:
    """Invoke Groq (primary) with automatic failover to Gemini and mock mode support."""
    start_ts = time.perf_counter()
    timeout_sec = float(os.getenv("LLM_TIMEOUT_SEC", "15"))

    if is_mock_mode():
        data = _mock_response(agent_name, system, user)
        if json_schema_check is not None:
            json_schema_check(data)
        latency_ms = int((time.perf_counter() - start_ts) * 1000)
        log_event(
            agent_name=agent_name,
            provider="system",
            status="success",
            latency_ms=latency_ms,
            message="Mock mode response",
            user_id=user_id,
        )
        return LLMResult(
            data=data,
            provider_used="system",
            status="success",
            latency_ms=latency_ms,
            retried=False,
            failed_over=False,
        )

    groq_key = os.getenv("GROQ_API_KEY", "").strip()
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()

    est_input_tokens = _estimate_tokens(system) + _estimate_tokens(user)
    est_total_tokens = est_input_tokens + max_output_tokens

    skip_groq_reason: str | None = None
    if prefer.lower() == "gemini":
        skip_groq_reason = "Preferred Gemini directly"
    elif not groq_key:
        skip_groq_reason = "GROQ_API_KEY missing"
    elif est_total_tokens > int(LIMITS["GROQ_MAX_TOTAL_TOKENS_PER_CALL"]):
        skip_groq_reason = "oversize for Groq TPM"
    elif not _can_use_groq_window(est_total_tokens):
        skip_groq_reason = "Groq RPM/TPM window guard"

    retried = False
    failed_over = False

    if skip_groq_reason is None:
        try:
            data, retried = _run_provider_with_json_retry(
                "groq",
                agent_name,
                system,
                user,
                max_output_tokens,
                timeout_sec,
                user_id,
                json_schema_check,
            )
            latency_ms = int((time.perf_counter() - start_ts) * 1000)
            log_event(
                agent_name=agent_name,
                provider="groq",
                status="success",
                latency_ms=latency_ms,
                message="Completed via Groq" + (" (after JSON retry)" if retried else ""),
                user_id=user_id,
            )
            return LLMResult(
                data=data,
                provider_used="groq",
                status="success",
                latency_ms=latency_ms,
                retried=retried,
                failed_over=False,
            )
        except Exception as groq_exc:
            failed_over = True
            reason = f"Groq failed: {type(groq_exc).__name__}: {str(groq_exc)[:160]}"
            log_event(
                agent_name=agent_name,
                provider="groq",
                status="failover",
                latency_ms=int((time.perf_counter() - start_ts) * 1000),
                message=reason,
                user_id=user_id,
            )
    else:
        failed_over = prefer.lower() != "gemini"
        if failed_over:
            log_event(
                agent_name=agent_name,
                provider="groq",
                status="failover",
                latency_ms=0,
                message=skip_groq_reason,
                user_id=user_id,
            )

    if not gemini_key:
        latency_ms = int((time.perf_counter() - start_ts) * 1000)
        msg = "Failover target Gemini unavailable (GEMINI_API_KEY missing)"
        log_event(
            agent_name=agent_name,
            provider="system",
            status="error",
            latency_ms=latency_ms,
            message=msg,
            user_id=user_id,
        )
        raise LLMUnavailableError(msg)

    try:
        data, gemini_retried = _run_provider_with_json_retry(
            "gemini",
            agent_name,
            system,
            user,
            max_output_tokens,
            timeout_sec,
            user_id,
            json_schema_check,
        )
        retried = retried or gemini_retried
        latency_ms = int((time.perf_counter() - start_ts) * 1000)
        log_event(
            agent_name=agent_name,
            provider="gemini",
            status="success",
            latency_ms=latency_ms,
            message="Completed via Gemini" + (" (failover)" if failed_over else ""),
            user_id=user_id,
        )
        return LLMResult(
            data=data,
            provider_used="gemini",
            status="success",
            latency_ms=latency_ms,
            retried=retried,
            failed_over=failed_over,
        )
    except Exception as gem_exc:
        latency_ms = int((time.perf_counter() - start_ts) * 1000)
        msg = f"Gemini failed: {type(gem_exc).__name__}: {str(gem_exc)[:180]}"
        log_event(
            agent_name=agent_name,
            provider="gemini",
            status="error",
            latency_ms=latency_ms,
            message=msg,
            user_id=user_id,
        )
        raise LLMUnavailableError(msg) from gem_exc
