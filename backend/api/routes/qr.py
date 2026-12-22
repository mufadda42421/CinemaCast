"""QR access-session endpoints, PNG download and printable poster export."""
from __future__ import annotations

import re

from fastapi import APIRouter, Depends, Query, Response

from backend.api.deps import api_error, require_admin
from backend.api.schemas import QrGenerateIn, QrHallIn, QrToggleIn
from backend.core.database import get_db
from backend.services import qr_generator, streaming
from backend.services.qr_generator import QrError
from backend.services.settings import get_setting

router = APIRouter(prefix="/api/qr", tags=["qr"], dependencies=[Depends(require_admin)])


def _handle(exc: QrError):
    raise api_error(exc.status_code, exc.code, exc.message) from exc


def _hall(hall_id: int) -> dict:
    with get_db() as conn:
        row = conn.execute(
            "SELECT h.*, c.name AS cinema_name FROM halls h JOIN cinemas c ON c.id = h.cinema_id WHERE h.id = ?", (hall_id,)
        ).fetchone()
    if not row:
        raise api_error(404, "hall_not_found", "Hall not found.")
    return dict(row)


@router.get("")
def current_qr(hall_id: int = Query(gt=0)) -> dict:
    hall = _hall(hall_id)
    global_limit = int(get_setting("streaming_max_viewers") or 20)
    defaults = {
        "expires_minutes": int(get_setting("security_qr_token_minutes") or 120),
        "max_viewers": min(int(hall["max_viewers"]), global_limit),
        "hall_max_viewers": int(hall["max_viewers"]),
        "global_limit": global_limit,
        "watermark_enabled": bool(get_setting("security_watermark_enabled")),
        "watermark_label": str(get_setting("security_watermark_label") or "CinemaCast"),
    }
    current = qr_generator.get_current_qr(hall_id)
    server = streaming.get_server_state()
    return {
        "qr": current,
        "defaults": defaults,
        "hall": {"id": hall["id"], "name": hall["name"], "cinema_name": hall["cinema_name"], "active_movie_id": hall["active_movie_id"]},
        "server": {"running": server["running"], "lan_available": server["lan_available"], "base_url": server["base_url"], "address": server["address"], "port": server["port"]},
    }


@router.post("/generate")
def generate_qr(payload: QrGenerateIn) -> dict:
    try:
        qr = qr_generator.create_qr(
            hall_id=payload.hall_id,
            expires_minutes=payload.expires_minutes,
            max_viewers=payload.max_viewers,
            watermark_enabled=payload.watermark_enabled,
        )
    except QrError as exc:
        _handle(exc)
    return {"qr": qr}


@router.post("/{qr_id}/enable")
def toggle_qr(qr_id: int, payload: QrToggleIn) -> dict:
    try:
        return {"qr": qr_generator.set_qr_enabled(qr_id, payload.enabled)}
    except QrError as exc:
        _handle(exc)


@router.post("/{qr_id}/revoke")
def revoke_qr(qr_id: int) -> dict:
    try:
        return {"qr": qr_generator.revoke_qr(qr_id)}
    except QrError as exc:
        _handle(exc)


@router.post("/revoke-hall")
def revoke_hall(payload: QrHallIn) -> dict:
    _hall(payload.hall_id)
    count = qr_generator.revoke_hall_access(payload.hall_id)
    return {"revoked": count}


@router.get("/{qr_id}/png")
def qr_png(qr_id: int, box_size: int = Query(default=10, ge=2, le=40), border: int = Query(default=4, ge=1, le=12)) -> Response:
    try:
        data = qr_generator.render_png(qr_id, box_size, border)
    except QrError as exc:
        _handle(exc)
    return Response(
        content=data,
        media_type="image/png",
        headers={"Content-Disposition": f'inline; filename="cinemacast-qr-{qr_id}.png"', "Cache-Control": "no-store"},
    )


@router.get("/{qr_id}/pdf")
def qr_poster_pdf(qr_id: int) -> Response:
    try:
        data = qr_generator.build_poster_pdf(qr_id)
        qr = qr_generator.get_qr(qr_id)
    except QrError as exc:
        _handle(exc)
    hall_slug = re.sub(r"[^A-Za-z0-9_-]+", "-", qr["hall_name"]).strip("-") or "hall"
    filename = f"cinemacast-poster-{hall_slug}-{qr_id}.pdf"
    return Response(
        content=data,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"},
    )
