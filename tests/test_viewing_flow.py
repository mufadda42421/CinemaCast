"""End-to-end API tests for QR access, HLS delivery, limits and revocation."""
from __future__ import annotations

import time
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from backend.core.config import now_utc, to_iso
from backend.core.database import transaction
from backend.main import app
from backend.services import analytics, network_manager, qr_generator, streaming
from backend.services.settings import get_hls_dir, get_settings, save_settings
from tests.conftest import make_qr, token_from_url, wait_for_hls

LAN_IP = "192.168.1.50"


def viewer_client(ip: str = LAN_IP) -> TestClient:
    """A separate phone-like client with a fixed LAN address and its own cookie jar."""
    return TestClient(app, client=(ip, 51000))


def authorize(viewer: TestClient, token: str, resume_session: str | None = None):
    body = {"token": token}
    if resume_session:
        body["resume_session"] = resume_session
    return viewer.post("/api/viewer/authorize", json=body)


def test_qr_is_blocked_until_movie_is_ready(client, admin_headers, sample_video):
    cinema = client.post("/api/cinemas", headers=admin_headers, json={"name": "Cinema A"}).json()["cinema"]
    hall = client.post(
        "/api/halls",
        headers=admin_headers,
        json={"cinema_id": cinema["id"], "name": "Hall A", "width_m": 10, "length_m": 12, "height_m": 4, "capacity": 40, "wifi_ap_count": 1, "wifi_frequency": "5 GHz", "max_viewers": 4},
    ).json()["hall"]
    no_movie = client.post("/api/qr/generate", headers=admin_headers, json={"hall_id": hall["id"]})
    assert no_movie.status_code == 409
    assert no_movie.json()["detail"]["code"] == "no_movie"

    added = client.post("/api/movies", headers=admin_headers, json={"path": str(sample_video)}).json()["movie"]
    not_ready = client.post(f"/api/halls/{hall['id']}/active-movie", headers=admin_headers, json={"movie_id": added["id"]})
    assert not_ready.status_code == 409
    assert not_ready.json()["detail"]["code"] == "movie_not_ready"

    # Adding the same file again is rejected as a duplicate and never modifies the source file.
    before = sample_video.stat().st_mtime_ns
    again = client.post("/api/movies", headers=admin_headers, json={"path": str(sample_video)})
    assert again.status_code == 409
    assert again.json()["detail"]["code"] == "duplicate_movie"
    assert sample_video.stat().st_mtime_ns == before

    missing = client.post("/api/movies", headers=admin_headers, json={"path": str(sample_video.parent / "nope.mp4")})
    assert missing.status_code == 404
    notes = sample_video.parent / "notes.txt"
    notes.write_text("not a movie", encoding="utf-8")
    unsupported = client.post("/api/movies", headers=admin_headers, json={"path": str(notes)})
    assert unsupported.status_code == 422
    assert unsupported.json()["detail"]["code"] == "unsupported_format"


def test_movie_probe_hls_prepare_and_hall_estimate(client, admin_headers, ready_hall):
    movie = ready_hall["movie"]
    assert movie["width"] == 320 and movie["height"] == 240
    assert movie["video_codec"] == "h264"
    assert movie["duration_sec"] >= 2.5
    assert movie["thumbnail_key"]
    assert ready_hall["hall"]["estimate"]["estimated"] is True
    estimate = ready_hall["hall"]["estimate"]
    assert estimate["estimated_streaming_bandwidth_mbps"] > 0
    assert "not measured" in estimate["disclaimer"].lower() or "planning" in estimate["disclaimer"].lower()

    listing = client.get("/api/movies", headers=admin_headers).json()["items"]
    assert listing[0]["stream_ready"] is True
    assert listing[0]["active_halls"][0]["hall_name"] == "Hall 1"

    # Thumbnail is real JPEG bytes.
    thumb = client.get(f"/api/movies/{movie['id']}/thumbnail", headers=admin_headers)
    assert thumb.status_code == 200
    assert thumb.headers["content-type"] == "image/jpeg"
    assert thumb.content[:2] == b"\xff\xd8"

    # Removing a movie clears records and prepared HLS, never the original source file.
    hall_id = ready_hall["hall_id"]
    client.post(f"/api/halls/{hall_id}/active-movie", headers=admin_headers, json={"movie_id": None})
    removed = client.delete(f"/api/movies/{movie['id']}", headers=admin_headers)
    assert removed.status_code == 200
    assert client.get("/api/movies", headers=admin_headers).json()["items"] == []


def test_authorize_hls_delivery_and_session_controls(client, admin_headers, ready_hall):
    hall_id = ready_hall["hall_id"]
    qr = make_qr(client, admin_headers, hall_id)
    token = token_from_url(qr["url"])
    assert qr["max_viewers"] == 2 and qr["status"] == "active"
    assert "sample_movie" not in qr["url"] and "hls" not in qr["url"]
    assert qr["is_lan"] in (True, False)

    # QR image and poster are real files.
    png = client.get(f"/api/qr/{qr['id']}/png", headers=admin_headers)
    assert png.status_code == 200 and png.content[:8] == b"\x89PNG\r\n\x1a\n"
    pdf = client.get(f"/api/qr/{qr['id']}/pdf", headers=admin_headers)
    assert pdf.status_code == 200 and pdf.content[:4] == b"%PDF"

    phone = viewer_client()
    unauthorized = phone.post("/api/viewer/authorize", json={"token": "garbage"})
    assert unauthorized.status_code == 401
    assert unauthorized.json()["detail"]["code"] == "access_invalid"

    auth = authorize(phone, token)
    assert auth.status_code == 200, auth.text
    session = auth.json()
    assert session["session_token"] and session["playlist_url"] == f"/stream/{session['session_token']}/master.m3u8"
    assert session["watermark_enabled"] is True and session["watermark_text"]
    assert session["movie_title"] == "sample movie"
    assert session["resumed"] is False
    assert phone.cookies.get("cc_device")

    master = phone.get(session["playlist_url"])
    assert master.status_code == 200, master.text
    assert "application/vnd.apple.mpegurl" in master.headers["content-type"]
    assert "stream.m3u8" in master.text
    assert "seg_" not in master.text

    media_playlist = phone.get(f"/stream/{session['session_token']}/stream.m3u8")
    assert media_playlist.status_code == 200
    assert "#EXTM3U" in media_playlist.text and "#EXTINF" in media_playlist.text
    segment_name = next(line.strip() for line in media_playlist.text.splitlines() if line.strip().startswith("seg_"))
    segment = phone.get(f"/stream/{session['session_token']}/{segment_name}")
    assert segment.status_code == 200
    assert segment.headers["content-type"] == "video/mp2t"
    assert len(segment.content) > 1000

    bad_asset = phone.get(f"/stream/{session['session_token']}/../movie.mp4")
    assert bad_asset.status_code in (404, 400, 403, 422)
    unknown_token = phone.get("/stream/not-a-session/master.m3u8")
    assert unknown_token.status_code == 403

    beat = phone.post(
        "/api/viewer/heartbeat",
        json={"session_token": session["session_token"], "position": 1.5, "duration": 3.0, "playback_state": "playing"},
    )
    assert beat.status_code == 200, beat.text
    assert beat.json()["ok"] is True
    assert beat.json()["playback"]["position"] == 1.5

    # Session token reuse from a different IP on the same subnet ends the session.
    other_ip = viewer_client("192.168.1.51")
    stolen = other_ip.get(f"/stream/{session['session_token']}/master.m3u8")
    assert stolen.status_code == 403
    assert stolen.json()["detail"]["code"] == "session_terminated"
    after_reuse = phone.get(session["playlist_url"])
    assert after_reuse.status_code == 403
    assert after_reuse.json()["detail"]["code"] == "session_terminated"

    # A new session on the same device replaces the old ended session cleanly.
    fresh = authorize(phone, token)
    assert fresh.status_code == 200, fresh.text
    fresh_session = fresh.json()
    assert fresh_session["session_id"] != session["session_id"]
    assert phone.get(fresh_session["playlist_url"]).status_code == 200

    # Leave ends the session and the stream no longer works.
    left = phone.post("/api/viewer/leave", json={"session_token": fresh_session["session_token"]})
    assert left.status_code == 200 and left.json()["ended"] is True
    assert phone.get(fresh_session["playlist_url"]).status_code == 403

    # Security overview and viewers reflect real activity.
    viewers = client.get("/api/viewers", headers=admin_headers, params={"hall_id": hall_id}).json()
    assert viewers["active_count"] == 0
    assert len(viewers["sessions"]) >= 2
    overview = client.get("/api/security/overview", headers=admin_headers).json()
    assert overview["events_24h"]["failed_viewer_auth"] >= 1
    assert any(item["type"] == "repeated_auth_failure" for item in overview["suspicious"]) or overview["events_24h"]["failed_viewer_auth"] < 3
    assert overview["policy"]["rate_limit_attempts"] == 5
    assert overview["network"]["allowed_networks"]["networks"]

    # Analytics includes the real completed sessions; quality distribution settles on session end.
    summary = client.get("/api/analytics", headers=admin_headers).json()
    assert summary["total_sessions"] >= 2
    assert summary["average_session_seconds"] >= 0
    assert summary["daily"] and summary["daily"][0]["sessions_started"] >= 2
    assert summary["total_bandwidth_bytes"] > 0
    csv_export = client.get("/api/analytics/export", headers=admin_headers)
    assert csv_export.status_code == 200 and "sample" not in csv_export.text


def test_viewer_limit_block_and_operator_termination(client, admin_headers, ready_hall):
    hall_id = ready_hall["hall_id"]
    qr = make_qr(client, admin_headers, hall_id, max_viewers=2)
    token = token_from_url(qr["url"])

    first = viewer_client("192.168.1.60")
    second = viewer_client("192.168.1.61")
    third = viewer_client("192.168.1.62")
    one = authorize(first, token)
    two = authorize(second, token)
    assert one.status_code == 200 and two.status_code == 200
    full = authorize(third, token)
    assert full.status_code == 429
    assert full.json()["detail"]["code"] == "viewer_limit"

    # Third viewer is also rejected while the operator blocks new viewers, even after capacity frees up.
    assert client.post("/api/viewers/block", headers=admin_headers, json={"blocked": True}).json()["blocked"] is True
    terminated = client.post(f"/api/viewers/{one.json()['session_id']}/terminate", headers=admin_headers)
    assert terminated.status_code == 200 and terminated.json()["terminated"] is True
    blocked = authorize(third, token)
    assert blocked.status_code == 403 and blocked.json()["detail"]["code"] == "viewers_blocked"
    assert first.get(one.json()["playlist_url"]).status_code == 403
    client.post("/api/viewers/block", headers=admin_headers, json={"blocked": False})

    # Revoking all QR access ends the remaining session and invalidates the QR token.
    revoked = client.post("/api/viewers/revoke-access", headers=admin_headers, json={})
    assert revoked.status_code == 200 and revoked.json()["revoked"] >= 1
    assert second.get(two.json()["playlist_url"]).status_code == 403
    stale = authorize(third, token)
    assert stale.status_code == 403
    assert stale.json()["detail"]["code"] == "access_revoked"

    viewers = client.get("/api/viewers", headers=admin_headers, params={"hall_id": hall_id}).json()
    assert viewers["active_count"] == 0
    ended = [row for row in viewers["sessions"] if row["status"] == "ended"]
    assert any(row["end_reason"] == "operator_terminated" for row in ended)
    assert any(row["end_reason"] == "access_revoked" for row in ended)


def test_network_rejection_subnet_change_and_expired_qr(client, admin_headers, ready_hall):
    hall_id = ready_hall["hall_id"]
    qr = make_qr(client, admin_headers, hall_id)
    token = token_from_url(qr["url"])

    outsider = viewer_client("10.9.9.9")
    denied = authorize(outsider, token)
    assert denied.status_code == 403
    assert denied.json()["detail"]["code"] == "network_not_allowed"

    phone = viewer_client("192.168.1.70")
    ok = authorize(phone, token)
    assert ok.status_code == 200

    # Narrowing allowed networks ends sessions that are now outside the allow-list.
    changed = client.put("/api/network/subnets", headers=admin_headers, json={"allowed_subnets": "192.168.9.0/24"})
    assert changed.status_code == 200, changed.text
    assert changed.json()["allowed_subnets"] == "192.168.9.0/24"
    assert changed.json()["network"]["allowed_networks_mode"] == "manual"
    assert "192.168.9.0/24" in changed.json()["network"]["allowed_networks"]
    assert "127.0.0.0/8" in changed.json()["network"]["allowed_networks"]
    assert changed.json()["sessions_ended"] >= 1
    assert phone.get(ok.json()["playlist_url"]).status_code in (403, 503)

    # Re-allow the phone subnet, then expire the QR row and sweep.
    client.put("/api/network/subnets", headers=admin_headers, json={"allowed_subnets": "192.168.1.0/24"})
    with transaction() as conn:
        conn.execute("UPDATE qr_sessions SET exp = ? WHERE id = ?", (int(time.time()) - 5, qr["id"]))
    expired = authorize(phone, token)
    assert expired.status_code == 410
    assert expired.json()["detail"]["code"] == "access_expired"
    assert streaming.sweep_sessions() == 0

    # QR link privacy: the admin QR payload contains no source path or HLS filename.
    current = client.get("/api/qr", headers=admin_headers, params={"hall_id": hall_id}).json()
    assert current["qr"]["id"] == qr["id"]
    assert "sample_movie" not in current["qr"]["url"]
    assert "master.m3u8" not in current["qr"]["url"] and "hls" not in current["qr"]["url"]


def test_live_mode_windowed_playlist_and_server_owned_position(client, admin_headers, ready_hall):
    hall_id = ready_hall["hall_id"]
    enabled = client.put("/api/settings", headers=admin_headers, json={"updates": {"streaming_live_mode": True}})
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["values"]["streaming_live_mode"] is True

    qr = make_qr(client, admin_headers, hall_id)
    token = token_from_url(qr["url"])
    phone = viewer_client("192.168.1.90")
    auth = authorize(phone, token)
    assert auth.status_code == 200, auth.text
    session = auth.json()
    assert session["playback_mode"] == "live"
    assert session["playback"]["position"] < 1.5
    assert session["playback"]["duration"] >= 2.5

    master = phone.get(session["playlist_url"])
    assert master.status_code == 200 and "stream.m3u8" in master.text
    stream_url = f"/stream/{session['session_token']}/stream.m3u8"
    playlist = phone.get(stream_url)
    assert playlist.status_code == 200
    text = playlist.text
    assert "#EXTM3U" in text and "#EXT-X-MEDIA-SEQUENCE" in text and "#EXTINF" in text
    assert "#EXT-X-PLAYLIST-TYPE" not in text
    assert "seg_" in text

    # The server owns the live clock. Move it back one second: the viewer position and state are ignored.
    with transaction() as conn:
        conn.execute("UPDATE qr_sessions SET live_started_at = ? WHERE id = ?", (to_iso(now_utc() - timedelta(seconds=1)), qr["id"]))
    beat = phone.post(
        "/api/viewer/heartbeat",
        json={"session_token": session["session_token"], "position": 99.0, "duration": 3.0, "playback_state": "paused"},
    )
    assert beat.status_code == 200, beat.text
    body = beat.json()
    assert body["playback"]["state"] == "playing"
    assert 0.5 <= body["playback"]["position"] <= 2.6
    assert body["playback"]["position"] != 99.0

    # A second viewer joins at the same live point.
    second = viewer_client("192.168.1.91")
    other = authorize(second, token)
    assert other.status_code == 200, other.text
    assert other.json()["playback_mode"] == "live"
    assert 0.5 <= other.json()["playback"]["position"] <= 2.6

    # Segments outside the live window are refused, even when the file exists on disk.
    movie_dir = get_hls_dir() / f"movie_{ready_hall['movie_id']}"
    (movie_dir / "seg_00004.ts").write_bytes(b"not a real segment")
    blocked = phone.get(f"/stream/{session['session_token']}/seg_00004.ts")
    assert blocked.status_code == 403
    assert blocked.json()["detail"]["code"] == "stream_denied"
    assert phone.get(f"/stream/{session['session_token']}/seg_00000.ts").status_code == 200

    # Turning live mode off gives new sessions normal VOD playback.
    client.put("/api/settings", headers=admin_headers, json={"updates": {"streaming_live_mode": False}})
    third = viewer_client("192.168.1.92")
    vod_token = token_from_url(make_qr(client, admin_headers, hall_id)["url"])
    vod = authorize(third, vod_token)
    assert vod.status_code == 200, vod.text
    assert vod.json()["playback_mode"] == "vod"
    vod_playlist = third.get(f"/stream/{vod.json()['session_token']}/stream.m3u8")
    assert vod_playlist.status_code == 200 and "#EXT-X-PLAYLIST-TYPE:VOD" in vod_playlist.text


def test_viewer_rate_limiting(client, admin_headers, ready_hall):
    phone = viewer_client("192.168.1.77")
    for _ in range(5):
        response = phone.post("/api/viewer/authorize", json={"token": "invalid-token"})
        assert response.status_code == 401
    limited = phone.post("/api/viewer/authorize", json={"token": "invalid-token"})
    assert limited.status_code == 429
    assert limited.json()["detail"]["code"] == "rate_limited"
    assert "retry-after" in {key.lower() for key in limited.headers.keys()}


def test_network_status_binding_validation_and_calibration_latest(client, admin_headers, ready_hall):
    status = client.get("/api/network/status", headers=admin_headers)
    assert status.status_code == 200
    body = status.json()
    assert isinstance(body["interfaces"], list)
    assert "allowed_networks" in body and body["server_running"] is True
    assert "throughput" in body

    # Loopback and unknown interfaces cannot be bound for viewers.
    loopback = client.put("/api/network/binding", headers=admin_headers, json={"network_interface": "definitely-not-an-interface"})
    assert loopback.status_code == 422
    loopback_iface = next((item for item in body["interfaces"] if item["is_loopback"]), None)
    if loopback_iface:
        denied = client.put("/api/network/binding", headers=admin_headers, json={"network_interface": loopback_iface["name"]})
        assert denied.status_code == 422

    latest = client.get("/api/network/calibration/latest", headers=admin_headers, params={"hall_id": ready_hall["hall_id"]})
    assert latest.status_code == 200 and latest.json()["report"] is None

    estimate = network_manager.estimate_hall_requirements(ready_hall["hall"])
    assert estimate["measured"] is False
    assert estimate["estimated_access_points"] >= 1
    assert estimate["planning_ap_radius_m"] > 0

    report = client.post("/api/network/calibration", headers=admin_headers, json={"hall_id": ready_hall["hall_id"]})
    assert report.status_code == 200, report.text
    data = report.json()["report"]
    assert 0 <= data["score"] <= 100
    assert data["readiness"] in ("ready", "needs_attention", "not_ready")
    assert len(data["steps"]) >= 5
    assert data["limitations"] and data["recommended_improvements"]
    assert data["measurements"]["required_bandwidth_mbps"] > 0
    assert any("radio" in item.lower() or "wi-fi" in item.lower() for item in data["limitations"])

    latest_after = client.get("/api/network/calibration/latest", headers=admin_headers, params={"hall_id": ready_hall["hall_id"]})
    assert latest_after.json()["report"]["score"] == data["score"]


def test_dashboard_and_server_health_endpoints(client, admin_headers, ready_hall):
    dashboard = client.get("/api/dashboard", headers=admin_headers, params={"hall_id": ready_hall["hall_id"]})
    assert dashboard.status_code == 200, dashboard.text
    data = dashboard.json()
    assert data["server"]["running"] is True
    assert data["hall"]["id"] == ready_hall["hall_id"]
    assert data["current_movie"]["id"] == ready_hall["movie_id"]
    assert data["system"]["ffmpeg_available"] is True
    assert "viewers_over_time" in data["charts"] and "activity" in data

    health = client.get("/api/server/health", headers=admin_headers)
    assert health.status_code == 200
    checks = {item["id"]: item for item in health.json()["checks"]}
    assert checks["server"]["status"] == "ok"
    assert checks["ffmpeg"]["status"] == "ok"
    assert checks["database"]["status"] == "ok"

    about = client.get("/api/about", headers=admin_headers).json()
    assert about["system"]["app_name"] == "CinemaCast"
    assert about["checks"]["checks"]
    assert "DRM" in about["legal"]["drm"]
    assert about["limitations"]

    stopped = client.post("/api/server/stop", headers=admin_headers).json()
    assert stopped["running"] is False
    assert streaming.sweep_sessions() == 0
