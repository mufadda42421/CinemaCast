"""Public mobile viewer API. These endpoints authorize temporary access on the cinema LAN."""
from __future__ import annotations

import secrets

from fastapi import APIRouter, Request, Response

from backend.api.deps import api_error, get_client_ip, viewer_http_error
from backend.api.schemas import AuthorizeIn, HeartbeatIn, LeaveIn
from backend.core.config import now_iso
from backend.core.database import get_db
from backend.services import streaming
from backend.services.security import hash_token
from backend.services.settings import get_setting
from backend.services.streaming import ViewerError

router = APIRouter(prefix="/api/viewer", tags=["viewer"])


def _accept_device_cookie(request: Request, response: Response) -> str | None:
    raw = request.cookies.get("cc_device")
    valid = bool(raw and 16 <= len(raw) <= 256 and all(ch.isalnum() or ch in "-_" for ch in raw))
    new_cookie = None
    if not valid:
        raw = secrets.token_urlsafe(24)
        new_cookie = raw
    if new_cookie:
        response.set_cookie(
            key="cc_device",
            value=new_cookie,
            max_age=60 * 60 * 24 * 30,
            httponly=True,
            samesite="lax",
            secure=False,
            path="/",
        )
    return raw


@router.post("/authorize")
def authorize(payload: AuthorizeIn, request: Request, response: Response) -> dict:
    response.headers["Cache-Control"] = "no-store"
    device_raw = _accept_device_cookie(request, response)
    assert device_raw is not None
    try:
        result = streaming.authorize_viewer(
            qr_token=payload.token,
            device_hash=hash_token(device_raw),
            client_ip=get_client_ip(request),
            user_agent=request.headers.get("user-agent", ""),
            resume_token=payload.resume_session,
        )
        return result
    except ViewerError as exc:
        raise viewer_http_error(exc) from exc


@router.post("/heartbeat")
def heartbeat(payload: HeartbeatIn, request: Request) -> dict:
    try:
        return streaming.heartbeat(
            raw_session_token=payload.session_token,
            client_ip=get_client_ip(request),
            position=payload.position,
            duration=payload.duration,
            playback_state=payload.playback_state,
        )
    except ViewerError as exc:
        raise viewer_http_error(exc) from exc


@router.post("/leave")
def leave(payload: LeaveIn, request: Request) -> dict:
    """End a session when the viewer closes the page. This is best-effort."""
    with get_db() as conn:
        row = conn.execute("SELECT * FROM streaming_sessions WHERE token_hash = ?", (hash_token(payload.session_token),)).fetchone()
    if not row:
        return {"ok": True, "ended": False}
    session = dict(row)
    if session["client_ip"] != get_client_ip(request):
        raise api_error(403, "stream_denied", "Stream access denied.")
    ended = streaming.end_session(session["id"], "user_closed") if session["status"] in ("active", "paused") else False
    return {"ok": True, "ended": ended}


@router.get("/status")
def viewer_status() -> dict:
    """Small, non-sensitive status document used by the mobile loading screen."""
    return {
        "server_running": streaming.is_server_running(),
        "time": now_iso(),
        "default_heartbeat_seconds": 5,
    }
