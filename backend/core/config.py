"""Runtime paths, time helpers and FFmpeg discovery.

The backend is written for Windows first, but all path helpers also work on
macOS and Linux.  The data directory can be overridden with CINEMACAST_DATA_DIR
(used by the desktop shell and by the tests).
"""
from __future__ import annotations

import json
import os
import platform
import shutil
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

APP_NAME = "CinemaCast"
APP_VERSION = "1.0.0"
DEFAULT_PORT = 8730
DEFAULT_BIND_HOST = "0.0.0.0"

_RUNTIME_LOCK = threading.RLock()


def is_windows() -> bool:
    return os.name == "nt"


def is_frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def project_root() -> Path:
    return Path(__file__).resolve().parents[2]


def get_data_dir() -> Path:
    override = os.environ.get("CINEMACAST_DATA_DIR", "").strip()
    if override:
        path = Path(override).expanduser().resolve()
    elif is_windows():
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        path = Path(base) / APP_NAME
    elif sys.platform == "darwin":
        path = Path.home() / "Library" / "Application Support" / APP_NAME
    else:
        base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
        path = Path(base) / APP_NAME
    path.mkdir(parents=True, exist_ok=True)
    return path


def get_runtime_path() -> Path:
    return get_data_dir() / "runtime.json"


def _default_runtime() -> dict[str, Any]:
    data_dir = get_data_dir()
    return {
        "port": DEFAULT_PORT,
        "bind_host": DEFAULT_BIND_HOST,
        "db_path": str(data_dir / "cinemacast.db"),
    }


def load_runtime_config() -> dict[str, Any]:
    """Return effective launch configuration (file, then environment overrides)."""
    with _RUNTIME_LOCK:
        cfg = _default_runtime()
        path = get_runtime_path()
        if path.exists():
            try:
                stored = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(stored, dict):
                    for key in ("port", "bind_host", "db_path"):
                        if key in stored and stored[key] not in (None, ""):
                            cfg[key] = stored[key]
            except (OSError, ValueError):
                pass
        env_port = os.environ.get("CINEMACAST_PORT", "").strip()
        if env_port.isdigit():
            cfg["port"] = int(env_port)
        env_host = os.environ.get("CINEMACAST_BIND_HOST", "").strip()
        if env_host:
            cfg["bind_host"] = env_host
        env_db = os.environ.get("CINEMACAST_DB_PATH", "").strip()
        if env_db:
            cfg["db_path"] = env_db
        try:
            cfg["port"] = max(1, min(65535, int(cfg["port"])))
        except (TypeError, ValueError):
            cfg["port"] = DEFAULT_PORT
        if not cfg.get("bind_host"):
            cfg["bind_host"] = DEFAULT_BIND_HOST
        return cfg


def update_runtime_config(**changes: Any) -> dict[str, Any]:
    """Persist launch settings for the next start and return the new config."""
    with _RUNTIME_LOCK:
        current = load_runtime_config()
        clean = {k: v for k, v in changes.items() if k in ("port", "bind_host", "db_path") and v not in (None, "")}
        current.update(clean)
        if isinstance(current.get("port"), str) and current["port"].isdigit():
            current["port"] = int(current["port"])
        path = get_runtime_path()
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(current, indent=2), encoding="utf-8")
        os.replace(tmp, path)
        return current


_ACTIVE_PORT: int | None = None


def set_active_port(port: int) -> None:
    """Record the port this backend process is actually listening on."""
    global _ACTIVE_PORT
    _ACTIVE_PORT = int(port)


def reset_active_port_for_tests() -> None:
    global _ACTIVE_PORT
    _ACTIVE_PORT = None


def get_active_port() -> int:
    return _ACTIVE_PORT if _ACTIVE_PORT is not None else get_runtime_port()


def get_runtime_port() -> int:
    return int(load_runtime_config()["port"])


def get_bind_host() -> str:
    return str(load_runtime_config()["bind_host"])


_DB_PATH_CACHE: dict[str, str] = {}


def activate_db_path() -> str:
    """Pin the active database path for this process/data directory.

    Runtime config changes (for example a new database location) only apply
    when the backend starts again, unless CINEMACAST_DB_PATH is set.
    """
    data_dir = str(get_data_dir())
    path = str(Path(str(load_runtime_config()["db_path"])).expanduser())
    _DB_PATH_CACHE[data_dir] = path
    return path


def get_db_path() -> Path:
    env_db = os.environ.get("CINEMACAST_DB_PATH", "").strip()
    if env_db:
        path = Path(env_db).expanduser()
    else:
        key = str(get_data_dir())
        cached = _DB_PATH_CACHE.get(key)
        if cached is None:
            cached = str(Path(str(load_runtime_config()["db_path"])).expanduser())
            _DB_PATH_CACHE[key] = cached
        path = Path(cached)
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def get_default_hls_dir() -> Path:
    path = get_data_dir() / "hls"
    path.mkdir(parents=True, exist_ok=True)
    return path


def get_default_backup_dir() -> Path:
    path = get_data_dir() / "backups"
    path.mkdir(parents=True, exist_ok=True)
    return path


def get_thumbnails_dir() -> Path:
    path = get_data_dir() / "thumbnails"
    path.mkdir(parents=True, exist_ok=True)
    return path


def get_temp_dir() -> Path:
    path = get_data_dir() / "tmp"
    path.mkdir(parents=True, exist_ok=True)
    return path


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def to_iso(value: datetime | None = None) -> str:
    value = value or now_utc()
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat(timespec="seconds")


def now_iso() -> str:
    return to_iso(now_utc())


def parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    except ValueError:
        return None


def _bundled_candidates(name: str) -> list[Path]:
    exe = f"{name}.exe" if is_windows() else name
    candidates: list[Path] = []
    if is_frozen():
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            candidates += [Path(meipass) / "binaries" / exe, Path(meipass) / exe]
        exe_dir = Path(sys.executable).resolve().parent
        candidates += [exe_dir / "binaries" / exe]
    else:
        root = project_root()
        candidates += [root / "desktop" / "src-tauri" / "binaries" / exe, root / "tools" / exe]
    return candidates


def find_ffmpeg_tool(name: str) -> str:
    """Resolve ffmpeg/ffprobe from env, bundled resources or PATH."""
    env_key = "CINEMACAST_FFMPEG" if name == "ffmpeg" else "CINEMACAST_FFPROBE"
    override = os.environ.get(env_key, "").strip()
    if override and Path(override).exists():
        return override
    for candidate in _bundled_candidates(name):
        if candidate.exists():
            return str(candidate)
    found = shutil.which(name)
    if found:
        return found
    raise FileNotFoundError(
        f"{name} was not found. Install FFmpeg or bundle it next to CinemaCast."
    )


def get_static_mobile_dir() -> Path:
    if is_frozen():
        base = Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
        return base / "static" / "mobile"
    return Path(__file__).resolve().parents[1] / "static" / "mobile"


def platform_label() -> str:
    return f"{platform.system()} {platform.release()} ({platform.machine()})"
