"""Application settings, storage location changes and database relocation."""
from __future__ import annotations

import os
import shutil
import sqlite3
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends

from backend.api.deps import api_error, require_admin
from backend.api.routes.network import apply_network_binding
from backend.api.schemas import DatabasePathIn, SettingsIn
from backend.core.config import (
    get_active_port,
    get_data_dir,
    get_db_path,
    get_default_backup_dir,
    get_default_hls_dir,
    load_runtime_config,
    update_runtime_config,
)
from backend.services import movie_manager, streaming, system_service
from backend.services.logs import log_event
from backend.services.settings import (
    SETTING_SPECS,
    get_hls_dir,
    get_settings,
    save_settings,
    settings_meta,
    validate_setting,
)

router = APIRouter(prefix="/api/settings", tags=["settings"], dependencies=[Depends(require_admin)])


def _norm(path: str | Path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def _payload() -> dict[str, Any]:
    values = get_settings()
    runtime_cfg = load_runtime_config()
    active_port = get_active_port()
    active_db = str(get_db_path())
    configured_db = str(runtime_cfg["db_path"])
    restart_required = int(runtime_cfg["port"]) != int(active_port) or _norm(configured_db) != _norm(active_db)
    return {
        "values": values,
        "specs": {key: {"kind": spec[1], "extra": spec[2]} for key, spec in SETTING_SPECS.items()},
        "meta": settings_meta(),
        "storage": system_service.get_storage_info(),
        "runtime": {
            "active_port": active_port,
            "configured_port": int(runtime_cfg["port"]),
            "bind_host": runtime_cfg["bind_host"],
            "active_db_path": active_db,
            "configured_db_path": configured_db,
            "data_dir": str(get_data_dir()),
            "restart_required": restart_required,
        },
    }


def _move_hls_dir(current: Path, target: Path) -> None:
    current_res = current.resolve()
    target_res = target.resolve()
    if current_res == target_res:
        return
    try:
        target_res.relative_to(current_res)
        raise api_error(422, "invalid_hls_directory", "The new HLS directory cannot be inside the current HLS directory.")
    except ValueError:
        pass
    try:
        current_res.relative_to(target_res)
        raise api_error(422, "invalid_hls_directory", "The current HLS directory cannot be inside the new HLS directory.")
    except ValueError:
        pass
    if movie_manager.has_active_jobs():
        raise api_error(409, "transcode_in_progress", "Wait for HLS preparation to finish before moving the HLS directory.")
    try:
        current_res.mkdir(parents=True, exist_ok=True)
        target_res.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise api_error(422, "invalid_hls_directory", f"Cannot create the new HLS directory: {exc}") from exc
    children = list(current_res.iterdir())
    for child in children:
        if (target_res / child.name).exists():
            raise api_error(409, "hls_directory_conflict", f"The target directory already contains '{child.name}'. Choose an empty directory.")
    moved: list[tuple[Path, Path]] = []
    try:
        for child in children:
            destination = target_res / child.name
            shutil.move(str(child), str(destination))
            moved.append((child, destination))
    except Exception as exc:
        for source, destination in reversed(moved):
            try:
                shutil.move(str(destination), str(source))
            except Exception:
                pass
        raise api_error(500, "hls_move_failed", f"Could not move HLS files. The previous location is still in use: {exc}") from exc


@router.get("")
def read_settings() -> dict:
    return _payload()


@router.put("")
def write_settings(payload: SettingsIn) -> dict:
    updates = payload.updates
    if not isinstance(updates, dict) or not updates:
        raise api_error(422, "no_settings", "No settings were supplied.")
    try:
        validated: dict[str, Any] = {key: validate_setting(key, value) for key, value in updates.items()}
    except ValueError as exc:
        raise api_error(422, "invalid_setting", str(exc)) from exc

    result: dict[str, Any] = {}
    if "network_interface" in validated:
        new_interface = validated.pop("network_interface")
        try:
            result["network_binding"] = apply_network_binding(new_interface)
        except Exception as exc:
            if hasattr(exc, "status_code"):
                raise
            raise api_error(422, "binding_failed", str(exc)) from exc

    hls_moved = False
    if "storage_hls_dir" in validated:
        raw = validated.pop("storage_hls_dir")
        default_dir = get_default_hls_dir().resolve()
        current = get_hls_dir().resolve()
        target = Path(raw).resolve() if raw else default_dir
        current_has_assets = current.exists() and any(current.iterdir())
        if target != current and current_has_assets:
            _move_hls_dir(current, target)
            hls_moved = True
        validated["storage_hls_dir"] = "" if target == default_dir else str(target)

    if "storage_backup_dir" in validated:
        raw = validated.pop("storage_backup_dir")
        default_backup = get_default_backup_dir().resolve()
        target = Path(raw).resolve() if raw else default_backup
        try:
            target.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise api_error(422, "invalid_backup_directory", f"Cannot create the backup directory: {exc}") from exc
        validated["storage_backup_dir"] = "" if target == default_backup else str(target)

    restart_port_changed = False
    if validated:
        try:
            save_settings(validated)
        except ValueError as exc:
            raise api_error(422, "invalid_setting", str(exc)) from exc
    if "server_port" in validated:
        update_runtime_config(port=int(validated["server_port"]))
        restart_port_changed = int(validated["server_port"]) != int(get_active_port())
    swept = 0
    if "allowed_subnets" in validated and streaming.is_server_running():
        swept = streaming.sweep_sessions()
    log_event(
        "INFO",
        "settings",
        "Settings updated",
        {"keys": sorted(validated.keys()) + (["network_interface"] if "network_binding" in result else []), "hls_moved": hls_moved, "restart_required": restart_port_changed},
    )
    response = _payload()
    response["result"] = {**result, "saved": sorted(validated.keys()), "hls_moved": hls_moved, "sessions_ended_by_subnet_change": swept}
    return response


@router.put("/database-path")
def set_database_path(payload: DatabasePathIn) -> dict:
    raw = payload.path.strip()
    target = Path(raw).expanduser()
    if not target.is_absolute():
        raise api_error(422, "invalid_database_path", "Use an absolute path for the database file.")
    target = target.resolve()
    if target.suffix.lower() not in (".db", ".sqlite", ".sqlite3"):
        raise api_error(422, "invalid_database_path", "The database file must end with .db, .sqlite or .sqlite3.")
    active_db = get_db_path().resolve()
    if _norm(target) == _norm(active_db):
        update_runtime_config(db_path=str(active_db))
        return {"prepared": False, "restart_required": False, "active_db_path": str(active_db), "configured_db_path": str(active_db), "message": "This is already the active database location."}
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise api_error(422, "invalid_database_path", f"Cannot create the database directory: {exc}") from exc
    if target.exists():
        raise api_error(409, "database_target_exists", "A file already exists at the new database location. Choose a new file name.")
    tmp_target = target.with_suffix(target.suffix + ".copying")
    try:
        tmp_target.unlink(missing_ok=True)
        source = sqlite3.connect(str(active_db), timeout=20)
        destination = sqlite3.connect(str(tmp_target))
        try:
            source.backup(destination)
        finally:
            destination.close()
            source.close()
        os.replace(tmp_target, target)
    except (OSError, sqlite3.Error) as exc:
        try:
            tmp_target.unlink(missing_ok=True)
        except OSError:
            pass
        raise api_error(500, "database_copy_failed", f"Could not copy the database: {exc}") from exc
    update_runtime_config(db_path=str(target))
    log_event("INFO", "backup", "Database location prepared for next restart", {"active_path": str(active_db), "new_path": str(target), "size_bytes": target.stat().st_size if target.exists() else 0})
    return {
        "prepared": True,
        "restart_required": True,
        "active_db_path": str(active_db),
        "configured_db_path": str(target),
        "message": "The database was copied to the new location. Restart CinemaCast to use it.",
    }
