# CinemaCast

CinemaCast turns a cinema computer into a private local-network streaming host for authorized movie files. Staff choose a movie, prepare an HLS rendition, generate a hall QR code, and share it with guests on the cinema network. Guests watch in their phone browser with no app install.

> Use CinemaCast only with movie files you are authorized to show and to transmit to personal devices on your premises. CinemaCast does not decrypt or bypass DRM. QR tokens, short-lived sessions and subnet rules reduce unauthorized access, but they cannot stop someone from recording a screen with another device.

## What is included

- **Desktop operator app** (Tauri 2 + React + TypeScript + Vite + Tailwind): Dashboard, Movie Manager, Streaming Server, QR Generator, Cinema Configuration, Network Manager, Security Center, Viewer Management, Analytics, System Logs, Settings and About.
- **Local backend** (FastAPI + Uvicorn + SQLite + FFmpeg/FFprobe): admin API protected by a local token, gated HLS delivery, QR credential signing, session expiry, rate limits, calibration, analytics, logs and backups.
- **Mobile viewer** (React + Vite + HLS.js with native HLS on iOS): served by the same backend at `/m/<token>`.
- **Windows packaging**: Tauri NSIS installer and a PyInstaller one-file backend sidecar.

## Requirements

- Windows 10/11 with WebView2 Runtime.
- Python 3.11+ (tested with 3.14) and `pip install -r backend/requirements.txt`.
- Node.js 20+ and npm.
- Rust stable with the Tauri prerequisites (WebView2, MSVC or GNU toolchain).
- FFmpeg and FFprobe on `PATH` for development. FFmpeg is **not bundled** in the default installer build (see [FFmpeg for installed builds](#ffmpeg-for-installed-builds)).

## Run in development

```powershell
pip install -r backend/requirements.txt
cd mobile; npm install; npm run build; cd ..
cd desktop; npm install
npm run tauri dev
```

`tauri dev` starts Vite on `http://127.0.0.1:1420` and the Rust shell. In development the shell starts `python backend/run.py`; the frontend reads the backend URL and admin token through the `get_backend_info` command.

To run only the backend:

```powershell
python backend/run.py
```

Health check: `http://127.0.0.1:8730/api/health`. The local admin token is written to `%LOCALAPPDATA%\CinemaCast\admin_token.txt`.

For browser-only frontend work (no Tauri): run the backend, then set `VITE_ADMIN_TOKEN` to the contents of `admin_token.txt` (or paste the token into the startup error screen) and run `npm run dev` in `desktop/`.

## Tests

```powershell
python -m pytest tests -q
```

The suite uses an isolated temporary data folder, generates a real H.264/AAC test video with FFmpeg, prepares HLS, authorizes mock LAN viewers, downloads the playlist and segment through the gated `/stream/<session>/<file>` route, and checks expiry, revocation, rate limits, calibration, logs, backups, analytics and PDF/PNG output. It does not test the Tauri window or a physical phone.

## Build the Windows app

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build.ps1
```

The script:

1. Builds the mobile viewer into `backend/static/mobile`.
2. Typechecks and builds the desktop frontend into `desktop/dist`.
3. Builds the backend sidecar with PyInstaller into `desktop/src-tauri/binaries/cinemacast-backend-x86_64-pc-windows-gnu.exe` (the gnu suffix matches the Rust target triple; adjust for an MSVC toolchain).
4. Runs `npx tauri build` to produce the NSIS installer under `desktop/src-tauri/target/release/bundle/nsis/`.

A built copy is kept at `release/CinemaCast_1.0.0_x64-setup.exe` (about 45 MB). The installer is unsigned unless you add your own code-signing certificate.

The sidecar includes the FastAPI backend and the mobile viewer files. The Tauri shell starts it, waits for `/api/health`, reads the admin token, restarts it from Settings, and asks it to shut down when the window closes.

If the project folder path contains a space and you use the GNU Rust toolchain, `windres` can fail while embedding the Windows resources. The build script handles this automatically with a temporary `subst` drive and `CARGO_TARGET_DIR`; for manual builds, map a drive letter to the project first (for example `subst X: "D:\Cinema Bathroom"`) and build from `X:\desktop`.

### FFmpeg for installed builds

The installers do **not** embed FFmpeg because full Windows builds are very large (about 200 MB per tool). The installed app looks for `ffmpeg.exe` and `ffprobe.exe` next to `CinemaCast.exe`, in `resources\` or `binaries\` beside it, in the Tauri resource folder, and finally on `PATH`. You can also set `CINEMACAST_FFMPEG` and `CINEMACAST_FFPROBE` to explicit paths.

To embed FFmpeg in your own installer: copy `ffmpeg.exe` and `ffprobe.exe` into `desktop/src-tauri/resources/`, add

```json
"resources": ["resources/ffmpeg.exe", "resources/ffprobe.exe"]
```

to the `bundle` object in `desktop/src-tauri/tauri.conf.json`, then rebuild. The Rust shell passes the resource paths to the backend. Check the About page after install to confirm both tools are found.

## App access and view-only mode

CinemaCast opens in **view-only mode** until the app is unlocked. You can open and read every page, but the server blocks every feature request (POST, PUT, PATCH, DELETE) with HTTP 402 `payment_required`. Only read requests, the viewer site and the payment endpoints stay available while locked.

Open **Unlock CinemaCast**, choose INR or USD, press the pay button and complete the payment on the hosted provider page. The price defaults to ₹499 (INR) and $4.90 (USD) for one one-time payment. CinemaCast verifies the payment through the signed provider webhook or a server-side provider query; a browser success page never unlocks the app. A full refund removes the unlock. The app unlock covers the CinemaCast app; each show still needs its own show plan.

## Show billing and payments

CinemaCast is free to download. Each show uses one plan, chosen on the **Show Pricing** page before viewers join:

- **Pay Per Viewer**: ₹50 (INR) or $0.50 (USD) per unique billable viewer. The owner pays for viewer slots in advance; each unique viewer uses one slot. Reconnects and resumed sessions are never charged again.
- **Unlimited Show Pass**: ₹499 (INR) or $4.90 (USD) per show. One verified payment unlocks unlimited viewers for that show only. It is never carried over to another show.

Both plans cannot be combined or changed for the same show. Viewers are blocked with a clear message until the required payment is verified.

Payments use hosted checkout pages from the provider (no card details touch CinemaCast): Razorpay for INR, Stripe for USD. Shows unlock only after a signed provider webhook or an authoritative server-side provider check. All prices and totals are calculated on the backend.

Set these environment variables on the server (desktop app: system environment, then restart CinemaCast):

| Variable | Purpose |
| --- | --- |
| `CINEMACAST_PUBLIC_BASE_URL` | Public HTTPS base URL that reaches the backend, for example through your reverse proxy. Provider redirects and webhook routes use it. |
| `CINEMACAST_RAZORPAY_KEY_ID`, `CINEMACAST_RAZORPAY_KEY_SECRET`, `CINEMACAST_RAZORPAY_WEBHOOK_SECRET` | Razorpay keys and webhook secret (INR). Set the Razorpay webhook URL to `<base>/api/webhooks/razorpay`. |
| `CINEMACAST_STRIPE_SECRET_KEY`, `CINEMACAST_STRIPE_WEBHOOK_SECRET` | Stripe secret key and webhook signing secret (USD). Set the Stripe webhook URL to `<base>/api/webhooks/stripe`. |
| `CINEMACAST_PRICE_INR_PAY_PER_VIEWER`, `CINEMACAST_PRICE_INR_UNLIMITED_PASS`, `CINEMACAST_PRICE_USD_PAY_PER_VIEWER`, `CINEMACAST_PRICE_USD_UNLIMITED_PASS` | Optional price overrides in major units (for example `60` or `5.90`). INR and USD prices are independent; there is no conversion. |
| `CINEMACAST_PRICE_INR_APP_UNLOCK`, `CINEMACAST_PRICE_USD_APP_UNLOCK` | Optional one-time app unlock price overrides in major units. Defaults: ₹499 and $4.90. The same provider keys and webhook URLs are used for the app unlock. |

If the keys for a currency are missing, the Show Pricing page says so and no payment is created. Revenue, payment history, failed payments, refunds and receipts are on the **Revenue & Billing** page. Refunds are sent through the provider API and remove the show entitlement when the refund is full.

## Data and privacy

- Default data folder: `%LOCALAPPDATA%\CinemaCast` (override with `CINEMACAST_DATA_DIR`). It contains the SQLite database, `admin_token.txt`, `secret.key`, HLS renditions, thumbnails, backups and logs.
- Runtime launch configuration (`port`, `bind_host`, `db_path`) is stored in `runtime.json` and read at backend start. Changing the port or database location in Settings needs a backend restart.
- Original movie files are only read. Removing a movie from the library deletes its database record, thumbnail and prepared HLS files, never the source file.
- Viewer records contain operational data only: IP address, a hashed random device cookie, a short user-agent string, playback progress, quality and byte counts. No viewer accounts, names or emails are collected.
- Access paths and session tokens are redacted from system logs. Only hashes of session tokens are stored in the database.

## Security model (and limits)

- QR credentials are HMAC-SHA256 signed, short-lived and contain only a session ID, hall ID, movie ID, nonce and timestamps. They never contain file paths or HLS URLs.
- Session tokens are random 256-bit values. HLS requests are checked against the session, the approved network, the client IP and QR state. Token reuse from another IP ends the session.
- Viewer traffic is accepted only from configured private RFC1918 subnets (automatic local subnets or a manual allow-list). Loopback is always allowed for local tests.
- The admin API requires the local admin token. Failed admin and viewer attempts are rate-limited.
- LAN streaming uses HTTP. Phones reject self-signed certificates, so use HTTPS only with a certificate your cinema network trusts.
- CinemaCast never changes router, VLAN, DHCP or access point settings. Calibration measures the server LAN path and reads Wi-Fi adapter signal where the OS exposes it; hall coverage still needs an on-site survey. Hall bandwidth and access point numbers are planning estimates, clearly labelled as estimates.

## Project layout

```
backend/        FastAPI app, services, SQLite schema, static mobile build
mobile/         standalone mobile viewer (Vite, outputs to backend/static/mobile)
desktop/        React operator app (Vite) and Tauri shell (desktop/src-tauri)
tests/          pytest suite with isolated data folder
scripts/        icon generator and PowerShell build/dev/test scripts
docs/           architecture, operator guide and development checklist
```

More detail: [docs/OPERATOR_GUIDE.md](docs/OPERATOR_GUIDE.md), [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/DEVELOPMENT_CHECKLIST.md](docs/DEVELOPMENT_CHECKLIST.md).
