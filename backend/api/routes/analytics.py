"""Analytics summary and CSV export."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query, Response

from backend.api.deps import api_error, require_admin
from backend.services import analytics

router = APIRouter(prefix="/api/analytics", tags=["analytics"], dependencies=[Depends(require_admin)])


@router.get("")
def summary(
    date_from: str | None = Query(default=None),
    date_to: str | None = Query(default=None),
) -> dict:
    try:
        return analytics.get_summary(date_from, date_to)
    except ValueError as exc:
        raise api_error(422, "invalid_date_range", str(exc)) from exc


@router.get("/export")
def export(
    date_from: str | None = Query(default=None),
    date_to: str | None = Query(default=None),
) -> Response:
    try:
        summary_data = analytics.get_summary(date_from, date_to)
        csv_text = analytics.export_csv(date_from, date_to)
    except ValueError as exc:
        raise api_error(422, "invalid_date_range", str(exc)) from exc
    filename = f"cinemacast-analytics-{summary_data['range']['from']}-to-{summary_data['range']['to']}.csv"
    return Response(
        content=csv_text.encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store"},
    )
