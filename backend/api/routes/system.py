"""Health, diagnostics payload, about and backup endpoints."""
from __future__ import annotations

from fastapi import APIRouter, BackgroundTasks, Depends, Query
from fastapi.responses import StreamingResponse

from backend.api.deps import require_admin
from backend.core.config import APP_NAME, APP_VERSION, now_iso
from backend.services import streaming, system_service
from backend.services.logs import log_event

public_router = APIRouter(tags=["system"])
admin_router = APIRouter(prefix="/api", tags=["system"], dependencies=[Depends(require_admin)])


@public_router.get("/api/health")
def health() -> dict:
    return {
        "status": "ok",
        "app": APP_NAME,
        "version": APP_VERSION,
        "server_running": streaming.is_server_running(),
        "time": now_iso(),
    }


@public_router.get("/api/calibration/payload")
def calibration_payload(bytes: int = Query(default=8 * 1024 * 1024, ge=262144, le=16 * 1024 * 1024)) -> StreamingResponse:
    """Read-only diagnostic payload for the local bandwidth test."""
    chunk = b"\x00" * 65536

    def generate():
        remaining = bytes
        while remaining > 0:
            piece = chunk if remaining >= len(chunk) else chunk[:remaining]
            remaining -= len(piece)
            yield piece

    return StreamingResponse(
        generate(),
        media_type="application/octet-stream",
        headers={"Content-Length": str(bytes), "Cache-Control": "no-store"},
    )


@admin_router.get("/about")
def about() -> dict:
    return {
        "system": system_service.get_system_info(),
        "checks": system_service.environment_checks(),
        "legal": {
            "content_policy": "Stream only movie files that you are authorized to show and to transmit to personal devices on your premises.",
            "drm": "CinemaCast does not decrypt, bypass or remove DRM or cinema content protection. Protected or encrypted content is not supported.",
            "piracy": "A QR code, short-lived tokens and local network restrictions reduce unauthorized access. They cannot prevent a viewer from recording the screen with another device.",
            "privacy": "Session records contain only operational data needed for access control, troubleshooting and aggregate statistics.",
        },
        "limitations": [
            "LAN streaming uses HTTP. Use HTTPS only with a certificate that viewer phones trust.",
            "Wi-Fi signal strength is read from the Windows Wi-Fi adapter when available. Hall coverage still needs an on-site survey.",
            "CinemaCast does not change router, VLAN, DHCP or access point settings.",
            "Windows installer builds are not code-signed unless you add your own signing certificate.",
        ],
    }


@admin_router.get("/backups")
def backups() -> dict:
    return {"items": system_service.get_backups(), "backup_dir": str(system_service.get_backup_dir())}


@admin_router.post("/backups")
def create_backup() -> dict:
    return system_service.create_backup_now()


@admin_router.post("/system/shutdown")
def shutdown(background: BackgroundTasks) -> dict:
    background.add_task(_shutdown)
    return {"ok": True, "message": "CinemaCast backend is shutting down."}


def _shutdown() -> None:
    from backend.main import app

    log_event("INFO", "server", "Backend shutdown requested by the desktop shell")
    system_service.graceful_cleanup()
    server = getattr(app.state, "uvicorn_server", None)
    if server is not None:
        server.should_exit = True
