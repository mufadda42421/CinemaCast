"""Network monitoring, binding, allowed subnets and Smart Cinema Calibration routes."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Query

from backend.api.deps import api_error, require_admin
from backend.api.schemas import BindingIn, CalibrationIn, SubnetsIn
from backend.core.database import get_db, transaction
from backend.services import network_manager, qr_generator, streaming
from backend.services.logs import log_event
from backend.services.security import check_allowed_network
from backend.services.settings import get_setting, save_settings, validate_setting

router = APIRouter(prefix="/api/network", tags=["network"], dependencies=[Depends(require_admin)])


def _status() -> dict[str, Any]:
    status = network_manager.get_network_status()
    status["server_running"] = streaming.is_server_running()
    status["active_streams"] = streaming.count_active_viewers()
    status["active_sessions"] = streaming.list_sessions(include_ended=False)
    return status


def apply_network_binding(new_interface: str) -> dict[str, Any]:
    """Validate and apply the interface used for viewer links. Revokes access on change."""
    interfaces = network_manager.refresh_interfaces()
    clean = (new_interface or "").strip()
    current = str(get_setting("network_interface") or "")
    if clean:
        match = next((i for i in interfaces if i["name"] == clean), None)
        if not match:
            raise api_error(422, "interface_not_found", "The selected network interface does not exist.")
        if match["is_loopback"]:
            raise api_error(422, "loopback_not_allowed", "Loopback cannot be used as the viewer network interface.")
        if not match["is_up"]:
            raise api_error(422, "interface_down", "The selected network interface is not connected.")
    if clean == current:
        return {"changed": False, "sessions_ended": 0, "qr_revoked": 0}
    ended = streaming.end_all_sessions("network_changed")
    with get_db() as conn:
        rows = conn.execute("SELECT id FROM qr_sessions WHERE revoked_at IS NULL").fetchall()
    revoked = 0
    for row in rows:
        try:
            qr_generator.revoke_qr(int(row["id"]))
            revoked += 1
        except qr_generator.QrError:
            continue
    save_settings({"network_interface": clean or ""})
    log_event(
        "INFO",
        "network",
        "Viewer network interface changed",
        {"previous": current or "automatic", "interface": clean or "automatic", "sessions_ended": ended, "qr_revoked": revoked},
    )
    return {"changed": True, "sessions_ended": ended, "qr_revoked": revoked}


@router.get("/status")
def status() -> dict:
    return _status()


@router.post("/refresh")
def refresh() -> dict:
    network_manager.refresh_interfaces()
    return _status()


@router.get("/connectivity")
def connectivity() -> dict:
    return {"connectivity": network_manager.test_connectivity(), "server": network_manager.test_server_reachability()}


@router.put("/binding")
def binding(payload: BindingIn) -> dict:
    result = apply_network_binding(payload.network_interface)
    return {"result": result, "network": _status()}


@router.put("/subnets")
def subnets(payload: SubnetsIn) -> dict:
    previous = str(get_setting("allowed_subnets") or "")
    try:
        cleaned = validate_setting("allowed_subnets", payload.allowed_subnets)
    except ValueError as exc:
        raise api_error(422, "invalid_subnets", str(exc)) from exc
    save_settings({"allowed_subnets": cleaned})
    ended = streaming.sweep_sessions() if streaming.is_server_running() else 0
    log_event(
        "INFO",
        "network",
        "Allowed viewer subnets updated",
        {"mode": "manual" if cleaned else "automatic", "subnets": cleaned.split(",") if cleaned else [], "sessions_ended": ended},
    )
    return {"allowed_subnets": cleaned, "sessions_ended": ended, "network": _status()}


@router.get("/recommendations")
def recommendations(hall_id: int = Query(gt=0)) -> dict:
    try:
        estimate = network_manager.suggest_access_points(hall_id)
    except ValueError as exc:
        raise api_error(404, "hall_not_found", str(exc)) from exc
    return {"recommendations": estimate}


@router.post("/calibration")
def run_calibration(payload: CalibrationIn) -> dict:
    try:
        report = network_manager.run_calibration(payload.hall_id)
    except ValueError as exc:
        raise api_error(404, "hall_not_found", str(exc)) from exc
    return {"report": report}


@router.get("/calibration/latest")
def latest_calibration(hall_id: int | None = Query(default=None, gt=0)) -> dict:
    return {"report": network_manager.get_latest_calibration(hall_id)}
