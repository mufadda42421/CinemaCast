"""CinemaCast FastAPI application.

One process serves both:
  * the local admin API used by the desktop application (protected by a local admin token), and
  * the LAN mobile viewer site plus gated HLS streams (protected by signed QR access and sessions).
"""
from __future__ import annotations

import asyncio
import contextlib
import re
import traceback
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException

from backend.api.deps import get_client_ip, viewer_http_error
from backend.api.router import api_router
from backend.core import config
from backend.core.config import APP_NAME, APP_VERSION, get_data_dir, get_static_mobile_dir, now_iso
from backend.core.database import init_db
from backend.services import movie_manager, streaming, system_service
from backend.services.logs import log_event

MOBILE_CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; "
    "font-src 'self' data:; worker-src 'self' blob:; frame-ancestors 'none'; "
    "base-uri 'self'; form-action 'self'"
)


async def _sampler_loop() -> None:
    await asyncio.sleep(0.4)
    while True:
        try:
            await asyncio.to_thread(streaming.sweep_sessions)
            await asyncio.to_thread(streaming.record_sample)
            await asyncio.to_thread(system_service.maybe_run_periodic_maintenance)
        except asyncio.CancelledError:
            raise
        except Exception:  # keep the sampler alive; report the failure in logs
            print("[cinemacast-sampler] " + traceback.format_exc(limit=4), flush=True)
        await asyncio.sleep(2.0)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Pin the active launch configuration for this backend process.
    config.activate_db_path()
    config.set_active_port(config.get_runtime_port())
    try:
        (get_data_dir() / "startup_error.json").unlink(missing_ok=True)
    except OSError:
        pass
    init_db()
    # Create the local admin token and signing secret before the shell reads them.
    from backend.services.security import get_admin_token, get_secret

    get_admin_token()
    get_secret()
    movie_manager.startup_recovery()
    system_service.startup_tasks()
    sampler = asyncio.create_task(_sampler_loop(), name="cinemacast-sampler")
    app.state.sampler_task = sampler
    try:
        yield
    finally:
        sampler.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await sampler
        system_service.graceful_cleanup()


def _access_path_allowed(path: str) -> bool:
    """Paths that stay available while the app is locked."""
    if path.startswith("/api/access/") or path.startswith("/api/webhooks/") or path.startswith("/api/viewer/"):
        return True
    if path == "/api/system/shutdown":
        return True
    if re.fullmatch(r"/api/billing/shows/\d+/checkout", path):
        return True
    if re.fullmatch(r"/api/billing/payments/\d+/(open|verify|cancel)", path):
        return True
    return False


def _safe_path_for_log(request: Request) -> str:
    path = request.url.path
    parts = path.split("/")
    if len(parts) > 2 and parts[1] in ("m", "stream"):
        return "/" + parts[1] + "/[redacted]"
    return path[:200]


def create_app() -> FastAPI:
    application = FastAPI(
        title=APP_NAME,
        version=APP_VERSION,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )

    @application.middleware("http")
    async def access_gate(request: Request, call_next):
        """View-only mode: allow reads and unlock payments, block all other features."""
        method = request.method.upper()
        path = request.url.path
        if method not in ("GET", "HEAD", "OPTIONS") and path.startswith("/api/"):
            from backend.services import app_access

            if not _access_path_allowed(path) and not await asyncio.to_thread(app_access.is_unlocked):
                return JSONResponse(
                    status_code=402,
                    content={"detail": {
                        "code": "payment_required",
                        "message": "CinemaCast is in view-only mode. You can look around, but features are locked until payment. Unlock CinemaCast on the Unlock page.",
                        "unlock_required": True,
                    }},
                )
        return await call_next(request)

    application.add_middleware(
        CORSMiddleware,
        allow_origin_regex=r"^(http://localhost:\d+|http://127\.0\.0\.1:\d+|https?://tauri\.localhost|tauri://localhost)$",
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["X-Admin-Token", "Content-Type"],
    )

    @application.middleware("http")
    async def secure_headers(request: Request, call_next):
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
        response.headers.setdefault("Cross-Origin-Resource-Policy", "same-origin")
        response.headers.setdefault("Content-Security-Policy", MOBILE_CSP)
        if request.url.path.startswith("/api/") and "Cache-Control" not in response.headers:
            response.headers["Cache-Control"] = "no-store"
        return response

    @application.exception_handler(StarletteHTTPException)
    async def http_exception_handler(request: Request, exc: StarletteHTTPException):
        if isinstance(exc.detail, dict):
            detail = exc.detail
        else:
            detail = {"code": "http_error", "message": str(exc.detail)}
        return JSONResponse(status_code=exc.status_code, content={"detail": detail}, headers=exc.headers)

    @application.exception_handler(RequestValidationError)
    async def validation_exception_handler(request: Request, exc: RequestValidationError):
        errors = exc.errors()
        if errors:
            first = errors[0]
            location = ".".join(str(part) for part in first.get("loc", []) if part not in ("body", "query", "path"))
            message = f"{location}: {first.get('msg', 'Invalid value')}" if location else str(first.get("msg", "Invalid value"))
        else:
            message = "Invalid request."
        return JSONResponse(status_code=422, content={"detail": {"code": "validation_error", "message": message, "errors": [{"loc": list(e.get("loc", [])), "msg": e.get("msg", "")} for e in errors[:10]]}})

    @application.exception_handler(Exception)
    async def unhandled_exception_handler(request: Request, exc: Exception):
        log_event("ERROR", "server", "Unhandled backend error", {"path": _safe_path_for_log(request), "error": f"{type(exc).__name__}: {str(exc)[:300]}"})
        return JSONResponse(status_code=500, content={"detail": {"code": "internal_error", "message": "The backend hit an unexpected error. Check System Logs for details."}})

    application.include_router(api_router)

    @application.get("/stream/{token}/{filename}", include_in_schema=False)
    def stream_file(token: str, filename: str, request: Request):
        """Serve a gated HLS asset for an active viewing session."""
        try:
            content, media_type, _size = streaming.validate_stream_request(token, filename, get_client_ip(request))
        except streaming.ViewerError as exc:
            raise viewer_http_error(exc) from exc
        if isinstance(content, (bytes, bytearray)):
            return Response(content=bytes(content), media_type=media_type, headers={"Cache-Control": "no-store"})
        return FileResponse(str(content), media_type=media_type, headers={"Cache-Control": "no-store"})

    @application.get("/", include_in_schema=False)
    def root():
        return RedirectResponse(url="/mobile/", status_code=307)

    @application.get("/m/{token}", include_in_schema=False)
    def mobile_entry(token: str):
        index = get_static_mobile_dir() / "index.html"
        if not index.exists():
            return HTMLResponse(
                "<!doctype html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'><title>CinemaCast</title></head>"
                "<body style='background:#080D18;color:#E8F1FF;font-family:sans-serif;padding:32px;text-align:center'>"
                "<h1 style='color:#55DFFF'>CinemaCast</h1><p>The mobile viewer is not built yet. Run the CinemaCast build script.</p></body></html>",
                status_code=503,
                headers={"Cache-Control": "no-store", "Content-Security-Policy": MOBILE_CSP},
            )
        return FileResponse(str(index), media_type="text/html; charset=utf-8", headers={"Cache-Control": "no-store", "Content-Security-Policy": MOBILE_CSP})

    mobile_dir = get_static_mobile_dir()
    if not mobile_dir.exists():
        mobile_dir.mkdir(parents=True, exist_ok=True)
    application.mount("/mobile", StaticFiles(directory=str(mobile_dir), html=True, check_dir=False), name="mobile")

    application.state.uvicorn_server = None
    return application


app = create_app()
