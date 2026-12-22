# CinemaCast Development Checklist

Status reflects what was actually built and checked. Items marked **Not verified** were not run in this environment.

## Phase 1 — Foundation and backend core

- [x] Isolated data folder and runtime config (`CINEMACAST_DATA_DIR`, `runtime.json`, pinned active port and database path).
- [x] SQLite schema v1 with migrations for cinemas, halls, movies, settings, QR sessions, streaming sessions, interfaces, analytics, logs and calibration reports.
- [x] Local admin token and HMAC signing secret created at backend startup.
- [x] Admin API authentication with rate limiting; viewer rate limiter with `Retry-After`.
- [x] RFC1918 allow-list validation and loopback handling.
- [x] Secure response headers and CSP on public and admin routes.
- [x] Log redaction for `/m/...`, `/stream/...`, tokens, cookies and URLs.
- [x] Automated tests for schema, tokens, tampering, expiry, admin auth, rate limit and redaction.

## Phase 2 — Movies, HLS and streaming

- [x] Add movies by path with FFprobe inspection, duplicate rejection and source-safe removal.
- [x] Thumbnail extraction (JPEG) and movie library listing with active-hall usage.
- [x] Background HLS preparation with remux, copy-video/convert-audio and full-transcode modes, fallback and atomic swap.
- [x] Hall authorized-movie selection; changing movie ends sessions and revokes QR codes.
- [x] Streaming server start/stop state, health checks and live sessions.
- [x] **Gated HLS HTTP route `/stream/<session-token>/<filename>`** added and covered by tests. (Found missing during test work and implemented.)
- [x] Real test video → HLS → master playlist → media playlist → segment download verified in pytest.
- [ ] Playback on a physical phone (HLS.js and native iOS HLS) — **Not verified** (no phone test).

## Phase 3 — QR access and security

- [x] Signed compact QR credentials without file paths or unrestricted HLS URLs.
- [x] QR create, regenerate (revokes previous), enable/disable, revoke, revoke-by-hall, PNG export and A4 poster PDF.
- [x] Poster PDF fixed during tests (ReportLab canvas text spacing call corrected) and verified to return real PDF bytes.
- [x] Session authorization with QR state/expiry, network checks, capacity, per-device limit, device cookie and hashed session tokens.
- [x] HLS request revalidation, IP-mismatch token-reuse termination, heartbeat, leave and idle/expiry sweep.
- [x] Viewer block switch, hall limit and global limit.
- [x] Security Center overview from real logs and sessions with suspicious pattern grouping.
- [x] Operator termination, terminate-all and revoke-all access.
- [x] Tests for viewer limits, block switch, revocation, token reuse, network rejection, subnet change, expired QR and viewer rate limiting.

## Phase 4 — Desktop operator application

- [x] Shared API client, authentication, polling hooks, UI primitives, toasts, charts and layout.
- [x] All 12 pages implemented: Dashboard, Movie Manager, Streaming Server, QR Generator, Cinema Configuration, Network Manager, Security Center, Viewer Management, Analytics, System Logs, Settings, About.
- [x] Network Manager: adapter table, binding confirmation, connectivity test, subnet editor, planning estimates, Smart Cinema Calibration report.
- [x] Settings: grouped dirty-key save, HLS/backup folder changes, database relocation, backups, restart banner, theme/notifications/reopen sync.
- [x] TypeScript check and production frontend build pass (`npm run build` in `desktop/`).
- [x] Rust shell written: backend launch (dev Python / release sidecar), health wait, admin token read, `get_backend_info`, `restart_backend`, graceful shutdown on exit, dialog plugin.
- [x] Icons generated (PNG sizes and Windows ICO).
- [x] Rust shell compiles (`cargo check` passed) and release build finished.
- [x] Local browser preview against a real backend with isolated test data: all 12 pages mounted with real data (headings present, non-empty content, no console errors).
- [ ] Visual inspection of the rendered UI in the Tauri WebView window — **Not verified** (window not opened; screenshots not taken).
- [ ] Button-by-button interaction test across every dialog and form — **Not verified** (only page rendering and backend API behaviour were checked).

## Phase 5 — Calibration, analytics and operations

- [x] Real connectivity tests (gateway ping, internet TCP probe, server reachability via LAN address, 8 MB HTTP download through `/api/calibration/payload`, Wi-Fi adapter signal where available).
- [x] Calibration report with score, readiness, steps, measured vs estimate values, limitations and improvements; stored and retrievable per hall.
- [x] Hall planning estimates clearly labelled as estimates and not measured radio coverage.
- [x] Daily analytics aggregates, summary, CSV export and date validation.
- [x] Logs query, filtering, pagination, CSV export and confirmed clear.
- [x] Database backup create/list and retention/maintenance helpers.
- [x] Tests for calibration report, dashboard, server health, about, analytics, logs and backups.
- [ ] On-site Wi-Fi survey or multi-device throughput test — **Not verified** (requires cinema hardware).

## Phase 6 — Packaging, docs and release checks

- [x] Backend sidecar built with PyInstaller (43 MB) including mobile viewer assets; smoke-tested for health, admin token creation, authenticated `/api/about` and graceful shutdown.
- [x] Windows NSIS installer produced: `release/CinemaCast_1.0.0_x64-setup.exe` (44.45 MiB), built with sidecar bundled.
- [x] README, operator guide, architecture document and this checklist.
- [x] Build, dev and test PowerShell scripts.
- [ ] Installed-app launch on a clean machine — **Not verified**.
- [ ] Code signing — not done (installer is unsigned; Windows SmartScreen may warn).

## Verified test results

- `python -m pytest tests -q` → **22 passed** (isolated temp data folder, generated H.264/AAC video, real FFmpeg HLS, real PDF/PNG).
- `cd desktop && npm run build` → **passed** (`tsc --noEmit` + Vite production build).
- `cd mobile && npm run build` → **passed** earlier in development; mobile output present in `backend/static/mobile`.
- PyInstaller sidecar → **passed**; direct smoke test passed: `/api/health`, startup `admin_token.txt` creation, authenticated `/api/about`, `/m/<token>` HTML and graceful shutdown.
- `cargo check` (Rust shell, via space-free `subst X:` mapping) → **passed**.
- `npx tauri build` → **passed**; produced `cinemacast.exe`, `cinemacast-backend.exe` sidecar and `CinemaCast_1.0.0_x64-setup.exe` (44.45 MiB).
- Local browser preview (`vite dev` + real backend on port 8731) → Dashboard plus all 11 other pages mounted; console contained no errors or warnings beyond Vite/React dev messages.

## Notes and remaining gaps

- FFmpeg/FFprobe are not embedded in the default installer because the available full Windows builds are about 218 MB each. The app searches beside the executable, in `resources\`/`binaries\`, the Tauri resource folder and `PATH`, and honors `CINEMACAST_FFMPEG` / `CINEMACAST_FFPROBE`. See README for embedding them in a rebuild.
- Building on Windows with the GNU Rust toolchain from a folder whose path contains a space can fail in `windres`. Use a space-free drive mapping (for example `subst X: "D:\Cinema Bathroom"`) with `CARGO_TARGET_DIR=X:/desktop/src-tauri/target`, or build from a path without spaces.
- The NSIS installer was built but was not installed and launched on a clean machine; the Tauri WebView window and physical phone playback were not tested.
- No real external device (phone, tablet) or real access point was available for end-to-end playback and radio tests.
