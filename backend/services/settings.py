"""Persistent application settings with validation."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from backend.core.config import (
    get_data_dir,
    get_default_backup_dir,
    get_default_hls_dir,
    now_iso,
)
from backend.core.database import get_db, transaction
from backend.core.netinfo import parse_allowed_subnets

# key: (default, kind, extra)
SETTING_SPECS: dict[str, tuple[Any, str, dict[str, Any]]] = {
    # Streaming
    "streaming_default_quality": ("auto", "choice", {"choices": ["auto", "360p", "480p", "720p", "1080p"]}),
    "streaming_max_quality": ("1080p", "choice", {"choices": ["360p", "480p", "720p", "1080p"]}),
    "streaming_hls_segment_seconds": (6, "int", {"min": 2, "max": 15}),
    "streaming_max_viewers": (20, "int", {"min": 1, "max": 500}),
    "streaming_session_duration_minutes": (120, "int", {"min": 5, "max": 720}),
    "streaming_idle_timeout_seconds": (25, "int", {"min": 10, "max": 300}),
    "streaming_auto_expire_idle": (True, "bool", {}),
    "streaming_live_mode": (False, "bool", {}),
    # Billing
    "billing_viewer_identity": ("device_ip", "choice", {"choices": ["device_ip", "device"]}),
    # Server
    "server_port": (8730, "int", {"min": 1024, "max": 65535}),
    "network_interface": ("", "str", {"max": 128, "allow_empty": True}),
    "allowed_subnets": ("", "subnets", {"max": 1000}),
    "auto_start_server": (False, "bool", {}),
    # Security
    "security_qr_token_minutes": (120, "int", {"min": 5, "max": 720}),
    "security_max_sessions_per_device": (1, "int", {"min": 1, "max": 5}),
    "security_rate_limit_attempts": (20, "int", {"min": 5, "max": 100}),
    "security_rate_limit_window_seconds": (60, "int", {"min": 10, "max": 600}),
    "security_watermark_enabled": (True, "bool", {}),
    "security_watermark_label": ("CinemaCast", "str", {"max": 32, "allow_empty": False}),
    "viewers_blocked": (False, "bool", {}),
    # Storage
    "storage_hls_dir": ("", "dir", {"allow_empty": True}),
    "storage_backup_dir": ("", "dir", {"allow_empty": True}),
    "log_retention_days": (30, "int", {"min": 1, "max": 3650}),
    "session_retention_days": (30, "int", {"min": 1, "max": 3650}),
    "auto_backup_enabled": (True, "bool", {}),
    # Application
    "app_theme": ("dark", "choice", {"choices": ["dark", "light"]}),
    "app_notifications": (True, "bool", {}),
    "app_language": ("en", "choice", {"choices": ["en"]}),
    "app_reopen_last_page": (True, "bool", {}),
}

SECRET_KEYS = {"security_watermark_label"}


def _parse_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    text = str(value).strip().lower()
    if text in ("1", "true", "yes", "on"):
        return True
    if text in ("0", "false", "no", "off"):
        return False
    raise ValueError("Expected true or false.")


def validate_setting(key: str, value: Any) -> Any:
    if key not in SETTING_SPECS:
        raise ValueError(f"Unknown setting: {key}")
    _, kind, extra = SETTING_SPECS[key]
    if kind == "bool":
        return _parse_bool(value)
    if kind == "int":
        if isinstance(value, bool):
            raise ValueError(f"{key} must be a whole number.")
        try:
            number = int(value)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{key} must be a whole number.") from exc
        if isinstance(value, float) and not value.is_integer():
            raise ValueError(f"{key} must be a whole number.")
        if number < extra["min"] or number > extra["max"]:
            raise ValueError(f"{key} must be between {extra['min']} and {extra['max']}.")
        return number
    if kind == "choice":
        text = str(value)
        if text not in extra["choices"]:
            raise ValueError(f"{key} must be one of: {', '.join(extra['choices'])}.")
        return text
    if kind == "subnets":
        text = str(value or "").strip()
        if len(text) > extra.get("max", 1000):
            raise ValueError("Subnet list is too long.")
        parse_allowed_subnets(text)  # raises ValueError with a clear message
        return ",".join(str(n) for n in parse_allowed_subnets(text))
    if kind == "dir":
        text = str(value or "").strip()
        if not text:
            if extra.get("allow_empty"):
                return ""
            raise ValueError("A directory path is required.")
        path = Path(text).expanduser()
        if not path.is_absolute():
            raise ValueError("The directory must be an absolute path.")
        path = path.resolve()
        try:
            path.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise ValueError(f"Cannot create directory: {exc}") from exc
        if not path.is_dir():
            raise ValueError("The path is not a directory.")
        return str(path)
    # plain string
    text = str(value if value is not None else "").strip()
    if len(text) > extra.get("max", 256):
        raise ValueError(f"{key} is too long.")
    if not extra.get("allow_empty", True) and not text:
        raise ValueError(f"{key} cannot be empty.")
    if key == "security_watermark_label":
        cleaned = "".join(ch for ch in text if ch.isprintable())
        if len(cleaned) < 1:
            raise ValueError("Watermark label cannot be empty.")
        return cleaned[:32]
    return text


def _serialize(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def _deserialize(key: str, raw: str) -> Any:
    _, kind, _ = SETTING_SPECS[key]
    if kind == "bool":
        return raw.strip().lower() in ("1", "true", "yes", "on")
    if kind == "int":
        try:
            return int(raw)
        except ValueError:
            return SETTING_SPECS[key][0]
    return raw


def get_raw_settings() -> dict[str, Any]:
    values = {key: spec[0] for key, spec in SETTING_SPECS.items()}
    try:
        with get_db() as conn:
            for row in conn.execute("SELECT key, value FROM server_settings"):
                key = row["key"]
                if key in SETTING_SPECS:
                    values[key] = _deserialize(key, row["value"])
            # Older versions stored "midnight" and "contrast". Both map to the dark theme.
            if values.get("app_theme") in ("midnight", "contrast"):
                values["app_theme"] = "dark"
    except Exception:
        pass
    return values


def get_hls_dir() -> Path:
    raw = str(get_raw_settings().get("storage_hls_dir") or "").strip()
    if raw:
        path = Path(raw).expanduser()
        path.mkdir(parents=True, exist_ok=True)
        return path
    return get_default_hls_dir()


def get_backup_dir() -> Path:
    raw = str(get_raw_settings().get("storage_backup_dir") or "").strip()
    if raw:
        path = Path(raw).expanduser()
        path.mkdir(parents=True, exist_ok=True)
        return path
    return get_default_backup_dir()


def get_setting(key: str) -> Any:
    if key not in SETTING_SPECS:
        raise KeyError(key)
    raw = get_raw_settings()
    if key == "storage_hls_dir":
        return str(get_hls_dir())
    if key == "storage_backup_dir":
        return str(get_backup_dir())
    return raw[key]


def get_settings() -> dict[str, Any]:
    raw = get_raw_settings()
    raw["storage_hls_dir"] = str(get_hls_dir())
    raw["storage_backup_dir"] = str(get_backup_dir())
    return raw


def save_settings(updates: dict[str, Any]) -> dict[str, Any]:
    """Validate and store settings. Storage directory moves are handled by the API layer."""
    if not isinstance(updates, dict) or not updates:
        raise ValueError("No settings were supplied.")
    validated: dict[str, Any] = {}
    for key, value in updates.items():
        validated[key] = validate_setting(key, value)
    timestamp = now_iso()
    with transaction() as conn:
        for key, value in validated.items():
            conn.execute(
                """
                INSERT INTO server_settings(key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
                """,
                (key, _serialize(value), timestamp),
            )
    return get_settings()


def settings_meta() -> dict[str, Any]:
    return {
        "data_dir": str(get_data_dir()),
        "default_hls_dir": str(get_default_hls_dir()),
        "default_backup_dir": str(get_default_backup_dir()),
    }
