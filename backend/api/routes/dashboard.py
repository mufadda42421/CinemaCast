"""Dashboard snapshot built entirely from live backend data."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends

from backend.api.deps import api_error, require_admin
from backend.core.config import now_iso
from backend.core.database import get_db
from backend.services import analytics, network_manager, streaming, system_service
from backend.services.logs import query_logs
from backend.services.settings import get_setting

router = APIRouter(prefix="/api/dashboard", tags=["dashboard"], dependencies=[Depends(require_admin)])


def _hall(hall_id: int | None) -> dict[str, Any] | None:
    if hall_id is None:
        return None
    with get_db() as conn:
        row = conn.execute(
            "SELECT h.*, c.name AS cinema_name FROM halls h JOIN cinemas c ON c.id = h.cinema_id WHERE h.id = ?", (hall_id,)
        ).fetchone()
    return dict(row) if row else None


@router.get("")
def dashboard(hall_id: int | None = None) -> dict[str, Any]:
    hall = _hall(hall_id)
    if hall_id is not None and hall is None:
        raise api_error(404, "hall_not_found", "Hall not found.")
    server = streaming.get_server_state()
    network = network_manager.get_network_status()
    live = streaming.get_live_metrics()
    storage = system_service.get_storage_info()
    system = system_service.get_system_info()

    movie = None
    if hall and hall.get("active_movie_id"):
        with get_db() as conn:
            row = conn.execute("SELECT * FROM movies WHERE id = ?", (hall["active_movie_id"],)).fetchone()
        if row:
            movie = dict(row)
            movie["thumbnail_url"] = f"/api/movies/{movie['id']}/thumbnail" if movie.get("thumbnail_key") else None
            movie["stream_ready"] = bool(movie.get("hls_status") == "ready")
            for field in ("path",):
                movie.pop(field, None)

    active_sessions = streaming.list_sessions(hall_id=hall_id, include_ended=False)
    global_limit = int(get_setting("streaming_max_viewers") or 20)
    hall_limit = min(int(hall["max_viewers"]), global_limit) if hall else global_limit
    history = streaming.get_metrics_history(60)
    today = analytics.get_summary()
    daily = analytics.get_summary((__import__("datetime").date.today() - __import__("datetime").timedelta(days=13)).isoformat(), today["range"]["to"])
    network_health = "healthy" if server["running"] and server["lan_available"] else ("degraded" if server["running"] else "stopped")

    return {
        "generated_at": now_iso(),
        "hall": {
            "id": hall["id"],
            "name": hall["name"],
            "cinema_name": hall["cinema_name"],
            "max_viewers": hall["max_viewers"],
            "effective_max_viewers": hall_limit,
        }
        if hall
        else None,
        "server": server,
        "current_movie": movie,
        "current_quality": (movie.get("hls_quality") if movie else None),
        "viewers": {
            "connected": server["active_viewers"],
            "hall_connected": len(active_sessions),
            "max_allowed": hall_limit,
            "global_max": global_limit,
        },
        "bandwidth": {
            "current_mbps": live["bandwidth_mbps"],
            "active_session_bytes": live["bytes_served_active_sessions"],
            "network_sent_mbps": round(network["throughput"]["sent_bps"] * 8 / 1_000_000, 3),
            "network_received_mbps": round(network["throughput"]["recv_bps"] * 8 / 1_000_000, 3),
        },
        "uptime_seconds": server["uptime_seconds"],
        "network": {
            "health": network_health,
            "link_up": network["link_up"],
            "has_lan_address": network["has_lan_address"],
            "preferred": network["preferred"],
            "selected_interface": network["selected_interface"],
            "allowed_networks": network["allowed_networks"],
            "allowed_networks_mode": network["allowed_networks_mode"],
            "default_route_address": network["default_route_address"],
        },
        "active_sessions": active_sessions,
        "storage": storage,
        "system": {
            "cpu_percent": live["cpu_percent"],
            "ram_percent": live["ram_percent"],
            "ram_used_percent": live["ram_percent"],
            "ram_total_bytes": int(__import__("psutil").virtual_memory().total),
            "backend_uptime_seconds": system["backend_uptime_seconds"],
            "ffmpeg_available": system["ffmpeg"]["available"],
            "ffmpeg_version": system["ffmpeg"]["version"],
            "sampled_at": live["sampled_at"],
        },
        "charts": {
            "viewers_over_time": [{"time": item["time"], "ts": item["ts"], "viewers": item["viewers"]} for item in history],
            "bandwidth_over_time": [{"time": item["time"], "ts": item["ts"], "mbps": item["bandwidth_mbps"]} for item in history],
            "session_durations": streaming.session_durations(12),
            "daily_usage": [
                {"day": row["day"], "sessions": row["sessions_started"], "viewing_minutes": row["viewing_minutes"], "bandwidth_bytes": row["bandwidth_bytes"]}
                for row in daily["daily"]
            ],
        },
        "activity": query_logs(limit=12)["items"],
    }
