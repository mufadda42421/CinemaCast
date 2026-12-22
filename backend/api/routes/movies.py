"""Movie library endpoints: browse, inspect, prepare HLS, thumbnails and removal."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, Query
from fastapi.responses import FileResponse

from backend.api.deps import api_error, require_admin
from backend.api.schemas import MovieAddIn, PrepareIn
from backend.services import movie_manager
from backend.services.movie_manager import MovieError, SUPPORTED_EXTENSIONS

router = APIRouter(prefix="/api/movies", tags=["movies"], dependencies=[Depends(require_admin)])


def _movie_payload(movie: dict[str, Any]) -> dict[str, Any]:
    item = dict(movie)
    item["thumbnail_url"] = f"/api/movies/{item['id']}/thumbnail" if item.get("thumbnail_key") else None
    item["stream_ready"] = movie_manager.hls_ready(movie)
    job = movie_manager.get_job_status(int(item["id"]))
    item["job"] = job
    if job and job.get("status") == "running":
        item["hls_status"] = "running"
        item["hls_progress"] = job.get("progress", 0)
    return item


def _handle(exc: MovieError):
    raise api_error(exc.status_code, exc.code, exc.message) from exc


def _drive_roots() -> list[dict[str, str]]:
    roots: list[dict[str, str]] = []
    if os.name == "nt":
        for code in range(ord("A"), ord("Z") + 1):
            root = f"{chr(code)}:\\"
            if Path(root).exists():
                roots.append({"name": root, "path": root})
    else:
        roots.append({"name": "/", "path": "/"})
    return roots


@router.get("")
def list_movies() -> dict:
    return {"items": [_movie_payload(item) for item in movie_manager.list_movies()]}


@router.post("")
def add_movie(payload: MovieAddIn) -> dict:
    try:
        movie = movie_manager.add_movie(payload.path)
    except MovieError as exc:
        _handle(exc)
    return {"movie": _movie_payload(movie)}


@router.get("/browse")
def browse(path: str | None = Query(default=None)) -> dict:
    roots = _drive_roots()
    if path is None or not path.strip():
        current = Path.home()
    else:
        current = Path(path).expanduser()
    try:
        current = current.resolve()
        if not current.exists() or not current.is_dir():
            raise api_error(404, "directory_not_found", "This directory does not exist.")
        entries = list(current.iterdir())
    except PermissionError as exc:
        raise api_error(403, "permission_denied", "CinemaCast cannot read this directory.") from exc
    except OSError as exc:
        raise api_error(422, "directory_error", f"Cannot open directory: {exc}") from exc
    directories: list[dict[str, Any]] = []
    videos: list[dict[str, Any]] = []
    for entry in entries:
        try:
            if entry.is_dir():
                if entry.name.startswith("$") or entry.name == "System Volume Information":
                    continue
                directories.append({"name": entry.name, "path": str(entry)})
            elif entry.is_file() and entry.suffix.lower() in SUPPORTED_EXTENSIONS:
                videos.append({"name": entry.name, "path": str(entry), "size_bytes": entry.stat().st_size})
        except OSError:
            continue
    directories.sort(key=lambda item: item["name"].lower())
    videos.sort(key=lambda item: item["name"].lower())
    parent = str(current.parent) if current.parent != current else None
    return {
        "current": str(current),
        "parent": parent,
        "roots": roots,
        "directories": directories[:500],
        "videos": videos[:500],
        "truncated": len(directories) > 500 or len(videos) > 500,
    }


@router.get("/{movie_id}/thumbnail")
def thumbnail(movie_id: int):
    movie = movie_manager.get_movie(movie_id)
    if not movie:
        raise api_error(404, "movie_not_found", "Movie not found.")
    path = movie_manager.thumbnail_path(movie)
    if not path:
        raise api_error(404, "thumbnail_not_found", "No thumbnail is available for this movie.")
    return FileResponse(str(path), media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})


@router.post("/{movie_id}/prepare")
def prepare(movie_id: int, payload: PrepareIn) -> dict:
    try:
        result = movie_manager.prepare_movie(movie_id, payload.quality)
    except MovieError as exc:
        _handle(exc)
    movie = movie_manager.get_movie(movie_id)
    return {"result": result, "movie": _movie_payload(movie) if movie else None}


@router.get("/{movie_id}/status")
def movie_status(movie_id: int) -> dict:
    movie = movie_manager.get_movie(movie_id)
    if not movie:
        raise api_error(404, "movie_not_found", "Movie not found.")
    return {"movie": _movie_payload(movie)}


@router.delete("/{movie_id}")
def delete_movie(movie_id: int) -> dict:
    try:
        return movie_manager.remove_movie(movie_id)
    except MovieError as exc:
        _handle(exc)
