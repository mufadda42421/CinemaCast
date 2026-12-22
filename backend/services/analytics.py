"""Daily analytics aggregates and CSV reports.

Only operational session data is stored. No customer identity is collected.
"""
from __future__ import annotations

import csv
import io
import json
from datetime import date, datetime, timedelta, timezone
from typing import Any

from backend.core.config import now_iso, now_utc, parse_iso
from backend.core.database import get_db, transaction


def day_key(value: datetime | str | None = None) -> str:
    if isinstance(value, str):
        return value[:10]
    return (value or now_utc()).astimezone(timezone.utc).strftime("%Y-%m-%d")


def parse_day(value: str | None, fallback: date) -> str:
    if not value:
        return fallback.isoformat()
    try:
        return date.fromisoformat(value[:10]).isoformat()
    except ValueError as exc:
        raise ValueError("Dates must use YYYY-MM-DD format.") from exc


def _ensure_day(conn: Any, day: str) -> None:
    conn.execute(
        "INSERT OR IGNORE INTO analytics(day, updated_at) VALUES (?, ?)",
        (day, now_iso()),
    )


def record_session_start(quality: str | None, when: datetime | None = None) -> None:
    day = day_key(when)
    with transaction() as conn:
        _ensure_day(conn, day)
        conn.execute(
            "UPDATE analytics SET sessions_started = sessions_started + 1, updated_at = ? WHERE day = ?",
            (now_iso(), day),
        )


def record_failure(count: int = 1, when: datetime | None = None) -> None:
    day = day_key(when)
    with transaction() as conn:
        _ensure_day(conn, day)
        conn.execute(
            "UPDATE analytics SET failures = failures + ?, updated_at = ? WHERE day = ?",
            (max(1, int(count)), now_iso(), day),
        )


def record_peak(viewers: int, when: datetime | None = None) -> None:
    day = day_key(when)
    with transaction() as conn:
        _ensure_day(conn, day)
        conn.execute(
            "UPDATE analytics SET peak_viewers = MAX(peak_viewers, ?), updated_at = ? WHERE day = ?",
            (max(0, int(viewers)), now_iso(), day),
        )


def record_session_end(
    started_at: str,
    ended_at: str | None,
    bytes_sent: int,
    quality: str | None,
    reason: str,
) -> None:
    start = parse_iso(started_at)
    end = parse_iso(ended_at) or now_utc()
    duration = max(0.0, (end - start).total_seconds()) if start else 0.0
    day = day_key(end)
    with transaction() as conn:
        _ensure_day(conn, day)
        row = conn.execute("SELECT quality_counts FROM analytics WHERE day = ?", (day,)).fetchone()
        try:
            counts = json.loads(row["quality_counts"] or "{}") if row else {}
        except (TypeError, ValueError):
            counts = {}
        if quality:
            counts[quality] = int(counts.get(quality, 0)) + 1
        conn.execute(
            """
            UPDATE analytics
            SET sessions_completed = sessions_completed + 1,
                viewing_seconds = viewing_seconds + ?,
                bandwidth_bytes = bandwidth_bytes + ?,
                expired_sessions = expired_sessions + ?,
                quality_counts = ?,
                updated_at = ?
            WHERE day = ?
            """,
            (
                duration,
                max(0, int(bytes_sent)),
                1 if reason == "expired" else 0,
                json.dumps(counts),
                now_iso(),
                day,
            ),
        )


def _resolve_range(date_from: str | None, date_to: str | None) -> tuple[str, str]:
    today = now_utc().date()
    start = parse_day(date_from, today - timedelta(days=29))
    end = parse_day(date_to, today)
    if start > end:
        raise ValueError("The start date must be before the end date.")
    span = (date.fromisoformat(end) - date.fromisoformat(start)).days
    if span > 3660:
        raise ValueError("The selected date range is too large.")
    return start, end


def get_summary(date_from: str | None = None, date_to: str | None = None) -> dict[str, Any]:
    start, end = _resolve_range(date_from, date_to)
    with get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM analytics WHERE day >= ? AND day <= ? ORDER BY day ASC", (start, end)
        ).fetchall()
        live = conn.execute(
            "SELECT COUNT(*) AS c, COALESCE(SUM(bytes_sent), 0) AS bytes FROM streaming_sessions WHERE status IN ('active', 'paused')"
        ).fetchone()

    daily: list[dict[str, Any]] = []
    quality_counts: dict[str, int] = {}
    sessions_started = sessions_completed = failures = expired = peak = 0
    viewing_seconds = 0.0
    bandwidth_bytes = 0
    for row in rows:
        started = int(row["sessions_started"])
        completed = int(row["sessions_completed"])
        seconds = float(row["viewing_seconds"])
        daily.append(
            {
                "day": row["day"],
                "sessions_started": started,
                "sessions_completed": completed,
                "viewing_seconds": round(seconds, 1),
                "viewing_minutes": round(seconds / 60.0, 1),
                "bandwidth_bytes": int(row["bandwidth_bytes"]),
                "peak_viewers": int(row["peak_viewers"]),
                "failures": int(row["failures"]),
                "expired_sessions": int(row["expired_sessions"]),
                "average_session_seconds": round(seconds / completed, 1) if completed else 0,
            }
        )
        sessions_started += started
        sessions_completed += completed
        viewing_seconds += seconds
        bandwidth_bytes += int(row["bandwidth_bytes"])
        peak = max(peak, int(row["peak_viewers"]))
        failures += int(row["failures"])
        expired += int(row["expired_sessions"])
        try:
            counts = json.loads(row["quality_counts"] or "{}")
            for key, value in counts.items():
                quality_counts[str(key)] = quality_counts.get(str(key), 0) + int(value)
        except (TypeError, ValueError):
            continue

    most_common = max(quality_counts.items(), key=lambda item: item[1])[0] if quality_counts else None
    quality_distribution = [
        {"quality": key, "sessions": value}
        for key, value in sorted(quality_counts.items(), key=lambda item: (-item[1], item[0]))
    ]
    return {
        "range": {"from": start, "to": end},
        "total_sessions": sessions_started,
        "completed_sessions": sessions_completed,
        "total_viewing_seconds": round(viewing_seconds, 1),
        "average_session_seconds": round(viewing_seconds / sessions_completed, 1) if sessions_completed else 0,
        "peak_concurrent_viewers": peak,
        "total_bandwidth_bytes": bandwidth_bytes,
        "connection_failures": failures,
        "expired_sessions": expired,
        "most_common_quality": most_common,
        "quality_distribution": quality_distribution,
        "daily": daily,
        "live_sessions": int(live["c"]) if live else 0,
        "live_bytes_not_yet_settled": int(live["bytes"]) if live else 0,
        "generated_at": now_iso(),
    }


def export_csv(date_from: str | None = None, date_to: str | None = None) -> str:
    summary = get_summary(date_from, date_to)
    buffer = io.StringIO()
    buffer.write("\ufeff")
    writer = csv.writer(buffer)
    writer.writerow(
        [
            "date",
            "sessions_started",
            "sessions_completed",
            "viewing_minutes",
            "bandwidth_bytes",
            "peak_viewers",
            "connection_failures",
            "expired_sessions",
            "average_session_seconds",
        ]
    )
    for row in summary["daily"]:
        writer.writerow(
            [
                row["day"],
                row["sessions_started"],
                row["sessions_completed"],
                row["viewing_minutes"],
                row["bandwidth_bytes"],
                row["peak_viewers"],
                row["failures"],
                row["expired_sessions"],
                row["average_session_seconds"],
            ]
        )
    return buffer.getvalue()
