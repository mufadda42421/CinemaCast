# CinemaCast Operator Guide

## First start

1. Open CinemaCast. If no cinema hall exists, the setup wizard asks for a cinema name and the first hall dimensions, Wi-Fi details and viewer limit.
2. Open **Movie Manager**. Add an authorized movie file from local storage. CinemaCast reads its technical details, creates a thumbnail and shows whether it can be remuxed or must be transcoded.
3. Press **Prepare HLS** for the movie. Wait for the readiness badge. Copying the video is fastest; a full transcode can take a long time for a feature film.
4. Open **Cinema Configuration** and set the prepared movie as the hall's authorized streaming movie. Changing the movie ends active sessions and revokes old QR codes.
5. Open **Streaming Server** or the Dashboard and press **Start Server**. Check that the LAN address and network health are green.
6. Open **QR Generator** and create a QR code. Print the PDF poster or download the PNG. Place it where guests can scan it. The QR page shows the exact viewer URL, expiry and live viewer count.
7. Guests connect to the cinema Wi-Fi, scan the QR code, and press play in the phone browser.

## Daily controls

- **Dashboard**: live server state, current movie, connected viewers, bandwidth, network health, recent activity.
- **Viewers**: active and recent sessions with quality, position and last activity. You can terminate one session, terminate all, block new viewers, revoke all QR access or change the hall limit.
- **Security Center**: security policy, allowed networks, failed authorization counts, suspicious patterns in the last 24 hours, recent events and quick session controls.
- **Network Manager**: detected adapters, real connectivity tests, adapter binding, allowed viewer subnets and Smart Cinema Calibration.
- **Analytics**: real daily aggregates for sessions, viewing time, bandwidth, peak viewers, failures, expired sessions and quality mix. Use **Export CSV** for a report.
- **System Logs**: searchable events. Access tokens and credentials are never stored. **Clear logs** asks for confirmation.
- **Settings**: streaming quality, limits, port, security, storage folders, retention, backups, theme and startup behaviour.

## Things that end sessions or revoke QR codes

- Generating a new QR code for a hall revokes the previous one.
- Changing the hall's authorized movie ends sessions and revokes QR codes.
- Changing the viewer network interface ends all sessions and revokes every QR code.
- Removing a subnet from **Allowed viewer networks** ends active sessions outside the remaining ranges on the next check.
- **Revoke all QR access** invalidates every active QR link.
- A session ends automatically at QR expiry, session duration limit, idle timeout (when enabled), server stop or movie removal.

## Smart Cinema Calibration

Calibration runs real server-side checks: interface detection, gateway ping, internet reachability, server reachability through the LAN address, an 8 MB HTTP download across the server network path, and Wi-Fi adapter signal where Windows exposes it.

The report gives a readiness score, step-by-step results, limitations and recommended improvements. The measured throughput is the **server network path**, not Wi-Fi signal at every seat. Hall area, viewer bandwidth, access point count and coverage radius are **planning estimates**. They are labelled as estimates and do not replace an on-site Wi-Fi survey. CinemaCast does not modify router administration.

## Storage and backups

- **HLS folder**: prepared renditions. Moving it in Settings moves existing files immediately when no preparation job is running and the target has no name conflicts.
- **Backups folder**: database backups only (configuration, records, logs, analytics, settings). Create one from Settings or enable the daily automatic backup.
- **Database location**: Settings copies the live database to a new file. The original file is kept. Restart the backend to use the new file.
- Maintenance removes expired QR records, old ended sessions and old logs according to the retention settings. Daily aggregates remain.

## View-only mode and app unlock

CinemaCast opens in view-only mode. You can read every page, but all features are blocked until the app is unlocked. Open **Unlock CinemaCast**, pick INR or USD, press the pay button, complete the payment on the provider page and press **Verify payment** if the status does not update by itself. The app unlocks only after the server confirms the payment. A full refund locks the app again. The app unlock covers the app; each show still needs its own plan on the Show Pricing page.

## Show pricing and payments

1. Generate a QR code in **QR Generator**. That creates a show with a unique show ID.
2. Open **Show Pricing**. Pick the price region (INR for India, USD for international) and a plan: **Pay Per Viewer** (pay for viewer slots) or **Unlimited Show Pass** (unlimited viewers for this show only).
3. Press the payment button, then **Open secure payment page** and pay on the provider's hosted page. Return to CinemaCast and press **Verify payment** if the status does not update by itself.
4. Viewers can join only after the show shows **Payment Verified** or **Active**.

For Pay Per Viewer, connected viewers are counted once each. If every paid viewer slot is in use, create a top-up payment for more slots from the same Show Pricing page. A second plan cannot be added to the same show. The Unlimited Show Pass applies to one show only; a new QR code needs a new pass.

Payment provider keys and prices are server environment variables; see the README section "Show billing and payments". Never put provider secrets in the desktop app or share them with viewers. Use **Revenue & Billing** to see totals, payment history, failed payments, refunds and receipts. Refunds are sent through the provider and recorded only after the provider accepts them.

## Troubleshooting

- **Port already in use**: change the server port in Settings and restart the backend. Check that another CinemaCast backend or another program does not use the port.
- **Guests cannot connect**: confirm the server is running, the phone is on the cinema Wi-Fi and its subnet is in the allowed networks. Run **Test connectivity** in Network Manager.
- **QR code expired or revoked**: generate a new QR code. Old printed codes cannot be re-enabled after revocation.
- **Movie will not play**: check the movie is prepared (`ready`) and set as the hall's active movie. Check FFmpeg and FFprobe on the About page.
- **FFmpeg missing in the installed app**: install FFmpeg or place `ffmpeg.exe` and `ffprobe.exe` beside `CinemaCast.exe` (see README).
- **Logs**: `backend.log` in the data folder captures backend process output. System Logs in the app shows recorded events without secrets.
