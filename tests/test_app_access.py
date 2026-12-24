"""View-only access gate and one-time app unlock payment tests."""
from __future__ import annotations

import hashlib
import hmac
import json

from backend.core.database import transaction
from backend.services import billing


def lock_app() -> None:
    with transaction() as conn:
        conn.execute("DELETE FROM app_payments")


def razorpay_headers(raw: bytes, secret: str, event_id: str) -> dict[str, str]:
    signature = hmac.new(secret.encode(), raw, hashlib.sha256).hexdigest()
    return {"X-Razorpay-Signature": signature, "X-Razorpay-Event-Id": event_id, "Content-Type": "application/json"}


def enable_razorpay(monkeypatch, secret: str = "whsec_rzp_app"):
    monkeypatch.setenv("CINEMACAST_RAZORPAY_KEY_ID", "rzp_test_key")
    monkeypatch.setenv("CINEMACAST_RAZORPAY_KEY_SECRET", "rzp_secret_test")
    monkeypatch.setenv("CINEMACAST_RAZORPAY_WEBHOOK_SECRET", secret)
    monkeypatch.setenv("CINEMACAST_PUBLIC_BASE_URL", "https://pay.example.test")


def test_locked_app_allows_viewing_but_blocks_all_features(client, admin_headers, monkeypatch):
    for key in (
        "CINEMACAST_RAZORPAY_KEY_ID",
        "CINEMACAST_RAZORPAY_KEY_SECRET",
        "CINEMACAST_RAZORPAY_WEBHOOK_SECRET",
        "CINEMACAST_PUBLIC_BASE_URL",
    ):
        monkeypatch.delenv(key, raising=False)
    lock_app()

    status = client.get("/api/access/status", headers=admin_headers)
    assert status.status_code == 200, status.text
    assert status.json()["unlocked"] is False and status.json()["mode"] == "view_only"
    assert status.json()["currencies"]["INR"]["price_minor"] == 49900
    assert status.json()["currencies"]["USD"]["price_minor"] == 490

    # Reading the app is allowed.
    assert client.get("/api/cinemas", headers=admin_headers).status_code == 200
    assert client.get("/api/settings", headers=admin_headers).status_code == 200
    assert client.get("/api/billing/config", headers=admin_headers).status_code == 200

    # Every feature request is blocked with a clear payment_required error.
    blocked = client.post("/api/cinemas", headers=admin_headers, json={"name": "Blocked Cinema"})
    assert blocked.status_code == 402
    assert blocked.json()["detail"]["code"] == "payment_required"
    assert blocked.json()["detail"]["unlock_required"] is True
    assert client.post("/api/server/start", headers=admin_headers).status_code == 402
    assert client.put("/api/settings", headers=admin_headers, json={"updates": {"app_theme": "light"}}).status_code == 402
    assert client.post("/api/backups", headers=admin_headers).status_code == 402
    assert client.post("/api/qr/revoke-hall", headers=admin_headers, json={"hall_id": 1}).status_code == 402
    assert client.put("/api/settings/database-path", headers=admin_headers, json={"path": "C:/tmp/x.db"}).status_code == 402

    # Unlock checkout without provider configuration gives a clear error, not a fake success.
    checkout = client.post("/api/access/checkout", headers=admin_headers, json={"currency": "INR"})
    assert checkout.status_code == 503
    assert checkout.json()["detail"]["code"] == "payment_provider_unavailable"
    assert "CINEMACAST_RAZORPAY_KEY_ID" in " ".join(checkout.json()["detail"]["missing_env"])
    assert client.get("/api/access/status", headers=admin_headers).json()["unlocked"] is False


def test_unlock_checkout_and_server_verification_opens_all_features(client, admin_headers, monkeypatch):
    enable_razorpay(monkeypatch, "whsec_rzp_app")
    lock_app()

    def fake_http(method, url, *, headers=None, body=None, timeout=25):
        if method == "POST" and url.endswith("/v1/payment_links"):
            payload = json.loads(body.decode())
            assert payload["amount"] == 49900 and payload["currency"] == "INR"
            assert payload["notes"]["product"] == "app_unlock"
            return {"id": "plink_app_1", "short_url": "https://rzp.io/i/appunlock"}
        raise AssertionError(f"unexpected provider call {method} {url}")

    monkeypatch.setattr(billing, "_http_json", fake_http)
    monkeypatch.setattr("backend.api.routes.access.webbrowser.open", lambda *args, **kwargs: True)

    checkout = client.post("/api/access/checkout", headers=admin_headers, json={"currency": "INR"})
    assert checkout.status_code == 200, checkout.text
    payment = checkout.json()["payment"]
    assert payment["status"] == "pending" and payment["amount_minor"] == 49900
    assert payment["transaction_id"].startswith("cc_app_")
    assert checkout.json()["status"]["unlocked"] is False

    # Repeating the same checkout reuses the pending payment.
    again = client.post("/api/access/checkout", headers=admin_headers, json={"currency": "INR"})
    assert again.json()["payment"]["id"] == payment["id"]

    opened = client.post(f"/api/access/payments/{payment['id']}/open", headers=admin_headers)
    assert opened.status_code == 200 and opened.json()["checkout_url"] == "https://rzp.io/i/appunlock"

    # Still locked until the provider is asked and confirms the payment.
    assert client.post("/api/cinemas", headers=admin_headers, json={"name": "Still Blocked"}).status_code == 402
    monkeypatch.setattr(
        billing,
        "_provider_query_checkout",
        lambda row: {"state": "success", "provider_payment_id": "pay_app_1", "amount_paid": int(row["amount_minor"]), "currency": "INR", "paid_at": billing.now_iso()},
    )
    verified = client.post(f"/api/access/payments/{payment['id']}/verify", headers=admin_headers)
    assert verified.status_code == 200, verified.text
    assert verified.json()["payment"]["status"] == "success" and verified.json()["changed"] is True
    assert verified.json()["status"]["unlocked"] is True

    created = client.post("/api/cinemas", headers=admin_headers, json={"name": "Now Allowed"})
    assert created.status_code == 200, created.text
    assert client.post("/api/access/checkout", headers=admin_headers, json={"currency": "INR"}).status_code == 409


def test_unlock_webhook_and_refund_relocks_app(client, admin_headers, monkeypatch):
    secret = "whsec_rzp_app_webhook"
    enable_razorpay(monkeypatch, secret)
    monkeypatch.setattr(
        billing,
        "_http_json",
        lambda method, url, **kwargs: {"id": "plink_app_wh", "short_url": "https://rzp.io/i/appwh"},
    )
    lock_app()
    payment = client.post("/api/access/checkout", headers=admin_headers, json={"currency": "INR"}).json()["payment"]

    paid_event = {
        "event": "payment_link.paid",
        "payload": {
            "payment_link": {"entity": {"id": payment["provider_order_id"], "reference_id": payment["transaction_id"], "currency": "INR", "amount_paid": 49900}},
            "payment": {"entity": {"id": "pay_app_wh_1", "amount": 49900}},
        },
    }
    raw = json.dumps(paid_event).encode()
    bad = client.post("/api/webhooks/razorpay", content=raw, headers={**razorpay_headers(raw, secret, "evt_app_bad"), "X-Razorpay-Signature": "00"})
    assert bad.status_code == 400 and bad.json()["detail"]["code"] == "invalid_signature"
    assert client.get("/api/access/status", headers=admin_headers).json()["unlocked"] is False

    good = client.post("/api/webhooks/razorpay", content=raw, headers=razorpay_headers(raw, secret, "evt_app_paid"))
    assert good.status_code == 200 and good.json()["processed"] is True and good.json()["changed"] is True
    assert client.get("/api/access/status", headers=admin_headers).json()["unlocked"] is True
    assert client.post("/api/cinemas", headers=admin_headers, json={"name": "After Webhook"}).status_code == 200

    # Replay is ignored.
    replay = client.post("/api/webhooks/razorpay", content=raw, headers=razorpay_headers(raw, secret, "evt_app_paid"))
    assert replay.json()["duplicate"] is True

    refund_event = {
        "event": "refund.processed",
        "payload": {"refund": {"entity": {"id": "rfnd_app_1", "payment_id": "pay_app_wh_1", "amount": 49900}}},
    }
    refund_raw = json.dumps(refund_event).encode()
    refunded = client.post("/api/webhooks/razorpay", content=refund_raw, headers=razorpay_headers(refund_raw, secret, "evt_app_refund"))
    assert refunded.status_code == 200 and refunded.json()["processed"] is True and refunded.json()["changed"] is True
    status = client.get("/api/access/status", headers=admin_headers).json()
    assert status["unlocked"] is False and status["latest_payment"]["status"] == "refunded"
    blocked = client.post("/api/cinemas", headers=admin_headers, json={"name": "Locked Again"})
    assert blocked.status_code == 402 and blocked.json()["detail"]["code"] == "payment_required"
