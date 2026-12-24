"""Show billing, payment provider webhooks and revenue endpoints."""
from __future__ import annotations

import webbrowser
from typing import Any

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import HTMLResponse

from backend.api.deps import api_error, require_admin
from backend.api.schemas import CheckoutIn, RefundIn
from backend.core.config import now_iso
from backend.services import billing
from backend.services.billing import BillingError

router = APIRouter(prefix="/api/billing", tags=["billing"], dependencies=[Depends(require_admin)])
webhook_router = APIRouter(tags=["billing-webhooks"])


def _handle(exc: BillingError):
    raise api_error(exc.status_code, exc.code, exc.message, exc.extra or None) from exc


@router.get("/config")
def billing_config() -> dict[str, Any]:
    try:
        return billing.pricing_config()
    except BillingError as exc:
        _handle(exc)


@router.get("/shows")
def list_shows(hall_id: int | None = Query(default=None, gt=0)) -> dict[str, Any]:
    return {"items": billing.list_shows(hall_id=hall_id)}


@router.get("/shows/{qr_id}")
def get_show(qr_id: int) -> dict[str, Any]:
    summary = billing.summarize_show(qr_id, write=True)
    if not summary:
        raise api_error(404, "show_not_found", "QR show not found.")
    payments = billing.list_payments(show_id=summary["show_id"])
    return {"show": summary, "payments": payments, "config": billing.pricing_config()}


@router.post("/shows/{qr_id}/checkout")
def create_checkout(qr_id: int, payload: CheckoutIn) -> dict[str, Any]:
    try:
        return billing.create_checkout(qr_id, payload.plan, payload.currency, payload.viewers)
    except BillingError as exc:
        _handle(exc)


@router.get("/payments")
def list_payments(
    date_from: str | None = Query(default=None, max_length=10),
    date_to: str | None = Query(default=None, max_length=10),
    show_id: str | None = Query(default=None, max_length=64),
    plan: str | None = Query(default=None, max_length=32),
    status: str | None = Query(default=None, max_length=20),
) -> dict[str, Any]:
    return {"items": billing.list_payments(date_from, date_to, show_id, plan, status)}


@router.get("/payments/{payment_id}")
def payment_detail(payment_id: int) -> dict[str, Any]:
    try:
        return billing.get_payment(payment_id)
    except BillingError as exc:
        _handle(exc)


@router.post("/payments/{payment_id}/open")
def open_checkout(payment_id: int) -> dict[str, Any]:
    """Open the hosted provider checkout page in the operator's default browser."""
    try:
        payment = billing.get_payment(payment_id)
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
        return billing.verify_payment(payment_id)
    except BillingError as exc:
        _handle(exc)


@router.post("/payments/{payment_id}/cancel")
def cancel_payment(payment_id: int) -> dict[str, Any]:
    try:
        return billing.cancel_payment(payment_id)
    except BillingError as exc:
        _handle(exc)


@router.post("/payments/{payment_id}/refund")
def refund_payment(payment_id: int, payload: RefundIn) -> dict[str, Any]:
    try:
        return billing.refund_payment(payment_id, payload.reason)
    except BillingError as exc:
        _handle(exc)


@router.get("/payments/{payment_id}/receipt")
def payment_receipt(payment_id: int) -> Response:
    try:
        html = billing.receipt_html(payment_id)
    except BillingError as exc:
        _handle(exc)
    return HTMLResponse(html, headers={"Content-Disposition": f'inline; filename="cinemacast-receipt-{payment_id}.html"'})


@router.get("/dashboard")
def revenue_dashboard(
    date_from: str | None = Query(default=None, max_length=10),
    date_to: str | None = Query(default=None, max_length=10),
    show_id: str | None = Query(default=None, max_length=64),
    plan: str | None = Query(default=None, max_length=32),
) -> dict[str, Any]:
    return billing.revenue_dashboard(date_from, date_to, show_id, plan)


# ---------------------------------------------------------------------------
# Public endpoints used by payment providers (verified by signature, not admin token)


@webhook_router.post("/api/webhooks/razorpay")
async def razorpay_webhook(request: Request) -> dict[str, Any]:
    raw = await request.body()
    headers = {k.lower(): v for k, v in request.headers.items()}
    try:
        return billing.handle_webhook("razorpay", raw, headers)
    except BillingError as exc:
        _handle(exc)


@webhook_router.post("/api/webhooks/stripe")
async def stripe_webhook(request: Request) -> dict[str, Any]:
    raw = await request.body()
    headers = {k.lower(): v for k, v in request.headers.items()}
    try:
        return billing.handle_webhook("stripe", raw, headers)
    except BillingError as exc:
        _handle(exc)


@webhook_router.get("/api/billing/return")
def payment_return(tx: str = "", status: str = "") -> Response:
    """Simple page shown in the browser after a hosted checkout."""
    safe_tx = "".join(ch for ch in tx if ch.isalnum() or ch in "_-")[:48]
    if status == "cancelled":
        heading = "Payment cancelled"
        message = "No payment was taken. You can create a new checkout in CinemaCast."
    else:
        heading = "Payment received"
        message = "CinemaCast confirms payments on the server. Return to the CinemaCast app and press Verify payment."
    html_body = (
        "<!doctype html><html lang='en'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width,initial-scale=1'><title>CinemaCast payment</title>"
        "<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0b0e;color:#f3f3f4;font-family:Segoe UI,Arial,sans-serif;padding:24px}"
        ".card{max-width:440px;background:#1c1c21;border:1px solid rgba(255,255,255,.1);border-radius:20px;padding:28px;text-align:center}"
        "h1{font-size:20px;margin:0 0 8px}p{color:#a3a3ab;font-size:13px;line-height:1.6;margin:0}.tx{margin-top:14px;font-family:monospace;font-size:11px;color:#d6d6da}</style></head>"
        f"<body><div class='card'><h1>{heading}</h1><p>{message}</p>"
        + (f"<p class='tx'>Transaction: {safe_tx}</p>" if safe_tx else "")
        + f"<p class='tx'>Time: {now_iso()}</p></div></body></html>"
    )
    return HTMLResponse(html_body, headers={"Cache-Control": "no-store"})
