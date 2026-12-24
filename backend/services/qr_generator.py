"""QR access-session management, PNG rendering and printable poster PDF."""
from __future__ import annotations

import io
import secrets
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import qrcode
from PIL import Image
from qrcode.constants import ERROR_CORRECT_M

from backend.core.config import APP_VERSION, get_static_mobile_dir, now_iso, now_utc, to_iso
from backend.core.database import get_db, transaction
from backend.services import billing
from backend.services.logs import log_event
from backend.services.movie_manager import hls_ready
from backend.services.network_manager import get_base_url
from backend.services.security import hash_token, sign_qr_token
from backend.services.settings import get_setting
from backend.services.streaming import end_all_sessions, get_qr_usage_summary


class QrError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def _get_row(qr_id: int) -> dict[str, Any] | None:
    with get_db() as conn:
        row = conn.execute("SELECT * FROM qr_sessions WHERE id = ?", (qr_id,)).fetchone()
    return dict(row) if row else None


def _token_and_url(row: dict[str, Any]) -> tuple[str, str, bool]:
    token = sign_qr_token(
        jti=row["jti"],
        hall_id=row["hall_id"],
        movie_id=row["movie_id"],
        nonce=row["nonce"],
        iat=int(row["iat"]),
        exp=int(row["exp"]),
    )
    base, is_lan = get_base_url()
    return token, f"{base}/m/{token}", is_lan


def serialize_qr(row: dict[str, Any]) -> dict[str, Any]:
    with get_db() as conn:
        hall = conn.execute(
            "SELECT h.name AS hall_name, h.cinema_id, c.name AS cinema_name FROM halls h JOIN cinemas c ON c.id = h.cinema_id WHERE h.id = ?",
            (row["hall_id"],),
        ).fetchone()
        movie = conn.execute("SELECT title, hls_quality, hls_status FROM movies WHERE id = ?", (row["movie_id"],)).fetchone()
    _, url, is_lan = _token_and_url(row)
    now_i = int(time.time())
    expired = now_i >= int(row["exp"])
    active = bool(row["enabled"]) and not row["revoked_at"] and not expired
    global_limit = int(get_setting("streaming_max_viewers") or 20)
    usage = get_qr_usage_summary(int(row["id"]))
    billing_summary = billing.summarize_show(int(row["id"]), write=True) or {}
    return {
        "billing": billing_summary,
        "show_id": billing_summary.get("show_id", ""),
        "payment_status": billing_summary.get("payment_status", "not_paid"),
        "payment_status_label": billing_summary.get("payment_status_label", "Not Paid"),
        "id": int(row["id"]),
        "hall_id": int(row["hall_id"]),
        "movie_id": int(row["movie_id"]),
        "hall_name": hall["hall_name"] if hall else "",
        "cinema_name": hall["cinema_name"] if hall else "",
        "movie_title": movie["title"] if movie else "",
        "quality": movie["hls_quality"] if movie else None,
        "url": url,
        "is_lan": is_lan,
        "created_at": row["created_at"],
        "expires_at": to_iso(datetime.fromtimestamp(int(row["exp"]), tz=timezone.utc)),
        "expires_at_epoch": int(row["exp"]),
        "enabled": bool(row["enabled"]),
        "revoked": bool(row["revoked_at"]) or bool(row["enabled"]) is False and row["revoked_at"] is not None,
        "is_expired": expired,
        "is_active": active,
        "max_viewers": int(row["max_viewers"]),
        "effective_max_viewers": min(int(row["max_viewers"]), global_limit),
        "global_max_viewers": global_limit,
        "watermark_enabled": bool(row["watermark_enabled"]),
        "seconds_remaining": max(0, int(row["exp"]) - now_i),
        "total_joins": usage["total_joins"],
        "active_viewers": usage["active_viewers"],
        "status": "active" if active else ("expired" if expired and not row["revoked_at"] else ("disabled" if not row["revoked_at"] else "revoked")),
    }


def get_current_qr(hall_id: int) -> dict[str, Any] | None:
    """Return the newest QR for a hall, with live status flags."""
    with get_db() as conn:
        row = conn.execute("SELECT * FROM qr_sessions WHERE hall_id = ? ORDER BY id DESC LIMIT 1", (hall_id,)).fetchone()
    if not row:
        return None
    return serialize_qr(dict(row))


def get_qr(qr_id: int) -> dict[str, Any]:
    row = _get_row(qr_id)
    if not row:
        raise QrError("qr_not_found", "QR session not found.", 404)
    return serialize_qr(row)


def create_qr(
    hall_id: int,
    expires_minutes: int | None = None,
    max_viewers: int | None = None,
    watermark_enabled: bool | None = None,
) -> dict[str, Any]:
    """Generate a new signed QR access session and revoke the previous one for the hall."""
    with get_db() as conn:
        hall_row = conn.execute("SELECT * FROM halls WHERE id = ?", (hall_id,)).fetchone()
        if not hall_row:
            raise QrError("hall_not_found", "Hall not found.", 404)
        hall = dict(hall_row)
        movie_id = hall.get("active_movie_id")
        movie_row = conn.execute("SELECT * FROM movies WHERE id = ?", (movie_id,)).fetchone() if movie_id else None
    if not movie_row:
        raise QrError("no_movie", "Select an authorized streaming movie for this hall first.", 409)
    movie = dict(movie_row)
    if not hls_ready(movie):
        raise QrError("movie_not_ready", "Prepare the HLS stream for this movie before generating a QR code.", 409)

    minutes = int(expires_minutes if expires_minutes is not None else (get_setting("security_qr_token_minutes") or 120))
    if minutes < 5 or minutes > 720:
        raise QrError("invalid_duration", "Access expiration must be between 5 and 720 minutes.", 422)
    limit = int(max_viewers if max_viewers is not None else (hall.get("max_viewers") or 1))
    if limit < 1 or limit > 500:
        raise QrError("invalid_viewer_limit", "Maximum viewers must be between 1 and 500.", 422)
    watermark = bool(watermark_enabled if watermark_enabled is not None else get_setting("security_watermark_enabled"))

    now = now_utc()
    now_i = int(now.timestamp())
    exp = now_i + minutes * 60
    jti = secrets.token_urlsafe(12)
    nonce = secrets.token_hex(8)
    token = sign_qr_token(jti=jti, hall_id=hall_id, movie_id=int(movie["id"]), nonce=nonce, iat=now_i, exp=exp)
    token_hash = hash_token(token)
    created = now_iso()
    show_id = secrets.token_urlsafe(18)
    with transaction() as conn:
        old_rows = conn.execute(
            "SELECT id FROM qr_sessions WHERE hall_id = ? AND enabled = 1 AND revoked_at IS NULL", (hall_id,)
        ).fetchall()
        old_ids = [int(r["id"]) for r in old_rows]
        for old_id in old_ids:
            conn.execute("UPDATE qr_sessions SET enabled = 0, revoked_at = ?, show_ended_at = COALESCE(show_ended_at, ?) WHERE id = ?", (created, created, old_id))
        cursor = conn.execute(
            """
            INSERT INTO qr_sessions(jti, hall_id, movie_id, nonce, iat, exp, token_hash, created_at, enabled, max_viewers, watermark_enabled, quality, show_id, show_started_at, payment_status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'not_paid')
            """,
            (jti, hall_id, int(movie["id"]), nonce, now_i, exp, token_hash, created, limit, 1 if watermark else 0, movie.get("hls_quality"), show_id, created),
        )
        qr_id = int(cursor.lastrowid)
    for old_id in old_ids:
        end_all_sessions("access_revoked", qr_session_id=old_id)
        billing.end_show(old_id)
    log_event(
        "INFO",
        "qr",
        "QR access session generated",
        {"qr_session_id": qr_id, "hall_id": hall_id, "movie_id": int(movie["id"]), "expires_at": to_iso(datetime.fromtimestamp(exp, tz=timezone.utc)), "max_viewers": limit, "watermark": watermark},
    )
    return get_qr(qr_id)


def set_qr_enabled(qr_id: int, enabled: bool) -> dict[str, Any]:
    row = _get_row(qr_id)
    if not row:
        raise QrError("qr_not_found", "QR session not found.", 404)
    now_i = int(time.time())
    if enabled:
        if row["revoked_at"]:
            raise QrError("qr_revoked", "This access link was revoked. Generate a new QR code.", 409)
        if now_i >= int(row["exp"]):
            raise QrError("qr_expired", "This access link has expired. Generate a new QR code.", 409)
    with transaction() as conn:
        conn.execute("UPDATE qr_sessions SET enabled = ? WHERE id = ?", (1 if enabled else 0, qr_id))
    if not enabled:
        end_all_sessions("access_revoked", qr_session_id=qr_id)
    log_event("INFO", "qr", "QR access enabled" if enabled else "QR access disabled", {"qr_session_id": qr_id, "hall_id": row["hall_id"]})
    return get_qr(qr_id)


def revoke_qr(qr_id: int, reason: str = "qr_revoked") -> dict[str, Any]:
    row = _get_row(qr_id)
    if not row:
        raise QrError("qr_not_found", "QR session not found.", 404)
    with transaction() as conn:
        conn.execute("UPDATE qr_sessions SET enabled = 0, revoked_at = COALESCE(revoked_at, ?) WHERE id = ?", (now_iso(), qr_id))
    ended = end_all_sessions("access_revoked", qr_session_id=qr_id)
    billing.end_show(qr_id)
    log_event("INFO", "qr", "QR access revoked", {"qr_session_id": qr_id, "hall_id": row["hall_id"], "sessions_ended": ended})
    return get_qr(qr_id)


def revoke_hall_access(hall_id: int) -> int:
    with get_db() as conn:
        rows = conn.execute("SELECT id FROM qr_sessions WHERE hall_id = ? AND revoked_at IS NULL AND enabled = 1", (hall_id,)).fetchall()
    for row in rows:
        revoke_qr(int(row["id"]))
    return len(rows)


def _qr_image_bytes(url: str, box_size: int = 10, border: int = 4) -> io.BytesIO:
    qr = qrcode.QRCode(version=None, error_correction=ERROR_CORRECT_M, box_size=max(2, min(40, int(box_size))), border=max(1, min(12, int(border))))
    qr.add_data(url)
    qr.make(fit=True)
    image = qr.make_image(fill_color="#080D18", back_color="white").convert("RGB")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    buffer.seek(0)
    return buffer


def render_png(qr_id: int, box_size: int = 10, border: int = 4) -> bytes:
    row = _get_row(qr_id)
    if not row:
        raise QrError("qr_not_found", "QR session not found.", 404)
    _, url, _ = _token_and_url(row)
    return _qr_image_bytes(url, box_size, border).getvalue()


# ---------------------------------------------------------------------------
# Printable poster


def _register_fonts() -> tuple[str, str]:
    """Register a bundled Unicode font when present; otherwise use built-in Helvetica."""
    try:
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.ttfonts import TTFont

        root = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1])) / "static" / "fonts"
        regular = root / "NotoSans-Regular.ttf"
        bold = root / "NotoSans-Bold.ttf"
        if regular.exists() and bold.exists():
            if "CCSans" not in pdfmetrics.getRegisteredFontNames():
                pdfmetrics.registerFont(TTFont("CCSans", str(regular)))
                pdfmetrics.registerFont(TTFont("CCSans-Bold", str(bold)))
            return "CCSans", "CCSans-Bold"
    except Exception:
        pass
    return "Helvetica", "Helvetica-Bold"


def _fit_text(text: str, font: str, size: float, max_width: float) -> str:
    from reportlab.pdfbase.pdfmetrics import stringWidth

    text = " ".join(str(text or "").split())
    if stringWidth(text, font, size) <= max_width:
        return text
    while len(text) > 1 and stringWidth(text + "…", font, size) > max_width:
        text = text[:-1]
    return text.rstrip() + "…"


def build_poster_pdf(qr_id: int) -> bytes:
    """Create a premium A4 poster with the QR code, cinema name and instructions."""
    from reportlab.lib.colors import HexColor, white
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfbase.pdfmetrics import stringWidth
    from reportlab.pdfgen import canvas

    row = _get_row(qr_id)
    if not row:
        raise QrError("qr_not_found", "QR session not found.", 404)
    qr = serialize_qr(row)
    _, url, _ = _token_and_url(row)
    regular, bold = _register_fonts()

    bg = HexColor("#080D18")
    panel = HexColor("#111B2B")
    line = HexColor("#22344D")
    accent = HexColor("#55DFFF")
    accent2 = HexColor("#8B7CFF")
    success = HexColor("#35D39A")
    warning = HexColor("#F6B94A")
    text = HexColor("#E8F1FF")
    muted = HexColor("#8EA2BD")
    dark = HexColor("#080D18")

    width, height = A4
    buffer = io.BytesIO()
    c = canvas.Canvas(buffer, pagesize=A4)
    c.setTitle("CinemaCast - Continue Watching Your Movie")
    c.setAuthor("CinemaCast")
    c.setSubject("QR access poster")

    # Background with subtle glow shapes
    c.setFillColor(bg)
    c.rect(0, 0, width, height, fill=1, stroke=0)
    c.saveState()
    c.setFillColor(HexColor("#0D1B2F"))
    c.circle(width * 0.88, height * 0.9, 190, fill=1, stroke=0)
    c.setFillColor(HexColor("#10182F"))
    c.circle(width * 0.05, height * 0.05, 170, fill=1, stroke=0)
    c.restoreState()
    c.setFillColor(accent)
    c.rect(0, height - 8, width, 8, fill=1, stroke=0)
    c.setFillColor(accent2)
    c.rect(0, 0, width, 5, fill=1, stroke=0)

    margin = 52
    usable = width - margin * 2

    # Brand header
    c.setFillColor(accent)
    brand = c.beginText(margin, height - 68)
    brand.setFont(bold, 26)
    brand.setCharSpace(3.2)
    brand.textOut("CINEMACAST")
    c.drawText(brand)
    c.setFillColor(muted)
    c.setFont(regular, 8.5)
    label = "LOCAL CINEMA STREAMING"
    c.drawRightString(width - margin, height - 64, label)
    c.setStrokeColor(line)
    c.setLineWidth(1)
    c.line(margin, height - 86, width - margin, height - 86)

    # Cinema + hall
    cinema_name = _fit_text(qr["cinema_name"] or "Cinema", bold, 15, usable)
    c.setFillColor(text)
    c.setFont(bold, 15)
    c.drawString(margin, height - 116, cinema_name)
    c.setFillColor(accent2)
    c.setFont(regular, 11)
    c.drawString(margin, height - 134, _fit_text(qr["hall_name"] or "Hall", regular, 11, usable))

    # Headline
    headline = "Continue Watching Your Movie"
    c.setFillColor(white)
    c.setFont(bold, 25)
    c.drawCentredString(width / 2, height - 208, headline)
    subtitle = _fit_text("Scan this QR code to watch while you're away from your seat.", regular, 12, usable - 8)
    c.setFillColor(muted)
    c.setFont(regular, 12)
    c.drawCentredString(width / 2, height - 234, subtitle)

    # QR card
    card_w, card_h = 286, 286
    card_x, card_y = (width - card_w) / 2, height - 550
    c.setFillColor(panel)
    c.roundRect(card_x - 10, card_y - 10, card_w + 20, card_h + 20, 22, fill=1, stroke=1)
    c.setStrokeColor(HexColor("#263C5A"))
    c.roundRect(card_x - 10, card_y - 10, card_w + 20, card_h + 20, 22, fill=0, stroke=1)
    c.setFillColor(white)
    c.roundRect(card_x, card_y, card_w, card_h, 16, fill=1, stroke=0)
    image = Image.open(io.BytesIO(_qr_image_bytes(url, 10, 2).getvalue())).convert("RGB")
    qr_size = 246
    c.drawImage(ImageReader(image), card_x + (card_w - qr_size) / 2, card_y + (card_h - qr_size) / 2, qr_size, qr_size)

    # Movie + expiry under QR
    movie_line = "Now showing: " + _fit_text(qr["movie_title"] or "Feature film", bold, 12, usable - 100)
    c.setFillColor(text)
    c.setFont(bold, 12.5)
    c.drawCentredString(width / 2, card_y - 42, movie_line)
    c.setFillColor(success)
    c.setFont(regular, 10.5)
    c.drawCentredString(width / 2, card_y - 62, f"QR access expires: {_format_expiry_local(qr['expires_at_epoch'])}")

    # Instructions panel
    panel_x, panel_y, panel_w, panel_h = margin, 150, usable, 126
    c.setFillColor(panel)
    c.setStrokeColor(line)
    c.roundRect(panel_x, panel_y, panel_w, panel_h, 14, fill=1, stroke=1)
    c.setFillColor(accent)
    c.setFont(bold, 11.5)
    c.drawString(panel_x + 22, panel_y + panel_h - 28, "HOW TO WATCH")
    instructions = [
        "1.  Connect your phone to the cinema Wi-Fi network.",
        "2.  Open your camera and scan this QR code.",
        "3.  Tap the link, then press play. Keep the page open.",
        "4.  Access ends at the expiry time, or when staff ends the session.",
    ]
    c.setFont(regular, 10.2)
    y = panel_y + panel_h - 50
    for item in instructions:
        c.setFillColor(text if item[0] != "4" else muted)
        c.drawString(panel_x + 22, y, _fit_text(item, regular, 10.2, panel_w - 44))
        y -= 19

    # Footer notes
    c.setFillColor(warning)
    c.setFont(regular, 9.2)
    c.drawCentredString(width / 2, 116, _fit_text("Only authorized movie content is streamed. Access is limited to the cinema network and this session.", regular, 9.2, usable))
    c.setFillColor(muted)
    c.setFont(regular, 8.6)
    c.drawCentredString(width / 2, 98, _fit_text("CinemaCast reduces unauthorized access but cannot prevent someone recording a screen with another device.", regular, 8.6, usable))
    c.setStrokeColor(line)
    c.line(margin, 78, width - margin, 78)
    c.setFillColor(muted)
    c.setFont(regular, 8.2)
    c.drawString(margin, 60, f"CinemaCast v{APP_VERSION}  |  Do not share this poster outside the cinema.")
    c.drawRightString(width - margin, 60, "Print at A4 size for best scanning results")
    c.showPage()
    c.save()
    return buffer.getvalue()


def _format_expiry_local(epoch: int) -> str:
    value = datetime.fromtimestamp(int(epoch), tz=timezone.utc).astimezone()
    return value.strftime("%d %b %Y, %H:%M %Z")


def cleanup_expired_qr(retention_days: int) -> int:
    cutoff_epoch = int((now_utc() - timedelta(days=max(1, int(retention_days)))).timestamp())
    with get_db() as conn:
        rows = conn.execute("SELECT id FROM qr_sessions WHERE exp < ?", (cutoff_epoch,)).fetchall()
    for row in rows:
        end_all_sessions("access_revoked", qr_session_id=int(row["id"]))
    with transaction() as conn:
        cursor = conn.execute("DELETE FROM qr_sessions WHERE exp < ?", (cutoff_epoch,))
        return int(cursor.rowcount or 0)
