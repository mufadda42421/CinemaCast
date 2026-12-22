"""System log service. Access tokens and secrets are never stored in logs."""
from __future__ import annotations

import csv
import io
import json
import re
import sys
from datetime import timedelta
from typing import Any

from backend.core.config import now_iso, now_utc
from backend.core.database import get_db, transaction

LEVELS = ("DEBUG", "INFO", "WARNING", "ERROR")

_FORBIDDEN_DETAIL_KEYS = (
    "token",
    "session_token",
    "qr_token",
    "admin_token",
    "authorization",
    "cookie",
    "password",
    "secret",
    "token_hash",
    "qr_url",
    "url",
)
_REDACT_PATH = re.compile(r"/(m|stream)/[A-Za-z0-9_\-\.]+")


def _redact_text(text: str) -> str:
    return _REDACT_PATH.sub(lambda m: f"/{m.group(1)}/[redacted]", text)


def _sanitize(details: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(details, dict):
        return {}
    clean: dict[str, Any] = {}
    for key, value in details.items():
        lowered = str(key).lower()
        if any(secret in lowered for secret in _FORBIDDEN_DETAIL_KEYS):
            continue
        if isinstance(value, str):
            clean[str(key)] = _redact_text(value)[:500]
        elif isinstance(value, (int, float, bool)) or value is None:
            clean[str(key)] = value
        elif isinstance(value, (list, tuple)):
            clean[str(key)] = [str(v)[:120] for v in list(value)[:20]]
        else:
            clean[str(key)] = str(value)[:300]
    return clean


def log_event(
    level: str,
    category: str,
    message: str,
    details: dict[str, Any] | None = None,
    session_id: str | None = None,
) -> None:
    lvl = level.upper() if level.upper() in LEVELS else "INFO"
    safe_message = _redact_text(str(message))[:800]
    payload = json.dumps(_sanitize(details), ensure_ascii=False)
    try:
        with transaction() as conn:
            conn.execute(
                "INSERT INTO system_logs(timestamp, level, category, message, details, session_id) VALUES (?, ?, ?, ?, ?, ?)",
                (now_iso(), lvl, category[:40], safe_message, payload, session_id),
            )
    except Exception as exc:  # logging must never break the main operation
        print(f"[cinemacast-log-fallback] {lvl} {category}: {safe_message} ({exc})", file=sys.stderr)


def _serialize_row(row: Any) -> dict[str, Any]:
    item = dict(row)
    try:
        item["details"] = json.loads(item.get("details") or "{}")
    except (TypeError, ValueError):
        item["details"] = {}
    return item


def _where(
    q: str | None = None,
    level: str | None = None,
    category: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
) -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if q and q.strip():
        term = f"%{q.strip()}%"
        clauses.append("(message LIKE ? OR details LIKE ? OR category LIKE ? OR COALESCE(session_id, '') LIKE ?)")
        params += [term, term, term, term]
    if level and level.upper() in LEVELS:
        clauses.append("level = ?")
        params.append(level.upper())
    if category and category.strip() and category.lower() != "all":
        clauses.append("category = ?")
        params.append(category.strip())
    if date_from:
        clauses.append("substr(timestamp, 1, 10) >= ?")
        params.append(date_from[:10])
    if date_to:
        clauses.append("substr(timestamp, 1, 10) <= ?")
        params.append(date_to[:10])
    return (" WHERE " + " AND ".join(clauses)) if clauses else "", params


def query_logs(
    q: str | None = None,
    level: str | None = None,
    category: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    limit: int = 100,
    offset: int = 0,
) -> dict[str, Any]:
    limit = max(1, min(int(limit), 500))
    offset = max(0, int(offset))
    where, params = _where(q, level, category, date_from, date_to)
    with get_db() as conn:
        total = conn.execute(f"SELECT COUNT(*) AS c FROM system_logs{where}", params).fetchone()["c"]
        rows = conn.execute(
            f"SELECT * FROM system_logs{where} ORDER BY id DESC LIMIT ? OFFSET ?", params + [limit, offset]
        ).fetchall()
        categories = [r["category"] for r in conn.execute("SELECT DISTINCT category FROM system_logs ORDER BY category")]
    return {
        "items": [_serialize_row(r) for r in rows],
        "total": int(total),
        "limit": limit,
        "offset": offset,
        "categories": categories,
    }


def export_logs_csv(
    q: str | None = None,
    level: str | None = None,
    category: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
) -> str:
    where, params = _where(q, level, category, date_from, date_to)
    with get_db() as conn:
        rows = conn.execute(f"SELECT * FROM system_logs{where} ORDER BY id DESC LIMIT 20000", params).fetchall()
    buffer = io.StringIO()
    buffer.write("\ufeff")
    writer = csv.writer(buffer)
    writer.writerow(["timestamp", "level", "category", "message", "session_id", "details"])
    for row in rows:
        item = _serialize_row(row)
        writer.writerow(
            [
                item["timestamp"],
                item["level"],
                item["category"],
                item["message"],
                item.get("session_id") or "",
                json.dumps(item["details"], ensure_ascii=False),
            ]
        )
    return buffer.getvalue()


def clear_logs() -> int:
    with transaction() as conn:
        count = conn.execute("SELECT COUNT(*) AS c FROM system_logs").fetchone()["c"]
        conn.execute("DELETE FROM system_logs")
    return int(count)


def cleanup_old_logs(retention_days: int) -> int:
    cutoff = (now_utc() - timedelta(days=max(1, int(retention_days)))).isoformat(timespec="seconds")
    with transaction() as conn:
        cursor = conn.execute("DELETE FROM system_logs WHERE timestamp < ?", (cutoff,))
        return int(cursor.rowcount or 0)
