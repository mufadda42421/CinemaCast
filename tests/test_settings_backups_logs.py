"""Settings API, database relocation, backups and log API tests."""
from __future__ import annotations

import time

from backend.core import config
from backend.services import logs


def test_settings_api_updates_and_restart_flag(client, admin_headers):
    data = client.get("/api/settings", headers=admin_headers)
    assert data.status_code == 200
    body = data.json()
    assert body["values"]["streaming_default_quality"] == "auto"
    assert body["runtime"]["active_port"] == config.get_active_port()
    assert body["runtime"]["restart_required"] is False
    assert "streaming_max_viewers" in body["specs"]

    updated = client.put(
        "/api/settings",
        headers=admin_headers,
        json={"updates": {"streaming_max_viewers": 9, "app_theme": "light", "allowed_subnets": "192.168.50.0/24"}},
    )
    assert updated.status_code == 200, updated.text
    result = updated.json()
    assert result["values"]["streaming_max_viewers"] == 9
    assert result["values"]["app_theme"] == "light"
    assert result["values"]["allowed_subnets"] == "192.168.50.0/24"
    assert set(["streaming_max_viewers", "app_theme", "allowed_subnets"]).issubset(set(result["result"]["saved"]))
    assert result["runtime"]["restart_required"] is False

    invalid = client.put("/api/settings", headers=admin_headers, json={"updates": {"streaming_max_viewers": 0}})
    assert invalid.status_code == 422
    assert invalid.json()["detail"]["code"] == "invalid_setting"

    invalid_subnet = client.put("/api/settings", headers=admin_headers, json={"updates": {"allowed_subnets": "8.8.8.0/24"}})
    assert invalid_subnet.status_code == 422

    port_change = client.put("/api/settings", headers=admin_headers, json={"updates": {"server_port": 8741}})
    assert port_change.status_code == 200, port_change.text
    runtime = port_change.json()["runtime"]
    assert runtime["configured_port"] == 8741
    assert runtime["active_port"] == 8730
    assert runtime["restart_required"] is True


def test_database_relocation_copies_file_and_requires_restart(client, admin_headers):
    target = config.get_data_dir() / "moved" / "new-cinemacast.db"
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        target.unlink()

    response = client.put("/api/settings/database-path", headers=admin_headers, json={"path": str(target)})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["prepared"] is True
    assert body["restart_required"] is True
    assert body["configured_db_path"] == str(target.resolve())
    assert target.exists() and target.stat().st_size > 0

    # The configured path is shown after a settings refresh, but the active DB is unchanged until restart.
    settings = client.get("/api/settings", headers=admin_headers).json()
    assert settings["runtime"]["restart_required"] is True
    assert settings["runtime"]["active_db_path"] != str(target.resolve())

    # Existing target files are rejected.
    conflict = client.put("/api/settings/database-path", headers=admin_headers, json={"path": str(target)})
    assert conflict.status_code == 409

    relative = client.put("/api/settings/database-path", headers=admin_headers, json={"path": "relative.db"})
    assert relative.status_code == 422


def test_backups_are_created_and_listed(client, admin_headers):
    created = client.post("/api/backups", headers=admin_headers)
    assert created.status_code == 200, created.text
    item = created.json()
    assert item["name"].startswith("cinemacast-") and item["name"].endswith(".db")
    path = config.get_data_dir() / "backups" / item["name"]
    assert path.exists() and path.stat().st_size > 0

    listing = client.get("/api/backups", headers=admin_headers)
    assert listing.status_code == 200
    names = [entry["name"] for entry in listing.json()["items"]]
    assert item["name"] in names
    assert listing.json()["backup_dir"]


def test_logs_api_filter_export_and_clear(client, admin_headers):
    logs.clear_logs()
    logs.log_event("INFO", "qr", "QR access session generated", {"hall_id": 1})
    logs.log_event("ERROR", "transcode", "HLS preparation failed", {"movie_id": 2, "error": "bad input"})
    logs.log_event("WARNING", "auth", "Viewer authorization failed", {"ip": "192.168.1.90", "reason": "network_not_allowed"})

    all_logs = client.get("/api/logs", headers=admin_headers, params={"limit": 50}).json()
    assert all_logs["total"] == 3
    assert {"qr", "transcode", "auth"}.issubset(set(all_logs["categories"]))
    assert [item["id"] for item in all_logs["items"]] == sorted([item["id"] for item in all_logs["items"]], reverse=True)

    filtered = client.get("/api/logs", headers=admin_headers, params={"level": "ERROR", "category": "transcode"}).json()
    assert filtered["total"] == 1
    assert filtered["items"][0]["message"] == "HLS preparation failed"

    searched = client.get("/api/logs", headers=admin_headers, params={"q": "192.168.1.90"}).json()
    assert searched["total"] == 1
    assert searched["items"][0]["category"] == "auth"

    paged = client.get("/api/logs", headers=admin_headers, params={"limit": 1, "offset": 1}).json()
    assert paged["total"] == 3 and len(paged["items"]) == 1

    exported = client.get("/api/logs/export", headers=admin_headers, params={"level": "WARNING"})
    assert exported.status_code == 200
    assert exported.headers["content-type"].startswith("text/csv")
    assert "Viewer authorization failed" in exported.text
    assert "HLS preparation failed" not in exported.text

    assert client.delete("/api/logs", headers=admin_headers).status_code == 400
    cleared = client.delete("/api/logs", headers=admin_headers, params={"confirm": "true"})
    assert cleared.status_code == 200
    assert cleared.json()["cleared"] == 3
    after = client.get("/api/logs", headers=admin_headers).json()
    assert after["total"] == 0

    # A new event after clearing is recorded.
    logs.log_event("INFO", "server", "Backend started", {})
    assert client.get("/api/logs", headers=admin_headers).json()["total"] == 1


def test_analytics_date_validation_and_empty_export(client, admin_headers):
    summary = client.get("/api/analytics", headers=admin_headers)
    assert summary.status_code == 200
    body = summary.json()
    assert body["total_sessions"] == 0
    assert body["daily"] == []
    assert body["range"]["from"] <= body["range"]["to"]

    bad = client.get("/api/analytics", headers=admin_headers, params={"date_from": "2026-12-31", "date_to": "2026-01-01"})
    assert bad.status_code == 422
    assert bad.json()["detail"]["code"] == "invalid_date_range"

    export = client.get("/api/analytics/export", headers=admin_headers, params={"date_from": "2026-01-01", "date_to": "2026-01-02"})
    assert export.status_code == 200
    assert export.headers["content-type"].startswith("text/csv")
    assert export.text.lstrip("\ufeff").splitlines()[0].startswith("date,sessions_started")
    assert time.strptime("2026-01-01", "%Y-%m-%d")
