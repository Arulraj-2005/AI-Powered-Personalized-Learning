"""Audio slicing, Groq Whisper transcription, FFmpeg probing, and zero-token transcript cleaning."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import time
from pathlib import Path

from backend.database import BASE_DIR, TEMP_AUDIO_DIR, ensure_storage_dirs, get_db, log_event
from backend.llm_client import LIMITS, is_mock_mode

MAX_AUDIO_BYTES = 24 * 1024 * 1024  # 24 MB (safe margin below Groq 25 MB upload limit)

_TIMESTAMP_PATTERN = re.compile(
    r"\[\s*\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s*\]|\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b"
)

_FILLER_PATTERN = re.compile(
    r"\b(?:you\s+know|i\s+mean|basically|umm|uhh|erm|um|uh)\b",
    flags=re.IGNORECASE,
)


class RateBudgetError(RuntimeError):
    """Raised when Whisper hourly audio-second budget would be exceeded."""


class MediaProcessingError(RuntimeError):
    """Raised when FFmpeg/ffprobe is missing or fails to process media."""


def check_ffmpeg_installed() -> tuple[bool, str]:
    """Check whether both ffmpeg and ffprobe executables are available on PATH."""
    missing = [tool for tool in ("ffmpeg", "ffprobe") if shutil.which(tool) is None]
    if missing:
        return False, f"Missing required media tool(s) on PATH: {', '.join(missing)}"
    return True, "ffmpeg and ffprobe available"


def probe_video_duration(video_path: Path | str) -> float:
    """Return video duration in seconds using ffprobe."""
    path = Path(video_path)
    if not path.is_file():
        raise MediaProcessingError(f"Video file not found: {path}")

    cmd = [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        str(path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    except FileNotFoundError as exc:
        raise MediaProcessingError(
            "ffprobe is not installed or not on PATH. Install FFmpeg to upload videos."
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise MediaProcessingError("ffprobe timed out while inspecting video.") from exc

    if proc.returncode != 0:
        err = (proc.stderr or "").strip()[:300]
        raise MediaProcessingError(f"Invalid or unreadable MP4 video: {err}")

    try:
        duration = float((proc.stdout or "").strip())
    except ValueError as exc:
        raise MediaProcessingError("Could not parse video duration from ffprobe output.") from exc

    if duration <= 0:
        raise MediaProcessingError("Video duration must be greater than zero.")
    return duration


def clean_transcript(text: str) -> str:
    """Strip timestamps, specified filler words, and extra whitespace without removing punctuation."""
    if not text:
        return ""
    without_timestamps = _TIMESTAMP_PATTERN.sub(" ", text)
    without_fillers = _FILLER_PATTERN.sub(" ", without_timestamps)
    return re.sub(r"\s+", " ", without_fillers).strip()


def _resolve_video_path(stored_path: str) -> Path:
    """Resolve a stored relative or absolute video path against project BASE_DIR."""
    p = Path(stored_path)
    if p.is_absolute():
        return p
    return (BASE_DIR / p).resolve()


def _recent_whisper_audio_seconds() -> float:
    """Sum audio_sec logged for successful Groq Whisper calls in the past 60 minutes."""
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT message
            FROM agent_logs
            WHERE agent_name = 'Transcription'
              AND provider = 'groq'
              AND status = 'success'
              AND created_at >= datetime('now', '-1 hour')
            """
        ).fetchall()

    total = 0.0
    for row in rows:
        msg = row["message"] or ""
        match = re.search(r"audio_sec=([0-9]+(?:\.[0-9]+)?)", msg)
        if match:
            total += float(match.group(1))
    return total


def _is_transient_whisper_error(exc: Exception) -> bool:
    """Return True if Whisper exception is a 429 or 5xx transient error."""
    text = f"{type(exc).__name__}: {exc}".lower()
    return any(code in text for code in ("429", "500", "502", "503", "504", "rate limit", "timeout"))


def transcribe_module(module_id: int, user_id: int | None = None) -> str:
    """Slice a module's audio segment with FFmpeg, transcribe via Groq Whisper, and clean text.

    Deletes the temporary audio file in a finally block and never stores the transcript.
    """
    ensure_storage_dirs()
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT m.id, m.title, m.start_time, m.end_time,
                   c.video_path, c.duration_seconds
            FROM modules m
            JOIN courses c ON c.id = m.course_id
            WHERE m.id = ?
            """,
            (module_id,),
        ).fetchone()

    if row is None:
        raise ValueError(f"Module {module_id} not found.")
    if not row["video_path"] or row["duration_seconds"] is None:
        raise ValueError("Course video has not been uploaded yet.")

    start = float(row["start_time"])
    end = float(row["end_time"])
    course_duration = float(row["duration_seconds"])
    max_module_sec = float(os.getenv("MAX_MODULE_MINUTES", "30")) * 60.0

    if not (0 <= start < end <= course_duration + 0.5):
        raise ValueError(
            f"Invalid module timestamps ({start:.2f}s - {end:.2f}s) for video duration {course_duration:.2f}s."
        )
    clip_sec = end - start
    if clip_sec > max_module_sec:
        raise ValueError(
            f"Module duration ({clip_sec:.1f}s) exceeds MAX_MODULE_MINUTES ({max_module_sec / 60:.0f} min)."
        )

    video_path = _resolve_video_path(row["video_path"])
    if not video_path.is_file():
        raise MediaProcessingError(f"Course video file missing on disk: {video_path}")

    audio_path = TEMP_AUDIO_DIR / f"mod_{module_id}.mp3"

    try:
        cmd = [
            "ffmpeg",
            "-y",
            "-ss",
            f"{start:.3f}",
            "-t",
            f"{clip_sec:.3f}",
            "-i",
            str(video_path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-b:a",
            "32k",
            str(audio_path),
        ]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        except FileNotFoundError as exc:
            raise MediaProcessingError(
                "FFmpeg is not installed or not on PATH. Install FFmpeg to process modules."
            ) from exc
        except subprocess.TimeoutExpired as exc:
            raise MediaProcessingError("FFmpeg audio extraction timed out.") from exc

        if proc.returncode != 0:
            err = (proc.stderr or "").strip()[:300]
            if "does not contain any stream" in err.lower() or "matches no streams" in err.lower():
                raise ValueError("Uploaded MP4 has no audio track to transcribe.")
            raise MediaProcessingError(f"FFmpeg failed to slice audio: {err}")

        if not audio_path.is_file():
            raise MediaProcessingError("FFmpeg completed without producing an audio slice.")

        size_bytes = audio_path.stat().st_size
        if size_bytes > MAX_AUDIO_BYTES:
            raise ValueError(
                f"Extracted audio slice ({size_bytes / (1024 * 1024):.1f} MB) exceeds the 24 MB Whisper limit."
            )

        if is_mock_mode():
            mock_raw = (
                f"[00:00] Um, welcome to module {module_id}: {row['title'] or 'Core Concepts'}. "
                "Basically, in this lesson we explore separation of concerns, atomic state updates, "
                "boundary validation, and active recall techniques. You know, I like Python because "
                "deterministic rules belong in code while synthesis belongs in structured prompts. "
                "Always clean up temporary audio files inside a finally block and use spaced repetition."
            )
            log_event(
                agent_name="Transcription",
                provider="system",
                status="success",
                latency_ms=5,
                message=f"Mock transcription audio_sec={clip_sec:.1f}",
                user_id=user_id,
            )
            return clean_transcript(mock_raw)

        groq_key = os.getenv("GROQ_API_KEY", "").strip()
        if not groq_key:
            raise ValueError("GROQ_API_KEY is missing; Whisper transcription requires a Groq API key.")

        used_sec = _recent_whisper_audio_seconds()
        safe_limit = float(LIMITS["WHISPER_AUDIO_SEC_SAFE_LIMIT"])
        if used_sec + clip_sec > safe_limit:
            raise RateBudgetError(
                f"Hourly Whisper audio budget near limit ({used_sec:.0f}s + {clip_sec:.0f}s > {safe_limit:.0f}s)."
            )

        from groq import Groq

        whisper_model = os.getenv("GROQ_WHISPER_MODEL", "whisper-large-v3-turbo").strip() or "whisper-large-v3-turbo"
        whisper_timeout = float(os.getenv("WHISPER_TIMEOUT_SEC", "120"))
        language = os.getenv("WHISPER_LANGUAGE", "en").strip() or "en"
        client = Groq(api_key=groq_key, timeout=whisper_timeout)

        t0 = time.perf_counter()

        def _transcribe_once() -> str:
            with open(audio_path, "rb") as audio_file:
                resp = client.audio.transcriptions.create(
                    file=(audio_path.name, audio_file),
                    model=whisper_model,
                    response_format="text",
                    temperature=0,
                    language=language,
                )
            return resp if isinstance(resp, str) else getattr(resp, "text", str(resp))

        try:
            raw_text = _transcribe_once()
        except Exception as exc:
            if _is_transient_whisper_error(exc):
                log_event(
                    agent_name="Transcription",
                    provider="groq",
                    status="retry",
                    latency_ms=int((time.perf_counter() - t0) * 1000),
                    message=f"Whisper transient error ({type(exc).__name__}); retrying once",
                    user_id=user_id,
                )
                time.sleep(2.0)
                raw_text = _transcribe_once()
            else:
                raise

        latency_ms = int((time.perf_counter() - t0) * 1000)
        log_event(
            agent_name="Transcription",
            provider="groq",
            status="success",
            latency_ms=latency_ms,
            message=f"audio_sec={clip_sec:.1f}",
            user_id=user_id,
        )
        return clean_transcript(raw_text)

    finally:
        try:
            os.remove(audio_path)
        except FileNotFoundError:
            pass
