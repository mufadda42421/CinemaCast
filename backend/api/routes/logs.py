"""System log query, export and clear endpoints."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query, Response

from backend.api.deps import api_error, require_admin
from backend.services import logs

router = APIRouter(prefix="/api/logs", tags=["logs"], dependencies=[Depends(require_admin)])


@router.get("")
def list_logs(
    q: str | None = Query(default=None, max_length=200),
    level: str | None = Query(default=None, max_length=20),
    category: str | None = Query(default=None, max_length=40),
    date_from: str | None = Query(default=None, max_length=10),
    date_to: str | None = Query(default=None, max_length=10),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> dict:
    return logs.query_logs(q=q, level=level, category=category, date_from=date_from, date_to=date_to, limit=limit, offset=offset)


@router.get("/export")
def export_logs(
    q: str | None = Query(default=None, max_length=200),
    level: str | None = Query(default=None, max_length=20),
    category: str | None = Query(default=None, max_length=40),
    date_from: str | None = Query(default=None, max_length=10),
    date_to: str | None = Query(default=None, max_length=10),
) -> Response:
    data = logs.export_logs_csv(q=q, level=level, category=category, date_from=date_from, date_to=date_to)
    return Response(
        content=data.encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="cinemacast-logs.csv"', "Cache-Control": "no-store"},
    )


@router.delete("")
def clear_logs(confirm: bool = Query(default=False)) -> dict:
    if not confirm:
        raise api_error(400, "confirmation_required", "Set confirm=true to clear all system logs.")
    cleared = logs.clear_logs()
    return {"cleared": cleared}
