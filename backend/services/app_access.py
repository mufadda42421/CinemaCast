"""App-wide access gate and one-time unlock payments.

CinemaCast is view-only until the app is unlocked. While locked, read requests
(GET) are allowed so the operator can look around the app, but every feature
request (POST, PUT, PATCH, DELETE) is blocked with HTTP 402 ``payment_required``.
Only the payment endpoints needed to complete the unlock are allowed.

The unlock price is set on the server in the environment. Payment confirmation
comes only from a signed provider webhook or an authoritative provider query.
Refunds remove the unlock automatically because access is derived from the
payment ledger.
"""
from __future__ import annotations

import json
import secrets
import time
import urllib.parse
from typing import Any

from backend.core.config import now_iso, now_utc, parse_iso
from backend.core.database import get_db, transaction
from backend.services import billing
from backend.services.billing import BillingError
from backend.services.logs import log_event

PRODUCT_APP_UNLOCK = "app_unlock"
CHECKOUT_REUSE_SECONDS = 30 * 60

DEFAULT_PRICES_MINOR: dict[str, int] = {"INR": 49900, "USD": 490}
PRICE_ENV_KEYS: dict[str, str] = {
    "INR": "CINEMACAST_PRICE_INR_APP_UNLOCK",
    "USD": "CINEMACAST_PRICE_USD_APP_UNLOCK",
}

PAYMENT_STATUS_LABELS: dict[str, str] = {
    "pending": "Awaiting Payment",
    "success": "Paid",
    "failed": "Payment Failed",
    "cancelled": "Cancelled",
    "refunded": "Refunded",
}


def prices_minor(currency: str) -> int:
    currency = str(currency or "").strip().upper()
    key = PRICE_ENV_KEYS.get(currency)
    if not key:
        raise BillingError("invalid_currency", "Choose INR (India) or USD (International).", 422)
    return billing._parse_price_env(key, DEFAULT_PRICES_MINOR[currency])


def is_unlocked() -> bool:
    """True when at least one verified app-unlock payment exists."""
    with get_db() as conn:
        row = conn.execute("SELECT 1 FROM app_payments WHERE status = 'success' LIMIT 1").fetchone()
    return row is not None


def _serialize_payment(row: dict[str, Any] | None) -> dict[str, Any] | None:
    if not row:
        return None
    return {
        "id": int(row["id"]),
        "product": PRODUCT_APP_UNLOCK,
        "transaction_id": row["transaction_id"],
        "provider": row["provider"],
        "currency": row["currency"],
        "currency_symbol": billing.CURRENCY_SYMBOLS.get(row["currency"], ""),
        "amount_minor": int(row["amount_minor"]),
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
    }


def _get_row(conn: Any, payment_id: int) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM app_payments WHERE id = ?", (payment_id,)).fetchone()
    return dict(row) if row else None


def find_payment_for_event(conn: Any, provider: str, reference: str = "", order_id: str = "") -> dict[str, Any] | None:
    if reference:
        row = conn.execute("SELECT * FROM app_payments WHERE transaction_id = ? AND provider = ?", (reference, provider)).fetchone()
        if row:
            return dict(row)
    if order_id:
        row = conn.execute("SELECT * FROM app_payments WHERE provider_order_id = ? AND provider = ?", (order_id, provider)).fetchone()
        if row:
            return dict(row)
    return None


def access_status() -> dict[str, Any]:
    currencies: dict[str, Any] = {}
    for currency in billing.CURRENCIES:
        provider = billing.PROVIDER_FOR_CURRENCY[currency]
        ready, missing = billing._provider_ready(provider)
        currencies[currency] = {
            "currency": currency,
            "symbol": billing.CURRENCY_SYMBOLS[currency],
            "label": "India (INR)" if currency == "INR" else "International (USD)",
            "provider": provider,
            "provider_ready": ready,
            "missing_env": missing,
            "price_minor": prices_minor(currency),
        }
    with get_db() as conn:
        pending = conn.execute(
            "SELECT * FROM app_payments WHERE status = 'pending' ORDER BY id DESC LIMIT 1"
        ).fetchone()
        latest = conn.execute("SELECT * FROM app_payments ORDER BY id DESC LIMIT 1").fetchone()
    return {
        "unlocked": is_unlocked(),
        "mode": "full" if is_unlocked() else "view_only",
        "product": PRODUCT_APP_UNLOCK,
        "currencies": currencies,
        "pending_payment": _serialize_payment(dict(pending) if pending else None),
        "latest_payment": _serialize_payment(dict(latest) if latest else None),
        "notes": [
            "CinemaCast is view-only until it is unlocked with one payment.",
            "The unlock is a one-time payment. There is no subscription.",
            "Payments unlock only after a signed provider webhook or server-side verification.",
        ],
    }


def _provider_create_checkout(payment: dict[str, Any]) -> tuple[str, str]:
    provider = payment["provider"]
    base = billing.public_base_url()
    description = "CinemaCast app unlock - one-time payment"
    return_url = f"{base}/api/billing/return?tx={urllib.parse.quote(payment['transaction_id'])}"
    if provider == "razorpay":
        creds = billing.provider_credentials("razorpay")
        payload = {
            "amount": int(payment["amount_minor"]),
            "currency": "INR",
            "description": description,
            "reference_id": payment["transaction_id"],
            "callback_url": return_url,
            "callback_method": "get",
            "notes": {"transaction_id": payment["transaction_id"], "product": PRODUCT_APP_UNLOCK},
            "expire_by": int(time.time()) + 1800,
        }
        response = billing._http_json(
            "POST",
            f"{creds['api_base']}/v1/payment_links",
            headers=billing._razorpay_auth(creds),
            body=json.dumps(payload).encode("utf-8"),
        )
        order_id = str(response.get("id") or "")
        checkout_url = str(response.get("short_url") or "")
        if not order_id or not checkout_url:
            raise BillingError("provider_error", "The payment provider did not return a checkout link.", 502)
        return order_id, checkout_url
    if provider == "stripe":
        creds = billing.provider_credentials("stripe")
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
            "metadata[product]": PRODUCT_APP_UNLOCK,
            "payment_intent_data[metadata][transaction_id]": payment["transaction_id"],
            "payment_intent_data[metadata][product]": PRODUCT_APP_UNLOCK,
        }
        response = billing._http_json(
            "POST",
            f"{creds['api_base']}/v1/checkout/sessions",
            headers=billing._stripe_headers(creds),
            body=urllib.parse.urlencode(form).encode("utf-8"),
        )
        session_id = str(response.get("id") or "")
        checkout_url = str(response.get("url") or "")
        if not session_id or not checkout_url:
            raise BillingError("provider_error", "The payment provider did not return a checkout link.", 502)
        return session_id, checkout_url
    raise BillingError("provider_error", "Unsupported payment provider.", 500)


def create_checkout(currency: str) -> dict[str, Any]:
    currency = str(currency or "").strip().upper()
    if currency not in billing.CURRENCIES:
        raise BillingError("invalid_currency", "Choose INR (India) or USD (International).", 422)
    if is_unlocked():
        raise BillingError("already_paid", "CinemaCast is already unlocked.", 409)
    provider = billing.PROVIDER_FOR_CURRENCY[currency]
    ready, missing = billing._provider_ready(provider)
    if not ready:
        raise BillingError(
            "payment_provider_unavailable",
            f"Online payments for {currency} are not configured on this server yet. Set {', '.join(missing)} in the server environment.",
            503,
            {"missing_env": missing, "provider": provider, "currency": currency},
        )
    amount = prices_minor(currency)
    now = now_utc()
    reusable: dict[str, Any] | None = None
    with transaction() as conn:
        pending_rows = [dict(row) for row in conn.execute("SELECT * FROM app_payments WHERE status = 'pending' ORDER BY id DESC").fetchall()]
        for pending in pending_rows:
            created = parse_iso(pending.get("created_at"))
            fresh = created is not None and (now - created).total_seconds() < CHECKOUT_REUSE_SECONDS
            same = (
                pending["currency"] == currency
                and int(pending["amount_minor"]) == amount
                and bool(pending.get("checkout_url"))
            )
            if same and fresh and reusable is None:
                reusable = pending
            else:
                conn.execute(
                    "UPDATE app_payments SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
                    (now_iso(), now_iso(), int(pending["id"])),
                )
        if reusable is not None:
            payment = reusable
        else:
            tx_id = "cc_app_" + secrets.token_hex(12)
            created_at = now_iso()
            conn.execute(
                """
                INSERT INTO app_payments(transaction_id, provider, currency, amount_minor, status, created_at, updated_at)
                VALUES (?, ?, ?, ?, 'pending', ?, ?)
                """,
                (tx_id, provider, currency, amount, created_at, created_at),
            )
            payment_id = int(conn.execute("SELECT last_insert_rowid() AS id").fetchone()["id"])
            payment = _get_row(conn, payment_id)
            assert payment is not None
    if reusable is None:
        try:
            order_id, checkout_url = _provider_create_checkout(payment)
        except BillingError as exc:
            with transaction() as conn:
                conn.execute(
                    "UPDATE app_payments SET status = 'failed', failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
                    (exc.message[:240], now_iso(), int(payment["id"])),
                )
            log_event(
                "WARNING",
                "billing",
                "App unlock checkout could not be created",
                {"transaction_id": payment["transaction_id"], "error": exc.message},
            )
            raise
        with transaction() as conn:
            conn.execute(
                "UPDATE app_payments SET provider_order_id = ?, checkout_url = ?, updated_at = ? WHERE id = ?",
                (order_id, checkout_url, now_iso(), int(payment["id"])),
            )
        with get_db() as conn:
            payment = _get_row(conn, int(payment["id"]))
            assert payment is not None
        log_event(
            "INFO",
            "billing",
            "App unlock checkout created",
            {"transaction_id": payment["transaction_id"], "currency": currency, "amount_minor": amount, "provider": provider},
        )
    out = _serialize_payment(payment)
    return {"payment": out, "status": access_status()}


def get_payment(payment_id: int) -> dict[str, Any]:
    with get_db() as conn:
        payment = _get_row(conn, payment_id)
    if not payment:
        raise BillingError("payment_not_found", "Payment not found.", 404)
    out = _serialize_payment(payment)
    assert out is not None
    return out


def _apply_success(
    payment_id: int,
    provider_payment_id: str,
    amount_minor: int | None = None,
    currency: str | None = None,
    source: str = "webhook",
    paid_at: str | None = None,
) -> dict[str, Any]:
    with transaction() as conn:
        payment = _get_row(conn, payment_id)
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
                "SELECT id FROM app_payments WHERE provider = ? AND provider_payment_id = ? AND id != ?",
                (payment["provider"], provider_payment_id, payment_id),
            ).fetchone()
            if duplicate:
                raise BillingError("duplicate_provider_payment", "This provider payment is already linked to another transaction.", 409)
        now = paid_at or now_iso()
        updated = conn.execute(
            "UPDATE app_payments SET status = 'success', provider_payment_id = COALESCE(NULLIF(?, ''), provider_payment_id), paid_at = ?, failure_reason = '', updated_at = ? WHERE id = ? AND status != 'success'",
            (provider_payment_id or "", now, now, payment_id),
        )
        if updated.rowcount == 0:
            payment = _get_row(conn, payment_id)
            return {"payment": payment, "changed": False}
        payment = _get_row(conn, payment_id)
    log_event(
        "INFO",
        "billing",
        "CinemaCast app unlocked",
        {
            "transaction_id": payment["transaction_id"],
            "provider": payment["provider"],
            "currency": payment["currency"],
            "amount_minor": int(payment["amount_minor"]),
            "source": source,
        },
    )
    return {"payment": payment, "changed": True}


def _mark_failed(payment_id: int, reason: str) -> None:
    with transaction() as conn:
        row = _get_row(conn, payment_id)
        if not row or row["status"] in ("success", "refunded"):
            return
        conn.execute(
            "UPDATE app_payments SET status = 'failed', failure_reason = ?, updated_at = ? WHERE id = ?",
            (reason[:240], now_iso(), payment_id),
        )
    log_event("WARNING", "billing", "App unlock payment failed", {"transaction_id": row["transaction_id"], "reason": reason[:120]})


def _mark_cancelled(payment_id: int, reason: str) -> None:
    with transaction() as conn:
        row = _get_row(conn, payment_id)
        if not row or row["status"] != "pending":
            return
        conn.execute(
            "UPDATE app_payments SET status = 'cancelled', cancelled_at = ?, failure_reason = ?, updated_at = ? WHERE id = ?",
            (now_iso(), reason[:240], now_iso(), payment_id),
        )


def _apply_refund(payment_id: int, provider_refund_id: str, refunded_amount_minor: int | None, source: str) -> dict[str, Any]:
    with transaction() as conn:
        payment = _get_row(conn, payment_id)
        if not payment:
            raise BillingError("payment_not_found", "Payment not found.", 404)
        if payment["status"] != "success":
            return {"payment": payment, "changed": False}
        amount = int(payment["amount_minor"])
        refunded = amount if refunded_amount_minor is None else min(amount, max(0, int(refunded_amount_minor)))
        if refunded < amount:
            conn.execute(
                "UPDATE app_payments SET refunded_amount_minor = ?, provider_refund_id = COALESCE(NULLIF(?, ''), provider_refund_id), updated_at = ? WHERE id = ?",
                (refunded, provider_refund_id or "", now_iso(), payment_id),
            )
            payment = _get_row(conn, payment_id)
            return {"payment": payment, "changed": False}
        now = now_iso()
        conn.execute(
            "UPDATE app_payments SET status = 'refunded', refunded_amount_minor = ?, provider_refund_id = COALESCE(NULLIF(?, ''), provider_refund_id), refunded_at = ?, updated_at = ? WHERE id = ?",
            (amount, provider_refund_id or "", now, now, payment_id),
        )
        payment = _get_row(conn, payment_id)
    log_event(
        "INFO",
        "billing",
        "App unlock payment refunded",
        {"transaction_id": payment["transaction_id"], "amount_minor": int(payment["amount_minor"]), "source": source},
    )
    return {"payment": payment, "changed": True}


def verify_payment(payment_id: int) -> dict[str, Any]:
    """Ask the provider directly and unlock the app only on a confirmed paid state."""
    with get_db() as conn:
        payment = _get_row(conn, payment_id)
    if not payment:
        raise BillingError("payment_not_found", "Payment not found.", 404)
    if payment["status"] == "success":
        return {"payment": _serialize_payment(payment), "status": access_status(), "changed": False}
    if payment["status"] in ("cancelled", "failed") and not payment.get("provider_order_id"):
        return {"payment": _serialize_payment(payment), "status": access_status(), "changed": False}
    state = billing._provider_query_checkout(payment)
    changed = False
    if state["state"] == "success":
        if state["currency"] and state["currency"] != payment["currency"]:
            _mark_failed(payment_id, "Currency mismatch from provider.")
        elif state["amount_paid"] < int(payment["amount_minor"]):
            _mark_failed(payment_id, "The paid amount is lower than the checkout amount.")
        else:
            applied = _apply_success(
                payment_id,
                state["provider_payment_id"],
                amount_minor=int(state["amount_paid"]),
                currency=state["currency"] or payment["currency"],
                source="server_verify",
                paid_at=state.get("paid_at"),
            )
            changed = bool(applied["changed"])
    elif state["state"] == "cancelled":
        _mark_cancelled(payment_id, "The checkout expired or was cancelled.")
    elif state["state"] == "partial":
        _mark_failed(payment_id, "The payment was only partially paid.")
    with get_db() as conn:
        payment = _get_row(conn, payment_id)
    return {"payment": _serialize_payment(payment), "status": access_status(), "changed": changed}


def cancel_payment(payment_id: int) -> dict[str, Any]:
    with get_db() as conn:
        payment = _get_row(conn, payment_id)
    if not payment:
        raise BillingError("payment_not_found", "Payment not found.", 404)
    if payment["status"] == "success":
        raise BillingError("already_paid", "A paid transaction cannot be cancelled. Use refund instead.", 409)
    if payment["status"] != "pending":
        return {"payment": _serialize_payment(payment), "status": access_status()}
    billing._provider_cancel(payment)
    _mark_cancelled(payment_id, "Cancelled by cinema staff.")
    with get_db() as conn:
        payment = _get_row(conn, payment_id)
    return {"payment": _serialize_payment(payment), "status": access_status()}


# ---------------------------------------------------------------------------
# Webhook processing for app unlock payments. Return None when the event does
# not belong to an app payment so the show-billing handler can process it.


def process_razorpay_event(event_type: str, payload: dict[str, Any]) -> dict[str, Any] | None:
    entity = payload.get("payload") or {}
    if event_type in ("payment_link.paid", "payment_link.partially_paid"):
        link = (entity.get("payment_link") or {}).get("entity") or {}
        pay = (entity.get("payment") or {}).get("entity") or {}
        with get_db() as conn:
            payment = find_payment_for_event(conn, "razorpay", str(link.get("reference_id") or ""), str(link.get("id") or ""))
        if not payment:
            return None
        if str(link.get("currency") or "INR").upper() != payment["currency"]:
            _mark_failed(int(payment["id"]), "Currency mismatch in provider webhook.")
            return {"ok": True, "processed": False, "reason": "currency_mismatch"}
        if event_type == "payment_link.paid":
            amount_paid = int(pay.get("amount") or link.get("amount_paid") or 0)
            if amount_paid != int(payment["amount_minor"]):
                _mark_failed(int(payment["id"]), "The paid amount did not match the checkout amount.")
                return {"ok": True, "processed": False, "reason": "amount_mismatch"}
            applied = _apply_success(
                int(payment["id"]), str(pay.get("id") or ""), amount_minor=amount_paid, currency="INR", source="razorpay_webhook"
            )
            return {"ok": True, "processed": True, "payment_id": int(payment["id"]), "changed": applied["changed"]}
        return {"ok": True, "processed": True, "payment_id": int(payment["id"]), "changed": False}
    if event_type in ("payment_link.expired", "payment_link.cancelled"):
        link = (entity.get("payment_link") or {}).get("entity") or {}
        with get_db() as conn:
            payment = find_payment_for_event(conn, "razorpay", str(link.get("reference_id") or ""), str(link.get("id") or ""))
        if not payment:
            return None
        _mark_cancelled(int(payment["id"]), "The payment link expired or was cancelled.")
        return {"ok": True, "processed": True, "payment_id": int(payment["id"])}
    if event_type == "payment.failed":
        pay = (entity.get("payment") or {}).get("entity") or {}
        notes = pay.get("notes") or {}
        reference = str(notes.get("transaction_id") or "")
        with get_db() as conn:
            payment = find_payment_for_event(conn, "razorpay", reference, "")
        if not payment:
            return None
        if payment["status"] == "pending":
            _mark_failed(int(payment["id"]), str(pay.get("error_description") or "The payment failed at the provider."))
            return {"ok": True, "processed": True, "payment_id": int(payment["id"])}
        return {"ok": True, "processed": False, "reason": "not_pending"}
    if event_type in ("refund.processed", "refund.created"):
        refund = (entity.get("refund") or {}).get("entity") or {}
        provider_payment_id = str(refund.get("payment_id") or "")
        with get_db() as conn:
            row = conn.execute(
                "SELECT * FROM app_payments WHERE provider = 'razorpay' AND provider_payment_id = ?", (provider_payment_id,)
            ).fetchone()
        if not row:
            return None
        payment = dict(row)
        amount = int(refund.get("amount") or payment["amount_minor"])
        applied = _apply_refund(int(payment["id"]), str(refund.get("id") or ""), amount, source="razorpay_webhook")
        return {"ok": True, "processed": True, "payment_id": int(payment["id"]), "changed": applied["changed"]}
    return None


def process_stripe_event(event_type: str, payload: dict[str, Any]) -> dict[str, Any] | None:
    data = ((payload.get("data") or {}).get("object")) or {}
    if event_type in ("checkout.session.completed", "checkout.session.async_payment_succeeded"):
        if event_type == "checkout.session.completed" and str(data.get("payment_status") or "") != "paid":
            return None
        reference = str(data.get("client_reference_id") or (data.get("metadata") or {}).get("transaction_id") or "")
        with get_db() as conn:
            payment = find_payment_for_event(conn, "stripe", reference, str(data.get("id") or ""))
        if not payment:
            return None
        amount_total = int(data.get("amount_total") or 0)
        currency = str(data.get("currency") or "").upper()
        if currency != payment["currency"] or amount_total != int(payment["amount_minor"]):
            _mark_failed(int(payment["id"]), "The paid amount or currency did not match the checkout.")
            return {"ok": True, "processed": False, "reason": "amount_mismatch"}
        applied = _apply_success(
            int(payment["id"]), str(data.get("payment_intent") or ""), amount_minor=amount_total, currency=currency, source="stripe_webhook"
        )
        return {"ok": True, "processed": True, "payment_id": int(payment["id"]), "changed": applied["changed"]}
    if event_type == "checkout.session.expired":
        reference = str(data.get("client_reference_id") or (data.get("metadata") or {}).get("transaction_id") or "")
        with get_db() as conn:
            payment = find_payment_for_event(conn, "stripe", reference, str(data.get("id") or ""))
        if not payment:
            return None
        _mark_cancelled(int(payment["id"]), "The checkout session expired.")
        return {"ok": True, "processed": True, "payment_id": int(payment["id"])}
    if event_type == "checkout.session.async_payment_failed":
        reference = str(data.get("client_reference_id") or (data.get("metadata") or {}).get("transaction_id") or "")
        with get_db() as conn:
            payment = find_payment_for_event(conn, "stripe", reference, str(data.get("id") or ""))
        if not payment:
            return None
        _mark_failed(int(payment["id"]), "The asynchronous payment failed.")
        return {"ok": True, "processed": True, "payment_id": int(payment["id"])}
    if event_type == "charge.refunded":
        payment_intent = str(data.get("payment_intent") or "")
        with get_db() as conn:
            row = conn.execute(
                "SELECT * FROM app_payments WHERE provider = 'stripe' AND provider_payment_id = ?", (payment_intent,)
            ).fetchone()
        if not row:
            return None
        payment = dict(row)
        applied = _apply_refund(int(payment["id"]), "", int(data.get("amount_refunded") or 0), source="stripe_webhook")
        return {"ok": True, "processed": True, "payment_id": int(payment["id"]), "changed": applied["changed"]}
    return None
