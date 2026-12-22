"""Viewer management endpoints for live session control."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query

from backend.api.deps import api_error, require_admin
from backend.api.schemas import BlockViewersIn, RevokeAccessIn, TerminateAllIn, ViewerLimitIn
from backend.core.database import get_db, transaction
from backend.services import qr_generator, streaming
from backend.services.logs import log_event
from backend.services.settings import get_setting, save_settings

router = APIRouter(prefix="/api/viewers", tags=["viewers"], dependencies=[Depends(require_admin)])


@router.get("")
def list_viewers(
    hall_id: int | None = Query(default=None, gt=0),
    include_ended: bool = Query(default=True),
) -> dict:
    sessions = streaming.list_sessions(hall_id=hall_id, include_ended=include_ended, limit=200)
    hall = None
    if hall_id is not None:
        with get_db() as conn:
            row = conn.execute("SELECT id, name, max_viewers FROM halls WHERE id = ?", (hall_id,)).fetchone()
        if not row:
            raise api_error(404, "hall_not_found", "Hall not found.")
        hall = dict(row)
    global_limit = int(get_setting("streaming_max_viewers") or 20)
    active = [s for s in sessions if s["status"] in ("active", "paused")]
    return {
        "sessions": sessions,
        "active_count": len(active),
        "paused_count": sum(1 for s in active if s["status"] == "paused"),
        "blocked": bool(get_setting("viewers_blocked")),
        "global_limit": global_limit,
        "global_active_count": streaming.count_active_viewers(),
        "hall": hall,
        "effective_limit": min(int(hall["max_viewers"]), global_limit) if hall else global_limit,
    }


@router.post("/{session_id}/terminate")
def terminate_one(session_id: str) -> dict:
    result = streaming.terminate_session(session_id, "operator_terminated")
    if not result["terminated"]:
        raise api_error(409, "session_not_active", "This session is already ended.")
    return result


@router.post("/terminate-all")
def terminate_all(payload: TerminateAllIn) -> dict:
    ended = streaming.end_all_sessions("operator_terminated", hall_id=payload.hall_id)
    return {"terminated": ended}


@router.post("/block")
def block_viewers(payload: BlockViewersIn) -> dict:
    save_settings({"viewers_blocked": payload.blocked})
    log_event("INFO", "viewers", "New viewers blocked" if payload.blocked else "New viewers allowed", {})
    return {"blocked": payload.blocked}


@router.put("/limit")
def set_limit(payload: ViewerLimitIn) -> dict:
    with transaction() as conn:
        row = conn.execute("SELECT id, name FROM halls WHERE id = ?", (payload.hall_id,)).fetchone()
        if not row:
            raise api_error(404, "hall_not_found", "Hall not found.")
        conn.execute("UPDATE halls SET max_viewers = ? WHERE id = ?", (payload.max_viewers, payload.hall_id))
    log_event("INFO", "viewers", "Hall viewer limit changed", {"hall_id": payload.hall_id, "max_viewers": payload.max_viewers})
    global_limit = int(get_setting("streaming_max_viewers") or 20)
    return {"hall_id": payload.hall_id, "max_viewers": payload.max_viewers, "effective_limit": min(payload.max_viewers, global_limit)}


@router.post("/revoke-access")
def revoke_access(payload: RevokeAccessIn) -> dict:
    if payload.hall_id is not None:
        with get_db() as conn:
            exists = conn.execute("SELECT id FROM halls WHERE id = ?", (payload.hall_id,)).fetchone()
        if not exists:
            raise api_error(404, "hall_not_found", "Hall not found.")
        revoked = qr_generator.revoke_hall_access(payload.hall_id)
    else:
        with get_db() as conn:
            rows = conn.execute("SELECT id FROM qr_sessions WHERE enabled = 1 AND revoked_at IS NULL").fetchall()
        revoked = 0
        for row in rows:
            qr_generator.revoke_qr(int(row["id"]))
            revoked += 1
    return {"revoked": revoked, "sessions_ended": 0}
