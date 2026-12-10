"""JWT authentication, password hashing, token revocation, and RBAC dependencies."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from typing import Any

from fastapi import Depends, Header, HTTPException, Query

from backend.database import get_db

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_EPHEMERAL_FALLBACK_SECRET = secrets.token_urlsafe(32)

_ALG_HASHERS = {
    "HS256": hashlib.sha256,
    "HS384": hashlib.sha384,
    "HS512": hashlib.sha512,
}


def _get_jwt_secret() -> bytes:
    secret = os.getenv("JWT_SECRET_KEY", "").strip()
    if not secret:
        secret = _EPHEMERAL_FALLBACK_SECRET
    return secret.encode("utf-8")


def _get_jwt_algorithm() -> str:
    alg = os.getenv("JWT_ALGORITHM", "HS256").strip().upper()
    if alg not in _ALG_HASHERS:
        raise ValueError(f"Unsupported JWT_ALGORITHM: {alg}")
    return alg


def _get_jwt_expire_minutes() -> int:
    raw = os.getenv("JWT_EXPIRE_MINUTES", "120").strip()
    try:
        return max(1, int(raw))
    except ValueError:
        return 120


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(segment: str) -> bytes:
    padding = "=" * (-len(segment) % 4)
    return base64.urlsafe_b64decode(segment + padding)


def hash_password(password: str) -> str:
    """Hash a plaintext password using scrypt with a random 16-byte salt."""
    if not password:
        raise ValueError("Password cannot be empty.")
    salt = secrets.token_bytes(16)
    derived = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=2**14,
        r=8,
        p=1,
        dklen=32,
    )
    return f"scrypt${salt.hex()}${derived.hex()}"


def verify_password(plain_password: str, stored_hash: str) -> bool:
    """Verify a plaintext password against a stored scrypt hash."""
    if not plain_password or not stored_hash:
        return False
    parts = stored_hash.split("$")
    if len(parts) != 3 or parts[0] != "scrypt":
        return False
    try:
        salt = bytes.fromhex(parts[1])
        expected = bytes.fromhex(parts[2])
    except ValueError:
        return False
    candidate = hashlib.scrypt(
        plain_password.encode("utf-8"),
        salt=salt,
        n=2**14,
        r=8,
        p=1,
        dklen=len(expected),
    )
    return hmac.compare_digest(candidate, expected)


def validate_email(email: str) -> str:
    """Normalize and validate an email address."""
    normalized = (email or "").strip().lower()
    if not EMAIL_RE.match(normalized):
        raise ValueError("Please enter a valid email address.")
    return normalized


def create_access_token(
    user_id: int,
    role: str,
    expires_delta_seconds: int | None = None,
) -> str:
    """Create a signed JWT access token with unique jti for revocation."""
    now = int(time.time())
    ttl = (
        int(expires_delta_seconds)
        if expires_delta_seconds is not None
        else _get_jwt_expire_minutes() * 60
    )
    alg = _get_jwt_algorithm()
    header = {"alg": alg, "typ": "JWT"}
    payload = {
        "sub": str(user_id),
        "role": role,
        "jti": secrets.token_hex(16),
        "iat": now,
        "exp": now + ttl,
    }
    h_b64 = _b64url_encode(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    p_b64 = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{h_b64}.{p_b64}".encode("ascii")
    sig = hmac.new(_get_jwt_secret(), signing_input, _ALG_HASHERS[alg]).digest()
    return f"{h_b64}.{p_b64}.{_b64url_encode(sig)}"


def decode_access_token(token: str) -> dict[str, Any]:
    """Validate signature, expiration, and claims of a JWT access token."""
    parts = (token or "").strip().split(".")
    if len(parts) != 3:
        raise ValueError("Invalid token structure.")

    h_b64, p_b64, s_b64 = parts
    try:
        header = json.loads(_b64url_decode(h_b64))
        payload = json.loads(_b64url_decode(p_b64))
        sig = _b64url_decode(s_b64)
    except Exception as exc:
        raise ValueError("Malformed token encoding.") from exc

    alg = _get_jwt_algorithm()
    if not isinstance(header, dict) or header.get("alg") != alg:
        raise ValueError("Token algorithm mismatch.")

    signing_input = f"{h_b64}.{p_b64}".encode("ascii")
    expected_sig = hmac.new(_get_jwt_secret(), signing_input, _ALG_HASHERS[alg]).digest()
    if not hmac.compare_digest(sig, expected_sig):
        raise ValueError("Invalid token signature.")

    exp = payload.get("exp")
    if not isinstance(exp, (int, float)) or int(time.time()) >= int(exp):
        raise ValueError("Token has expired.")

    if "sub" not in payload or "jti" not in payload:
        raise ValueError("Token missing required claims.")

    return payload


def is_token_revoked(jti: str) -> bool:
    """Return True if the token's jti is present in revoked_tokens."""
    with get_db() as conn:
        row = conn.execute(
            "SELECT 1 FROM revoked_tokens WHERE jti = ?",
            (jti,),
        ).fetchone()
        return row is not None


def revoke_token(jti: str, expires_at: int) -> None:
    """Persist a revoked token jti and prune expired revocations."""
    now = int(time.time())
    with get_db() as conn:
        conn.execute("DELETE FROM revoked_tokens WHERE expires_at < ?", (now,))
        conn.execute(
            "INSERT OR IGNORE INTO revoked_tokens (jti, expires_at) VALUES (?, ?)",
            (jti, int(expires_at)),
        )


def serialize_user(row: Any) -> dict[str, Any]:
    """Return a safe public user dictionary without password_hash."""
    return {
        "id": int(row["id"]),
        "full_name": row["full_name"],
        "email": row["email"],
        "role": row["role"],
        "target_role": row["target_role"],
        "is_active": bool(row["is_active"]),
        "created_at": row["created_at"],
    }


def _extract_bearer_token(authorization: str | None, query_token: str | None = None) -> str:
    if authorization:
        parts = authorization.strip().split(" ", 1)
        if len(parts) == 2 and parts[0].lower() == "bearer" and parts[1].strip():
            return parts[1].strip()
    if query_token and query_token.strip():
        return query_token.strip()
    raise HTTPException(
        status_code=401,
        detail="Authentication required.",
        headers={"WWW-Authenticate": "Bearer"},
    )


def resolve_user_from_token(token: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """Decode token, verify not revoked, load user, and check active status."""
    try:
        claims = decode_access_token(token)
        user_id = int(claims["sub"])
    except Exception as exc:
        raise HTTPException(
            status_code=401,
            detail="Invalid or expired access token.",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    if is_token_revoked(str(claims["jti"])):
        raise HTTPException(
            status_code=401,
            detail="Token has been revoked.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    with get_db() as conn:
        row = conn.execute(
            """
            SELECT id, full_name, email, role, target_role, is_active, created_at
            FROM users
            WHERE id = ?
            """,
            (user_id,),
        ).fetchone()

    if row is None:
        raise HTTPException(
            status_code=401,
            detail="User account not found.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if not bool(row["is_active"]):
        raise HTTPException(status_code=403, detail="Account is deactivated.")

    return serialize_user(row), claims


def get_current_user(
    authorization: str | None = Header(default=None, alias="Authorization"),
) -> dict[str, Any]:
    """FastAPI dependency returning the authenticated active user."""
    token = _extract_bearer_token(authorization)
    user, _ = resolve_user_from_token(token)
    return user


def get_current_user_with_claims(
    authorization: str | None = Header(default=None, alias="Authorization"),
) -> tuple[dict[str, Any], dict[str, Any]]:
    """FastAPI dependency returning both user and decoded JWT claims (for logout)."""
    token = _extract_bearer_token(authorization)
    return resolve_user_from_token(token)


def get_current_user_media(
    authorization: str | None = Header(default=None, alias="Authorization"),
    token: str | None = Query(default=None),
) -> dict[str, Any]:
    """Authenticate video streaming via Authorization header or query token for <video>."""
    raw = _extract_bearer_token(authorization, query_token=token)
    user, _ = resolve_user_from_token(raw)
    return user


def require_admin(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    """Enforce admin role."""
    if user["role"] != "admin":
        raise HTTPException(status_code=403, detail="Admin role required.")
    return user


def require_student(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    """Enforce student role."""
    if user["role"] != "student":
        raise HTTPException(status_code=403, detail="Student role required.")
    return user
