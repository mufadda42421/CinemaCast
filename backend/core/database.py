"""SQLite access, migrations and backups."""
from __future__ import annotations

import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from backend.core.config import get_data_dir, get_db_path, get_default_backup_dir, now_iso, to_iso

_DB_LOCK = threading.RLock()

MIGRATION_1 = """
CREATE TABLE IF NOT EXISTS cinemas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL CHECK(length(trim(name)) > 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS movies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    filename TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
    duration_sec REAL NOT NULL DEFAULT 0,
    width INTEGER NOT NULL DEFAULT 0,
    height INTEGER NOT NULL DEFAULT 0,
    resolution TEXT NOT NULL DEFAULT '',
    video_codec TEXT NOT NULL DEFAULT '',
    audio_codec TEXT NOT NULL DEFAULT '',
    fps REAL NOT NULL DEFAULT 0,
    channels INTEGER NOT NULL DEFAULT 0,
    container TEXT NOT NULL DEFAULT '',
    thumbnail_key TEXT,
    compatibility TEXT NOT NULL DEFAULT 'unknown',
    compatibility_notes TEXT NOT NULL DEFAULT '',
    source_mtime_ns INTEGER NOT NULL DEFAULT 0,
    hls_status TEXT NOT NULL DEFAULT 'not_prepared',
    hls_quality TEXT,
    hls_width INTEGER,
    hls_height INTEGER,
    hls_bitrate_kbps INTEGER,
    hls_key TEXT,
    hls_error TEXT,
    hls_progress REAL NOT NULL DEFAULT 0,
    hls_updated_at TEXT,
    added_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS halls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cinema_id INTEGER NOT NULL REFERENCES cinemas(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK(length(trim(name)) > 0),
    width_m REAL NOT NULL CHECK(width_m > 0 AND width_m <= 500),
    length_m REAL NOT NULL CHECK(length_m > 0 AND length_m <= 500),
    height_m REAL NOT NULL CHECK(height_m > 0 AND height_m <= 100),
    capacity INTEGER NOT NULL CHECK(capacity >= 0 AND capacity <= 100000),
    wifi_ap_count INTEGER NOT NULL DEFAULT 0 CHECK(wifi_ap_count >= 0 AND wifi_ap_count <= 500),
    ap_models TEXT NOT NULL DEFAULT '',
    wifi_frequency TEXT NOT NULL DEFAULT '5 GHz',
    network_interface TEXT NOT NULL DEFAULT '',
    max_viewers INTEGER NOT NULL CHECK(max_viewers > 0 AND max_viewers <= 500),
    active_movie_id INTEGER REFERENCES movies(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS server_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS qr_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    jti TEXT NOT NULL UNIQUE,
    hall_id INTEGER NOT NULL REFERENCES halls(id) ON DELETE CASCADE,
    movie_id INTEGER NOT NULL REFERENCES movies(id) ON DELETE CASCADE,
    nonce TEXT NOT NULL,
    iat INTEGER NOT NULL,
    exp INTEGER NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    revoked_at TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    max_viewers INTEGER NOT NULL CHECK(max_viewers > 0),
    watermark_enabled INTEGER NOT NULL DEFAULT 1,
    quality TEXT
);

CREATE TABLE IF NOT EXISTS streaming_sessions (
    id TEXT PRIMARY KEY,
    qr_session_id INTEGER NOT NULL REFERENCES qr_sessions(id) ON DELETE CASCADE,
    hall_id INTEGER NOT NULL REFERENCES halls(id) ON DELETE CASCADE,
    movie_id INTEGER NOT NULL REFERENCES movies(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    device_hash TEXT NOT NULL,
    client_ip TEXT NOT NULL,
    user_agent TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused', 'ended')),
    playback_state TEXT NOT NULL DEFAULT 'playing',
    started_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    ended_at TEXT,
    end_reason TEXT,
    playback_position REAL NOT NULL DEFAULT 0,
    playback_duration REAL NOT NULL DEFAULT 0,
    playback_quality TEXT NOT NULL DEFAULT '',
    bytes_sent INTEGER NOT NULL DEFAULT 0,
    last_bandwidth_kbps REAL NOT NULL DEFAULT 0,
    watermark_enabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS network_interfaces (
    name TEXT PRIMARY KEY,
    address TEXT NOT NULL DEFAULT '',
    netmask TEXT NOT NULL DEFAULT '',
    cidr TEXT NOT NULL DEFAULT '',
    mac TEXT NOT NULL DEFAULT '',
    is_up INTEGER NOT NULL DEFAULT 0,
    is_loopback INTEGER NOT NULL DEFAULT 0,
    speed_mbps INTEGER NOT NULL DEFAULT 0,
    is_wifi INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS analytics (
    day TEXT PRIMARY KEY,
    sessions_started INTEGER NOT NULL DEFAULT 0,
    sessions_completed INTEGER NOT NULL DEFAULT 0,
    viewing_seconds REAL NOT NULL DEFAULT 0,
    bandwidth_bytes INTEGER NOT NULL DEFAULT 0,
    peak_viewers INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    expired_sessions INTEGER NOT NULL DEFAULT 0,
    quality_counts TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    level TEXT NOT NULL CHECK(level IN ('DEBUG', 'INFO', 'WARNING', 'ERROR')),
    category TEXT NOT NULL,
    message TEXT NOT NULL,
    details TEXT NOT NULL DEFAULT '{}',
    session_id TEXT
);

CREATE TABLE IF NOT EXISTS calibration_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hall_id INTEGER REFERENCES halls(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    report_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_halls_cinema ON halls(cinema_id);
CREATE INDEX IF NOT EXISTS idx_qr_hall_enabled ON qr_sessions(hall_id, enabled, revoked_at);
CREATE INDEX IF NOT EXISTS idx_qr_exp ON qr_sessions(exp);
CREATE INDEX IF NOT EXISTS idx_sessions_qr ON streaming_sessions(qr_session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON streaming_sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON streaming_sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_device ON streaming_sessions(device_hash, status);
CREATE INDEX IF NOT EXISTS idx_logs_timestamp ON system_logs(timestamp);
CREATE INDEX IF NOT EXISTS idx_logs_level ON system_logs(level);
CREATE INDEX IF NOT EXISTS idx_logs_category ON system_logs(category);
CREATE INDEX IF NOT EXISTS idx_analytics_day ON analytics(day);
CREATE INDEX IF NOT EXISTS idx_calibration_hall ON calibration_reports(hall_id, created_at);
"""

MIGRATION_2 = """
ALTER TABLE qr_sessions ADD COLUMN live_started_at TEXT;
ALTER TABLE streaming_sessions ADD COLUMN playback_mode TEXT NOT NULL DEFAULT 'vod';
"""

MIGRATION_3 = """
ALTER TABLE qr_sessions ADD COLUMN show_id TEXT;
ALTER TABLE qr_sessions ADD COLUMN billing_plan TEXT NOT NULL DEFAULT '';
ALTER TABLE qr_sessions ADD COLUMN billing_currency TEXT NOT NULL DEFAULT '';
ALTER TABLE qr_sessions ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'not_paid';
ALTER TABLE qr_sessions ADD COLUMN prepaid_viewers INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qr_sessions ADD COLUMN billable_viewers INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qr_sessions ADD COLUMN amount_charged_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qr_sessions ADD COLUMN unit_amount_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qr_sessions ADD COLUMN pass_amount_minor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qr_sessions ADD COLUMN show_started_at TEXT;
ALTER TABLE qr_sessions ADD COLUMN show_ended_at TEXT;
ALTER TABLE qr_sessions ADD COLUMN last_payment_id INTEGER;
UPDATE qr_sessions SET show_id = lower(hex(randomblob(12))) WHERE show_id IS NULL;
UPDATE qr_sessions SET show_started_at = created_at WHERE show_started_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_qr_show_id ON qr_sessions(show_id);

CREATE TABLE IF NOT EXISTS billing_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id TEXT NOT NULL UNIQUE,
    qr_session_id INTEGER NOT NULL REFERENCES qr_sessions(id) ON DELETE CASCADE,
    show_id TEXT NOT NULL,
    plan TEXT NOT NULL CHECK(plan IN ('pay_per_viewer', 'unlimited_pass')),
    provider TEXT NOT NULL CHECK(provider IN ('razorpay', 'stripe')),
    currency TEXT NOT NULL CHECK(currency IN ('INR', 'USD')),
    amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
    viewers_covered INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'success', 'failed', 'cancelled', 'refunded')),
    provider_order_id TEXT,
    provider_payment_id TEXT,
    provider_refund_id TEXT,
    checkout_url TEXT NOT NULL DEFAULT '',
    refunded_amount_minor INTEGER NOT NULL DEFAULT 0,
    failure_reason TEXT NOT NULL DEFAULT '',
    paid_at TEXT,
    refunded_at TEXT,
    cancelled_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_provider_order ON billing_payments(provider, provider_order_id) WHERE provider_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_provider_payment ON billing_payments(provider, provider_payment_id) WHERE provider_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_billing_payments_show ON billing_payments(qr_session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_billing_payments_status ON billing_payments(status, created_at);

CREATE TABLE IF NOT EXISTS billing_events (
    event_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payment_id INTEGER,
    received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS show_billable_viewers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    qr_session_id INTEGER NOT NULL REFERENCES qr_sessions(id) ON DELETE CASCADE,
    show_id TEXT NOT NULL,
    viewer_key TEXT NOT NULL,
    first_session_id TEXT,
    billed_at TEXT NOT NULL,
    unit_amount_minor INTEGER NOT NULL DEFAULT 0,
    UNIQUE(qr_session_id, viewer_key)
);
CREATE INDEX IF NOT EXISTS idx_billable_show ON show_billable_viewers(qr_session_id, billed_at);
"""

MIGRATION_4 = """
CREATE TABLE IF NOT EXISTS app_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    transaction_id TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL CHECK(provider IN ('razorpay', 'stripe')),
    currency TEXT NOT NULL CHECK(currency IN ('INR', 'USD')),
    amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'success', 'failed', 'cancelled', 'refunded')),
    provider_order_id TEXT,
    provider_payment_id TEXT,
    provider_refund_id TEXT,
    checkout_url TEXT NOT NULL DEFAULT '',
    refunded_amount_minor INTEGER NOT NULL DEFAULT 0,
    failure_reason TEXT NOT NULL DEFAULT '',
    paid_at TEXT,
    refunded_at TEXT,
    cancelled_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_app_pay_provider_order ON app_payments(provider, provider_order_id) WHERE provider_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_app_pay_provider_payment ON app_payments(provider, provider_payment_id) WHERE provider_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_app_pay_status ON app_payments(status, created_at);
"""

MIGRATIONS: list[tuple[int, str]] = [(1, MIGRATION_1), (2, MIGRATION_2), (3, MIGRATION_3), (4, MIGRATION_4)]


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(str(get_db_path()), timeout=25, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 25000")
    return conn


@contextmanager
def get_db() -> Iterator[sqlite3.Connection]:
    conn = connect()
    try:
        yield conn
    finally:
        conn.close()


@contextmanager
def transaction() -> Iterator[sqlite3.Connection]:
    """Serialized write transaction on a dedicated connection."""
    with _DB_LOCK:
        conn = connect()
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()


def init_db() -> int:
    """Apply pending migrations and return the schema version."""
    with _DB_LOCK:
        conn = connect()
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
            conn.execute(
                "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)"
            )
            conn.commit()
            current = conn.execute("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations").fetchone()["v"]
            for version, script in MIGRATIONS:
                if version <= current:
                    continue
                conn.executescript(script)
                conn.execute(
                    "INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)", (version, now_iso())
                )
                conn.commit()
                current = version
            return int(current)
        finally:
            conn.close()


def get_schema_version() -> int:
    with get_db() as conn:
        row = conn.execute("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations").fetchone()
        return int(row["v"]) if row else 0


def row_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


def rows_dict(rows: list[sqlite3.Row]) -> list[dict[str, Any]]:
    return [dict(row) for row in rows]


def create_backup(destination: str | Path | None = None) -> Path:
    """Create a consistent SQLite online backup and return its path."""
    if destination:
        target_dir = Path(destination).expanduser().resolve()
    else:
        target_dir = get_default_backup_dir()
    target_dir.mkdir(parents=True, exist_ok=True)
    stamp = to_iso().replace(":", "").replace("-", "").replace("+0000", "Z")
    target = target_dir / f"cinemacast-{stamp}.db"
    source = connect()
    try:
        dest = sqlite3.connect(str(target))
        try:
            source.backup(dest)
        finally:
            dest.close()
    finally:
        source.close()
    return target


def list_backups(directory: str | Path | None = None) -> list[dict[str, Any]]:
    target = Path(directory).expanduser().resolve() if directory else get_default_backup_dir()
    if not target.exists():
        return []
    items = []
    for item in sorted(target.glob("cinemacast-*.db"), reverse=True):
        try:
            stat = item.stat()
            items.append({"name": item.name, "path": str(item), "size_bytes": stat.st_size, "modified_at": stat.st_mtime})
        except OSError:
            continue
    return items


def database_size() -> int:
    path = get_db_path()
    total = 0
    for suffix in ("", "-wal", "-shm"):
        candidate = Path(str(path) + suffix)
        if candidate.exists():
            total += candidate.stat().st_size
    return total


def data_dir_label() -> str:
    return str(get_data_dir())
