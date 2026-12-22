"""System resources, storage, backups, startup recovery and maintenance."""
from __future__ import annotations

import os
import platform
import shutil
import subprocess
import sys
import threading
import time
from datetime import timedelta
from pathlib import Path
from typing import Any

import psutil

from backend.core.config import (
    APP_NAME,
    APP_VERSION,
    find_ffmpeg_tool,
    get_active_port,
    get_bind_host,
    get_data_dir,
    get_db_path,
    get_static_mobile_dir,
    get_temp_dir,
    is_frozen,
    now_iso,
    now_utc,
    parse_iso,
    platform_label,
    to_iso,
)
from backend.core.database import create_backup, database_size, get_db, init_db, list_backups, transaction
from backend.services import analytics, logs, streaming
from backend.services.qr_generator import cleanup_expired_qr
from backend.services.settings import get_backup_dir, get_hls_dir, get_setting
from backend.services import movie_manager

_BACKEND_STARTED_AT = now_utc()
_BACKEND_STARTED_MONO = time.monotonic()
_VERSION_CACHE: dict[str, tuple[float, str]] = {}
_MAINTENANCE_LOCK = threading.Lock()
_LAST_MAINTENANCE_MONO = 0.0
_LAST_BACKUP_DAY: str | None = None


def backend_uptime_seconds() -> float:
    return round(max(0.0, time.monotonic() - _BACKEND_STARTED_MONO), 1)


def _dir_size(path: Path) -> int:
    total = 0
    try:
        for root, _dirs, files in os.walk(path):
            for name in files:
                try:
                    total += (Path(root) / name).stat().st_size
                except OSError:
                    continue
    except OSError:
        pass
    return total


def _tool_version(name: str) -> dict[str, Any]:
    try:
        path = find_ffmpeg_tool(name)
    except FileNotFoundError as exc:
        return {"available": False, "path": None, "version": None, "error": str(exc)}
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        mtime = 0.0
    cached = _VERSION_CACHE.get(path)
    if cached and cached[0] == mtime:
        return {"available": True, "path": path, "version": cached[1], "error": None}
    kwargs: dict[str, Any] = {"capture_output": True, "text": True, "errors": "replace", "timeout": 8}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        result = subprocess.run([path, "-version"], **kwargs)
        first = (result.stdout or result.stderr or "").strip().splitlines()[0] if (result.stdout or result.stderr or "").strip() else ""
    except (OSError, subprocess.SubprocessError) as exc:
        return {"available": False, "path": path, "version": None, "error": str(exc)}
    _VERSION_CACHE[path] = (mtime, first)
    return {"available": result.returncode == 0, "path": path, "version": first, "error": None if result.returncode == 0 else "ffmpeg -version failed"}


def get_storage_info() -> dict[str, Any]:
    hls = get_hls_dir()
    try:
        usage = shutil.disk_usage(hls)
        disk = {"total_bytes": usage.total, "used_bytes": usage.used, "free_bytes": usage.free, "percent_used": round(usage.used / usage.total * 100, 1) if usage.total else 0.0}
    except OSError:
        disk = {"total_bytes": 0, "used_bytes": 0, "free_bytes": 0, "percent_used": 0.0}
    return {
        "disk": disk,
        "hls_bytes": _dir_size(hls),
        "hls_dir": str(hls),
        "database_bytes": database_size(),
        "database_path": str(get_db_path()),
        "thumbnails_bytes": _dir_size(get_data_dir() / "thumbnails"),
        "backups_bytes": _dir_size(get_backup_dir()),
        "backup_dir": str(get_backup_dir()),
        "temp_bytes": _dir_size(get_temp_dir()),
    }


def get_system_info() -> dict[str, Any]:
    return {
        "app_name": APP_NAME,
        "app_version": APP_VERSION,
        "backend_started_at": to_iso(_BACKEND_STARTED_AT),
        "backend_uptime_seconds": backend_uptime_seconds(),
        "python_version": platform.python_version(),
        "platform": platform_label(),
        "frozen": is_frozen(),
        "data_dir": str(get_data_dir()),
        "database_path": str(get_db_path()),
        "schema_version": init_db() if False else _schema_version_safe(),
        "port": get_active_port(),
        "bind_host": get_bind_host(),
        "ffmpeg": _tool_version("ffmpeg"),
        "ffprobe": _tool_version("ffprobe"),
        "mobile_bundle_present": (get_static_mobile_dir() / "index.html").exists(),
        "https_enabled": False,
        "https_note": "LAN streaming uses HTTP. Phones reject self-signed HTTPS certificates, so enable HTTPS only with a certificate your cinema network trusts.",
    }


def _schema_version_safe() -> int:
    try:
        from backend.core.database import get_schema_version

        return get_schema_version()
    except Exception:
        return 0


def environment_checks() -> dict[str, Any]:
    info = get_system_info()
    storage = get_storage_info()
    checks: list[dict[str, Any]] = []
    checks.append({"id": "ffmpeg", "label": "FFmpeg", "ok": bool(info["ffmpeg"]["available"]), "detail": info["ffmpeg"]["version"] or info["ffmpeg"]["error"]})
    checks.append({"id": "ffprobe", "label": "FFprobe", "ok": bool(info["ffprobe"]["available"]), "detail": info["ffprobe"]["version"] or info["ffprobe"]["error"]})
    checks.append({"id": "database", "label": "Database", "ok": get_db_path().exists(), "detail": str(get_db_path())})
    checks.append({"id": "mobile", "label": "Mobile viewer bundle", "ok": bool(info["mobile_bundle_present"]), "detail": "Built bundle found" if info["mobile_bundle_present"] else "Mobile bundle is missing. Run the mobile build."})
    free_gb = storage["disk"]["free_bytes"] / (1024 ** 3)
    checks.append({"id": "storage", "label": "Free storage", "ok": free_gb >= 2.0, "detail": f"{free_gb:.1f} GB free in the HLS directory"})
    ffmpeg_ok = bool(info["ffmpeg"]["available"] and info["ffprobe"]["available"])
    return {"ok": ffmpeg_ok and bool(info["mobile_bundle_present"]), "checks": checks, "checked_at": now_iso()}


def create_backup_now(destination: str | Path | None = None) -> dict[str, Any]:
    target_dir = Path(destination).expanduser().resolve() if destination else get_backup_dir()
    path = create_backup(target_dir)
    result = {"name": path.name, "path": str(path), "size_bytes": path.stat().st_size if path.exists() else 0, "created_at": now_iso()}
    logs.log_event("INFO", "backup", "Database backup created", {"name": path.name, "size_bytes": result["size_bytes"]})
    return result


def get_backups() -> list[dict[str, Any]]:
    items = list_backups(get_backup_dir())
    for item in items:
        modified = item.pop("modified_at", None)
        item["modified_at"] = to_iso(__import__("datetime").datetime.fromtimestamp(modified, tz=__import__("datetime").timezone.utc)) if modified else None
    return items


def _cleanup_temp_files() -> int:
    removed = 0
    temp_root = get_temp_dir()
    cutoff = time.time() - 6 * 3600
    for item in temp_root.glob("*"):
        try:
            if item.stat().st_mtime < cutoff:
                if item.is_dir():
                    shutil.rmtree(item, ignore_errors=True)
                else:
                    item.unlink(missing_ok=True)
                removed += 1
        except OSError:
            continue
    hls_root = get_hls_dir()
    cutoff_hls = time.time() - 6 * 3600
    for item in hls_root.glob(".tmp_movie_*"):
        try:
            if item.stat().st_mtime < cutoff_hls:
                shutil.rmtree(item, ignore_errors=True)
                removed += 1
        except OSError:
            continue
    return removed


def _cleanup_expired_sessions(days: int) -> int:
    cutoff = to_iso(now_utc() - timedelta(days=max(1, int(days))))
    with transaction() as conn:
        cursor = conn.execute("DELETE FROM streaming_sessions WHERE status = 'ended' AND ended_at IS NOT NULL AND ended_at < ?", (cutoff,))
        return int(cursor.rowcount or 0)


def _auto_backup_if_due(force: bool = False) -> dict[str, Any] | None:
    global _LAST_BACKUP_DAY
    if not force and not bool(get_setting("auto_backup_enabled")):
        return None
    today = now_utc().strftime("%Y-%m-%d")
    if not force and _LAST_BACKUP_DAY == today:
        return None
    backup_dir = get_backup_dir()
    existing = list_backups(backup_dir)
    if not force and existing:
        try:
            if time.time() - Path(existing[0]["path"]).stat().st_mtime < 20 * 3600:
                _LAST_BACKUP_DAY = today
                return None
        except OSError:
            pass
    result = create_backup_now(backup_dir)
    _LAST_BACKUP_DAY = today
    try:
        for old in list_backups(backup_dir)[14:]:
            Path(old["path"]).unlink(missing_ok=True)
    except OSError:
        pass
    return result


def run_maintenance(force_backup: bool = False) -> dict[str, Any]:
    global _LAST_MAINTENANCE_MONO
    with _MAINTENANCE_LOCK:
        _LAST_MAINTENANCE_MONO = time.monotonic()
        result: dict[str, Any] = {"ran_at": now_iso()}
        try:
            result["logs_removed"] = logs.cleanup_old_logs(int(get_setting("log_retention_days") or 30))
        except Exception as exc:
            result["logs_error"] = str(exc)
        try:
            result["sessions_removed"] = _cleanup_expired_sessions(int(get_setting("session_retention_days") or 30))
        except Exception as exc:
            result["sessions_error"] = str(exc)
        try:
            result["qr_sessions_removed"] = cleanup_expired_qr(int(get_setting("session_retention_days") or 30))
        except Exception as exc:
            result["qr_error"] = str(exc)
        try:
            result["temp_removed"] = _cleanup_temp_files()
        except Exception as exc:
            result["temp_error"] = str(exc)
        try:
            backup = _auto_backup_if_due(force=force_backup)
            if backup:
                result["backup"] = backup
        except Exception as exc:
            result["backup_error"] = str(exc)
            logs.log_event("ERROR", "backup", "Automatic database backup failed", {"error": str(exc)[:300]})
        return result


def maybe_run_periodic_maintenance() -> None:
    if time.monotonic() - _LAST_MAINTENANCE_MONO > 900:
        run_maintenance(force_backup=False)


def startup_tasks() -> None:
    """Recover after a crash, expire stale sessions and apply launch settings."""
    streaming.reset_runtime_state()
    with get_db() as conn:
        stale = conn.execute("SELECT id FROM streaming_sessions WHERE status IN ('active', 'paused')").fetchall()
    for row in stale:
        streaming.end_session(row["id"], "server_restart")
    logs.log_event("INFO", "server", "CinemaCast backend started", {"version": APP_VERSION, "port": get_active_port(), "platform": platform_label(), "stale_sessions_recovered": len(stale)})
    run_maintenance(force_backup=False)
    if bool(get_setting("auto_start_server")):
        streaming.start_server()
    # prime CPU measurement
    psutil.cpu_percent(interval=None)


def graceful_cleanup() -> None:
    """Stop FFmpeg children and terminate sessions. Safe to call more than once."""
    try:
        if streaming.is_server_running():
            streaming.stop_server("backend_shutdown")
    except Exception:
        pass
    try:
        movie_manager.terminate_all_ffmpeg()
    except Exception:
        pass
