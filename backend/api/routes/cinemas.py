"""Cinema and hall configuration, active-movie selection and estimates."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse

from backend.api.deps import api_error, require_admin
from backend.api.schemas import ActiveMovieIn, CinemaIn, HallIn
from backend.core.config import now_iso
from backend.core.database import get_db, transaction
from backend.services import movie_manager, network_manager, qr_generator, streaming
from backend.services.logs import log_event
from backend.services.movie_manager import hls_ready

router = APIRouter(prefix="/api", tags=["cinemas"], dependencies=[Depends(require_admin)])


def _hall_payload(row: Any) -> dict[str, Any]:
    hall = dict(row)
    active = None
    if hall.get("active_movie_id"):
        with get_db() as conn:
            movie_row = conn.execute("SELECT * FROM movies WHERE id = ?", (hall["active_movie_id"],)).fetchone()
        if movie_row:
            movie = dict(movie_row)
            active = {
                "id": movie["id"],
                "title": movie["title"],
                "filename": movie["filename"],
                "hls_status": movie["hls_status"],
                "hls_quality": movie["hls_quality"],
                "stream_ready": hls_ready(movie),
            }
    hall["active_movie"] = active
    hall["estimate"] = network_manager.estimate_hall_requirements(hall)
    return hall


def _get_hall_row(hall_id: int) -> dict[str, Any]:
    with get_db() as conn:
        row = conn.execute("SELECT * FROM halls WHERE id = ?", (hall_id,)).fetchone()
    if not row:
        raise api_error(404, "hall_not_found", "Hall not found.")
    return dict(row)


def _hall_with_cinema(hall_id: int) -> dict[str, Any]:
    with get_db() as conn:
        row = conn.execute(
            "SELECT h.*, c.name AS cinema_name FROM halls h JOIN cinemas c ON c.id = h.cinema_id WHERE h.id = ?", (hall_id,)
        ).fetchone()
    if not row:
        raise api_error(404, "hall_not_found", "Hall not found.")
    payload = _hall_payload(row)
    payload["cinema_name"] = row["cinema_name"]
    return payload


# ---------------------------------------------------------------------------
# Cinemas


@router.get("/cinemas")
def list_cinemas() -> dict:
    with get_db() as conn:
        rows = conn.execute(
            "SELECT c.*, (SELECT COUNT(*) FROM halls h WHERE h.cinema_id = c.id) AS halls_count FROM cinemas c ORDER BY c.id ASC"
        ).fetchall()
    return {"items": [dict(r) for r in rows]}


@router.post("/cinemas")
def create_cinema(payload: CinemaIn) -> dict:
    timestamp = now_iso()
    with transaction() as conn:
        cursor = conn.execute("INSERT INTO cinemas(name, created_at, updated_at) VALUES (?, ?, ?)", (payload.name, timestamp, timestamp))
        cinema_id = int(cursor.lastrowid)
        row = conn.execute("SELECT * FROM cinemas WHERE id = ?", (cinema_id,)).fetchone()
    log_event("INFO", "config", "Cinema created", {"cinema_id": cinema_id, "name": payload.name})
    return {"cinema": dict(row)}


@router.put("/cinemas/{cinema_id}")
def update_cinema(cinema_id: int, payload: CinemaIn) -> dict:
    with transaction() as conn:
        row = conn.execute("SELECT * FROM cinemas WHERE id = ?", (cinema_id,)).fetchone()
        if not row:
            raise api_error(404, "cinema_not_found", "Cinema not found.")
        conn.execute("UPDATE cinemas SET name = ?, updated_at = ? WHERE id = ?", (payload.name, now_iso(), cinema_id))
        updated = conn.execute("SELECT * FROM cinemas WHERE id = ?", (cinema_id,)).fetchone()
    log_event("INFO", "config", "Cinema updated", {"cinema_id": cinema_id, "name": payload.name})
    return {"cinema": dict(updated)}


@router.delete("/cinemas/{cinema_id}")
def delete_cinema(cinema_id: int) -> dict:
    with get_db() as conn:
        row = conn.execute("SELECT * FROM cinemas WHERE id = ?", (cinema_id,)).fetchone()
        if not row:
            raise api_error(404, "cinema_not_found", "Cinema not found.")
        live = conn.execute(
            "SELECT COUNT(*) AS c FROM streaming_sessions s JOIN halls h ON h.id = s.hall_id WHERE h.cinema_id = ? AND s.status IN ('active', 'paused')",
            (cinema_id,),
        ).fetchone()["c"]
        hall_ids = [r["id"] for r in conn.execute("SELECT id FROM halls WHERE cinema_id = ?", (cinema_id,)).fetchall()]
    if live:
        raise api_error(409, "cinema_in_use", "This cinema has active viewers. End all sessions before deleting it.")
    for hall_id in hall_ids:
        qr_generator.revoke_hall_access(int(hall_id))
    with transaction() as conn:
        conn.execute("DELETE FROM cinemas WHERE id = ?", (cinema_id,))
    log_event("INFO", "config", "Cinema deleted", {"cinema_id": cinema_id, "name": row["name"], "halls_removed": len(hall_ids)})
    return {"deleted": True, "cinema_id": cinema_id}


# ---------------------------------------------------------------------------
# Halls


@router.get("/halls")
def list_halls(cinema_id: int | None = None) -> dict:
    query = "SELECT h.*, c.name AS cinema_name FROM halls h JOIN cinemas c ON c.id = h.cinema_id"
    params: list[Any] = []
    if cinema_id is not None:
        query += " WHERE h.cinema_id = ?"
        params.append(cinema_id)
    query += " ORDER BY h.cinema_id ASC, h.id ASC"
    with get_db() as conn:
        rows = conn.execute(query, params).fetchall()
    items = []
    for row in rows:
        payload = _hall_payload(row)
        payload["cinema_name"] = row["cinema_name"]
        items.append(payload)
    return {"items": items}


@router.post("/halls/estimate")
def estimate_hall(payload: HallIn) -> dict:
    return {"estimate": network_manager.estimate_hall_requirements(payload.model_dump())}


@router.post("/halls")
def create_hall(payload: HallIn) -> dict:
    if payload.cinema_id is None:
        raise api_error(422, "cinema_required", "Select the cinema for this hall.")
    timestamp = now_iso()
    with transaction() as conn:
        cinema = conn.execute("SELECT id FROM cinemas WHERE id = ?", (payload.cinema_id,)).fetchone()
        if not cinema:
            raise api_error(404, "cinema_not_found", "Cinema not found. Create the cinema first.")
        cursor = conn.execute(
            """
            INSERT INTO halls(cinema_id, name, width_m, length_m, height_m, capacity, wifi_ap_count, ap_models, wifi_frequency, network_interface, max_viewers, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                payload.cinema_id,
                payload.name,
                payload.width_m,
                payload.length_m,
                payload.height_m,
                payload.capacity,
                payload.wifi_ap_count,
                payload.ap_models,
                payload.wifi_frequency,
                payload.network_interface,
                payload.max_viewers,
                timestamp,
                timestamp,
            ),
        )
        hall_id = int(cursor.lastrowid)
    log_event("INFO", "config", "Hall created", {"hall_id": hall_id, "cinema_id": payload.cinema_id, "name": payload.name, "max_viewers": payload.max_viewers})
    return {"hall": _hall_with_cinema(hall_id)}


@router.get("/halls/{hall_id}")
def get_hall(hall_id: int) -> dict:
    return {"hall": _hall_with_cinema(hall_id)}


@router.put("/halls/{hall_id}")
def update_hall(hall_id: int, payload: HallIn) -> dict:
    current = _get_hall_row(hall_id)
    with transaction() as conn:
        conn.execute(
            """
            UPDATE halls SET name = ?, width_m = ?, length_m = ?, height_m = ?, capacity = ?, wifi_ap_count = ?,
                ap_models = ?, wifi_frequency = ?, network_interface = ?, max_viewers = ?, updated_at = ? WHERE id = ?
            """,
            (
                payload.name,
                payload.width_m,
                payload.length_m,
                payload.height_m,
                payload.capacity,
                payload.wifi_ap_count,
                payload.ap_models,
                payload.wifi_frequency,
                payload.network_interface,
                payload.max_viewers,
                now_iso(),
                hall_id,
            ),
        )
    log_event("INFO", "config", "Hall updated", {"hall_id": hall_id, "name": payload.name, "max_viewers": payload.max_viewers})
    return {"hall": _hall_with_cinema(hall_id), "max_viewers_changed": int(current["max_viewers"]) != payload.max_viewers}


@router.delete("/halls/{hall_id}")
def delete_hall(hall_id: int) -> dict:
    hall = _get_hall_row(hall_id)
    active = streaming.count_active_viewers(hall_id)
    if active:
        raise api_error(409, "hall_in_use", "This hall has active viewers. End all sessions before deleting it.")
    qr_generator.revoke_hall_access(hall_id)
    with transaction() as conn:
        conn.execute("DELETE FROM halls WHERE id = ?", (hall_id,))
    log_event("INFO", "config", "Hall deleted", {"hall_id": hall_id, "name": hall["name"]})
    return {"deleted": True, "hall_id": hall_id}


@router.post("/halls/{hall_id}/active-movie")
def set_active_movie(hall_id: int, payload: ActiveMovieIn) -> dict:
    hall = _get_hall_row(hall_id)
    if payload.movie_id is not None:
        movie = movie_manager.get_movie(payload.movie_id)
        if not movie:
            raise api_error(404, "movie_not_found", "Movie not found.")
        if not hls_ready(movie):
            raise api_error(409, "movie_not_ready", "Prepare the HLS stream for this movie before authorizing it for a hall.")
    if hall.get("active_movie_id") != payload.movie_id:
        ended = streaming.end_all_sessions("movie_changed", hall_id=hall_id)
        revoked = qr_generator.revoke_hall_access(hall_id)
        timestamp = now_iso()
        with transaction() as conn:
            conn.execute("UPDATE qr_sessions SET enabled = 0, revoked_at = COALESCE(revoked_at, ?) WHERE hall_id = ?", (timestamp, hall_id))
            conn.execute("UPDATE halls SET active_movie_id = ?, updated_at = ? WHERE id = ?", (payload.movie_id, timestamp, hall_id))
        log_event(
            "INFO",
            "movies",
            "Authorized streaming movie selected" if payload.movie_id is not None else "Authorized streaming movie cleared",
            {"hall_id": hall_id, "movie_id": payload.movie_id, "sessions_ended": ended, "qr_revoked": revoked},
        )
    return {"hall": _hall_with_cinema(hall_id)}
