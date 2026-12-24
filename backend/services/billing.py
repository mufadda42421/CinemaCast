"""Show-based billing engine and payment provider integration.

Two show-level plans exist and cannot be combined for the same show:

* ``unlimited_pass``  - one verified payment unlocks unlimited viewers for one show.
* ``pay_per_viewer``  - the owner pays for viewer slots in advance. Each unique
  billable viewer consumes one slot. Reconnects never create a second charge.

All money values are stored in minor units (paise / cents). Prices come from the
secure server environment (see ``pricing_config``); the frontend never sends an
amount. Payments are unlocked only after a signed provider webhook or an
authoritative server-side provider query confirms the payment.

Provider credentials are read from environment variables only and are never
exposed through the API, the desktop app or the mobile player.
"""
from __future__ import annotations

import hashlib
import hmac
import html
import json
import os
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any

from backend.core.config import now_iso, now_utc, parse_iso
from backend.core.database import get_db, transaction
from backend.services.logs import log_event
from backend.services.security import hash_token
from backend.services.settings import get_setting

PLAN_PPV = "pay_per_viewer"
PLAN_PASS = "unlimited_pass"
PLANS = (PLAN_PPV, PLAN_PASS)
CURRENCIES = ("INR", "USD")

STATUS_LABELS: dict[str, str] = {
    "not_paid": "Not Paid",
    "awaiting_payment": "Awaiting Payment",
    "payment_verified": "Payment Verified",
    "active": "Active",
    "completed": "Completed",
    "expired": "Expired",
    "payment_failed": "Payment Failed",
}

PAYMENT_STATUS_LABELS: dict[str, str] = {
    "pending": "Awaiting Payment",
    "success": "Paid",
    "failed": "Payment Failed",
    "cancelled": "Cancelled",
    "refunded": "Refunded",
}

PLAN_LABELS = {PLAN_PPV: "Pay Per Viewer", PLAN_PASS: "Unlimited Show Pass"}
PROVIDER_FOR_CURRENCY = {"INR": "razorpay", "USD": "stripe"}

# Default prices in minor units. INR and USD are independent listed prices; there
# is no currency conversion.
DEFAULT_PRICES_MINOR: dict[str, dict[str, int]] = {
    "INR": {PLAN_PPV: 5000, PLAN_PASS: 49900},
    "USD": {PLAN_PPV: 50, PLAN_PASS: 490},
}

PRICE_ENV_KEYS: dict[tuple[str, str], str] = {
    ("INR", PLAN_PPV): "CINEMACAST_PRICE_INR_PAY_PER_VIEWER",
    ("INR", PLAN_PASS): "CINEMACAST_PRICE_INR_UNLIMITED_PASS",
    ("USD", PLAN_PPV): "CINEMACAST_PRICE_USD_PAY_PER_VIEWER",
    ("USD", PLAN_PASS): "CINEMACAST_PRICE_USD_UNLIMITED_PASS",
}

CURRENCY_SYMBOLS = {"INR": "₹", "USD": "$"}

WEBHOOK_TOLERANCE_SECONDS = 300
CHECKOUT_REUSE_SECONDS = 30 * 60
MAX_VIEWERS_PER_PURCHASE = 10000


class BillingError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 400, extra: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.extra = extra or {}


# ---------------------------------------------------------------------------
# Secure server configuration


def _parse_price_env(name: str, default_minor: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default_minor
    try:
        major = Decimal(raw)
    except InvalidOperation as exc:
        raise BillingError("invalid_pricing_config", f"{name} must be a number.", 503) from exc
    minor = int((major * 100).to_integral_value())
    if minor <= 0 or minor > 100_000_000:
        raise BillingError("invalid_pricing_config", f"{name} is out of the allowed range.", 503)
    return minor


def prices_minor(currency: str, plan: str) -> int:
    currency = currency.upper()
    plan = plan.lower()
    if (currency, plan) not in PRICE_ENV_KEYS:
        raise BillingError("invalid_plan", "Unknown plan or currency.", 422)
    return _parse_price_env(PRICE_ENV_KEYS[(currency, plan)], DEFAULT_PRICES_MINOR[currency][plan])


def _env(name: str) -> str:
    return os.environ.get(name, "").strip()


def provider_credentials(provider: str) -> dict[str, str]:
    """Return provider configuration from the environment. Never returned by the API."""
    if provider == "razorpay":
        return {
            "key_id": _env("CINEMACAST_RAZORPAY_KEY_ID"),
            "key_secret": _env("CINEMACAST_RAZORPAY_KEY_SECRET"),
            "webhook_secret": _env("CINEMACAST_RAZORPAY_WEBHOOK_SECRET"),
            "api_base": _env("CINEMACAST_RAZORPAY_API_BASE") or "https://api.razorpay.com",
        }
    if provider == "stripe":
        return {
            "secret_key": _env("CINEMACAST_STRIPE_SECRET_KEY"),
            "webhook_secret": _env("CINEMACAST_STRIPE_WEBHOOK_SECRET"),
            "api_base": _env("CINEMACAST_STRIPE_API_BASE") or "https://api.stripe.com",
        }
    return {}


def public_base_url() -> str:
    return _env("CINEMACAST_PUBLIC_BASE_URL").rstrip("/")


def _provider_ready(provider: str) -> tuple[bool, list[str]]:
    creds = provider_credentials(provider)
    missing: list[str] = []
    if provider == "razorpay":
        for env_name, key in (
            ("CINEMACAST_RAZORPAY_KEY_ID", "key_id"),
            ("CINEMACAST_RAZORPAY_KEY_SECRET", "key_secret"),
            ("CINEMACAST_RAZORPAY_WEBHOOK_SECRET", "webhook_secret"),
        ):
            if not creds.get(key):
                missing.append(env_name)
    elif provider == "stripe":
        for env_name, key in (
            ("CINEMACAST_STRIPE_SECRET_KEY", "secret_key"),
            ("CINEMACAST_STRIPE_WEBHOOK_SECRET", "webhook_secret"),
        ):
            if not creds.get(key):
                missing.append(env_name)
    if not public_base_url():
        missing.append("CINEMACAST_PUBLIC_BASE_URL")
    return (len(missing) == 0, missing)


def pricing_config() -> dict[str, Any]:
    currencies: dict[str, Any] = {}
    for currency in CURRENCIES:
        provider = PROVIDER_FOR_CURRENCY[currency]
        ready, _missing = _provider_ready(provider)
        currencies[currency] = {
            "currency": currency,
            "symbol": CURRENCY_SYMBOLS[currency],
            "label": "India (INR)" if currency == "INR" else "International (USD)",
            "provider": provider,
            "provider_ready": ready,
            "pay_per_viewer_minor": prices_minor(currency, PLAN_PPV),
            "unlimited_pass_minor": prices_minor(currency, PLAN_PASS),
        }
    return {
        "currencies": currencies,
        "plans": {
            PLAN_PPV: {"id": PLAN_PPV, "label": PLAN_LABELS[PLAN_PPV], "describes": "Per unique billable viewer"},
            PLAN_PASS: {"id": PLAN_PASS, "label": PLAN_LABELS[PLAN_PASS], "describes": "Unlimited viewers for one show"},
        },
        "viewer_identity": get_setting("billing_viewer_identity"),
        "webhook_paths": {"razorpay": "/api/webhooks/razorpay", "stripe": "/api/webhooks/stripe"},
        "notes": [
            "CinemaCast is free to download. Each show uses one paid plan.",
            "INR and USD prices are set separately in the server environment. No currency conversion is applied.",
            "Payments unlock only after a signed provider webhook or server-side verification.",
        ],
    }


def _http_json(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: int = 25,
) -> dict[str, Any]:
    """Small JSON HTTP client for provider APIs (overridable in tests)."""
    request = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - fixed provider URLs
            raw = response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
        try:
            detail = json.loads(raw).get("error", {}).get("description") or raw[:200]
        except (ValueError, AttributeError):
            detail = raw[:200]
        raise BillingError("provider_error", f"The payment provider rejected the request: {detail or exc.code}", 502) from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise BillingError("provider_unavailable", "The payment provider cannot be reached right now. Try again.", 503) from exc
    try:
        parsed = json.loads(raw or "{}")
    except ValueError as exc:
        raise BillingError("provider_error", "The payment provider returned an unreadable response.", 502) from exc
    return parsed if isinstance(parsed, dict) else {}


def _razorpay_auth(creds: dict[str, str]) -> dict[str, str]:
    import base64

    token = base64.b64encode(f"{creds['key_id']}:{creds['key_secret']}".encode()).decode()
    return {"Authorization": f"Basic {token}", "Content-Type": "application/json", "Accept": "application/json"}


def _stripe_headers(creds: dict[str, str]) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {creds['secret_key']}",
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
    }


def _provider_create_checkout(payment: dict[str, Any], show: dict[str, Any]) -> tuple[str, str]:
    """Create a hosted provider checkout. Returns (provider order/session id, checkout URL)."""
    provider = payment["provider"]
    base = public_base_url()
    description = f"CinemaCast {PLAN_LABELS[payment['plan']]}"
    if payment["plan"] == PLAN_PPV:
        description += f" - {payment['viewers_covered']} viewer slot(s)"
    return_url = f"{base}/api/billing/return?tx={urllib.parse.quote(payment['transaction_id'])}"
    if provider == "razorpay":
        creds = provider_credentials("razorpay")
        payload = {
            "amount": int(payment["amount_minor"]),
            "currency": "INR",
            "description": f"{description} - show {show.get('show_id', '')}",
            "reference_id": payment["transaction_id"],
            "callback_url": return_url,
            "callback_method": "get",
            "notes": {"transaction_id": payment["transaction_id"], "show_id": str(show.get("show_id", ""))},
            "expire_by": int(time.time()) + 1800,
        }
        response = _http_json(
            "POST",
            f"{creds['api_base']}/v1/payment_links",
            headers=_razorpay_auth(creds),
            body=json.dumps(payload).encode("utf-8"),
        )
        order_id = str(response.get("id") or "")
        checkout_url = str(response.get("short_url") or "")
        if not order_id or not checkout_url:
            raise BillingError("provider_error", "The payment provider did not return a checkout link.", 502)
        return order_id, checkout_url
    if provider == "stripe":
        creds = provider_credentials("stripe")
        form = {
            "mode": "payment",
            "success_url": f"{return_url}&status=success",
            "cancel_url": f"{return_url}&status=cancelled",
            "client_reference_id": payment["transaction_id"],
            "line_items[0][quantity]": "1",
            "line_items[0][price_data][currency]": payment["currency"].lower(),
            "line_items[0][price_data][unit_amount]": str(int(payment["amount_minor"])),
            "line_items[0][price_data][product_data][name]": description,
            "metadata[transaction_id]": payment["transaction_id"],
            "metadata[show_id]": str(show.get("show_id", "")),
            "payment_intent_data[metadata][transaction_id]": payment["transaction_id"],
        }
        response = _http_json(
            "POST",
            f"{creds['api_base']}/v1/checkout/sessions",
            headers=_stripe_headers(creds),
            body=urllib.parse.urlencode(form).encode("utf-8"),
        )
        session_id = str(response.get("id") or "")
        checkout_url = str(response.get("url") or "")
        if not session_id or not checkout_url:
            raise BillingError("provider_error", "The payment provider did not return a checkout link.", 502)
        return session_id, checkout_url
    raise BillingError("provider_error", "Unsupported payment provider.", 500)


def _provider_query_checkout(payment: dict[str, Any]) -> dict[str, Any]:
    """Ask the provider for the authoritative state of a checkout."""
    provider = payment["provider"]
    order_id = str(payment.get("provider_order_id") or "")
    if not order_id:
        raise BillingError("payment_not_found", "This payment has no provider reference.", 409)
    if provider == "razorpay":
        creds = provider_credentials("razorpay")
        link = _http_json("GET", f"{creds['api_base']}/v1/payment_links/{urllib.parse.quote(order_id)}", headers=_razorpay_auth(creds))
        status = str(link.get("status") or "")
        payment_id = ""
        amount_paid = int(link.get("amount_paid") or 0)
        paid_at = None
        if status == "paid":
            paid_at = now_iso()
            # Razorpay exposes payments of a paid link through the payments API.
            try:
                payments = _http_json(
                    "GET",
                    f"{creds['api_base']}/v1/payments?payment_link_id={urllib.parse.quote(order_id)}",
                    headers=_razorpay_auth(creds),
                )
                items = payments.get("items") or []
                for item in items:
                    if item.get("status") == "captured" and int(item.get("amount") or 0) >= int(payment["amount_minor"]):
                        payment_id = str(item.get("id") or "")
                        amount_paid = int(item.get("amount") or amount_paid)
                        break
            except BillingError:
                payment_id = ""
        return {
            "state": {"paid": "success", "expired": "expired", "cancelled": "cancelled", "partially_paid": "partial"}.get(status, "pending"),
            "provider_payment_id": payment_id,
            "amount_paid": amount_paid,
            "currency": str(link.get("currency") or "").upper(),
            "paid_at": paid_at,
        }
    if provider == "stripe":
        creds = provider_credentials("stripe")
        session = _http_json("GET", f"{creds['api_base']}/v1/checkout/sessions/{urllib.parse.quote(order_id)}", headers=_stripe_headers(creds))
        status = str(session.get("status") or "")
        payment_status = str(session.get("payment_status") or "")
        if status == "complete" and payment_status in ("paid", "no_payment_required"):
            state = "success"
        elif status == "expired":
            state = "cancelled"
        else:
            state = "pending"
        return {
            "state": state,
            "provider_payment_id": str(session.get("payment_intent") or ""),
            "amount_paid": int(session.get("amount_total") or 0),
            "currency": str(session.get("currency") or "").upper(),
            "paid_at": now_iso() if state == "success" else None,
        }
    raise BillingError("provider_error", "Unsupported payment provider.", 500)


def _provider_refund(payment: dict[str, Any], reason: str) -> str:
    provider = payment["provider"]
    payment_ref = str(payment.get("provider_payment_id") or "")
    if not payment_ref:
        raise BillingError("refund_unavailable", "The provider payment reference is missing, so a refund cannot be sent.", 409)
    if provider == "razorpay":
        creds = provider_credentials("razorpay")
        response = _http_json(
            "POST",
            f"{creds['api_base']}/v1/payments/{urllib.parse.quote(payment_ref)}/refund",
            headers=_razorpay_auth(creds),
            body=json.dumps({"amount": int(payment["amount_minor"]), "notes": {"reason": reason[:120]}}).encode("utf-8"),
        )
        return str(response.get("id") or "")
    if provider == "stripe":
        creds = provider_credentials("stripe")
        response = _http_json(
            "POST",
            f"{creds['api_base']}/v1/refunds",
            headers=_stripe_headers(creds),
            body=urllib.parse.urlencode({"payment_intent": payment_ref, "reason": "requested_by_customer"}).encode("utf-8"),
        )
        return str(response.get("id") or "")
    raise BillingError("provider_error", "Unsupported payment provider.", 500)


def _provider_cancel(payment: dict[str, Any]) -> bool:
    """Best-effort provider-side cancellation of an unpaid checkout."""
    provider = payment["provider"]
    order_id = str(payment.get("provider_order_id") or "")
    if not order_id:
        return False
    try:
        if provider == "razorpay":
            creds = provider_credentials("razorpay")
            _http_json(
                "POST",
                f"{creds['api_base']}/v1/payment_links/{urllib.parse.quote(order_id)}/cancel",
                headers=_razorpay_auth(creds),
                body=b"{}",
            )
            return True
        if provider == "stripe":
            creds = provider_credentials("stripe")
            _http_json(
                "POST",
                f"{creds['api_base']}/v1/checkout/sessions/{urllib.parse.quote(order_id)}/expire",
                headers=_stripe_headers(creds),
                body=b"",
            )
            return True
    except BillingError:
        return False
    return False


# ---------------------------------------------------------------------------
# Show state and status derivation


def viewer_key_for(device_hash: str, client_ip: str) -> str:
    """Stable, privacy-safe identity for one billable viewer.

    The rule comes from the server setting ``billing_viewer_identity``:
    ``device_ip`` (default) uses the device cookie and the client IP address,
    ``device`` uses only the device cookie. The raw IP is never stored.
    """
    identity = str(get_setting("billing_viewer_identity") or "device_ip")
    material = f"{device_hash}|{client_ip}" if identity == "device_ip" else f"{device_hash}|device"
    return hash_token("billing:" + material)


def _show_row(conn: Any, qr_id: int) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM qr_sessions WHERE id = ?", (qr_id,)).fetchone()
    return dict(row) if row else None


def _show_row_by_show_id(conn: Any, show_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM qr_sessions WHERE show_id = ?", (show_id,)).fetchone()
    return dict(row) if row else None


def _paid_totals(conn: Any, qr_id: int) -> dict[str, int]:
    rows = conn.execute(
        "SELECT plan, viewers_covered, amount_minor FROM billing_payments WHERE qr_session_id = ? AND status = 'success'",
        (qr_id,),
    ).fetchall()
    pass_paid = 0
    ppv_slots = 0
    amount = 0
    for row in rows:
        amount += int(row["amount_minor"] or 0)
        if row["plan"] == PLAN_PASS:
            pass_paid += 1
        elif row["plan"] == PLAN_PPV:
            ppv_slots += int(row["viewers_covered"] or 0)
    return {"pass_payments": pass_paid, "ppv_slots": ppv_slots, "amount_minor": amount}


def _derive_status(show: dict[str, Any], paid: dict[str, int], pending: bool, failed: bool, any_viewer: bool, active_viewers: int, now: datetime) -> str:
    plan = show.get("billing_plan") or ""
    if show.get("show_ended_at"):
        return "completed" if (plan and (paid["pass_payments"] > 0 or paid["ppv_slots"] > 0 or any_viewer)) else "expired"
    expires = datetime.fromtimestamp(int(show["exp"]), tz=timezone.utc) if show.get("exp") else None
    if expires and now >= expires:
        return "expired"
    if not plan:
        return "not_paid"
    billable = int(show.get("billable_viewers") or 0)
    if plan == PLAN_PASS:
        satisfied = paid["pass_payments"] > 0
        covered = True
    else:
        satisfied = paid["ppv_slots"] > 0
        covered = billable <= paid["ppv_slots"]
    if not satisfied:
        if pending and not failed:
            return "awaiting_payment"
        if failed:
            return "payment_failed"
        return "awaiting_payment"
    if not covered:
        if pending and not failed:
            return "awaiting_payment"
        if failed:
            return "payment_failed"
        return "awaiting_payment"
    if active_viewers > 0 or any_viewer:
        return "active"
    return "payment_verified"


def summarize_show(qr_id: int, write: bool = True) -> dict[str, Any] | None:
    """Compute the billing state of a show and optionally store it on the row."""
    now = now_utc()
    with transaction() as conn:
        show = _show_row(conn, qr_id)
        if not show:
            return None
        paid = _paid_totals(conn, qr_id)
        billable = int(conn.execute("SELECT COUNT(*) AS c FROM show_billable_viewers WHERE qr_session_id = ?", (qr_id,)).fetchone()["c"])
        latest = conn.execute(
            "SELECT * FROM billing_payments WHERE qr_session_id = ? ORDER BY id DESC LIMIT 1", (qr_id,)
        ).fetchone()
        latest = dict(latest) if latest else None
        pending_payment = conn.execute(
            "SELECT id, transaction_id, provider, currency, amount_minor, plan, viewers_covered, provider_order_id FROM billing_payments WHERE qr_session_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
            (qr_id,),
        ).fetchone()
        pending_payment = dict(pending_payment) if pending_payment else None
        latest_failed = bool(latest and latest["status"] == "failed")
        any_viewer = conn.execute("SELECT 1 FROM streaming_sessions WHERE qr_session_id = ? LIMIT 1", (qr_id,)).fetchone() is not None
        active_viewers = int(
            conn.execute("SELECT COUNT(*) AS c FROM streaming_sessions WHERE qr_session_id = ? AND status IN ('active', 'paused')", (qr_id,)).fetchone()["c"]
        )
        shown = dict(show)
        shown["billable_viewers"] = billable
        status = _derive_status(shown, paid, pending_payment is not None, latest_failed, any_viewer, active_viewers, now)
        plan = show.get("billing_plan") or ""
        prepaid = paid["pass_payments"] if plan == PLAN_PASS else paid["ppv_slots"]
        if write:
            conn.execute(
                """
                UPDATE qr_sessions SET billable_viewers = ?, prepaid_viewers = ?, amount_charged_minor = ?,
                    payment_status = ?, last_payment_id = ?, show_started_at = COALESCE(show_started_at, ?)
                WHERE id = ?
                """,
                (billable, int(prepaid), int(paid["amount_minor"]), status, latest["id"] if latest else None, show.get("created_at") or now_iso(), qr_id),
            )
    return {
        "show_id": show.get("show_id") or "",
        "qr_id": int(show["id"]),
        "billing_plan": plan,
        "billing_plan_label": PLAN_LABELS.get(plan, ""),
        "billing_currency": show.get("billing_currency") or "",
        "payment_status": status,
        "payment_status_label": STATUS_LABELS.get(status, status),
        "billable_viewers": billable,
        "prepaid_viewers": int(prepaid),
        "unlimited_viewers": plan == PLAN_PASS and paid["pass_payments"] > 0,
        "amount_charged_minor": int(paid["amount_minor"]),
        "unit_amount_minor": int(show.get("unit_amount_minor") or 0),
        "pass_amount_minor": int(show.get("pass_amount_minor") or 0),
        "show_started_at": show.get("show_started_at") or show.get("created_at"),
        "show_ended_at": show.get("show_ended_at"),
        "expires_at": datetime.fromtimestamp(int(show["exp"]), tz=timezone.utc).isoformat(timespec="seconds") if show.get("exp") else None,
        "active_viewers": active_viewers,
        "pending_payment": _serialize_pending(pending_payment),
        "latest_payment": _serialize_payment(latest) if latest else None,
        "last_transaction_id": latest["transaction_id"] if latest else None,
        "remaining_viewer_slots": None if plan == PLAN_PASS else max(0, paid["ppv_slots"] - billable),
        "currency_symbol": CURRENCY_SYMBOLS.get(show.get("billing_currency") or "", ""),
    }


def _serialize_pending(row: dict[str, Any] | None) -> dict[str, Any] | None:
    if not row:
        return None
    return {
        "id": int(row["id"]),
        "transaction_id": row["transaction_id"],
        "provider": row["provider"],
        "currency": row["currency"],
        "amount_minor": int(row["amount_minor"]),
        "plan": row["plan"],
        "viewers_covered": int(row["viewers_covered"] or 0),
        "checkout_url_available": bool(row.get("provider_order_id")),
    }


def check_viewer_admission(qr_id: int, viewer_key: str) -> dict[str, Any]:
    """Decide whether a new viewer session may start for this show.

    Raises ``BillingError`` with code ``payment_required`` when the show is not
    paid or all paid viewer slots are used. A returning viewer (same viewer key)
    is always admitted without a new charge, even when the show is full.
    """
    summary = summarize_show(qr_id, write=True)
    if not summary:
        raise BillingError("access_invalid", "This show is not valid.", 404)
    plan = summary["billing_plan"]
    if not plan:
        raise BillingError("payment_required", "This show has not been paid for yet. Ask cinema staff to activate the show.", 402)
    with get_db() as conn:
        already = conn.execute(
            "SELECT 1 FROM show_billable_viewers WHERE qr_session_id = ? AND viewer_key = ?", (qr_id, viewer_key)
        ).fetchone()
    if plan == PLAN_PASS:
        if not summary["unlimited_viewers"]:
            raise BillingError("payment_required", "The Unlimited Show Pass for this show is not paid yet. Ask cinema staff.", 402)
        return {"allowed": True, "is_new": already is None, "plan": PLAN_PASS}
    if already is not None:
        return {"allowed": True, "is_new": False, "plan": PLAN_PPV}
    if summary["billable_viewers"] >= summary["prepaid_viewers"]:
        raise BillingError(
            "payment_required",
            "All paid viewer slots for this show are in use. Ask cinema staff to add more viewer slots.",
            402,
            {"billable_viewers": summary["billable_viewers"], "paid_viewers": summary["prepaid_viewers"]},
        )
    return {"allowed": True, "is_new": True, "plan": PLAN_PPV}


def record_viewer_join(qr_id: int, viewer_key: str, session_id: str) -> dict[str, Any]:
    """Record a unique billable viewer once. Reconnects are no-ops."""
    now = now_iso()
    inserted = False
    with transaction() as conn:
        show = _show_row(conn, qr_id)
        if not show:
            raise BillingError("access_invalid", "This show is not valid.", 404)
        if not conn.execute(
            "SELECT 1 FROM show_billable_viewers WHERE qr_session_id = ? AND viewer_key = ?", (qr_id, viewer_key)
        ).fetchone():
            conn.execute(
                "INSERT INTO show_billable_viewers(qr_session_id, show_id, viewer_key, first_session_id, billed_at, unit_amount_minor) VALUES (?, ?, ?, ?, ?, ?)",
                (qr_id, show.get("show_id") or "", viewer_key, session_id, now, int(show.get("unit_amount_minor") or 0)),
            )
            inserted = True
            conn.execute("UPDATE qr_sessions SET show_started_at = COALESCE(show_started_at, ?) WHERE id = ?", (now, qr_id))
    summary = summarize_show(qr_id, write=True)
    if inserted:
        log_event("INFO", "billing", "Unique viewer counted for show", {"qr_session_id": qr_id, "show_id": (summary or {}).get("show_id"), "session_id": session_id})
    return {"counted": inserted, "show": summary}


def end_show(qr_id: int) -> None:
    """Mark a show as ended when its QR code is revoked or replaced."""
    with transaction() as conn:
        conn.execute("UPDATE qr_sessions SET show_ended_at = COALESCE(show_ended_at, ?) WHERE id = ?", (now_iso(), qr_id))
        for row in conn.execute("SELECT id FROM billing_payments WHERE qr_session_id = ? AND status = 'pending'", (qr_id,)).fetchall():
            conn.execute(
                "UPDATE billing_payments SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
                (now_iso(), now_iso(), int(row["id"])),
            )
    summarize_show(qr_id, write=True)


# ---------------------------------------------------------------------------
# Payments: serialization, checkout, verification


def _serialize_payment(row: dict[str, Any] | None) -> dict[str, Any] | None:
    if not row:
        return None
    return {
        "id": int(row["id"]),
        "transaction_id": row["transaction_id"],
        "qr_session_id": int(row["qr_session_id"]),
        "show_id": row["show_id"],
        "plan": row["plan"],
        "plan_label": PLAN_LABELS.get(row["plan"], row["plan"]),
        "provider": row["provider"],
        "currency": row["currency"],
        "currency_symbol": CURRENCY_SYMBOLS.get(row["currency"], ""),
        "amount_minor": int(row["amount_minor"]),
        "viewers_covered": int(row["viewers_covered"] or 0),
        "status": row["status"],
        "status_label": PAYMENT_STATUS_LABELS.get(row["status"], row["status"]),
        "provider_order_id": row.get("provider_order_id") or "",
        "provider_payment_id": row.get("provider_payment_id") or "",
        "provider_refund_id": row.get("provider_refund_id") or "",
        "refunded_amount_minor": int(row.get("refunded_amount_minor") or 0),
        "failure_reason": row.get("failure_reason") or "",
        "paid_at": row.get("paid_at"),
        "refunded_at": row.get("refunded_at"),
        "cancelled_at": row.get("cancelled_at"),
        "created_at": row["created_at"],
        "updated_at": row.get("updated_at"),
        "checkout_url": row.get("checkout_url") or "",
        "show_ended": bool(row.get("show_ended")),
    }


def _get_payment(conn: Any, payment_id: int) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM billing_payments WHERE id = ?", (payment_id,)).fetchone()
    return dict(row) if row else None


def _pending_row_for_show(conn: Any, qr_id: int) -> list[dict[str, Any]]:
    rows = conn.execute("SELECT * FROM billing_payments WHERE qr_session_id = ? AND status = 'pending' ORDER BY id DESC", (qr_id,)).fetchall()
    return [dict(row) for row in rows]


def create_checkout(qr_id: int, plan: str, currency: str, viewers: int | None = None) -> dict[str, Any]:
    """Create (or reuse) a hosted payment checkout for a show."""
    plan = str(plan or "").strip()
    currency = str(currency or "").strip().upper()
    if plan not in PLANS:
        raise BillingError("invalid_plan", "Choose Pay Per Viewer or Unlimited Show Pass.", 422)
    if currency not in CURRENCIES:
        raise BillingError("invalid_currency", "Choose INR (India) or USD (International).", 422)
    provider = PROVIDER_FOR_CURRENCY[currency]
    with get_db() as conn:
        show = _show_row(conn, qr_id)
    if not show:
        raise BillingError("show_not_found", "QR show not found.", 404)
    summary = summarize_show(qr_id, write=True)
    assert summary is not None
    if summary["payment_status"] in ("expired", "completed"):
        raise BillingError("show_ended", "This show has ended. Generate a new QR code to start a new show.", 409)
    existing_plan = show.get("billing_plan") or ""
    if existing_plan and existing_plan != plan:
        raise BillingError(
            "plan_locked",
            "This show already uses a different plan. The two plans cannot be combined or changed for the same show.",
            409,
            {"locked_plan": existing_plan},
        )
    ready, missing = _provider_ready(provider)
    if not ready:
        raise BillingError(
            "payment_provider_unavailable",
            f"Online payments for {currency} are not configured on this server yet. Set {', '.join(missing)} in the server environment.",
            503,
            {"missing_env": missing, "provider": provider, "currency": currency},
        )
    if plan == PLAN_PASS:
        if summary["unlimited_viewers"]:
            raise BillingError("already_paid", "The Unlimited Show Pass for this show is already paid.", 409)
        viewers_covered = 0
        unit_amount = 0
        pass_amount = prices_minor(currency, PLAN_PASS)
        amount = pass_amount
    else:
        if viewers is None:
            raise BillingError("viewers_required", "Enter the number of viewer slots to pay for.", 422)
        try:
            requested = int(viewers)
        except (TypeError, ValueError) as exc:
            raise BillingError("viewers_required", "Enter a whole number of viewer slots.", 422) from exc
        if requested < 1 or requested > MAX_VIEWERS_PER_PURCHASE:
            raise BillingError("invalid_viewers", f"Viewer slots must be between 1 and {MAX_VIEWERS_PER_PURCHASE}.", 422)
        unit_amount = prices_minor(currency, PLAN_PPV)
        pass_amount = prices_minor(currency, PLAN_PASS)
        already_paid_slots = summary["prepaid_viewers"] if existing_plan == PLAN_PPV and show.get("billing_currency") == currency else 0
        extra = requested - already_paid_slots
        if extra <= 0:
            raise BillingError("nothing_to_pay", f"This show already has {already_paid_slots} paid viewer slot(s).", 409)
        if already_paid_slots > 0 and show.get("billing_currency") != currency:
            raise BillingError("currency_locked", "This show already has payments in another currency. Keep the same currency.", 409)
        viewers_covered = extra
        amount = extra * unit_amount
    if amount <= 0:
        raise BillingError("invalid_amount", "The calculated amount is not valid.", 422)

    # Reuse an existing pending checkout with the same terms to prevent duplicate payments.
    now = now_utc()
    with transaction() as conn:
        current = _show_row(conn, qr_id)
        assert current is not None
        pending_rows = _pending_row_for_show(conn, qr_id)
        reusable: dict[str, Any] | None = None
        for pending in pending_rows:
            created = parse_iso(pending.get("created_at"))
            fresh = created is not None and (now - created).total_seconds() < CHECKOUT_REUSE_SECONDS
            same = (
                pending["plan"] == plan
                and pending["currency"] == currency
                and int(pending["amount_minor"]) == amount
                and int(pending["viewers_covered"] or 0) == viewers_covered
                and pending.get("checkout_url")
            )
            if same and fresh and reusable is None:
                reusable = pending
            else:
                conn.execute(
                    "UPDATE billing_payments SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
                    (now_iso(), now_iso(), int(pending["id"])),
                )
        if reusable is not None:
            payment = reusable
        else:
            tx_id = "cc_" + secrets.token_hex(12)
            created_at = now_iso()
            conn.execute(
                """
                INSERT INTO billing_payments(transaction_id, qr_session_id, show_id, plan, provider, currency, amount_minor, viewers_covered, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                """,
                (tx_id, qr_id, current.get("show_id") or "", plan, provider, currency, amount, viewers_covered, created_at, created_at),
            )
            payment_id = int(conn.execute("SELECT last_insert_rowid() AS id").fetchone()["id"])
            conn.execute(
                "UPDATE qr_sessions SET billing_plan = ?, billing_currency = ?, unit_amount_minor = ?, pass_amount_minor = ?, payment_status = 'awaiting_payment' WHERE id = ? AND billing_plan = ''",
                (plan, currency, unit_amount, pass_amount, qr_id),
            )
            payment = _get_payment(conn, payment_id)
            assert payment is not None
    if reusable is None:
        try:
            order_id, checkout_url = _provider_create_checkout(payment, show)
        except BillingError as exc:
            with transaction() as conn:
                conn.execute(
                    "UPDATE billing_payments SET status = 'failed', failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
                    (exc.message[:240], now_iso(), int(payment["id"])),
                )
                conn.execute("UPDATE qr_sessions SET billing_plan = '' WHERE id = ? AND billing_plan = ? AND NOT EXISTS (SELECT 1 FROM billing_payments WHERE qr_session_id = ? AND status IN ('pending','success'))", (qr_id, plan, qr_id))
            summarize_show(qr_id, write=True)
            log_event("WARNING", "billing", "Payment checkout could not be created", {"qr_session_id": qr_id, "transaction_id": payment["transaction_id"], "error": exc.message})
            raise
        with transaction() as conn:
            conn.execute(
                "UPDATE billing_payments SET provider_order_id = ?, checkout_url = ?, updated_at = ? WHERE id = ?",
                (order_id, checkout_url, now_iso(), int(payment["id"])),
            )
            conn.execute(
                "UPDATE qr_sessions SET billing_plan = ?, billing_currency = ?, unit_amount_minor = ?, pass_amount_minor = ?, payment_status = 'awaiting_payment' WHERE id = ? AND billing_plan = ''",
                (plan, currency, unit_amount, pass_amount, qr_id),
            )
        with get_db() as conn:
            payment = _get_payment(conn, int(payment["id"]))
        log_event(
            "INFO",
            "billing",
            "Payment checkout created",
            {"qr_session_id": qr_id, "transaction_id": payment["transaction_id"], "plan": plan, "currency": currency, "amount_minor": amount, "provider": provider},
        )
    summarize_show(qr_id, write=True)
    out = _serialize_payment(payment)
    assert out is not None
    return {"payment": out, "show": summarize_show(qr_id, write=True)}


def _apply_payment_success(payment_id: int, provider_payment_id: str, amount_minor: int | None = None, currency: str | None = None, source: str = "webhook", paid_at: str | None = None) -> dict[str, Any]:
    """Mark a payment as verified and unlock the show entitlement once."""
    with transaction() as conn:
        payment = _get_payment(conn, payment_id)
        if not payment:
            raise BillingError("payment_not_found", "Payment not found.", 404)
        if payment["status"] == "success":
            return {"payment": payment, "changed": False}
        if payment["status"] == "refunded":
            raise BillingError("payment_refunded", "This payment was already refunded.", 409)
        if amount_minor is not None and int(amount_minor) != int(payment["amount_minor"]):
            raise BillingError("amount_mismatch", "The paid amount does not match the expected amount.", 400)
        if currency and str(currency).upper() != str(payment["currency"]).upper():
            raise BillingError("currency_mismatch", "The paid currency does not match the expected currency.", 400)
        if provider_payment_id:
            duplicate = conn.execute(
                "SELECT id FROM billing_payments WHERE provider = ? AND provider_payment_id = ? AND id != ?",
                (payment["provider"], provider_payment_id, payment_id),
            ).fetchone()
            if duplicate:
                raise BillingError("duplicate_provider_payment", "This provider payment is already linked to another transaction.", 409)
        now = paid_at or now_iso()
        updated = conn.execute(
            "UPDATE billing_payments SET status = 'success', provider_payment_id = COALESCE(NULLIF(?, ''), provider_payment_id), paid_at = ?, failure_reason = '', updated_at = ? WHERE id = ? AND status != 'success'",
            (provider_payment_id or "", now, now, payment_id),
        )
        if updated.rowcount == 0:
            payment = _get_payment(conn, payment_id)
            return {"payment": payment, "changed": False}
        conn.execute(
            "UPDATE qr_sessions SET show_started_at = COALESCE(show_started_at, ?) WHERE id = ?",
            (now, int(payment["qr_session_id"])),
        )
        payment = _get_payment(conn, payment_id)
    summary = summarize_show(int(payment["qr_session_id"]), write=True)
    log_event(
        "INFO",
        "billing",
        "Payment verified",
        {
            "transaction_id": payment["transaction_id"],
            "provider": payment["provider"],
            "plan": payment["plan"],
            "currency": payment["currency"],
            "amount_minor": int(payment["amount_minor"]),
            "source": source,
            "qr_session_id": int(payment["qr_session_id"]),
        },
    )
    return {"payment": payment, "changed": True, "show": summary}


def _find_payment_for_event(conn: Any, provider: str, reference: str = "", order_id: str = "") -> dict[str, Any] | None:
    if reference:
        row = conn.execute("SELECT * FROM billing_payments WHERE transaction_id = ? AND provider = ?", (reference, provider)).fetchone()
        if row:
            return dict(row)
    if order_id:
        row = conn.execute("SELECT * FROM billing_payments WHERE provider_order_id = ? AND provider = ?", (order_id, provider)).fetchone()
        if row:
            return dict(row)
    return None


def _mark_payment_failed(payment_id: int, reason: str) -> None:
    with transaction() as conn:
        row = _get_payment(conn, payment_id)
        if not row or row["status"] in ("success", "refunded"):
            return
        conn.execute(
            "UPDATE billing_payments SET status = 'failed', failure_reason = ?, updated_at = ? WHERE id = ?",
            (reason[:240], now_iso(), payment_id),
        )
        qr_id = int(row["qr_session_id"])
    summarize_show(qr_id, write=True)
    log_event("WARNING", "billing", "Payment failed", {"transaction_id": row["transaction_id"], "provider": row["provider"], "reason": reason[:120]})


def _mark_payment_cancelled(payment_id: int, reason: str) -> None:
    with transaction() as conn:
        row = _get_payment(conn, payment_id)
        if not row or row["status"] != "pending":
            return
        conn.execute(
            "UPDATE billing_payments SET status = 'cancelled', cancelled_at = ?, failure_reason = ?, updated_at = ? WHERE id = ?",
            (now_iso(), reason[:240], now_iso(), payment_id),
        )
        qr_id = int(row["qr_session_id"])
    summarize_show(qr_id, write=True)


def _apply_refund(payment_id: int, provider_refund_id: str, refunded_amount_minor: int | None, source: str) -> dict[str, Any]:
    with transaction() as conn:
        payment = _get_payment(conn, payment_id)
        if not payment:
            raise BillingError("payment_not_found", "Payment not found.", 404)
        if payment["status"] != "success":
            return {"payment": payment, "changed": False}
        amount = int(payment["amount_minor"])
        refunded = amount if refunded_amount_minor is None else min(amount, max(0, int(refunded_amount_minor)))
        if refunded < amount:
            conn.execute(
                "UPDATE billing_payments SET refunded_amount_minor = ?, provider_refund_id = COALESCE(NULLIF(?, ''), provider_refund_id), updated_at = ? WHERE id = ?",
                (refunded, provider_refund_id or "", now_iso(), payment_id),
            )
            payment = _get_payment(conn, payment_id)
            return {"payment": payment, "changed": False}
        now = now_iso()
        conn.execute(
            "UPDATE billing_payments SET status = 'refunded', refunded_amount_minor = ?, provider_refund_id = COALESCE(NULLIF(?, ''), provider_refund_id), refunded_at = ?, updated_at = ? WHERE id = ?",
            (amount, provider_refund_id or "", now, now, payment_id),
        )
        payment = _get_payment(conn, payment_id)
    summary = summarize_show(int(payment["qr_session_id"]), write=True)
    log_event(
        "INFO",
        "billing",
        "Payment refunded",
        {"transaction_id": payment["transaction_id"], "amount_minor": int(payment["amount_minor"]), "qr_session_id": int(payment["qr_session_id"]), "source": source},
    )
    return {"payment": payment, "changed": True, "show": summary}


# ---------------------------------------------------------------------------
# Webhooks


def _razorpay_verify_signature(raw_body: bytes, signature: str, secret: str) -> bool:
    if not signature or not secret:
        return False
    expected = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature.strip().lower())


def _stripe_verify_signature(raw_body: bytes, header: str, secret: str, now_ts: float | None = None) -> bool:
    if not header or not secret:
        return False
    timestamp = ""
    signatures: list[str] = []
    for part in header.split(","):
        key, _, value = part.strip().partition("=")
        if key == "t":
            timestamp = value
        elif key == "v1":
            signatures.append(value)
    if not timestamp or not signatures:
        return False
    try:
        ts = int(timestamp)
    except ValueError:
        return False
    now_ts = time.time() if now_ts is None else now_ts
    if abs(now_ts - ts) > WEBHOOK_TOLERANCE_SECONDS:
        return False
    signed = f"{timestamp}.".encode("utf-8") + raw_body
    expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
    return any(hmac.compare_digest(expected, sig) for sig in signatures)


def _register_event(event_id: str, provider: str, event_type: str, payment_id: int | None) -> bool:
    """Return True when the event is new; False for a replay."""
    with transaction() as conn:
        exists = conn.execute("SELECT 1 FROM billing_events WHERE event_id = ?", (event_id,)).fetchone()
        if exists:
            return False
        conn.execute(
            "INSERT INTO billing_events(event_id, provider, event_type, payment_id, received_at) VALUES (?, ?, ?, ?, ?)",
            (event_id[:240], provider, event_type[:120], payment_id, now_iso()),
        )
    return True


def handle_webhook(provider: str, raw_body: bytes, headers: dict[str, str]) -> dict[str, Any]:
    """Verify and process a signed provider webhook. Never trusts the frontend."""
    if provider == "razorpay":
        creds = provider_credentials("razorpay")
        if not creds["webhook_secret"]:
            raise BillingError("webhook_not_configured", "The Razorpay webhook secret is not configured on this server.", 503)
        signature = headers.get("x-razorpay-signature", "")
        if not _razorpay_verify_signature(raw_body, signature, creds["webhook_secret"]):
            log_event("WARNING", "billing", "Razorpay webhook signature verification failed", {})
            raise BillingError("invalid_signature", "Webhook signature verification failed.", 400)
    elif provider == "stripe":
        creds = provider_credentials("stripe")
        if not creds["webhook_secret"]:
            raise BillingError("webhook_not_configured", "The Stripe webhook secret is not configured on this server.", 503)
        header = headers.get("stripe-signature", "")
        if not _stripe_verify_signature(raw_body, header, creds["webhook_secret"]):
            log_event("WARNING", "billing", "Stripe webhook signature verification failed", {})
            raise BillingError("invalid_signature", "Webhook signature verification failed.", 400)
    else:
        raise BillingError("unknown_provider", "Unknown payment provider.", 404)
    try:
        payload = json.loads(raw_body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise BillingError("invalid_payload", "Webhook payload is not valid JSON.", 400) from exc
    if not isinstance(payload, dict):
        raise BillingError("invalid_payload", "Webhook payload is not valid JSON.", 400)
    event_type = str(payload.get("event") or payload.get("type") or "")[:120]
    if provider == "razorpay":
        event_id = headers.get("x-razorpay-event-id", "") or "rzp:" + hashlib.sha256(raw_body).hexdigest()[:40]
    else:
        event_id = str(payload.get("id") or "") or "stripe:" + hashlib.sha256(raw_body).hexdigest()[:40]
    if not _register_event(event_id, provider, event_type, None):
        return {"ok": True, "duplicate": True, "event_type": event_type}

    result: dict[str, Any] = {"ok": True, "event_type": event_type, "processed": False}
    try:
        from backend.services import app_access

        app_result = app_access.process_razorpay_event(event_type, payload) if provider == "razorpay" else app_access.process_stripe_event(event_type, payload)
        if app_result is not None:
            result.update(app_result)
        elif provider == "razorpay":
            result.update(_process_razorpay_event(event_type, payload))
        else:
            result.update(_process_stripe_event(event_type, payload))
    except BillingError as exc:
        log_event("WARNING", "billing", "Webhook could not be applied", {"provider": provider, "event_type": event_type, "code": exc.code, "error": exc.message})
        result.update({"processed": False, "error": exc.code})
    return result


def _process_razorpay_event(event_type: str, payload: dict[str, Any]) -> dict[str, Any]:
    entity = payload.get("payload") or {}
    if event_type in ("payment_link.paid", "payment_link.partially_paid"):
        link = (entity.get("payment_link") or {}).get("entity") or {}
        pay = (entity.get("payment") or {}).get("entity") or {}
        reference = str(link.get("reference_id") or "")
        with get_db() as conn:
            payment = _find_payment_for_event(conn, "razorpay", reference, str(link.get("id") or ""))
        if not payment:
            return {"processed": False, "reason": "unknown_payment"}
        if str(link.get("currency") or "INR").upper() != payment["currency"]:
            _mark_payment_failed(int(payment["id"]), "Currency mismatch in provider webhook.")
            return {"processed": False, "reason": "currency_mismatch"}
        if event_type == "payment_link.paid":
            amount_paid = int(pay.get("amount") or link.get("amount_paid") or 0)
            if amount_paid != int(payment["amount_minor"]):
                _mark_payment_failed(int(payment["id"]), "The paid amount did not match the checkout amount.")
                return {"processed": False, "reason": "amount_mismatch"}
            applied = _apply_payment_success(
                int(payment["id"]), str(pay.get("id") or ""), amount_minor=amount_paid, currency="INR", source="razorpay_webhook"
            )
            return {"processed": True, "payment_id": int(payment["id"]), "changed": applied["changed"]}
        return {"processed": True, "payment_id": int(payment["id"]), "changed": False}
    if event_type in ("payment_link.expired", "payment_link.cancelled"):
        link = (entity.get("payment_link") or {}).get("entity") or {}
        with get_db() as conn:
            payment = _find_payment_for_event(conn, "razorpay", str(link.get("reference_id") or ""), str(link.get("id") or ""))
        if payment:
            _mark_payment_cancelled(int(payment["id"]), "The payment link expired or was cancelled.")
            return {"processed": True, "payment_id": int(payment["id"])}
        return {"processed": False, "reason": "unknown_payment"}
    if event_type == "payment.failed":
        pay = (entity.get("payment") or {}).get("entity") or {}
        notes = pay.get("notes") or {}
        reference = str(notes.get("transaction_id") or "")
        with get_db() as conn:
            payment = _find_payment_for_event(conn, "razorpay", reference, "")
        if payment and payment["status"] == "pending":
            _mark_payment_failed(int(payment["id"]), str(pay.get("error_description") or "The payment failed at the provider."))
            return {"processed": True, "payment_id": int(payment["id"])}
        return {"processed": False, "reason": "unknown_payment"}
    if event_type in ("refund.processed", "refund.created"):
        refund = (entity.get("refund") or {}).get("entity") or {}
        provider_payment_id = str(refund.get("payment_id") or "")
        with get_db() as conn:
            row = conn.execute(
                "SELECT * FROM billing_payments WHERE provider = 'razorpay' AND provider_payment_id = ?", (provider_payment_id,)
            ).fetchone()
            payment = dict(row) if row else None
        if payment:
            amount = int(refund.get("amount") or payment["amount_minor"])
            applied = _apply_refund(int(payment["id"]), str(refund.get("id") or ""), amount, source="razorpay_webhook")
            return {"processed": True, "payment_id": int(payment["id"]), "changed": applied["changed"]}
        return {"processed": False, "reason": "unknown_payment"}
    return {"processed": False, "reason": "unhandled_event"}


def _process_stripe_event(event_type: str, payload: dict[str, Any]) -> dict[str, Any]:
    data = ((payload.get("data") or {}).get("object")) or {}
    if event_type in ("checkout.session.completed", "checkout.session.async_payment_succeeded"):
        if event_type == "checkout.session.completed" and str(data.get("payment_status") or "") != "paid":
            return {"processed": False, "reason": "not_paid_yet"}
        reference = str(data.get("client_reference_id") or (data.get("metadata") or {}).get("transaction_id") or "")
        with get_db() as conn:
            payment = _find_payment_for_event(conn, "stripe", reference, str(data.get("id") or ""))
        if not payment:
            return {"processed": False, "reason": "unknown_payment"}
        amount_total = int(data.get("amount_total") or 0)
        currency = str(data.get("currency") or "").upper()
        if currency != payment["currency"] or amount_total != int(payment["amount_minor"]):
            _mark_payment_failed(int(payment["id"]), "The paid amount or currency did not match the checkout.")
            return {"processed": False, "reason": "amount_mismatch"}
        applied = _apply_payment_success(
            int(payment["id"]), str(data.get("payment_intent") or ""), amount_minor=amount_total, currency=currency, source="stripe_webhook"
        )
        return {"processed": True, "payment_id": int(payment["id"]), "changed": applied["changed"]}
    if event_type == "checkout.session.expired":
        reference = str(data.get("client_reference_id") or (data.get("metadata") or {}).get("transaction_id") or "")
        with get_db() as conn:
            payment = _find_payment_for_event(conn, "stripe", reference, str(data.get("id") or ""))
        if payment:
            _mark_payment_cancelled(int(payment["id"]), "The checkout session expired.")
            return {"processed": True, "payment_id": int(payment["id"])}
        return {"processed": False, "reason": "unknown_payment"}
    if event_type == "checkout.session.async_payment_failed":
        reference = str(data.get("client_reference_id") or (data.get("metadata") or {}).get("transaction_id") or "")
        with get_db() as conn:
            payment = _find_payment_for_event(conn, "stripe", reference, str(data.get("id") or ""))
        if payment:
            _mark_payment_failed(int(payment["id"]), "The asynchronous payment failed.")
            return {"processed": True, "payment_id": int(payment["id"])}
        return {"processed": False, "reason": "unknown_payment"}
    if event_type == "charge.refunded":
        payment_intent = str(data.get("payment_intent") or "")
        with get_db() as conn:
            row = conn.execute(
                "SELECT * FROM billing_payments WHERE provider = 'stripe' AND provider_payment_id = ?", (payment_intent,)
            ).fetchone()
            payment = dict(row) if row else None
        if payment:
            applied = _apply_refund(int(payment["id"]), "", int(data.get("amount_refunded") or 0), source="stripe_webhook")
            return {"processed": True, "payment_id": int(payment["id"]), "changed": applied["changed"]}
        return {"processed": False, "reason": "unknown_payment"}
    return {"processed": False, "reason": "unhandled_event"}


# ---------------------------------------------------------------------------
# Admin actions: verify, cancel, refund


def get_payment(payment_id: int) -> dict[str, Any]:
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT p.*, (q.show_ended_at IS NOT NULL) AS show_ended, h.name AS hall_name, c.name AS cinema_name, m.title AS movie_title
            FROM billing_payments p
            JOIN qr_sessions q ON q.id = p.qr_session_id
            JOIN halls h ON h.id = q.hall_id
            JOIN cinemas c ON c.id = h.cinema_id
            LEFT JOIN movies m ON m.id = q.movie_id
            WHERE p.id = ?
            """,
            (payment_id,),
        ).fetchone()
    if not row:
        raise BillingError("payment_not_found", "Payment not found.", 404)
    out = _serialize_payment(dict(row))
    assert out is not None
    out["hall_name"] = row["hall_name"] or ""
    out["cinema_name"] = row["cinema_name"] or ""
    out["movie_title"] = row["movie_title"] or ""
    out["checkout_url"] = row["checkout_url"] or ""
    out["show"] = summarize_show(int(row["qr_session_id"]), write=False)
    return out


def verify_payment(payment_id: int) -> dict[str, Any]:
    """Ask the provider directly and unlock the show only on a confirmed paid state."""
    with get_db() as conn:
        payment = _get_payment(conn, payment_id)
    if not payment:
        raise BillingError("payment_not_found", "Payment not found.", 404)
    if payment["status"] == "success":
        return {"payment": _serialize_payment(payment), "show": summarize_show(int(payment["qr_session_id"]), write=True), "changed": False}
    if payment["status"] in ("cancelled", "failed") and not payment.get("provider_order_id"):
        return {"payment": _serialize_payment(payment), "show": summarize_show(int(payment["qr_session_id"]), write=True), "changed": False}
    state = _provider_query_checkout(payment)
    changed = False
    if state["state"] == "success":
        if state["currency"] and state["currency"] != payment["currency"]:
            _mark_payment_failed(payment_id, "Currency mismatch from provider.")
        elif state["amount_paid"] < int(payment["amount_minor"]):
            _mark_payment_failed(payment_id, "The paid amount is lower than the checkout amount.")
        else:
            applied = _apply_payment_success(
                payment_id, state["provider_payment_id"], amount_minor=int(state["amount_paid"]), currency=state["currency"] or payment["currency"], source="server_verify", paid_at=state.get("paid_at")
            )
            changed = bool(applied["changed"])
    elif state["state"] == "cancelled":
        _mark_payment_cancelled(payment_id, "The checkout expired or was cancelled.")
    elif state["state"] == "partial":
        _mark_payment_failed(payment_id, "The payment was only partially paid.")
    with get_db() as conn:
        payment = _get_payment(conn, payment_id)
    return {"payment": _serialize_payment(payment), "show": summarize_show(int(payment["qr_session_id"]), write=True), "changed": changed}


def cancel_payment(payment_id: int) -> dict[str, Any]:
    with get_db() as conn:
        payment = _get_payment(conn, payment_id)
    if not payment:
        raise BillingError("payment_not_found", "Payment not found.", 404)
    if payment["status"] == "success":
        raise BillingError("already_paid", "A paid transaction cannot be cancelled. Use refund instead.", 409)
    if payment["status"] not in ("pending",):
        return {"payment": _serialize_payment(payment), "show": summarize_show(int(payment["qr_session_id"]), write=True)}
    _provider_cancel(payment)
    _mark_payment_cancelled(payment_id, "Cancelled by cinema staff.")
    with get_db() as conn:
        payment = _get_payment(conn, payment_id)
    return {"payment": _serialize_payment(payment), "show": summarize_show(int(payment["qr_session_id"]), write=True)}


def refund_payment(payment_id: int, reason: str = "") -> dict[str, Any]:
    with get_db() as conn:
        payment = _get_payment(conn, payment_id)
    if not payment:
        raise BillingError("payment_not_found", "Payment not found.", 404)
    if payment["status"] != "success":
        raise BillingError("not_refundable", "Only a verified payment can be refunded.", 409)
    creds = provider_credentials(payment["provider"])
    if payment["provider"] == "razorpay" and not (creds.get("key_id") and creds.get("key_secret")):
        raise BillingError("payment_provider_unavailable", "The Razorpay API keys are not configured on this server, so a refund cannot be sent.", 503)
    if payment["provider"] == "stripe" and not creds.get("secret_key"):
        raise BillingError("payment_provider_unavailable", "The Stripe secret key is not configured on this server, so a refund cannot be sent.", 503)
    refund_id = _provider_refund(payment, reason or "Refund requested by cinema staff")
    applied = _apply_refund(payment_id, refund_id, None, source="admin_refund")
    qr_id = int(payment["qr_session_id"])
    # Access is removed when the refund leaves the show without a valid entitlement.
    summary = summarize_show(qr_id, write=True)
    if summary and summary["payment_status"] in ("awaiting_payment", "not_paid", "expired"):
        from backend.services.streaming import end_all_sessions

        ended = end_all_sessions("access_revoked", qr_session_id=qr_id)
        if ended:
            log_event("INFO", "billing", "Viewer sessions ended after refund", {"qr_session_id": qr_id, "sessions_ended": ended})
    return {"payment": _serialize_payment(applied["payment"]), "show": summary}


# ---------------------------------------------------------------------------
# Shows, history and revenue dashboard


def _filter_clause(date_from: str | None, date_to: str | None, show_id: str | None, plan: str | None, status: str | None, alias: str = "p") -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    if date_from:
        clauses.append(f"substr({alias}.paid_at, 1, 10) >= ?")
        params.append(date_from[:10])
    if date_to:
        clauses.append(f"substr({alias}.paid_at, 1, 10) <= ?")
        params.append(date_to[:10])
    if show_id:
        clauses.append(f"{alias}.show_id = ?")
        params.append(show_id)
    if plan in PLANS:
        clauses.append(f"{alias}.plan = ?")
        params.append(plan)
    if status in PAYMENT_STATUS_LABELS:
        clauses.append(f"{alias}.status = ?")
        params.append(status)
    return (" WHERE " + " AND ".join(clauses)) if clauses else "", params


def list_shows(hall_id: int | None = None, limit: int = 200) -> list[dict[str, Any]]:
    query = """
        SELECT q.*, h.name AS hall_name, h.cinema_id AS cinema_id, c.name AS cinema_name, m.title AS movie_title
        FROM qr_sessions q
        JOIN halls h ON h.id = q.hall_id
        JOIN cinemas c ON c.id = h.cinema_id
        LEFT JOIN movies m ON m.id = q.movie_id
    """
    params: list[Any] = []
    if hall_id is not None:
        query += " WHERE q.hall_id = ?"
        params.append(hall_id)
    query += " ORDER BY q.id DESC LIMIT ?"
    params.append(max(1, min(int(limit), 500)))
    with get_db() as conn:
        rows = [dict(row) for row in conn.execute(query, params).fetchall()]
    items: list[dict[str, Any]] = []
    for row in rows:
        summary = summarize_show(int(row["id"]), write=True)
        if not summary:
            continue
        items.append(
            {
                **summary,
                "hall_id": int(row["hall_id"]),
                "hall_name": row.get("hall_name") or "",
                "cinema_name": row.get("cinema_name") or "",
                "movie_title": row.get("movie_title") or "",
                "qr_created_at": row.get("created_at"),
                "qr_status": "revoked" if row.get("revoked_at") else ("disabled" if not row.get("enabled") else "active"),
            }
        )
    return items


def list_payments(
    date_from: str | None = None,
    date_to: str | None = None,
    show_id: str | None = None,
    plan: str | None = None,
    status: str | None = None,
    limit: int = 300,
) -> list[dict[str, Any]]:
    clause, params = _filter_clause(date_from, date_to, show_id, plan, status)
    query = f"""
        SELECT p.*, q.show_id AS q_show_id, h.name AS hall_name, c.name AS cinema_name, m.title AS movie_title, (q.show_ended_at IS NOT NULL) AS show_ended
        FROM billing_payments p
        JOIN qr_sessions q ON q.id = p.qr_session_id
        JOIN halls h ON h.id = q.hall_id
        JOIN cinemas c ON c.id = h.cinema_id
        LEFT JOIN movies m ON m.id = q.movie_id
        {clause}
        ORDER BY p.id DESC LIMIT ?
    """
    with get_db() as conn:
        rows = [dict(row) for row in conn.execute(query, params + [max(1, min(int(limit), 1000))]).fetchall()]
    result = []
    for row in rows:
        item = _serialize_payment(row)
        assert item is not None
        item["hall_name"] = row.get("hall_name") or ""
        item["cinema_name"] = row.get("cinema_name") or ""
        item["movie_title"] = row.get("movie_title") or ""
        item["checkout_url"] = ""
        result.append(item)
    return result


def revenue_dashboard(
    date_from: str | None = None,
    date_to: str | None = None,
    show_id: str | None = None,
    plan: str | None = None,
) -> dict[str, Any]:
    """Revenue summary, per-date and per-show breakdowns, history and refunds."""
    clause, params = _filter_clause(date_from, date_to, show_id, plan, None)
    with get_db() as conn:
        rows = [dict(row) for row in conn.execute(f"SELECT p.* FROM billing_payments p {clause} ORDER BY p.id DESC", params).fetchall()]
        shows_total = int(conn.execute("SELECT COUNT(*) AS c FROM qr_sessions").fetchone()["c"])
        billable_total = int(conn.execute("SELECT COUNT(*) AS c FROM show_billable_viewers").fetchone()["c"])
    revenue: dict[str, dict[str, int]] = {}
    by_date: dict[str, dict[str, dict[str, int]]] = {}
    ppv_revenue: dict[str, int] = {}
    pass_revenue: dict[str, int] = {}
    pass_purchases: dict[str, int] = {}
    for row in rows:
        if row["status"] != "success":
            continue
        cur = row["currency"]
        amount = int(row["amount_minor"])
        revenue.setdefault(cur, {"total_minor": 0, "ppv_minor": 0, "pass_minor": 0, "ppv_payments": 0, "pass_purchases": 0, "paid_viewers": 0})
        revenue[cur]["total_minor"] += amount
        if row["plan"] == PLAN_PASS:
            revenue[cur]["pass_minor"] += amount
            revenue[cur]["pass_purchases"] += 1
            pass_revenue[cur] = pass_revenue.get(cur, 0) + amount
            pass_purchases[cur] = pass_purchases.get(cur, 0) + 1
        else:
            revenue[cur]["ppv_minor"] += amount
            revenue[cur]["ppv_payments"] += 1
            revenue[cur]["paid_viewers"] += int(row["viewers_covered"] or 0)
            ppv_revenue[cur] = ppv_revenue.get(cur, 0) + amount
        day = str(row.get("paid_at") or row.get("created_at") or "")[:10]
        by_date.setdefault(day, {}).setdefault(cur, {"total_minor": 0, "ppv_minor": 0, "pass_minor": 0})
        by_date[day][cur]["total_minor"] += amount
        if row["plan"] == PLAN_PASS:
            by_date[day][cur]["pass_minor"] += amount
        else:
            by_date[day][cur]["ppv_minor"] += amount
    payments = []
    for row in rows:
        item = _serialize_payment(row)
        assert item is not None
        item["checkout_url"] = ""
        payments.append(item)
    show_rows = []
    if show_id:
        with get_db() as conn:
            match = conn.execute("SELECT id FROM qr_sessions WHERE show_id = ?", (show_id,)).fetchone()
        if match:
            show_rows = [item for item in list_shows(limit=500) if item["qr_id"] == int(match["id"])]
    else:
        show_rows = list_shows(limit=100)
    date_rows = []
    for day in sorted(by_date.keys(), reverse=True)[:120]:
        entry: dict[str, Any] = {"date": day}
        for cur, values in by_date[day].items():
            entry[cur] = values
        date_rows.append(entry)
    return {
        "generated_at": now_iso(),
        "filters": {"date_from": date_from, "date_to": date_to, "show_id": show_id, "plan": plan},
        "revenue_by_currency": revenue,
        "shows_total": shows_total,
        "billable_viewers_total": billable_total,
        "pay_per_viewer_revenue": ppv_revenue,
        "unlimited_pass_revenue": pass_revenue,
        "unlimited_pass_purchases": pass_purchases,
        "revenue_by_date": date_rows,
        "shows": show_rows,
        "payments": payments,
        "failed_payments": [p for p in payments if p["status"] == "failed"],
        "refunds": [p for p in payments if p["status"] == "refunded"],
    }


def receipt_html(payment_id: int) -> str:
    payment = get_payment(payment_id)
    show = payment.get("show") or {}
    symbol = payment["currency_symbol"]
    amount_major = f"{payment['amount_minor'] / 100:.2f}"
    rows = [
        ("Receipt number", f"RCPT-{payment['id']:06d}"),
        ("Transaction ID", payment["transaction_id"]),
        ("Payment status", payment["status_label"]),
        ("Plan", payment["plan_label"]),
        ("Description", ("Unlimited viewers for one show" if payment["plan"] == PLAN_PASS else f"{payment['viewers_covered']} viewer slot(s) at " + f"{symbol}{payment['amount_minor'] / max(1, payment['viewers_covered']) / 100:.2f} each")),
        ("Show ID", payment["show_id"]),
        ("Hall", payment.get("hall_name") or show.get("hall_name") or "Show " + payment["show_id"]),
        ("Movie", payment.get("movie_title") or ""),
        ("Provider", "Razorpay" if payment["provider"] == "razorpay" else "Stripe"),
        ("Provider reference", payment["provider_payment_id"] or "-"),
        ("Created", payment["created_at"] or "-"),
        ("Paid", payment["paid_at"] or "-"),
    ]
    if payment["status"] == "refunded":
        rows.append(("Refunded", payment["refunded_at"] or "-"))
    body_rows = "".join(
        f"<tr><th>{html.escape(label)}</th><td>{html.escape(str(value))}</td></tr>" for label, value in rows
    )
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CinemaCast Receipt {html.escape(payment['transaction_id'])}</title>
<style>
body{{font-family:Segoe UI,Arial,sans-serif;background:#0b0b0e;color:#f3f3f4;margin:0;padding:32px}}
.receipt{{max-width:560px;margin:0 auto;background:#1c1c21;border:1px solid rgba(255,255,255,.09);border-radius:18px;padding:28px}}
h1{{font-size:20px;margin:0 0 4px}} .muted{{color:#a3a3ab;font-size:12px;margin:0 0 20px}}
.amount{{font-size:30px;font-weight:700;margin:12px 0 20px}}
table{{width:100%;border-collapse:collapse;font-size:13px}}
th{{text-align:left;color:#a3a3ab;font-weight:500;padding:7px 8px 7px 0;vertical-align:top;width:42%}}
td{{padding:7px 0;word-break:break-word}}
.note{{margin-top:20px;font-size:11px;color:#a3a3ab;line-height:1.6}}
@media print{{body{{background:#fff;color:#000}}.receipt{{background:#fff;border-color:#ccc}}th,.muted,.note{{color:#444}}}}
</style></head>
<body><div class="receipt">
<h1>CinemaCast</h1><p class="muted">Payment receipt · CinemaCast show billing</p>
<div class="amount">{html.escape(symbol)}{html.escape(amount_major)} <span style="font-size:13px;color:#a3a3ab">{html.escape(payment['currency'])}</span></div>
<table>{body_rows}</table>
<p class="note">CinemaCast never stores card details. This receipt records a show-level plan purchase. Questions about this payment should be raised with the cinema where the show was played.</p>
</div></body></html>"""
