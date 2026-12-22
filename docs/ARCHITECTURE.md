# CinemaCast Architecture

## Processes and ports

One FastAPI/Uvicorn process per CinemaCast instance serves:

- Admin API under `/api/*`, protected by `X-Admin-Token`. The token is generated at startup in `<data_dir>/admin_token.txt`.
- Public viewer API under `/api/viewer/*` and `/api/health`.
- Mobile viewer HTML at `/m/<qr-token>` and static files at `/mobile/`.
- Gated HLS delivery at `/stream/<session-token>/<filename>`.
- A diagnostic download at `/api/calibration/payload`.

The default port is `8730` on `0.0.0.0`. Launch values (`port`, `bind_host`, `db_path`) live in `<data_dir>/runtime.json` and are read at backend start. Environment overrides: `CINEMACAST_DATA_DIR`, `CINEMACAST_PORT`, `CINEMACAST_BIND_HOST`, `CINEMACAST_DB_PATH`, `CINEMACAST_FFMPEG`, `CINEMACAST_FFPROBE`.

## Desktop shell (Tauri 2)

`desktop/src-tauri/src/main.rs`:

- Resolves the data folder (`%LOCALAPPDATA%\CinemaCast` on Windows unless `CINEMACAST_DATA_DIR` is set).
- In development starts `python backend/run.py` from the project root.
- In release starts the bundled `cinemacast-backend` sidecar next to the app executable.
- Reads the port from `runtime.json` if present, otherwise `8730`.
- Redirects backend output to `<data_dir>/backend.log`.
- Waits for `GET /api/health` (HTTP 200) and `<data_dir>/admin_token.txt`.
- Exposes `get_backend_info` and `restart_backend` commands to the React app.
- On exit, sends `POST /api/system/shutdown` with the admin token, waits for exit, then terminates the child process if needed.

The React frontend uses `invoke("get_backend_info")` for the base URL and admin token. Hash routing (`HashRouter`) is used so `tauri://localhost` deep links work without a server. The CSP allows connections only to self, IPC and loopback ports.

## Backend services

- `core/config.py`: paths, runtime configuration, port pinning, FFmpeg discovery (env, bundled `binaries/` or `_MEIPASS`, PATH).
- `core/database.py`: SQLite schema v1, migrations, WAL, backups.
- `core/netinfo.py`: IPv4 interface discovery, preferred adapter, RFC1918 parsing/validation, loopback handling.
- `services/security.py`: admin token, HMAC signing secret, QR token sign/verify, cookie/token hashing, attempt limiter, network checks.
- `services/settings.py`: typed setting specs, validation, persistence.
- `services/movie_manager.py`: FFprobe inspection, thumbnail extraction, compatibility decision, background FFmpeg HLS jobs with atomic swap and full-transcode fallback, asset allow-list, source-safe removal.
- `services/streaming.py`: server state, viewer authorization, HLS validation, heartbeat, session end/sweep, byte accounting and metrics.
- `services/qr_generator.py`: QR session lifecycle, signed token URL, PNG and A4 poster PDF.
- `services/network_manager.py`: interfaces, connectivity probes, binding, LAN bandwidth probe, Wi-Fi signal read, planning estimates, calibration reports.
- `services/analytics.py`, `services/logs.py`: daily aggregate accounting and redacted system logs.
- `services/system_service.py`: storage/runtime info, environment checks, backups, retention/maintenance, startup recovery.

## HLS pipeline

Movies are inspected with FFprobe and classified:

- H.264 video with AAC audio (or no audio): remux/copy.
- H.264 video with another audio codec: copy video, convert audio to AAC.
- Anything else: full transcode to H.264/AAC stereo, with automatic fallback to full transcode if the faster attempt fails.

FFmpeg writes into a temporary folder under the HLS root. On success the folder is atomically swapped to `movie_<id>/` (containing `master.m3u8`, `stream.m3u8`, `seg_*.ts`). On failure the previous ready stream is kept where possible. Source files are never modified.

## Access control flow

1. Staff generate a QR code for a hall with an active, prepared movie. The database stores the QR record and only a SHA-256 hash of its signed token. The QR content is `http://<viewer-address>:<port>/m/<signed-token>`.
2. The phone opens `/m/<token>` and receives the mobile app. The app calls `POST /api/viewer/authorize` with the token. The backend verifies the HMAC signature and expiry, finds the QR row by `jti`, compares the token hash, checks that the QR is enabled/not revoked/not expired, checks the client IP against allowed networks, checks server, hall, movie and HLS readiness, enforces viewer limits and per-device session limits, and creates a random session token. Only its hash is stored. A `cc_device` HttpOnly cookie identifies the device.
3. Playback requests go to `/stream/<session-token>/<filename>`. Every request re-checks: server running, allowed network, session status/expiry/IP, QR state/expiry, hall active movie, movie HLS readiness, filename allow-list and path containment. A client IP mismatch ends the session with `token_reuse`. Bytes served are added to the session for analytics and live bandwidth.
4. Heartbeats update playback position and state. The sampler loop runs session sweeping and metrics sampling every two seconds. Idle sessions end after the configured timeout when automatic idle expiry is enabled.

## Data model

SQLite tables: `cinemas`, `halls`, `movies`, `server_settings`, `qr_sessions`, `streaming_sessions`, `network_interfaces`, `analytics`, `system_logs`, `calibration_reports`, plus `schema_migrations`. Ended sessions remain until retention cleanup; daily `analytics` rows keep aggregate totals and quality counts.

## Mobile viewer

`mobile/` is a separate Vite/React app built with base `/mobile/` into `backend/static/mobile`. Vite hashes asset names, so `/m/<token>` serves the same `index.html`; the token is read from the browser path and exchanged through `/api/viewer/authorize`. Playback uses HLS.js where needed and native HLS on Safari/iOS. The player sends heartbeats every five seconds and offers a leave action.
