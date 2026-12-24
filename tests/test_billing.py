"""Show billing, pricing, provider webhooks, viewer charging and revenue tests."""
from __future__ import annotations

import hashlib
import hmac
import json
import time

import pytest
from fastapi.testclient import TestClient

from backend.core.database import get_db
from backend.main import app
from backend.services import billing, qr_generator
from tests.conftest import make_qr, token_from_url

LAN_IP = "192.168.1.50"


def viewer_client(ip: str = LAN_IP) -> TestClient:
    return TestClient(app, client=(ip, 51000))


def authorize(viewer: TestClient, token: str, resume_session: str | None = None):
    body = {"token": token}
    if resume_session:
        body["resume_session"] = resume_session
    return viewer.post("/api/viewer/authorize", json=body)


def razorpay_headers(raw: bytes, secret: str, event_id: str) -> dict[str, str]:
    signature = hmac.new(secret.encode(), raw, hashlib.sha256).hexdigest()
    return {"X-Razorpay-Signature": signature, "X-Razorpay-Event-Id": event_id, "Content-Type": "application/json"}


def stripe_headers(raw: bytes, secret: str, timestamp: int | None = None) -> dict[str, str]:
    ts = int(time.time()) if timestamp is None else timestamp
    signature = hmac.new(secret.encode(), f"{ts}.".encode() + raw, hashlib.sha256).hexdigest()
    return {"Stripe-Signature": f"t={ts},v1={signature}", "Content-Type": "application/json"}


def enable_razorpay(monkeypatch, secret: str = "whsec_rzp_test", key_secret: str = "rzp_secret_test"):
    monkeypatch.setenv("CINEMACAST_RAZORPAY_KEY_ID", "rzp_test_key")
    monkeypatch.setenv("CINEMACAST_RAZORPAY_KEY_SECRET", key_secret)
    monkeypatch.setenv("CINEMACAST_RAZORPAY_WEBHOOK_SECRET", secret)
    monkeypatch.setenv("CINEMACAST_PUBLIC_BASE_URL", "https://pay.example.test")


def enable_stripe(monkeypatch, secret: str = "whsec_stripe_test"):
    monkeypatch.setenv("CINEMACAST_STRIPE_SECRET_KEY", "sk_test_value")
    monkeypatch.setenv("CINEMACAST_STRIPE_WEBHOOK_SECRET", secret)
    monkeypatch.setenv("CINEMACAST_PUBLIC_BASE_URL", "https://pay.example.test")


def test_pricing_configuration_is_regional_and_configurable(client, admin_headers, monkeypatch):
    for key in (
        "CINEMACAST_PRICE_INR_PAY_PER_VIEWER",
        "CINEMACAST_PRICE_INR_UNLIMITED_PASS",
        "CINEMACAST_PRICE_USD_PAY_PER_VIEWER",
        "CINEMACAST_PRICE_USD_UNLIMITED_PASS",
        "CINEMACAST_RAZORPAY_KEY_ID",
        "CINEMACAST_RAZORPAY_KEY_SECRET",
        "CINEMACAST_RAZORPAY_WEBHOOK_SECRET",
        "CINEMACAST_STRIPE_SECRET_KEY",
        "CINEMACAST_STRIPE_WEBHOOK_SECRET",
        "CINEMACAST_PUBLIC_BASE_URL",
    ):
        monkeypatch.delenv(key, raising=False)
    config = client.get("/api/billing/config", headers=admin_headers)
    assert config.status_code == 200, config.text
    data = config.json()
    inr = data["currencies"]["INR"]
    usd = data["currencies"]["USD"]
    assert (inr["pay_per_viewer_minor"], inr["unlimited_pass_minor"]) == (5000, 49900)
    assert (usd["pay_per_viewer_minor"], usd["unlimited_pass_minor"]) == (50, 490)
    assert inr["provider"] == "razorpay" and usd["provider"] == "stripe"
    assert inr["provider_ready"] is False and usd["provider_ready"] is False
    assert usd["pay_per_viewer_minor"] != round(5000 / 83)  # no silent conversion

    # Admin-configurable prices come from the server environment in major units.
    monkeypatch.setenv("CINEMACAST_PRICE_INR_PAY_PER_VIEWER", "60")
    monkeypatch.setenv("CINEMACAST_PRICE_USD_UNLIMITED_PASS", "5.90")
    monkeypatch.setenv("CINEMACAST_RAZORPAY_KEY_ID", "rzp_test_key")
    monkeypatch.setenv("CINEMACAST_RAZORPAY_KEY_SECRET", "rzp_secret_test")
    monkeypatch.setenv("CINEMACAST_RAZORPAY_WEBHOOK_SECRET", "whsec_test")
    changed = client.get("/api/billing/config", headers=admin_headers).json()
    assert changed["currencies"]["INR"]["pay_per_viewer_minor"] == 6000
    assert changed["currencies"]["USD"]["unlimited_pass_minor"] == 590
    assert changed["currencies"]["USD"]["pay_per_viewer_minor"] == 50
    assert changed["currencies"]["INR"]["provider_ready"] is False  # public base URL is still missing
    raw = json.dumps(changed)
    assert "rzp_secret_test" not in raw and "whsec_test" not in raw


def test_unpaid_show_blocks_viewers_and_has_unique_show_id(client, admin_headers, ready_hall):
    hall_id = ready_hall["hall_id"]
    qr = make_qr(client, admin_headers, hall_id, paid=False)
    assert qr["payment_status"] == "not_paid"
    assert qr["payment_status_label"] == "Not Paid"
    assert qr["billing"]["billing_plan"] == ""
    assert len(qr["show_id"]) >= 20
    second = make_qr(client, admin_headers, hall_id, paid=False)
    assert second["show_id"] != qr["show_id"]

    phone = viewer_client()
    token = token_from_url(second["url"])
    denied = authorize(phone, token)
    assert denied.status_code == 402
    assert denied.json()["detail"]["code"] == "payment_required"

    # A failed provider checkout reports a clear configuration error, not a fake success.
    response = client.post(
        f"/api/billing/shows/{second['id']}/checkout",
        headers=admin_headers,
        json={"plan": "unlimited_pass", "currency": "INR"},
    )
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "payment_provider_unavailable"
    assert "CINEMACAST_RAZORPAY_KEY_ID" in " ".join(response.json()["detail"]["missing_env"])
    assert qr_generator.get_qr(second["id"])["payment_status"] == "not_paid"


def test_pay_per_viewer_razorpay_checkout_webhook_charging_and_topup(client, admin_headers, ready_hall, monkeypatch):
    secret = "whsec_rzp_test"
    enable_razorpay(monkeypatch, secret)
    calls: list[tuple[str, str]] = []

    def fake_http(method, url, *, headers=None, body=None, timeout=25):
        calls.append((method, url))
        if method == "POST" and url.endswith("/v1/payment_links"):
            payload = json.loads(body.decode())
            assert payload["currency"] == "INR"
            return {"id": f"plink_{len(calls)}", "short_url": f"https://rzp.io/i/test{len(calls)}"}
        if method == "GET" and "/v1/payment_links/" in url:
            return {"status": "paid", "amount_paid": 5000, "currency": "INR", "id": "plink_poll"}
        if method == "GET" and "/v1/payments?" in url:
            return {"items": [{"id": "pay_polled", "status": "captured", "amount": 5000}]}
        raise AssertionError(f"unexpected provider call {method} {url}")

    monkeypatch.setattr(billing, "_http_json", fake_http)

    qr = make_qr(client, admin_headers, ready_hall["hall_id"], paid=False, max_viewers=5)
    show_path = f"/api/billing/shows/{qr['id']}"
    monkeypatch.setattr("backend.api.routes.billing.webbrowser.open", lambda *args, **kwargs: True)

    checkout = client.post(show_path + "/checkout", headers=admin_headers, json={"plan": "pay_per_viewer", "currency": "INR", "viewers": 2})
    assert checkout.status_code == 200, checkout.text
    payment = checkout.json()["payment"]
    assert payment["amount_minor"] == 10000 and payment["viewers_covered"] == 2 and payment["status"] == "pending"
    assert payment["transaction_id"].startswith("cc_")
    assert payment["provider"] == "razorpay"
    assert checkout.json()["show"]["payment_status"] == "awaiting_payment"

    # Repeating the same checkout returns the same pending payment (no duplicate charge order).
    again = client.post(show_path + "/checkout", headers=admin_headers, json={"plan": "pay_per_viewer", "currency": "INR", "viewers": 2})
    assert again.json()["payment"]["id"] == payment["id"]

    # The other plan cannot be combined with this show.
    locked = client.post(show_path + "/checkout", headers=admin_headers, json={"plan": "unlimited_pass", "currency": "INR"})
    assert locked.status_code == 409 and locked.json()["detail"]["code"] == "plan_locked"

    # The hosted checkout page can be opened in the system browser.
    opened = client.post(f"/api/billing/payments/{payment['id']}/open", headers=admin_headers)
    assert opened.status_code == 200 and opened.json()["checkout_url"].startswith("https://rzp.io/")

    phone = viewer_client()
    other = viewer_client("192.168.1.51")
    third = viewer_client("192.168.1.52")
    token = token_from_url(qr["url"])
    # Still unpaid: viewers cannot join before the signed webhook confirms the payment.
    assert authorize(phone, token).status_code == 402

    event = {
        "event": "payment_link.paid",
        "payload": {
            "payment_link": {"entity": {"id": payment["provider_order_id"], "reference_id": payment["transaction_id"], "currency": "INR", "amount_paid": 10000}},
            "payment": {"entity": {"id": "pay_test_1", "amount": 10000, "status": "captured"}},
        },
    }
    raw = json.dumps(event).encode()
    bad = client.post("/api/webhooks/razorpay", content=raw, headers={**razorpay_headers(raw, secret, "evt_bad"), "X-Razorpay-Signature": "00"})
    assert bad.status_code == 400 and bad.json()["detail"]["code"] == "invalid_signature"
    assert authorize(phone, token).status_code == 402

    good = client.post("/api/webhooks/razorpay", content=raw, headers=razorpay_headers(raw, secret, "evt_paid_1"))
    assert good.status_code == 200, good.text
    assert good.json()["processed"] is True and good.json()["changed"] is True
    detail = client.get(f"/api/billing/payments/{payment['id']}", headers=admin_headers).json()
    assert detail["status"] == "success" and detail["provider_payment_id"] == "pay_test_1" and detail["paid_at"]
    assert detail["show"]["payment_status"] == "payment_verified"

    # Replay of the same webhook event is ignored.
    replay = client.post("/api/webhooks/razorpay", content=raw, headers=razorpay_headers(raw, secret, "evt_paid_1"))
    assert replay.status_code == 200 and replay.json()["duplicate"] is True
    assert len(client.get(f"/api/billing/shows/{qr['id']}", headers=admin_headers).json()["payments"]) == 1

    # First viewer joins: counted once. Reconnecting the same phone does not charge again.
    first_session = authorize(phone, token)
    assert first_session.status_code == 200, first_session.text
    show = client.get(show_path, headers=admin_headers).json()["show"]
    assert show["billable_viewers"] == 1 and show["prepaid_viewers"] == 2 and show["payment_status"] == "active"
    reconnect = authorize(phone, token)
    assert reconnect.status_code == 200, reconnect.text
    show = client.get(show_path, headers=admin_headers).json()["show"]
    assert show["billable_viewers"] == 1
    with get_db() as conn:
        assert conn.execute("SELECT COUNT(*) AS c FROM show_billable_viewers WHERE qr_session_id = ?", (qr["id"],)).fetchone()["c"] == 1

    # Second unique viewer uses the last paid slot.
    assert authorize(other, token).status_code == 200
    show = client.get(show_path, headers=admin_headers).json()["show"]
    assert show["billable_viewers"] == 2 and show["remaining_viewer_slots"] == 0

    # Third viewer is blocked until the owner pays for another slot.
    blocked = authorize(third, token)
    assert blocked.status_code == 402 and blocked.json()["detail"]["code"] == "payment_required"
    assert blocked.json()["detail"]["paid_viewers"] == 2

    # Top-up charges only the extra viewer slot.
    topup = client.post(show_path + "/checkout", headers=admin_headers, json={"plan": "pay_per_viewer", "currency": "INR", "viewers": 3})
    assert topup.status_code == 200, topup.text
    top_payment = topup.json()["payment"]
    assert top_payment["amount_minor"] == 5000 and top_payment["viewers_covered"] == 1 and top_payment["id"] != payment["id"]
    top_event = {
        "event": "payment_link.paid",
        "payload": {
            "payment_link": {"entity": {"id": top_payment["provider_order_id"], "reference_id": top_payment["transaction_id"], "currency": "INR"}},
            "payment": {"entity": {"id": "pay_test_2", "amount": 5000}},
        },
    }
    top_raw = json.dumps(top_event).encode()
    assert client.post("/api/webhooks/razorpay", content=top_raw, headers=razorpay_headers(top_raw, secret, "evt_paid_2")).json()["processed"] is True
    assert authorize(third, token).status_code == 200

    # Another top-up is created, fails at the provider, and the show shows Payment Failed.
    failed_checkout = client.post(show_path + "/checkout", headers=admin_headers, json={"plan": "pay_per_viewer", "currency": "INR", "viewers": 4}).json()["payment"]
    fail_event = {
        "event": "payment.failed",
        "payload": {"payment": {"entity": {"id": "pay_failed", "notes": {"transaction_id": failed_checkout["transaction_id"]}, "error_description": "Card declined"}}},
    }
    fail_raw = json.dumps(fail_event).encode()
    assert client.post("/api/webhooks/razorpay", content=fail_raw, headers=razorpay_headers(fail_raw, secret, "evt_failed")).json()["processed"] is True
    failed_show = client.get(show_path, headers=admin_headers).json()
    assert failed_show["payments"][0]["status"] == "failed" and failed_show["payments"][0]["failure_reason"] == "Card declined"
    # The current viewers are still covered, so the active show keeps working.
    assert failed_show["show"]["payment_status"] == "active"

    # A new checkout can be verified by asking the provider server-side, never by trusting the client.
    retry_response = client.post(show_path + "/checkout", headers=admin_headers, json={"plan": "pay_per_viewer", "currency": "INR", "viewers": 4})
    assert retry_response.status_code == 200, retry_response.text
    retry = retry_response.json()["payment"]
    # Re-point the provider response for this checkout so polling returns this payment's terms.
    monkeypatch.setattr(
        billing,
        "_provider_query_checkout",
        lambda row: {"state": "success", "provider_payment_id": "pay_polled", "amount_paid": int(row["amount_minor"]), "currency": "INR", "paid_at": billing.now_iso()},
    )
    verified = client.post(f"/api/billing/payments/{retry['id']}/verify", headers=admin_headers)
    assert verified.status_code == 200, verified.text
    assert verified.json()["payment"]["status"] == "success" and verified.json()["changed"] is True
    assert client.get(show_path, headers=admin_headers).json()["show"]["billable_viewers"] == 3

    # Each viewer was charged once: 2 + 1 + 1 slots = 4 slots paid, 3 viewers counted.
    with get_db() as conn:
        assert conn.execute("SELECT COUNT(*) AS c FROM show_billable_viewers WHERE qr_session_id = ?", (qr["id"],)).fetchone()["c"] == 3

    # A show whose very first payment fails shows Payment Failed and stays closed to viewers.
    unpaid = make_qr(client, admin_headers, ready_hall["hall_id"], paid=False)
    unpaid_token = token_from_url(unpaid["url"])
    unpaid_payment = client.post(
        f"/api/billing/shows/{unpaid['id']}/checkout", headers=admin_headers, json={"plan": "pay_per_viewer", "currency": "INR", "viewers": 1}
    ).json()["payment"]
    unpaid_fail = {
        "event": "payment.failed",
        "payload": {"payment": {"entity": {"id": "pay_failed_0", "notes": {"transaction_id": unpaid_payment["transaction_id"]}, "error_description": "Card declined"}}},
    }
    unpaid_raw = json.dumps(unpaid_fail).encode()
    assert client.post("/api/webhooks/razorpay", content=unpaid_raw, headers=razorpay_headers(unpaid_raw, secret, "evt_failed_0")).json()["processed"] is True
    assert client.get(f"/api/billing/shows/{unpaid['id']}", headers=admin_headers).json()["show"]["payment_status"] == "payment_failed"
    assert authorize(viewer_client("192.168.1.53"), unpaid_token).status_code == 402


def test_unlimited_pass_stripe_webhook_unlimited_viewers_no_carry_over_and_refund(client, admin_headers, ready_hall, monkeypatch):
    secret = "whsec_stripe_test"
    enable_stripe(monkeypatch, secret)
    calls: list[tuple[str, str]] = []

    def fake_http(method, url, *, headers=None, body=None, timeout=25):
        calls.append((method, url))
        if method == "POST" and url.endswith("/v1/checkout/sessions"):
            assert b"unit_amount%5D=490" in body and b"currency%5D=usd" in body
            return {"id": f"cs_test_{len(calls)}", "url": f"https://checkout.stripe.com/c/pay/cs_test_{len(calls)}"}
        if method == "POST" and url.endswith("/v1/refunds"):
            assert b"payment_intent=pi_pass_test" in body
            return {"id": "re_test_1", "status": "succeeded"}
        if method == "POST" and url.endswith("/expire"):
            return {"id": "cs_expired", "status": "expired"}
        raise AssertionError(f"unexpected provider call {method} {url}")

    monkeypatch.setattr(billing, "_http_json", fake_http)

    qr = make_qr(client, admin_headers, ready_hall["hall_id"], paid=False, max_viewers=5)
    show_path = f"/api/billing/shows/{qr['id']}"
    token = token_from_url(qr["url"])
    phones = [viewer_client(f"192.168.1.{60 + index}") for index in range(3)]
    assert authorize(phones[0], token).status_code == 402

    checkout = client.post(show_path + "/checkout", headers=admin_headers, json={"plan": "unlimited_pass", "currency": "USD"})
    assert checkout.status_code == 200, checkout.text
    payment = checkout.json()["payment"]
    assert payment["provider"] == "stripe" and payment["currency"] == "USD" and payment["amount_minor"] == 490
    assert payment["viewers_covered"] == 0 and payment["plan"] == "unlimited_pass"
    assert authorize(phones[0], token).status_code == 402

    event = {
        "id": "evt_stripe_pass_1",
        "type": "checkout.session.completed",
        "data": {
            "object": {
                "id": payment["provider_order_id"],
                "client_reference_id": payment["transaction_id"],
                "payment_status": "paid",
                "amount_total": 490,
                "currency": "usd",
                "payment_intent": "pi_pass_test",
            }
        },
    }
    raw = json.dumps(event).encode()
    # Old timestamps are rejected to protect against replays.
    stale = client.post("/api/webhooks/stripe", content=raw, headers=stripe_headers(raw, secret, timestamp=int(time.time()) - 3600))
    assert stale.status_code == 400 and stale.json()["detail"]["code"] == "invalid_signature"
    bad = client.post("/api/webhooks/stripe", content=raw, headers={**stripe_headers(raw, secret), "Stripe-Signature": "t=1,v1=deadbeef"})
    assert bad.status_code == 400
    ok = client.post("/api/webhooks/stripe", content=raw, headers=stripe_headers(raw, secret))
    assert ok.status_code == 200 and ok.json()["processed"] is True, ok.text
    replay = client.post("/api/webhooks/stripe", content=raw, headers=stripe_headers(raw, secret))
    assert replay.json()["duplicate"] is True

    show = client.get(show_path, headers=admin_headers).json()["show"]
    assert show["payment_status"] == "payment_verified" and show["unlimited_viewers"] is True
    for index, phone in enumerate(phones):
        result = authorize(phone, token)
        assert result.status_code == 200, result.text
        assert result.json()["resumed"] is False
    show = client.get(show_path, headers=admin_headers).json()["show"]
    assert show["billable_viewers"] == 3 and show["payment_status"] == "active"
    assert show["amount_charged_minor"] == 490
    # Pass viewers are never charged per viewer.
    assert len(client.get(show_path, headers=admin_headers).json()["payments"]) == 1

    # A second pass or the other plan cannot be bought for the same show.
    again = client.post(show_path + "/checkout", headers=admin_headers, json={"plan": "unlimited_pass", "currency": "USD"})
    assert again.status_code == 409 and again.json()["detail"]["code"] == "already_paid"
    combine = client.post(show_path + "/checkout", headers=admin_headers, json={"plan": "pay_per_viewer", "currency": "INR", "viewers": 1})
    assert combine.status_code == 409

    # Revenue dashboard reflects the pass sale.
    dashboard = client.get("/api/billing/dashboard", headers=admin_headers).json()
    assert dashboard["revenue_by_currency"]["USD"]["total_minor"] == 490
    assert dashboard["unlimited_pass_purchases"]["USD"] == 1
    assert dashboard["pay_per_viewer_revenue"].get("USD", 0) == 0
    assert any(row["show_id"] == qr["show_id"] for row in dashboard["shows"])
    filtered = client.get("/api/billing/dashboard", headers=admin_headers, params={"plan": "pay_per_viewer"}).json()
    assert filtered["revenue_by_currency"] == {}

    receipt = client.get(f"/api/billing/payments/{payment['id']}/receipt", headers=admin_headers)
    assert receipt.status_code == 200
    assert payment["transaction_id"] in receipt.text and "$4.90" in receipt.text
    assert "card" not in receipt.text.lower() or "never stores card" in receipt.text.lower()
    assert "sk_test_value" not in receipt.text

    # Refund goes through the provider, is recorded, and removes the pass entitlement.
    refund = client.post(f"/api/billing/payments/{payment['id']}/refund", headers=admin_headers, json={"reason": "Customer request"})
    assert refund.status_code == 200, refund.text
    assert refund.json()["payment"]["status"] == "refunded" and refund.json()["payment"]["provider_refund_id"] == "re_test_1"
    assert refund.json()["show"]["unlimited_viewers"] is False
    assert authorize(viewer_client("192.168.1.71"), token).status_code == 402
    after = client.get("/api/billing/dashboard", headers=admin_headers).json()
    assert after["revenue_by_currency"] == {}
    assert len(after["refunds"]) == 1 and after["refunds"][0]["transaction_id"] == payment["transaction_id"]
    # A refunded payment cannot be refunded again.
    twice = client.post(f"/api/billing/payments/{payment['id']}/refund", headers=admin_headers, json={})
    assert twice.status_code == 409

    # The pass does not carry over to a new show in the same hall.
    new_qr = make_qr(client, admin_headers, ready_hall["hall_id"], paid=False, max_viewers=5)
    assert new_qr["payment_status"] == "not_paid"
    assert authorize(viewer_client("192.168.1.70"), token_from_url(new_qr["url"])).status_code == 402


def test_mismatched_amount_webhook_does_not_unlock_show(client, admin_headers, ready_hall, monkeypatch):
    secret = "whsec_rzp_mismatch"
    enable_razorpay(monkeypatch, secret)
    monkeypatch.setattr(
        billing,
        "_http_json",
        lambda method, url, **kwargs: {"id": "plink_mismatch", "short_url": "https://rzp.io/i/mismatch"},
    )
    qr = make_qr(client, admin_headers, ready_hall["hall_id"], paid=False)
    token = token_from_url(qr["url"])
    payment = client.post(
        f"/api/billing/shows/{qr['id']}/checkout", headers=admin_headers, json={"plan": "unlimited_pass", "currency": "INR"}
    ).json()["payment"]
    raw = json.dumps(
        {
            "event": "payment_link.paid",
            "payload": {
                "payment_link": {"entity": {"id": payment["provider_order_id"], "reference_id": payment["transaction_id"], "currency": "INR"}},
                "payment": {"entity": {"id": "pay_short", "amount": 100}},
            },
        }
    ).encode()
    result = client.post("/api/webhooks/razorpay", content=raw, headers=razorpay_headers(raw, secret, "evt_mismatch"))
    assert result.status_code == 200 and result.json()["processed"] is False
    detail = client.get(f"/api/billing/payments/{payment['id']}", headers=admin_headers).json()
    assert detail["status"] == "failed"
    assert authorize(viewer_client("192.168.1.80"), token).status_code == 402
