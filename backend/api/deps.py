"""Shared API dependencies and error helpers."""
from __future__ import annotations

from typing import Any

from fastapi import HTTPException, Request

from backend.services.security import RateLimitError, verify_admin_token
from backend.services.streaming import ViewerError


def api_error(status_code: int, code: str, message: str, extra: dict[str, Any] | None = None, headers: dict[str, str] | None = None) -> HTTPException:
    detail: dict[str, Any] = {"code": code, "message": message}
    if extra:
        detail.update(extra)
    return HTTPException(status_code=status_code, detail=detail, headers=headers)


def get_client_ip(request: Request) -> str:
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def require_admin(request: Request) -> None:
    candidate = request.headers.get("x-admin-token")
    try:
        verify_admin_token(candidate, get_client_ip(request))
    except RateLimitError as exc:
        raise api_error(
            429,
            "rate_limited",
            "Too many failed admin authentication attempts. Wait and try again.",
            {"retry_after": exc.retry_after},
            {"Retry-After": str(exc.retry_after)},
        ) from exc
    except PermissionError as exc:
        raise api_error(401, "unauthorized", "Admin authentication is required.") from exc


def viewer_http_error(exc: ViewerError) -> HTTPException:
    headers = {}
    if exc.code == "rate_limited" and "retry_after" in exc.extra:
        headers["Retry-After"] = str(exc.extra["retry_after"])
    return api_error(exc.status_code, exc.code, exc.message, exc.extra, headers)
