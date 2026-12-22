"""Security Center overview derived from settings, sessions and real log events."""
from __future__ import annotations

import json
from collections import Counter, defaultdict
from datetime import timedelta
from typing import Any

from fastapi import APIRouter, Depends

from backend.api.deps import require_admin
from backend.core.config import now_iso, now_utc
from backend.core.database import get_db
from backend.services import streaming, system_service
from backend.services.logs import query_logs
from backend.services.settings import get_setting

router = APIRouter(prefix="/api/security", tags=["security"], dependencies=[Depends(require_admin)])


@router.get("/overview")
def overview() -> dict:
    since = (now_utc() - timedelta(hours=24)).isoformat(timespec="seconds")
    with get_db() as conn:
        rows = conn.execute(
            "SELECT timestamp, level, category, message, details FROM system_logs WHERE timestamp >= ? AND category IN ('auth', 'security') ORDER BY id DESC LIMIT 3000",
            (since,),
        ).fetchall()
    failed_admin = 0
    failed_viewer = 0
    network_rejections = 0
    by_ip: dict[str, dict[str, Any]] = {}
    for row in rows:
        try:
            details = json.loads(row["details"] or "{}")
        except (TypeError, ValueError):
            details = {}
        surface = details.get("surface")
        reason = str(details.get("reason") or "")
        if row["category"] == "auth":
            if surface == "admin":
                failed_admin += 1
            else:
                failed_viewer += 1
            ip = str(details.get("ip") or "unknown")
            entry = by_ip.setdefault(ip, {"ip": ip, "failures": 0, "reasons": set()})
            entry["failures"] += 1
            if reason:
                entry["reasons"].add(reason)
        if reason == "network_not_allowed" or "unapproved network" in row["message"].lower():
            network_rejections += 1
        if "token reuse" in row["message"].lower():
            by_ip.setdefault(str(details.get("ip") or "unknown"), {"ip": str(details.get("ip") or "unknown"), "failures": 0, "reasons": set()})["reasons"].add("token_reuse")

    sessions = streaming.list_sessions(include_ended=False)
    ip_counts = Counter(s["client_ip"] for s in sessions)
    device_counts = Counter(s["device"] for s in sessions)
    suspicious: list[dict[str, Any]] = []
    for ip, entry in sorted(by_ip.items(), key=lambda item: -item[1]["failures"]):
        if entry["failures"] >= 3 or "token_reuse" in entry["reasons"]:
            suspicious.append({"type": "repeated_auth_failure", "ip": ip, "count": entry["failures"], "reasons": sorted(entry["reasons"]), "message": f"{entry['failures']} failed authorization attempts in the last 24 hours"})
    for ip, count in ip_counts.items():
        if count > 3:
            suspicious.append({"type": "many_sessions_ip", "ip": ip, "count": count, "reasons": [], "message": f"{count} active sessions share one IP address"})
    for device, count in device_counts.items():
        if count > 1:
            suspicious.append({"type": "many_sessions_device", "ip": None, "count": count, "reasons": [], "message": f"{count} active sessions share one device identifier"})

    recent = query_logs(limit=25)
    events = [item for item in recent["items"] if item["category"] in ("auth", "security", "sessions", "qr")]
    network_status = streaming.get_server_state()
    system = system_service.get_system_info()
    return {
        "generated_at": now_iso(),
        "network": {
            "server_running": network_status["running"],
            "lan_available": network_status["lan_available"],
            "address": network_status["address"],
            "port": network_status["port"],
            "allowed_networks": network_status.get("allowed_networks") if False else _allowed_networks(),
            "https_enabled": system["https_enabled"],
            "https_note": system["https_note"],
            "bind_host": system["bind_host"],
        },
        "policy": {
            "admin_api_protected": True,
            "qr_token_minutes": int(get_setting("security_qr_token_minutes") or 120),
            "session_duration_minutes": int(get_setting("streaming_session_duration_minutes") or 120),
            "idle_timeout_seconds": int(get_setting("streaming_idle_timeout_seconds") or 25),
            "auto_expire_idle": bool(get_setting("streaming_auto_expire_idle")),
            "max_viewers_global": int(get_setting("streaming_max_viewers") or 20),
            "max_sessions_per_device": int(get_setting("security_max_sessions_per_device") or 1),
            "rate_limit_attempts": int(get_setting("security_rate_limit_attempts") or 20),
            "rate_limit_window_seconds": int(get_setting("security_rate_limit_window_seconds") or 60),
            "watermark_enabled": bool(get_setting("security_watermark_enabled")),
            "watermark_label": str(get_setting("security_watermark_label") or "CinemaCast"),
            "viewers_blocked": bool(get_setting("viewers_blocked")),
            "session_retention_days": int(get_setting("session_retention_days") or 30),
            "log_retention_days": int(get_setting("log_retention_days") or 30),
            "session_retention": "Ended session records older than the retention period are deleted automatically. Aggregate analytics remain.",
        },
        "events_24h": {
            "failed_admin_auth": failed_admin,
            "failed_viewer_auth": failed_viewer,
            "network_rejections": network_rejections,
            "suspicious_sources": len(suspicious),
        },
        "suspicious": suspicious[:25],
        "active_sessions": sessions,
        "recent_events": events,
        "watermark_note": "The watermark shows the session identifier, not customer personal information. It is a visible deterrent, not DRM.",
        "limitations": [
            "Local network restrictions reject viewers outside the approved subnets, but they cannot stop someone from recording the screen with another device.",
            "A shared Wi-Fi password or rogue access point is outside CinemaCast's control. Use proper Wi-Fi security on your network equipment.",
            "CinemaCast does not bypass DRM or cinema content protection.",
        ],
    }


def _allowed_networks() -> dict[str, Any]:
    from backend.core.netinfo import resolve_allowed_networks

    explicit = str(get_setting("allowed_subnets") or "")
    selected = str(get_setting("network_interface") or "")
    try:
        networks = resolve_allowed_networks(explicit, selected)
    except ValueError:
        networks = resolve_allowed_networks("", selected)
    return {
        "networks": [str(n) for n in networks],
        "mode": "manual" if explicit.strip() else "automatic (detected local subnets)",
        "configured_value": explicit,
    }
