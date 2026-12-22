"""Core database, token, network and authentication tests."""
from __future__ import annotations

import time

import pytest

from backend.core.database import get_db, get_schema_version
from backend.core import netinfo
from backend.services import logs, security, streaming
from backend.services.settings import get_settings, save_settings, validate_setting


def test_database_schema_is_initialized(client):
    assert get_schema_version() >= 1
    with get_db() as conn:
        tables = {row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()}
    for expected in ("cinemas", "halls", "movies", "qr_sessions", "streaming_sessions", "analytics", "system_logs", "server_settings", "calibration_reports"):
        assert expected in tables


def test_public_health_and_mobile_entry(client):
    health = client.get("/api/health")
    assert health.status_code == 200
    assert health.json()["status"] == "ok"
    assert health.json()["app"] == "CinemaCast"

    entry = client.get("/m/not-a-real-token")
    assert entry.status_code == 200
    assert "text/html" in entry.headers["content-type"]
    assert "default-src 'self'" in entry.headers["content-security-policy"]
    assert entry.headers["x-content-type-options"] == "nosniff"

    mobile = client.get("/mobile/")
    assert mobile.status_code == 200
    assert "text/html" in mobile.headers["content-type"]


def test_admin_api_requires_valid_token(client, admin_headers):
    assert client.get("/api/cinemas").status_code == 401
    assert client.get("/api/cinemas", headers={"X-Admin-Token": "wrong-token"}).status_code == 401
    ok = client.get("/api/cinemas", headers=admin_headers)
    assert ok.status_code == 200
    assert ok.json() == {"items": []}


def test_admin_rate_limit_locks_after_repeated_failures(client):
    client.put("/api/settings", headers={"X-Admin-Token": security.get_admin_token()}, json={"updates": {"security_rate_limit_attempts": 5}})
    # Admin limiter is separate from viewer limiter, but shares config values.
    for _ in range(5):
        assert client.get("/api/cinemas", headers={"X-Admin-Token": "bad"}).status_code == 401
    locked = client.get("/api/cinemas", headers={"X-Admin-Token": "bad"})
    assert locked.status_code == 429
    assert locked.json()["detail"]["code"] == "rate_limited"
    # The correct token is also rate-limited until the window passes.
    assert client.get("/api/cinemas", headers={"X-Admin-Token": security.get_admin_token()}).status_code == 429
    security.get_limiter().clear()
    assert client.get("/api/cinemas", headers={"X-Admin-Token": security.get_admin_token()}).status_code == 200


def test_qr_tokens_are_signed_and_reject_tampering_and_expiry():
    now = int(time.time())
    raw = security.sign_qr_token(jti="jti-1", hall_id=3, movie_id=9, nonce="abcd1234", iat=now - 10, exp=now + 120)
    payload = security.verify_qr_token(raw, now)
    assert payload == {"typ": "qr", "v": 1, "jti": "jti-1", "hid": 3, "mid": 9, "nonce": "abcd1234", "iat": now - 10, "exp": now + 120}
    # Token must not leak file paths or raw HLS URLs.
    assert "sample" not in raw and "hls" not in raw and "master" not in raw

    tampered = raw[:-2] + ("aa" if not raw.endswith("aa") else "bb")
    with pytest.raises(security.TokenError) as tampered_error:
        security.verify_qr_token(tampered, now)
    assert tampered_error.value.code == "invalid"

    with pytest.raises(security.TokenError) as expired_error:
        security.verify_qr_token(raw, now + 121)
    assert expired_error.value.code == "expired"


def test_network_helpers_only_allow_private_ranges():
    networks = netinfo.parse_allowed_subnets("192.168.10.0/24, 10.0.0.0/8, 172.16.5.0/24")
    assert [str(n) for n in networks] == ["192.168.10.0/24", "10.0.0.0/8", "172.16.5.0/24"]
    with pytest.raises(ValueError):
        netinfo.parse_allowed_subnets("8.8.8.0/24")
    with pytest.raises(ValueError):
        netinfo.parse_allowed_subnets("2001:db8::/32")
    with pytest.raises(ValueError):
        netinfo.parse_allowed_subnets("not-a-subnet")

    assert netinfo.ip_in_networks("192.168.10.42", networks)
    assert not netinfo.ip_in_networks("192.168.11.42", networks)
    assert not netinfo.ip_in_networks("not-an-ip", networks)

    resolved = netinfo.resolve_allowed_networks("192.168.10.0/24,192.168.20.0/24", "")
    resolved_strings = [str(n) for n in resolved]
    assert "192.168.10.0/24" in resolved_strings and "192.168.20.0/24" in resolved_strings
    assert "127.0.0.0/8" in resolved_strings


def test_settings_validation_and_persistence():
    fresh = get_settings()
    assert fresh["streaming_max_quality"] == "1080p"
    assert fresh["app_theme"] == "dark"
    assert fresh["streaming_max_viewers"] == 20

    save_settings({"streaming_max_viewers": 12, "app_theme": "light", "app_notifications": False})
    saved = get_settings()
    assert saved["streaming_max_viewers"] == 12
    assert saved["app_theme"] == "light"
    assert saved["app_notifications"] is False

    for key, value in (
        ("streaming_max_viewers", 0),
        ("streaming_max_viewers", 501),
        ("streaming_max_viewers", "many"),
        ("streaming_max_viewers", 2.5),
        ("app_theme", "neon"),
        ("allowed_subnets", "8.8.8.0/24"),
        ("server_port", 80),
        ("unknown_key", 1),
    ):
        with pytest.raises(ValueError):
            validate_setting(key, value)

    with pytest.raises(ValueError):
        save_settings({})
    with pytest.raises(ValueError):
        save_settings({"streaming_max_viewers": 9999})


def test_logs_redact_secrets_and_tokens():
    logs.clear_logs()
    logs.log_event(
        "WARNING",
        "security",
        "Request failed for /m/SECRET_TOKEN_VALUE and /stream/SESSION_RAW/master.m3u8",
        {
            "token": "qr-secret",
            "session_token": "session-secret",
            "admin_token": "admin-secret",
            "qr_url": "http://192.168.1.5:8730/m/secret",
            "url": "http://192.168.1.5:8730/stream/secret/master.m3u8",
            "ip": "192.168.1.50",
            "reason": "expired",
        },
    )
    result = logs.query_logs(limit=10)
    assert result["total"] == 1
    entry = result["items"][0]
    for raw in ("SECRET_TOKEN_VALUE", "SESSION_RAW", "qr-secret", "session-secret", "admin-secret", "/m/secret", "/stream/secret"):
        assert raw not in entry["message"]
        assert raw not in str(entry["details"])
    assert entry["message"].count("[redacted]") == 2
    assert entry["details"]["ip"] == "192.168.1.50"
    assert entry["details"]["reason"] == "expired"
    assert set(entry["details"].keys()) == {"ip", "reason"}


def test_streaming_requires_running_server_for_validation():
    streaming.reset_runtime_state()
    with pytest.raises(streaming.ViewerError) as error:
        streaming.validate_stream_request("any-token", "master.m3u8", "192.168.1.50")
    assert error.value.code == "server_unavailable"
    assert error.value.status_code == 503
