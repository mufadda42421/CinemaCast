"""Local streaming server state, viewer sessions and live metrics."""
from __future__ import annotations

import re
import secrets
import threading
import time
import uuid
from collections import deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import psutil

from backend.core.config import now_iso, now_utc, parse_iso, to_iso, get_active_port
from backend.core.database import get_db, transaction
from backend.services import analytics, billing
from backend.services.logs import log_event
from backend.services.movie_manager import MovieError, hls_file_path, hls_ready
from backend.services.network_manager import base_url_for, preferred_interface
from backend.services.security import (
    TokenError,
    check_allowed_network,
    hash_token,
    new_session_token,
    record_viewer_auth_failure,
    verify_qr_token,
    viewer_auth_success,
    viewer_rate_status,
)
from backend.services.settings import get_setting

_STATE_LOCK = threading.RLock()
_RUNNING = False
_STARTED_AT: datetime | None = None
_STARTED_MONO: float | None = None
_STOP_REASON: str | None = None

_HISTORY_LOCK = threading.RLock()
_HISTORY: deque[dict[str, Any]] = deque(maxlen=1800)
_PREV_BYTES: dict[str, tuple[int, float]] = {}
_LAST_SAMPLE_TS: float | None = None


class ViewerError(Exception):
    def __init__(self, code: str, message: str, status_code: int, extra: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.extra = extra or {}


def reset_runtime_state() -> None:
    """Test helper: clear in-memory runtime without writing logs."""
    global _RUNNING, _STARTED_AT, _STARTED_MONO, _STOP_REASON, _LAST_SAMPLE_TS
    with _STATE_LOCK:
        _RUNNING = False
        _STARTED_AT = None
        _STARTED_MONO = None
        _STOP_REASON = None
    with _HISTORY_LOCK:
        _HISTORY.clear()
        _PREV_BYTES.clear()
        _LAST_SAMPLE_TS = None


# ---------------------------------------------------------------------------
# Server state


def is_server_running() -> bool:
    with _STATE_LOCK:
        return _RUNNING


def get_uptime_seconds() -> float:
    with _STATE_LOCK:
        if not _RUNNING or _STARTED_MONO is None:
            return 0.0
        return max(0.0, time.monotonic() - _STARTED_MONO)


def get_server_state() -> dict[str, Any]:
    with _STATE_LOCK:
        running = _RUNNING
        started_at = to_iso(_STARTED_AT) if _STARTED_AT else None
        uptime = max(0.0, time.monotonic() - _STARTED_MONO) if running and _STARTED_MONO is not None else 0.0
        stop_reason = _STOP_REASON
    iface = preferred_interface()
    lan = bool(iface and iface["is_up"] and not iface["is_loopback"])
    address = iface["address"] if iface else "127.0.0.1"
    port = get_active_port()
    return {
        "running": running,
        "started_at": started_at,
        "uptime_seconds": round(uptime, 1),
        "port": port,
        "address": address,
        "base_url": base_url_for(address),
        "lan_available": lan,
        "interface": iface,
        "stop_reason": stop_reason,
        "active_viewers": count_active_viewers(),
        "global_viewer_limit": int(get_setting("streaming_max_viewers") or 20),
        "live_mode": bool(get_setting("streaming_live_mode")),
    }


def start_server() -> dict[str, Any]:
    global _RUNNING, _STARTED_AT, _STARTED_MONO, _STOP_REASON
    with _STATE_LOCK:
        if _RUNNING:
            return get_server_state()
        _RUNNING = True
        _STARTED_AT = now_utc()
        _STARTED_MONO = time.monotonic()
        _STOP_REASON = None
    with _HISTORY_LOCK:
        _PREV_BYTES.clear()
        _LAST_SAMPLE_TS = None
    iface = preferred_interface()
    lan_ok = bool(iface and iface["is_up"] and not iface["is_loopback"])
    log_event(
        "INFO",
        "server",
        "Streaming server started",
        {"port": get_active_port(), "address": iface["address"] if iface else None, "interface": iface["name"] if iface else None, "lan_available": lan_ok},
    )
    if not lan_ok:
        log_event("WARNING", "network", "No active LAN interface is available for viewers", {"hint": "Connect the cinema computer to the cinema network and select an interface."})
    else:
        log_event("INFO", "qr", "QR access links refreshed for the new server session", {"note": "Existing valid QR links can be used while the server is running."}) if False else None
    return get_server_state()


def stop_server(reason: str = "operator_stop") -> dict[str, Any]:
    global _RUNNING, _STOP_REASON
    with _STATE_LOCK:
        was_running = _RUNNING
        _RUNNING = False
        _STOP_REASON = reason
    ended = 0
    if was_running:
        ended = end_all_sessions("server_stopped")
        log_event("INFO", "server", "Streaming server stopped", {"reason": reason, "sessions_ended": ended, "was_running": True})
    with _HISTORY_LOCK:
        _PREV_BYTES.clear()
    state = get_server_state()
    state["sessions_ended"] = ended
    return state


# ---------------------------------------------------------------------------
# Session helpers


def _row_to_session(row: Any) -> dict[str, Any]:
    return dict(row) if row is not None else {}


def _session_ended_error(reason: str | None) -> ViewerError:
    if reason == "expired":
        return ViewerError("access_expired", "This viewing session has expired.", 410)
    if reason == "access_revoked":
        return ViewerError("access_revoked", "Access was revoked by cinema staff.", 403)
    if reason == "network_revoked":
        return ViewerError("network_not_allowed", "This device is not on the approved cinema network.", 403)
    if reason == "server_stopped":
        return ViewerError("server_unavailable", "The cinema streaming server is stopped.", 503)
    if reason == "movie_unavailable":
        return ViewerError("stream_unavailable", "The movie stream is not available.", 409)
    if reason in ("operator_terminated", "token_reuse", "replaced", "access_revoked", "movie_changed"):
        return ViewerError("session_terminated", "This viewing session was ended.", 403)
    return ViewerError("session_ended", "This viewing session has ended.", 403)


def _load_context(qr: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
    with get_db() as conn:
        hall = conn.execute("SELECT * FROM halls WHERE id = ?", (qr["hall_id"],)).fetchone()
        movie = conn.execute("SELECT * FROM movies WHERE id = ?", (qr["movie_id"],)).fetchone()
        cinema = conn.execute("SELECT * FROM cinemas WHERE id = ?", (hall["cinema_id"],)).fetchone() if hall else None
    return (dict(hall) if hall else None, dict(movie) if movie else None, dict(cinema) if cinema else None)


def _qr_still_valid(qr: dict[str, Any], now: datetime) -> tuple[bool, str]:
    if not qr.get("enabled") or qr.get("revoked_at"):
        return False, "access_revoked"
    if int(now.timestamp()) >= int(qr["exp"]):
        return False, "expired"
    return True, "ok"


def _context_error(qr: dict[str, Any], hall: dict[str, Any] | None, movie: dict[str, Any] | None) -> ViewerError | None:
    if not hall or int(hall.get("active_movie_id") or 0) != int(qr["movie_id"]):
        return ViewerError("access_revoked", "The authorized movie changed. Ask cinema staff for a new QR code.", 403)
    if not movie or not hls_ready(movie):
        return ViewerError("stream_unavailable", "The movie stream is not ready. Ask cinema staff for help.", 409)
    return None


def _watermark_text(label: str, session_id: str) -> str:
    return f"{label} · {session_id[:6].upper()}"


# ---------------------------------------------------------------------------
# Live playback: the server owns the playback clock and the viewer cannot seek.

_LIVE_SEGMENT_RE = re.compile(r"^seg_(\d{5})\.ts$")


def _ensure_qr_live_start(qr_session_id: int) -> None:
    """Start the live clock of a QR code once, when its first live viewer joins."""
    with transaction() as conn:
        conn.execute(
            "UPDATE qr_sessions SET live_started_at = ? WHERE id = ? AND live_started_at IS NULL",
            (now_iso(), qr_session_id),
        )


def _live_playback(qr_session_id: int, movie: dict[str, Any]) -> tuple[float, float, str]:
    """Return the server-side live position in seconds, the duration and the state."""
    with get_db() as conn:
        row = conn.execute("SELECT live_started_at FROM qr_sessions WHERE id = ?", (qr_session_id,)).fetchone()
    duration = max(0.0, float(movie.get("duration_sec") or 0.0))
    started = parse_iso(row["live_started_at"]) if row and row["live_started_at"] else None
    elapsed = max(0.0, (now_utc() - started).total_seconds()) if started else 0.0
    if duration > 0 and elapsed >= duration:
        return duration, duration, "ended"
    return round(elapsed, 2), duration, "playing"


def _parse_media_playlist(raw: str) -> tuple[float, list[tuple[float, str]]]:
    """Read target duration and segment entries from a VOD media playlist."""
    target = 6.0
    entries: list[tuple[float, str]] = []
    pending: float | None = None
    for line in raw.splitlines():
        text = line.strip()
        if not text:
            continue
        if text.startswith("#EXT-X-TARGETDURATION:"):
            try:
                target = max(1.0, float(text.split(":", 1)[1].strip()))
            except ValueError:
                pass
        elif text.startswith("#EXTINF:"):
            try:
                pending = max(0.0, float(text.split(":", 1)[1].split(",", 1)[0].strip()))
            except ValueError:
                pending = 0.0
        elif not text.startswith("#"):
            entries.append((pending if pending is not None else target, text))
            pending = None
    return target, entries


def _live_current_index(entries: list[tuple[float, str]], position: float) -> int:
    cumulative = 0.0
    for index, (seg_duration, _uri) in enumerate(entries):
        cumulative += seg_duration
        if position < cumulative:
            return index
    return max(0, len(entries) - 1)


def _live_playlist(content: bytes | Path, movie: dict[str, Any], qr_session_id: int) -> bytes:
    """Build a sliding live HLS media playlist around the server live position."""
    try:
        raw = Path(content).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return bytes(content) if isinstance(content, (bytes, bytearray)) else b""
    target, entries = _parse_media_playlist(raw)
    if not entries:
        return raw.encode("utf-8")
    position, _duration, state = _live_playback(qr_session_id, movie)
    current = _live_current_index(entries, position)
    start = max(0, current - 2)
    end = len(entries) - 1 if state == "ended" else min(len(entries) - 1, current + 1)
    lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        f"#EXT-X-TARGETDURATION:{int(round(target))}",
        f"#EXT-X-MEDIA-SEQUENCE:{start}",
    ]
    for seg_duration, uri in entries[start : end + 1]:
        lines.append(f"#EXTINF:{seg_duration:.3f},")
        lines.append(uri)
    if end >= len(entries) - 1:
        lines.append("#EXT-X-ENDLIST")
    return ("\n".join(lines) + "\n").encode("utf-8")


def _live_segment_allowed(movie: dict[str, Any], qr_session_id: int, segment_index: int) -> bool:
    """Allow only segments near the live edge, so older positions cannot be fetched."""
    try:
        stream_path = hls_file_path(movie, "stream.m3u8")
        _target, entries = _parse_media_playlist(stream_path.read_text(encoding="utf-8", errors="replace"))
    except (MovieError, OSError):
        return False
    if not entries:
        return False
    position, _duration, _state = _live_playback(qr_session_id, movie)
    current = _live_current_index(entries, position)
    return max(0, current - 4) <= segment_index <= min(len(entries) - 1, current + 2)


def _viewer_payload(
    session: dict[str, Any],
    qr: dict[str, Any],
    movie: dict[str, Any],
    hall: dict[str, Any],
    cinema: dict[str, Any] | None,
    raw_session_token: str,
    resumed: bool,
) -> dict[str, Any]:
    watermark_enabled = bool(session.get("watermark_enabled"))
    label = str(get_setting("security_watermark_label") or "CinemaCast")
    playback_mode = session.get("playback_mode") or "vod"
    if playback_mode == "live":
        live_position, live_duration, live_state = _live_playback(int(qr["id"]), movie)
        playback = {"position": live_position, "duration": live_duration, "state": live_state}
    else:
        playback = {
            "position": float(session.get("playback_position") or 0),
            "duration": float(session.get("playback_duration") or 0),
            "state": session.get("playback_state") or "paused",
        }
    return {
        "session_id": session["id"],
        "session_token": raw_session_token,
        "playlist_url": f"/stream/{raw_session_token}/master.m3u8",
        "movie_title": movie["title"],
        "hall_name": hall["name"],
        "cinema_name": cinema["name"] if cinema else "",
        "quality": session.get("playback_quality") or movie.get("hls_quality") or "",
        "watermark_enabled": watermark_enabled,
        "watermark_text": _watermark_text(label, session["id"]) if watermark_enabled else "",
        "session_expires_at": session["expires_at"],
        "qr_expires_at": to_iso(datetime.fromtimestamp(int(qr["exp"]), tz=timezone.utc)),
        "heartbeat_interval_seconds": 5,
        "server_time": now_iso(),
        "resumed": resumed,
        "playback_mode": playback_mode,
        "playback": playback,
    }


def _fetch_session_for_token(raw_token: str) -> dict[str, Any] | None:
    if not raw_token or len(raw_token) > 256:
        return None
    with get_db() as conn:
        row = conn.execute("SELECT * FROM streaming_sessions WHERE token_hash = ?", (hash_token(raw_token),)).fetchone()
    return _row_to_session(row) if row else None


# ---------------------------------------------------------------------------
# Viewer authorization and heartbeats


def authorize_viewer(
    qr_token: str,
    device_hash: str,
    client_ip: str,
    user_agent: str = "",
    resume_token: str | None = None,
) -> dict[str, Any]:
    if not is_server_running():
        raise ViewerError("server_unavailable", "The cinema streaming server is not running right now.", 503)
    limited, retry_after = viewer_rate_status(client_ip)
    if limited:
        raise ViewerError("rate_limited", "Too many failed attempts. Wait a moment and try again.", 429, {"retry_after": retry_after})
    now = now_utc()
    now_i = int(now.timestamp())
    try:
        payload = verify_qr_token(qr_token, now_i)
    except TokenError as exc:
        record_viewer_auth_failure(client_ip, exc.code)
        analytics.record_failure()
        raise ViewerError("access_expired" if exc.code == "expired" else "access_invalid", exc.message, 410 if exc.code == "expired" else 401) from exc

    with get_db() as conn:
        qr_row = conn.execute("SELECT * FROM qr_sessions WHERE jti = ?", (payload["jti"],)).fetchone()
    qr = dict(qr_row) if qr_row else None
    if not qr or qr["token_hash"] != hash_token(qr_token) or int(qr["hall_id"]) != int(payload["hid"]) or int(qr["movie_id"]) != int(payload["mid"]):
        record_viewer_auth_failure(client_ip, "unknown_access_link")
        analytics.record_failure()
        raise ViewerError("access_invalid", "This access link is not valid. Scan the QR code again.", 401)

    valid, reason = _qr_still_valid(qr, now)
    if not valid:
        record_viewer_auth_failure(client_ip, reason)
        analytics.record_failure()
        if reason == "expired":
            raise ViewerError("access_expired", "This access link has expired. Ask cinema staff for a new QR code.", 410)
        raise ViewerError("access_revoked", "This access link is no longer active. Scan the newest QR code.", 403)

    allowed, _ = check_allowed_network(client_ip)
    if not allowed:
        record_viewer_auth_failure(client_ip, "network_not_allowed")
        analytics.record_failure()
        raise ViewerError("network_not_allowed", "Connect your phone to the cinema Wi-Fi to watch.", 403)

    hall, movie, cinema = _load_context(qr)
    context_error = _context_error(qr, hall, movie)
    if context_error:
        analytics.record_failure()
        log_event("WARNING", "streaming", "Viewer could not start because the stream context is not ready", {"hall_id": qr["hall_id"], "movie_id": qr["movie_id"], "code": context_error.code})
        raise context_error
    assert hall is not None and movie is not None

    # Resume an active session first. This works even when new viewers are blocked.
    if resume_token:
        existing = _fetch_session_for_token(resume_token)
        if existing and int(existing["qr_session_id"]) == int(qr["id"]):
            if existing["status"] in ("active", "paused"):
                if existing["device_hash"] != device_hash or existing["client_ip"] != client_ip:
                    log_event("WARNING", "security", "Session token reuse was blocked", {"session_id": existing["id"], "ip": client_ip, "reason": "device_or_ip_mismatch"})
                    raise ViewerError("session_mismatch", "This viewing session belongs to another device.", 403)
                expires = parse_iso(existing["expires_at"])
                if expires and now >= expires:
                    end_session(existing["id"], "expired")
                    raise ViewerError("access_expired", "This viewing session has expired.", 410)
                with transaction() as conn:
                    conn.execute("UPDATE streaming_sessions SET last_seen_at = ? WHERE id = ?", (now_iso(), existing["id"]))
                existing["last_seen_at"] = now_iso()
                viewer_auth_success(client_ip)
                return _viewer_payload(existing, qr, movie, hall, cinema, resume_token, True)
            if existing["status"] == "ended":
                err = _session_ended_error(existing.get("end_reason"))
                # A viewer can start a new session on the same QR after closing or idling, unless staff ended it.
                if existing.get("end_reason") not in ("expired", "operator_terminated", "access_revoked", "network_revoked", "server_stopped", "movie_unavailable", "token_reuse"):
                    existing = None
                if existing is not None:
                    raise err

    if bool(get_setting("viewers_blocked")):
        log_event("INFO", "viewers", "New viewer was blocked by the operator", {"ip": client_ip, "hall_id": hall["id"]})
        analytics.record_failure()
        raise ViewerError("viewers_blocked", "New viewers are temporarily blocked by cinema staff. Try again shortly.", 403)

    # Show-level billing gate: the show must be paid before any new viewer joins.
    viewer_key = billing.viewer_key_for(device_hash, client_ip)
    try:
        billing.check_viewer_admission(int(qr["id"]), viewer_key)
    except billing.BillingError as exc:
        analytics.record_failure()
        log_event("INFO", "billing", "New viewer was blocked because the show is not paid", {"qr_session_id": int(qr["id"]), "code": exc.code})
        raise ViewerError(exc.code, exc.message, exc.status_code, exc.extra) from exc

    global_limit = int(get_setting("streaming_max_viewers") or 20)
    qr_limit = int(qr["max_viewers"] or 1)
    effective_limit = min(global_limit, qr_limit)
    with get_db() as conn:
        qr_active = conn.execute(
            "SELECT COUNT(*) AS c FROM streaming_sessions WHERE qr_session_id = ? AND status IN ('active', 'paused')", (qr["id"],)
        ).fetchone()["c"]
        global_active = conn.execute("SELECT COUNT(*) AS c FROM streaming_sessions WHERE status IN ('active', 'paused')").fetchone()["c"]
        device_rows = conn.execute(
            "SELECT id FROM streaming_sessions WHERE qr_session_id = ? AND device_hash = ? AND status IN ('active', 'paused') ORDER BY started_at ASC",
            (qr["id"], device_hash),
        ).fetchall()
    if qr_active >= effective_limit or global_active >= global_limit:
        analytics.record_failure()
        log_event("WARNING", "viewers", "Viewer limit reached; authorization denied", {"hall_id": hall["id"], "qr_active": qr_active, "global_active": global_active, "limit": effective_limit, "ip": client_ip})
        raise ViewerError("viewer_limit", f"The viewer limit ({effective_limit}) is reached. Try again when another viewer leaves.", 429, {"limit": effective_limit})

    max_per_device = int(get_setting("security_max_sessions_per_device") or 1)
    if len(device_rows) >= max_per_device:
        if max_per_device == 1:
            for row in device_rows:
                end_session(row["id"], "replaced")
        else:
            analytics.record_failure()
            log_event("WARNING", "security", "Per-device session limit reached", {"hall_id": hall["id"], "ip": client_ip, "limit": max_per_device})
            raise ViewerError("device_limit", "This device already has the maximum number of viewing sessions.", 409)

    raw_token = new_session_token()
    session_id = "s_" + uuid.uuid4().hex[:12]
    live_mode = bool(get_setting("streaming_live_mode"))
    if live_mode:
        _ensure_qr_live_start(int(qr["id"]))
    qr_exp = datetime.fromtimestamp(int(qr["exp"]), tz=timezone.utc)
    session_exp = min(qr_exp, now + timedelta(minutes=int(get_setting("streaming_session_duration_minutes") or 120)))
    if session_exp <= now:
        record_viewer_auth_failure(client_ip, "expired")
        analytics.record_failure()
        raise ViewerError("access_expired", "This access link has expired.", 410)
    with transaction() as conn:
        conn.execute(
            """
            INSERT INTO streaming_sessions(
                id, qr_session_id, hall_id, movie_id, token_hash, device_hash, client_ip, user_agent,
                status, playback_state, started_at, expires_at, last_seen_at, playback_quality, watermark_enabled, playback_mode
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'starting', ?, ?, ?, ?, ?, ?)
            """,
            (
                session_id,
                qr["id"],
                hall["id"],
                movie["id"],
                hash_token(raw_token),
                device_hash,
                client_ip,
                (user_agent or "")[:300],
                now_iso(),
                to_iso(session_exp),
                now_iso(),
                movie.get("hls_quality") or "",
                1 if qr["watermark_enabled"] else 0,
                "live" if live_mode else "vod",
            ),
        )
    # Count this viewer once per show. Reconnects and resumed sessions are never charged again.
    try:
        billing.record_viewer_join(int(qr["id"]), viewer_key, session_id)
    except billing.BillingError:
        pass
    analytics.record_session_start(movie.get("hls_quality"))
    if int(now.timestamp()) // 86400:
        analytics.record_peak(count_active_viewers())
    viewer_auth_success(client_ip)
    log_event(
        "INFO",
        "sessions",
        "Viewer session created",
        {"session_id": session_id, "hall_id": hall["id"], "movie_id": movie["id"], "quality": movie.get("hls_quality"), "ip": client_ip},
        session_id=session_id,
    )
    session = _fetch_session_for_token(raw_token)
    assert session is not None
    return _viewer_payload(session, qr, movie, hall, cinema, raw_token, False)


def heartbeat(
    raw_session_token: str,
    client_ip: str,
    position: float = 0.0,
    duration: float = 0.0,
    playback_state: str = "playing",
) -> dict[str, Any]:
    if not is_server_running():
        raise ViewerError("server_unavailable", "The cinema streaming server is stopped.", 503)
    allowed, _ = check_allowed_network(client_ip)
    if not allowed:
        session = _fetch_session_for_token(raw_session_token)
        if session and session["status"] in ("active", "paused"):
            end_session(session["id"], "network_revoked")
        raise ViewerError("network_not_allowed", "This device is not on the approved cinema network.", 403)
    session = _fetch_session_for_token(raw_session_token)
    if not session:
        raise ViewerError("stream_denied", "Stream access denied.", 403)
    err = _validate_live_session(session, client_ip)
    if err:
        raise err
    now = now_utc()
    if (session.get("playback_mode") or "vod") == "live":
        # Live sessions ignore the position and state sent by the viewer.
        with get_db() as conn:
            movie_row = conn.execute("SELECT * FROM movies WHERE id = ?", (session["movie_id"],)).fetchone()
        movie = dict(movie_row) if movie_row else {"duration_sec": 0}
        clean_position, clean_duration, state = _live_playback(int(session["qr_session_id"]), movie)
        status = "active"
    else:
        state = playback_state if playback_state in ("starting", "playing", "paused", "buffering", "ended") else "playing"
        status = "paused" if state == "paused" else "active"
        clean_position = max(0.0, min(float(position or 0.0), 86400.0))
        clean_duration = max(0.0, min(float(duration or 0.0), 86400.0))
    with transaction() as conn:
        conn.execute(
            """
            UPDATE streaming_sessions SET last_seen_at = ?, playback_position = ?, playback_duration = ?,
                playback_state = ?, status = ? WHERE id = ? AND status IN ('active', 'paused')
            """,
            (now_iso(), clean_position, clean_duration, state, status, session["id"]),
        )
    with get_db() as conn:
        qr = conn.execute("SELECT exp FROM qr_sessions WHERE id = ?", (session["qr_session_id"],)).fetchone()
        fresh = conn.execute("SELECT expires_at, playback_position, playback_duration, playback_state FROM streaming_sessions WHERE id = ?", (session["id"],)).fetchone()
    return {
        "ok": True,
        "session_id": session["id"],
        "expires_at": fresh["expires_at"] if fresh else session["expires_at"],
        "qr_expires_at": to_iso(datetime.fromtimestamp(int(qr["exp"]), tz=timezone.utc)) if qr else None,
        "playback": {
            "position": float(fresh["playback_position"]) if fresh else clean_position,
            "duration": float(fresh["playback_duration"]) if fresh else clean_duration,
            "state": fresh["playback_state"] if fresh else state,
        },
        "server_time": now_iso(),
    }


def _validate_live_session(session: dict[str, Any], client_ip: str) -> ViewerError | None:
    now = now_utc()
    if session["status"] == "ended":
        return _session_ended_error(session.get("end_reason"))
    if session["client_ip"] != client_ip:
        log_event("WARNING", "security", "Viewing session token reuse detected", {"session_id": session["id"], "reason": "ip_mismatch", "ip": client_ip})
        end_session(session["id"], "token_reuse")
        analytics.record_failure()
        return ViewerError("session_terminated", "This viewing session was ended for security reasons.", 403)
    expires = parse_iso(session["expires_at"])
    if expires and now >= expires:
        end_session(session["id"], "expired")
        return ViewerError("access_expired", "This viewing session has expired.", 410)
    with get_db() as conn:
        qr_row = conn.execute("SELECT * FROM qr_sessions WHERE id = ?", (session["qr_session_id"],)).fetchone()
    qr = dict(qr_row) if qr_row else None
    if not qr:
        end_session(session["id"], "access_revoked")
        return ViewerError("access_revoked", "Access was revoked by cinema staff.", 403)
    valid, reason = _qr_still_valid(qr, now)
    if not valid:
        end_session(session["id"], reason)
        return _session_ended_error(reason)
    hall, movie, _ = _load_context(qr)
    context_error = _context_error(qr, hall, movie)
    if context_error:
        end_session(session["id"], "movie_unavailable" if context_error.code == "stream_unavailable" else "access_revoked")
        return context_error
    return None


# ---------------------------------------------------------------------------
# HLS delivery validation


def validate_stream_request(raw_session_token: str, filename: str, client_ip: str) -> tuple[Any, str, int]:
    """Validate a gated HLS request. Returns file path or playlist bytes, media type and size."""
    if not is_server_running():
        raise ViewerError("server_unavailable", "The cinema streaming server is stopped.", 503)
    allowed, _ = check_allowed_network(client_ip)
    if not allowed:
        log_event("WARNING", "security", "HLS request rejected from unapproved network", {"ip": client_ip})
        analytics.record_failure()
        raise ViewerError("network_not_allowed", "This device is not on the approved cinema network.", 403)
    session = _fetch_session_for_token(raw_session_token)
    if not session:
        raise ViewerError("stream_denied", "Stream access denied.", 403)
    err = _validate_live_session(session, client_ip)
    if err:
        raise err
    with get_db() as conn:
        movie_row = conn.execute("SELECT * FROM movies WHERE id = ?", (session["movie_id"],)).fetchone()
    movie = dict(movie_row) if movie_row else None
    if not movie or not hls_ready(movie):
        end_session(session["id"], "movie_unavailable")
        raise ViewerError("stream_unavailable", "The movie stream is not available.", 409)
    try:
        path = hls_file_path(movie, filename)
    except MovieError as exc:
        raise ViewerError(exc.code, exc.message, exc.status_code) from exc
    content: bytes | Path = path
    live_mode = (session.get("playback_mode") or "vod") == "live"
    if live_mode:
        qr_session_id = int(session["qr_session_id"])
        if filename == "stream.m3u8":
            # Serve a sliding live window instead of the full VOD playlist.
            content = _live_playlist(path, movie, qr_session_id)
            size = len(content)
        else:
            match = _LIVE_SEGMENT_RE.match(filename)
            if match and not _live_segment_allowed(movie, qr_session_id, int(match.group(1))):
                raise ViewerError("stream_denied", "Live playback only plays the current live position.", 403)
            size = path.stat().st_size
    else:
        size = path.stat().st_size
    with transaction() as conn:
        conn.execute(
            "UPDATE streaming_sessions SET last_seen_at = ?, bytes_sent = bytes_sent + ? WHERE id = ? AND status IN ('active', 'paused')",
            (now_iso(), size, session["id"]),
        )
    media_type = "application/vnd.apple.mpegurl" if filename.endswith(".m3u8") else "video/mp2t"
    return content, media_type, size


# ---------------------------------------------------------------------------
# Session termination and sweeping


def end_session(session_id: str, reason: str, log_it: bool = True) -> bool:
    ended = now_iso()
    with transaction() as conn:
        row = conn.execute("SELECT * FROM streaming_sessions WHERE id = ?", (session_id,)).fetchone()
        if not row or row["status"] not in ("active", "paused"):
            return False
        conn.execute(
            "UPDATE streaming_sessions SET status = 'ended', ended_at = ?, end_reason = ?, last_bandwidth_kbps = 0 WHERE id = ? AND status IN ('active', 'paused')",
            (ended, reason, session_id),
        )
    session = dict(row)
    analytics.record_session_end(session["started_at"], ended, int(session.get("bytes_sent") or 0), session.get("playback_quality"), reason)
    if log_it:
        level = "WARNING" if reason in ("expired", "network_revoked", "token_reuse", "movie_unavailable") else "INFO"
        log_event(
            level,
            "sessions",
            "Viewer session ended",
            {"session_id": session_id, "reason": reason, "hall_id": session["hall_id"], "movie_id": session["movie_id"], "bytes_sent": int(session.get("bytes_sent") or 0)},
            session_id=session_id,
        )
    return True


def terminate_session(session_id: str, reason: str = "operator_terminated") -> dict[str, Any]:
    changed = end_session(session_id, reason)
    return {"session_id": session_id, "terminated": changed}


def end_all_sessions(reason: str, hall_id: int | None = None, qr_session_id: int | None = None) -> int:
    clauses = ["status IN ('active', 'paused')"]
    params: list[Any] = []
    if hall_id is not None:
        clauses.append("hall_id = ?")
        params.append(hall_id)
    if qr_session_id is not None:
        clauses.append("qr_session_id = ?")
        params.append(qr_session_id)
    with get_db() as conn:
        rows = conn.execute(f"SELECT id FROM streaming_sessions WHERE {' AND '.join(clauses)}", params).fetchall()
    count = 0
    for row in rows:
        if end_session(row["id"], reason):
            count += 1
    return count


def count_active_viewers(hall_id: int | None = None) -> int:
    with get_db() as conn:
        if hall_id is None:
            return int(conn.execute("SELECT COUNT(*) AS c FROM streaming_sessions WHERE status IN ('active', 'paused')").fetchone()["c"])
        return int(
            conn.execute("SELECT COUNT(*) AS c FROM streaming_sessions WHERE status IN ('active', 'paused') AND hall_id = ?", (hall_id,)).fetchone()["c"]
        )


def _elapsed_seconds(start_iso: str | None, end_iso: str | None = None) -> float:
    start = parse_iso(start_iso)
    if not start:
        return 0.0
    end = parse_iso(end_iso) if end_iso else now_utc()
    return round(max(0.0, ((end or now_utc()) - start).total_seconds()), 1)


def list_sessions(hall_id: int | None = None, include_ended: bool = False, limit: int = 100) -> list[dict[str, Any]]:
    query = """
        SELECT s.*, h.name AS hall_name, h.cinema_id AS cinema_id, c.name AS cinema_name, m.title AS movie_title
        FROM streaming_sessions s
        JOIN halls h ON h.id = s.hall_id
        JOIN cinemas c ON c.id = h.cinema_id
        JOIN movies m ON m.id = s.movie_id
    """
    clauses: list[str] = []
    params: list[Any] = []
    if hall_id is not None:
        clauses.append("s.hall_id = ?")
        params.append(hall_id)
    if not include_ended:
        clauses.append("s.status IN ('active', 'paused')")
    if clauses:
        query += " WHERE " + " AND ".join(clauses)
    query += " ORDER BY CASE s.status WHEN 'ended' THEN 1 ELSE 0 END, s.started_at DESC LIMIT ?"
    params.append(max(1, min(int(limit), 300)))
    with get_db() as conn:
        rows = conn.execute(query, params).fetchall()
    items: list[dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        allowed, _ = check_allowed_network(item["client_ip"])
        item["network_ok"] = allowed
        item["network_status"] = "Approved network" if allowed else "Not approved"
        item["duration_seconds"] = _elapsed_seconds(item["started_at"], item["ended_at"])
        last_seen = parse_iso(item.get("last_seen_at"))
        item["last_activity_seconds_ago"] = round(max(0.0, (now_utc() - last_seen).total_seconds()), 1) if last_seen else None
        item["device"] = "Device " + str(item.get("device_hash") or "")[:6].upper()
        for secret_field in ("token_hash", "device_hash", "user_agent"):
            item.pop(secret_field, None)
        items.append(item)
    return items


def sweep_sessions() -> int:
    """Expire, revoke and idle out sessions. Also enforces network revalidation."""
    if not is_server_running():
        return 0
    now = now_utc()
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT s.*, q.enabled AS qr_enabled, q.revoked_at AS qr_revoked_at, q.exp AS qr_exp,
                   h.active_movie_id AS hall_active_movie_id, m.id AS m_id, m.hls_status AS m_hls_status, m.hls_key AS m_hls_key
            FROM streaming_sessions s
            JOIN qr_sessions q ON q.id = s.qr_session_id
            JOIN halls h ON h.id = s.hall_id
            LEFT JOIN movies m ON m.id = s.movie_id
            WHERE s.status IN ('active', 'paused')
            """
        ).fetchall()
    ended = 0
    idle_limit = int(get_setting("streaming_idle_timeout_seconds") or 25)
    auto_idle = bool(get_setting("streaming_auto_expire_idle"))
    for raw in rows:
        session = dict(raw)
        reason: str | None = None
        now_i = int(now.timestamp())
        if now_i >= int(session["qr_exp"]):
            reason = "expired"
        elif not session["qr_enabled"] or session["qr_revoked_at"]:
            reason = "access_revoked"
        elif int(session["hall_active_movie_id"] or 0) != int(session["movie_id"]) or session["m_hls_status"] != "ready" or not session["m_hls_key"]:
            reason = "movie_unavailable" if session["hall_active_movie_id"] == session["movie_id"] else "access_revoked"
        else:
            expires = parse_iso(session["expires_at"])
            if expires and now >= expires:
                reason = "expired"
            else:
                allowed, _ = check_allowed_network(session["client_ip"])
                last_seen = parse_iso(session["last_seen_at"])
                if not allowed:
                    reason = "network_revoked"
                elif auto_idle and last_seen and (now - last_seen).total_seconds() > idle_limit:
                    reason = "inactive"
        if reason:
            if end_session(session["id"], reason):
                ended += 1
    return ended


# ---------------------------------------------------------------------------
# Metrics sampling and history


def record_sample() -> dict[str, Any]:
    global _LAST_SAMPLE_TS
    now = now_utc()
    mono = time.monotonic()
    with get_db() as conn:
        rows = conn.execute(
            "SELECT id, bytes_sent, status, playback_quality FROM streaming_sessions WHERE status IN ('active', 'paused')"
        ).fetchall()
    total_bytes = 0
    total_kbps = 0.0
    active_ids: set[str] = set()
    updates: list[tuple[float, str]] = []
    with _HISTORY_LOCK:
        for row in rows:
            session_id = row["id"]
            active_ids.add(session_id)
            current = int(row["bytes_sent"] or 0)
            total_bytes += current
            previous = _PREV_BYTES.get(session_id)
            if previous and mono > previous[1]:
                delta = max(0, current - previous[0])
                kbps = (delta * 8.0 / (mono - previous[1])) / 1000.0
                total_kbps += kbps
                updates.append((round(kbps, 1), session_id))
            _PREV_BYTES[session_id] = (current, mono)
        for stale in list(_PREV_BYTES.keys()):
            if stale not in active_ids:
                _PREV_BYTES.pop(stale, None)
    if updates:
        with transaction() as conn:
            for kbps, session_id in updates:
                conn.execute("UPDATE streaming_sessions SET last_bandwidth_kbps = ? WHERE id = ?", (kbps, session_id))
    viewers = len(active_ids)
    analytics.record_peak(viewers, now)
    sample = {
        "ts": round(now.timestamp(), 3),
        "time": to_iso(now),
        "viewers": viewers,
        "bandwidth_mbps": round(total_kbps / 1000.0, 3),
        "bytes_total": total_bytes,
        "cpu_percent": psutil.cpu_percent(interval=None),
        "ram_percent": psutil.virtual_memory().percent,
    }
    with _HISTORY_LOCK:
        _HISTORY.append(sample)
        _LAST_SAMPLE_TS = mono
    return sample


def get_metrics_history(minutes: int = 60) -> list[dict[str, Any]]:
    cutoff = now_utc().timestamp() - max(1, int(minutes)) * 60
    with _HISTORY_LOCK:
        return [dict(item) for item in _HISTORY if item["ts"] >= cutoff]


def get_live_metrics() -> dict[str, Any]:
    with _HISTORY_LOCK:
        last = dict(_HISTORY[-1]) if _HISTORY else None
    if last is None:
        try:
            last = record_sample()
        except Exception:
            last = {"viewers": 0, "bandwidth_mbps": 0.0, "bytes_total": 0, "cpu_percent": 0.0, "ram_percent": 0.0, "time": now_iso()}
    viewers = count_active_viewers()
    return {
        "viewers": viewers,
        "bandwidth_mbps": float(last.get("bandwidth_mbps") or 0.0),
        "bytes_served_active_sessions": int(last.get("bytes_total") or 0),
        "cpu_percent": float(last.get("cpu_percent") or 0.0),
        "ram_percent": float(last.get("ram_percent") or 0.0),
        "sampled_at": last.get("time"),
    }


def session_durations(limit: int = 12) -> list[dict[str, Any]]:
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT s.id, s.started_at, s.ended_at, s.playback_quality, m.title AS movie_title, h.name AS hall_name
            FROM streaming_sessions s JOIN movies m ON m.id = s.movie_id JOIN halls h ON h.id = s.hall_id
            WHERE s.status = 'ended' AND s.ended_at IS NOT NULL ORDER BY s.ended_at DESC LIMIT ?
            """,
            (max(1, min(int(limit), 50)),),
        ).fetchall()
    result = []
    for row in reversed(rows):
        item = dict(row)
        item["duration_seconds"] = _elapsed_seconds(item["started_at"], item["ended_at"])
        result.append(item)
    return result


def get_qr_usage_summary(qr_session_id: int) -> dict[str, Any]:
    with get_db() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS total, SUM(CASE WHEN status IN ('active', 'paused') THEN 1 ELSE 0 END) AS active FROM streaming_sessions WHERE qr_session_id = ?",
            (qr_session_id,),
        ).fetchone()
    return {"total_joins": int(row["total"] or 0), "active_viewers": int(row["active"] or 0)}
