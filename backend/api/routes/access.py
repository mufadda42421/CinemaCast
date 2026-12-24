"""App-wide view-only gate and one-time unlock endpoints."""
from __future__ import annotations

import webbrowser
from typing import Any

from fastapi import APIRouter, Depends

from backend.api.deps import api_error, require_admin
from backend.api.schemas import AccessCheckoutIn
from backend.services import app_access
from backend.services.billing import BillingError

router = APIRouter(prefix="/api/access", tags=["access"], dependencies=[Depends(require_admin)])


def _handle(exc: BillingError):
    raise api_error(exc.status_code, exc.code, exc.message, exc.extra or None) from exc


@router.get("/status")
def get_status() -> dict[str, Any]:
    return app_access.access_status()


@router.post("/checkout")
def create_checkout(payload: AccessCheckoutIn) -> dict[str, Any]:
    try:
        return app_access.create_checkout(payload.currency)
    except BillingError as exc:
        _handle(exc)


@router.get("/payments/{payment_id}")
def payment_detail(payment_id: int) -> dict[str, Any]:
    try:
        return app_access.get_payment(payment_id)
    except BillingError as exc:
        _handle(exc)


@router.post("/payments/{payment_id}/open")
def open_checkout(payment_id: int) -> dict[str, Any]:
    try:
        payment = app_access.get_payment(payment_id)
    except BillingError as exc:
        _handle(exc)
    url = str(payment.get("checkout_url") or "")
    if not url:
        raise api_error(409, "checkout_unavailable", "This payment has no checkout link. Create a new payment.")
    if payment["status"] != "pending":
        raise api_error(409, "checkout_closed", "This payment is no longer waiting for payment.")
    if not url.startswith("https://") and not url.startswith("http://"):
        raise api_error(409, "checkout_unavailable", "The checkout link is not valid.")
    opened = False
    try:
        opened = bool(webbrowser.open(url, new=2))
    except Exception:
        opened = False
    return {"opened": opened, "checkout_url": url}


@router.post("/payments/{payment_id}/verify")
def verify_payment(payment_id: int) -> dict[str, Any]:
    try:
        return app_access.verify_payment(payment_id)
    except BillingError as exc:
        _handle(exc)


@router.post("/payments/{payment_id}/cancel")
def cancel_payment(payment_id: int) -> dict[str, Any]:
    try:
        return app_access.cancel_payment(payment_id)
    except BillingError as exc:
        _handle(exc)
