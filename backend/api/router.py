"""Aggregate API router."""
from __future__ import annotations

from fastapi import APIRouter

from backend.api.routes import (
    access,
    analytics,
    billing,
    cinemas,
    dashboard,
    logs,
    movies,
    network,
    qr,
    security,
    settings,
    streaming,
    system,
    viewer,
    viewers,
)

api_router = APIRouter()
api_router.include_router(system.public_router)
api_router.include_router(billing.webhook_router)
api_router.include_router(viewer.router)
api_router.include_router(system.admin_router)
api_router.include_router(dashboard.router)
api_router.include_router(movies.router)
api_router.include_router(qr.router)
api_router.include_router(streaming.router)
api_router.include_router(cinemas.router)
api_router.include_router(network.router)
api_router.include_router(viewers.router)
api_router.include_router(security.router)
api_router.include_router(analytics.router)
api_router.include_router(logs.router)
api_router.include_router(settings.router)
api_router.include_router(billing.router)
api_router.include_router(access.router)
