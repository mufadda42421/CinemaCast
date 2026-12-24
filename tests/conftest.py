"""Shared pytest fixtures. Tests use an isolated temporary data folder."""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path

_TEST_DATA_DIR = Path(tempfile.mkdtemp(prefix="cinemacast-tests-"))
os.environ["CINEMACAST_DATA_DIR"] = str(_TEST_DATA_DIR)
for _key in ("CINEMACAST_DB_PATH", "CINEMACAST_PORT", "CINEMACAST_BIND_HOST", "CINEMACAST_FFMPEG", "CINEMACAST_FFPROBE"):
    os.environ.pop(_key, None)

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from backend.core import config  # noqa: E402
from backend.core.config import find_ffmpeg_tool  # noqa: E402
from backend.core.database import get_db, init_db, transaction  # noqa: E402
from backend.main import app  # noqa: E402
from backend.services import movie_manager, streaming  # noqa: E402
from backend.services.security import get_admin_token, get_limiter  # noqa: E402

_TABLES = (
    "app_payments",
    "billing_events",
    "show_billable_viewers",
    "billing_payments",
    "streaming_sessions",
    "qr_sessions",
    "halls",
    "cinemas",
    "movies",
    "system_logs",
    "analytics",
    "calibration_reports",
    "network_interfaces",
    "server_settings",
)


@pytest.fixture(scope="session")
def client():
    with TestClient(app) as test_client:
        yield test_client


def grant_app_unlock() -> None:
    """Test setup helper: record a verified app-unlock payment in the real ledger."""
    from backend.core.config import now_iso

    now = now_iso()
    with transaction() as conn:
        conn.execute(
            """
            INSERT INTO app_payments(transaction_id, provider, currency, amount_minor, status, created_at, updated_at, paid_at)
            VALUES (?, 'razorpay', 'INR', 49900, 'success', ?, ?, ?)
            """,
            ("cc_app_test_" + uuid.uuid4().hex[:12], now, now, now),
        )


@pytest.fixture(autouse=True)
def reset_state(client):
    """Give every test a clean database, runtime config and in-memory state."""
    streaming.reset_runtime_state()
    movie_manager.reset_runtime_state()
    get_limiter().clear()
    try:
        config.get_runtime_path().unlink(missing_ok=True)
    except OSError:
        pass
    config.activate_db_path()
    config.set_active_port(config.get_runtime_port())
    init_db()
    with transaction() as conn:
        for table in _TABLES:
            conn.execute(f"DELETE FROM {table}")
    # Most tests exercise unlocked features. A test can delete app_payments to check view-only mode.
    grant_app_unlock()
    yield
    streaming.reset_runtime_state()
    movie_manager.reset_runtime_state()
    get_limiter().clear()


@pytest.fixture
def admin_headers():
    return {"X-Admin-Token": get_admin_token()}


@pytest.fixture(scope="session")
def sample_video():
    """Create a small real H.264/AAC video with FFmpeg once per test session."""
    target = _TEST_DATA_DIR / "sample_movie.mp4"
    if target.exists() and target.stat().st_size > 1000:
        return target
    ffmpeg = find_ffmpeg_tool("ffmpeg")
    command = [
        ffmpeg,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=320x240:rate=24",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=44100",
        "-t",
        "3",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        str(target),
    ]
    result = subprocess.run(command, capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, f"FFmpeg could not create the test video: {result.stderr[-600:]}"
    return target


def wait_for_hls(movie_id: int, timeout: float = 120.0) -> dict:
    import time

    deadline = time.time() + timeout
    movie = None
    while time.time() < deadline:
        movie = movie_manager.get_movie(movie_id)
        if movie and movie["hls_status"] in ("ready", "error"):
            return movie
        time.sleep(0.25)
    raise AssertionError(f"HLS preparation did not finish in {timeout}s for movie {movie_id}: {movie}")


@pytest.fixture
def ready_hall(client, admin_headers, sample_video):
    """Create a cinema, hall and prepared movie, then start the streaming server."""
    response = client.put(
        "/api/settings",
        headers=admin_headers,
        json={
            "updates": {
                "allowed_subnets": "192.168.1.0/24",
                "streaming_max_viewers": 5,
                "security_qr_token_minutes": 30,
                "security_max_sessions_per_device": 1,
                "security_rate_limit_attempts": 5,
                "security_rate_limit_window_seconds": 60,
            }
        },
    )
    assert response.status_code == 200, response.text

    cinema = client.post("/api/cinemas", headers=admin_headers, json={"name": "Test Cinema"})
    assert cinema.status_code == 200, cinema.text
    cinema_id = cinema.json()["cinema"]["id"]

    hall = client.post(
        "/api/halls",
        headers=admin_headers,
        json={
            "cinema_id": cinema_id,
            "name": "Hall 1",
            "width_m": 18,
            "length_m": 24,
            "height_m": 6,
            "capacity": 100,
            "wifi_ap_count": 2,
            "ap_models": "Test AP",
            "wifi_frequency": "5 GHz",
            "max_viewers": 4,
        },
    )
    assert hall.status_code == 200, hall.text
    hall_id = hall.json()["hall"]["id"]

    added = client.post("/api/movies", headers=admin_headers, json={"path": str(sample_video)})
    assert added.status_code == 200, added.text
    movie_id = added.json()["movie"]["id"]
    assert added.json()["movie"]["hls_status"] == "not_prepared"

    prepare = client.post(f"/api/movies/{movie_id}/prepare", headers=admin_headers, json={"quality": "auto"})
    assert prepare.status_code == 200, prepare.text
    movie = wait_for_hls(movie_id)
    assert movie["hls_status"] == "ready", movie.get("hls_error")
    assert isinstance(movie["hls_quality"], str) and movie["hls_quality"]

    active = client.post(f"/api/halls/{hall_id}/active-movie", headers=admin_headers, json={"movie_id": movie_id})
    assert active.status_code == 200, active.text

    started = client.post("/api/server/start", headers=admin_headers)
    assert started.status_code == 200, started.text
    assert started.json()["running"] is True

    return {"cinema_id": cinema_id, "hall_id": hall_id, "movie_id": movie_id, "movie": movie, "hall": active.json()["hall"]}


def grant_pass_payment(qr_id: int, currency: str = "INR") -> int:
    """Test setup helper: record a verified Unlimited Show Pass through the real billing ledger."""
    from backend.core.config import now_iso
    from backend.services import billing

    amount = billing.prices_minor(currency, billing.PLAN_PASS)
    now = now_iso()
    with transaction() as conn:
        show = conn.execute("SELECT show_id FROM qr_sessions WHERE id = ?", (qr_id,)).fetchone()
        tx = "cc_test_" + uuid.uuid4().hex[:16]
        cursor = conn.execute(
            """
            INSERT INTO billing_payments(transaction_id, qr_session_id, show_id, plan, provider, currency, amount_minor, viewers_covered, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)
            """,
            (tx, qr_id, show["show_id"], billing.PLAN_PASS, billing.PROVIDER_FOR_CURRENCY[currency], currency, amount, now, now),
        )
        payment_id = int(cursor.lastrowid)
        conn.execute(
            "UPDATE qr_sessions SET billing_plan = ?, billing_currency = ?, pass_amount_minor = ? WHERE id = ? AND billing_plan = ''",
            (billing.PLAN_PASS, currency, amount, qr_id),
        )
    billing._apply_payment_success(payment_id, "pay_test_" + uuid.uuid4().hex[:12], amount_minor=amount, currency=currency, source="test_setup")
    return payment_id


def make_qr(client, admin_headers, hall_id: int, paid: bool = True, currency: str = "INR", **overrides) -> dict:
    body = {"hall_id": hall_id, "expires_minutes": 30, "max_viewers": 2, "watermark_enabled": True}
    body.update(overrides)
    response = client.post("/api/qr/generate", headers=admin_headers, json=body)
    assert response.status_code == 200, response.text
    qr = response.json()["qr"]
    if paid:
        grant_pass_payment(int(qr["id"]), currency)
        from backend.services import qr_generator

        qr = qr_generator.get_qr(int(qr["id"]))
    return qr


def token_from_url(url: str) -> str:
    marker = "/m/"
    assert marker in url, f"QR URL does not contain a viewer token path: {url}"
    return url.split(marker, 1)[1].split("?", 1)[0]


def cleanup_temp_data() -> None:
    shutil.rmtree(_TEST_DATA_DIR, ignore_errors=True)


@pytest.fixture(scope="session", autouse=True)
def _cleanup_after_session():
    yield
    try:
        with get_db() as conn:
            conn.close()
    except Exception:
        pass
    cleanup_temp_data()
