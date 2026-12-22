"""Streaming server controls and health checks."""
from __future__ import annotations

import os
import tempfile

from fastapi import APIRouter, Depends

from backend.api.deps import require_admin
from backend.core.config import now_iso
from backend.core.database import get_db
from backend.services import network_manager, streaming, system_service
from backend.services.settings import get_hls_dir

router = APIRouter(prefix="/api/server", tags=["streaming"], dependencies=[Depends(require_admin)])


def _state_with_extra() -> dict:
    state = streaming.get_server_state()
    state["active_sessions"] = streaming.list_sessions(include_ended=False)
    return state


@router.get("/state")
def server_state() -> dict:
    return _state_with_extra()


@router.post("/start")
def start() -> dict:
    streaming.start_server()
    return _state_with_extra()


@router.post("/stop")
def stop() -> dict:
    streaming.stop_server("operator_stop")
    return _state_with_extra()


@router.get("/health")
def server_health() -> dict:
    state = streaming.get_server_state()
    network = network_manager.get_network_status()
    system = system_service.get_system_info()
    sessions = streaming.list_sessions(include_ended=False)
    checks = []

    checks.append(
        {
            "id": "server",
            "label": "Streaming service",
            "status": "ok" if state["running"] else "stopped",
            "detail": f"Running on port {state['port']}" if state["running"] else "Stopped by operator",
        }
    )
    checks.append(
        {
            "id": "lan",
            "label": "LAN interface",
            "status": "ok" if state["lan_available"] else "warning",
            "detail": f"{state['interface']['name']} · {state['address']}" if state["lan_available"] and state["interface"] else "No active LAN interface. Viewers cannot connect until the cinema network is connected.",
        }
    )
    checks.append(
        {
            "id": "allowed_networks",
            "label": "Allowed viewer networks",
            "status": "ok" if network["allowed_networks"] else "warning",
            "detail": ", ".join(network["allowed_networks"]) if network["allowed_networks"] else "No approved network ranges are configured.",
        }
    )
    checks.append(
        {
            "id": "ffmpeg",
            "label": "FFmpeg",
            "status": "ok" if system["ffmpeg"]["available"] and system["ffprobe"]["available"] else "error",
            "detail": system["ffmpeg"]["version"] or system["ffmpeg"]["error"] or "FFmpeg not available",
        }
    )
    hls_ok = False
    hls_detail = ""
    try:
        hls_dir = get_hls_dir()
        fd, probe = tempfile.mkstemp(prefix=".write_test_", dir=str(hls_dir))
        os.close(fd)
        os.unlink(probe)
        hls_ok = True
        hls_detail = str(hls_dir)
    except OSError as exc:
        hls_detail = f"HLS directory is not writable: {exc}"
    checks.append({"id": "hls_storage", "label": "HLS storage", "status": "ok" if hls_ok else "error", "detail": hls_detail})
    db_ok = False
    try:
        with get_db() as conn:
            conn.execute("SELECT 1").fetchone()
        db_ok = True
    except Exception:
        pass
    checks.append({"id": "database", "label": "Database", "status": "ok" if db_ok else "error", "detail": "SQLite responds" if db_ok else "Database check failed"})

    errors = [c for c in checks if c["status"] == "error"]
    warnings = [c for c in checks if c["status"] == "warning"]
    overall = "error" if errors else ("degraded" if warnings and state["running"] else ("healthy" if state["running"] else "stopped"))
    return {
        "overall": overall,
        "server": state,
        "sessions": sessions,
        "checks": checks,
        "network": network,
        "generated_at": now_iso(),
    }
