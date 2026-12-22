"""Signed access tokens, admin authentication and rate limiting."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import threading
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Any

from backend.core.config import get_data_dir
from backend.core.netinfo import ip_in_networks, resolve_allowed_networks
from backend.services.logs import log_event

_SECRET_LOCK = threading.RLock()
_SECRET_CACHE: dict[str, bytes] = {}
_ADMIN_TOKEN_CACHE: dict[str, str] = {}


class TokenError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class RateLimitError(Exception):
    def __init__(self, retry_after: int):
        super().__init__("Too many failed attempts.")
        self.retry_after = max(1, int(retry_after))


def _write_private(path: Path, data: str) -> None:
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(str(path), flags, 0o600)
    try:
        os.write(fd, data.encode("utf-8"))
    finally:
        os.close(fd)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def get_secret() -> bytes:
    """Load or create the 256-bit HMAC key for QR access tokens."""
    path = get_data_dir() / "secret.key"
    key = str(path)
    with _SECRET_LOCK:
        if key in _SECRET_CACHE:
            return _SECRET_CACHE[key]
        if path.exists():
            raw = path.read_text(encoding="utf-8").strip()
            try:
                secret = bytes.fromhex(raw)
            except ValueError:
                secret = b""
            if len(secret) < 32:
                secret = secrets.token_bytes(32)
                _write_private(path, secret.hex())
        else:
            secret = secrets.token_bytes(32)
            _write_private(path, secret.hex())
        _SECRET_CACHE[key] = secret
        return secret


def get_admin_token() -> str:
    """Load or create the local admin API token."""
    path = get_data_dir() / "admin_token.txt"
    key = str(path)
    with _SECRET_LOCK:
        if key in _ADMIN_TOKEN_CACHE:
            return _ADMIN_TOKEN_CACHE[key]
        if path.exists():
            value = path.read_text(encoding="utf-8").strip()
            if len(value) >= 32:
                _ADMIN_TOKEN_CACHE[key] = value
                return value
        value = secrets.token_urlsafe(36)
        _write_private(path, value)
        _ADMIN_TOKEN_CACHE[key] = value
        return value


def _b64encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def new_session_token() -> str:
    return secrets.token_urlsafe(32)


def sign_qr_token(*, jti: str, hall_id: int, movie_id: int, nonce: str, iat: int, exp: int) -> str:
    """Create a compact signed temporary access credential.

    The token contains only session routing data. It never contains file paths
    or unrestricted HLS URLs.
    """
    payload = {
        "typ": "qr",
        "v": 1,
        "jti": jti,
        "hid": int(hall_id),
        "mid": int(movie_id),
        "nonce": nonce,
        "iat": int(iat),
        "exp": int(exp),
    }
    body = _b64encode(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8"))
    signature = _b64encode(hmac.new(get_secret(), body.encode("ascii"), hashlib.sha256).digest())
    return f"{body}.{signature}"


def verify_qr_token(token: str, now: int | None = None) -> dict[str, Any]:
    if not token or len(token) > 2048 or token.count(".") != 1:
        raise TokenError("invalid", "This access link is not valid.")
    body, signature = token.split(".", 1)
    expected = _b64encode(hmac.new(get_secret(), body.encode("ascii", errors="ignore"), hashlib.sha256).digest())
    if not hmac.compare_digest(signature, expected):
        raise TokenError("invalid", "This access link is not valid.")
    try:
        payload = json.loads(_b64decode(body).decode("utf-8"))
    except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise TokenError("invalid", "This access link is not valid.") from exc
    if not isinstance(payload, dict) or payload.get("typ") != "qr" or payload.get("v") != 1:
        raise TokenError("invalid", "This access link is not valid.")
    for field in ("jti", "hid", "mid", "nonce", "iat", "exp"):
        if field not in payload:
            raise TokenError("invalid", "This access link is not valid.")
    current = int(time.time()) if now is None else int(now)
    if current >= int(payload["exp"]):
        raise TokenError("expired", "This access link has expired.")
    if int(payload.get("iat", 0)) > current + 300:
        raise TokenError("invalid", "This access link is not valid.")
    return payload


def verify_admin_token(candidate: str | None, client_ip: str) -> None:
    """Validate an admin token with rate limiting on failed attempts."""
    limiter = get_limiter()
    key = f"admin:{client_ip}"
    attempts = int(_safe_setting("security_rate_limit_attempts", 20))
    window = int(_safe_setting("security_rate_limit_window_seconds", 60))
    limited, retry_after = limiter.is_limited(key, attempts, window)
    if limited:
        raise RateLimitError(retry_after)
    if not candidate or not hmac.compare_digest(str(candidate), get_admin_token()):
        limiter.record_failure(key)
        log_event("WARNING", "auth", "Admin authentication failed", {"ip": client_ip, "surface": "admin"})
        raise PermissionError("Invalid admin credentials.")
    limiter.reset(key)


def _safe_setting(key: str, fallback: Any) -> Any:
    try:
        from backend.services.settings import get_setting

        return get_setting(key)
    except Exception:
        return fallback


def check_allowed_network(client_ip: str) -> tuple[bool, list[str]]:
    """Return whether a viewer IP is inside the approved cinema networks."""
    selected = str(_safe_setting("network_interface", "") or "")
    explicit = str(_safe_setting("allowed_subnets", "") or "")
    try:
        networks = resolve_allowed_networks(explicit, selected)
    except ValueError:
        networks = resolve_allowed_networks("", selected)
    return ip_in_networks(client_ip, networks), [str(n) for n in networks]


class AttemptLimiter:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._events: dict[str, deque[float]] = defaultdict(deque)

    def _prune(self, key: str, window: int, now: float) -> deque[float]:
        events = self._events[key]
        cutoff = now - max(1, window)
        while events and events[0] < cutoff:
            events.popleft()
        return events

    def record_failure(self, key: str, now: float | None = None) -> None:
        current = time.monotonic() if now is None else now
        with self._lock:
            events = self._events[key]
            events.append(current)
            # Bound memory even if the operator configured a long window.
            while len(events) > 500:
                events.popleft()

    def is_limited(self, key: str, limit: int, window: int, now: float | None = None) -> tuple[bool, int]:
        current = time.monotonic() if now is None else now
        with self._lock:
            events = self._prune(key, window, current)
            if len(events) < limit:
                return False, 0
            retry_after = int(max(1, window - (current - events[0])))
            return True, retry_after

    def reset(self, key: str) -> None:
        with self._lock:
            self._events.pop(key, None)

    def count(self, key: str, window: int) -> int:
        with self._lock:
            return len(self._prune(key, window, time.monotonic()))

    def clear(self) -> None:
        with self._lock:
            self._events.clear()


_LIMITER = AttemptLimiter()


def get_limiter() -> AttemptLimiter:
    return _LIMITER


def viewer_rate_status(client_ip: str) -> tuple[bool, int]:
    attempts = int(_safe_setting("security_rate_limit_attempts", 20))
    window = int(_safe_setting("security_rate_limit_window_seconds", 60))
    return _LIMITER.is_limited(f"viewer:{client_ip}", attempts, window)


def record_viewer_auth_failure(client_ip: str, reason: str, extra: dict[str, Any] | None = None) -> None:
    _LIMITER.record_failure(f"viewer:{client_ip}")
    details = {"ip": client_ip, "reason": reason, "surface": "viewer"}
    if extra:
        details.update(extra)
    log_event("WARNING", "auth", "Viewer authorization failed", details)


def viewer_auth_success(client_ip: str) -> None:
    _LIMITER.reset(f"viewer:{client_ip}")
