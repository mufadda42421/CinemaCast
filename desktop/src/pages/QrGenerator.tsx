import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  Ban,
  Clock3,
  Copy,
  Download,
  FileText,
  Film,
  Info,
  Power,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Users,
  Wallet,
  WifiOff,
} from "lucide-react";
import { api, downloadFromApi } from "../lib/api";
import { cn, dateTime, durationWords, errorMessage } from "../lib/format";
import type { QrResponse, QrSession } from "../lib/types";
import { useNow, usePolling } from "../hooks/useApi";
import { useApp } from "../context/AppContext";
import {
  AuthImage,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Field,
  InlineNote,
  Input,
  PageHeader,
  Spinner,
  Toggle,
  useToast,
} from "../components/ui";

const EXPIRY_PRESETS = [15, 30, 60, 90, 120, 180, 240, 360, 720];

const STATUS_META: Record<string, { label: string; tone: "success" | "warning" | "danger" | "neutral" }> = {
  active: { label: "Active", tone: "success" },
  expired: { label: "Expired", tone: "warning" },
  disabled: { label: "Disabled", tone: "neutral" },
  revoked: { label: "Revoked", tone: "danger" },
};

const BILLING_TONE: Record<string, "accent" | "success" | "warning" | "danger" | "neutral" | "violet"> = {
  not_paid: "neutral",
  awaiting_payment: "warning",
  payment_verified: "accent",
  active: "success",
  completed: "neutral",
  expired: "warning",
  payment_failed: "danger",
};

export default function QrGenerator() {
  const { hallId, hall, refreshHalls, serverTick } = useApp();
  const { push } = useToast();
  const now = useNow(1000);

  const qrQuery = usePolling(
    () => (hallId ? api<QrResponse>("/api/qr", { query: { hall_id: hallId } }) : Promise.reject(new Error("No hall selected."))),
    [hallId, serverTick],
    { intervalMs: 3000, enabled: hallId !== null },
  );
  const data = qrQuery.data;
  const qr = data?.qr ?? null;
  const server = data?.server;

  const [form, setForm] = useState({ expires_minutes: 120, max_viewers: 20, watermark_enabled: true });
  const initializedHall = useRef<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  useEffect(() => {
    if (!data || initializedHall.current === data.hall.id) return;
    initializedHall.current = data.hall.id;
    const active = data.qr && data.qr.is_active;
    setForm({
      expires_minutes: active ? Math.max(5, Math.min(720, Math.ceil(data.qr!.seconds_remaining / 60))) : data.defaults.expires_minutes,
      max_viewers: data.qr?.max_viewers ?? data.defaults.max_viewers,
      watermark_enabled: data.qr?.watermark_enabled ?? data.defaults.watermark_enabled,
    });
  }, [data]);

  const setQrData = (next: QrSession) => {
    qrQuery.setData((previous) => (previous ? { ...previous, qr: next } : previous));
  };

  const activeMovie = hall?.active_movie;
  const hasMovie = Boolean(data?.hall.active_movie_id);
  const movieReady = Boolean(activeMovie && activeMovie.id === data?.hall.active_movie_id && activeMovie.stream_ready);
  const maxAllowedLimit = data ? Math.min(500, data.defaults.global_limit) : 500;
  const remaining = qr ? Math.max(0, qr.expires_at_epoch * 1000 - now) : 0;
  const statusMeta = qr ? STATUS_META[qr.status] ?? { label: qr.status, tone: "neutral" as const } : null;
  const canShowPreview = Boolean(qr && (qr.is_active || qr.status === "disabled"));
  const validationError = (() => {
    if (!data) return null;
    if (!Number.isInteger(Number(form.expires_minutes)) || Number(form.expires_minutes) < 5 || Number(form.expires_minutes) > 720) return "Access expiration must be a whole number between 5 and 720 minutes.";
    if (!Number.isInteger(Number(form.max_viewers)) || Number(form.max_viewers) < 1 || Number(form.max_viewers) > maxAllowedLimit) return `Maximum viewers must be a whole number between 1 and ${maxAllowedLimit}.`;
    return null;
  })();

  const generate = async () => {
    if (!data || !hallId || validationError) return;
    setBusy("generate");
    try {
      const response = await api<{ qr: QrSession }>("/api/qr/generate", {
        method: "POST",
        body: { hall_id: hallId, expires_minutes: Number(form.expires_minutes), max_viewers: Number(form.max_viewers), watermark_enabled: form.watermark_enabled },
      });
      setQrData(response.qr);
      qrQuery.refresh();
      refreshHalls();
      push({
        title: qr ? "New QR code generated" : "QR code generated",
        message: qr ? "The previous link was revoked and its active sessions were ended." : `The access link expires ${dateTime(response.qr.expires_at)} and allows up to ${response.qr.max_viewers} viewers.`,
        tone: "success",
      });
      setConfirmRegenerate(false);
    } catch (error) {
      push({ title: "Could not generate QR code", message: errorMessage(error), tone: "danger" });
      setConfirmRegenerate(false);
    } finally {
      setBusy(null);
    }
  };

  const requestGenerate = () => {
    if (validationError) {
      push({ title: "Check access settings", message: validationError, tone: "warning" });
      return;
    }
    if (qr?.is_active) setConfirmRegenerate(true);
    else void generate();
  };

  const toggleEnabled = async (enabled: boolean) => {
    if (!qr || busy) return;
    setBusy("toggle");
    try {
      const response = await api<{ qr: QrSession }>(`/api/qr/${qr.id}/enable`, { method: "POST", body: { enabled } });
      setQrData(response.qr);
      qrQuery.refresh();
      push({
        title: enabled ? "QR access enabled" : "QR access disabled",
        message: enabled ? "The current QR code can be used again until it expires." : "Scans are now rejected and active viewers for this QR code were ended.",
        tone: enabled ? "success" : "warning",
      });
    } catch (error) {
      push({ title: "Could not change QR access", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const revoke = async () => {
    if (!qr) return;
    setBusy("revoke");
    try {
      const response = await api<{ qr: QrSession }>(`/api/qr/${qr.id}/revoke`, { method: "POST" });
      setQrData(response.qr);
      qrQuery.refresh();
      push({ title: "QR access revoked", message: "The access link is permanently revoked. Generate a new QR code to invite viewers again.", tone: "warning" });
      setConfirmRevoke(false);
    } catch (error) {
      push({ title: "Could not revoke QR access", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const downloadPng = async () => {
    if (!qr) return;
    setBusy("png");
    try {
      await downloadFromApi(`/api/qr/${qr.id}/png`, `cinemacast-qr-${slug(qr.hall_name)}-${qr.id}.png`, { box_size: 14 });
      push({ title: "QR code downloaded", message: "The PNG image is ready to print or share on a cinema screen.", tone: "success" });
    } catch (error) {
      push({ title: "PNG download failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const downloadPdf = async () => {
    if (!qr) return;
    setBusy("pdf");
    try {
      await downloadFromApi(`/api/qr/${qr.id}/pdf`, `cinemacast-poster-${slug(qr.hall_name)}-${qr.id}.pdf`);
      push({ title: "Poster exported", message: "The printable A4 QR poster PDF was saved.", tone: "success" });
    } catch (error) {
      push({ title: "Poster export failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const copyLink = async () => {
    if (!qr) return;
    try {
      await navigator.clipboard.writeText(qr.url);
      push({ title: "Viewer link copied", message: "Open it in a browser on the cinema network to test the viewer page. Anyone with this link can join until it expires, so share it carefully.", tone: "accent" });
    } catch {
      push({ title: "Clipboard unavailable", message: "Use Download PNG or scan the QR code with a phone on the cinema network.", tone: "warning" });
    }
  };

  if (!data && (qrQuery.loading || !hallId)) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Loading QR session…
      </div>
    );
  }

  if (!data) {
    return (
      <>
        <PageHeader title="QR Generator" description="Create temporary, signed access for viewers in the selected hall." />
        <ErrorBanner message={qrQuery.error ? errorMessage(qrQuery.error) : "No QR data is available."} onRetry={qrQuery.refresh} />
      </>
    );
  }

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow={`${data.hall.cinema_name} · ${data.hall.name}`}
        title="QR Generator"
        description="Viewers scan a signed temporary credential. The QR code never contains a movie file path or an unrestricted HLS URL. Access stays limited to approved cinema networks and the session expiry."
        actions={
          <>
            <Badge tone={server?.running ? "success" : "neutral"} dot pulse={Boolean(server?.running)}>
              {server?.running ? "Server online" : "Server stopped"}
            </Badge>
            <Badge tone={server?.lan_available ? "accent" : "warning"} dot>
              {server?.lan_available ? `${server?.address}:${server?.port}` : "No LAN address"}
            </Badge>
            {qr?.billing ? (
              <Badge tone={BILLING_TONE[qr.billing.payment_status] ?? "neutral"} dot pulse={qr.billing.payment_status === "active"}>
                {qr.billing.payment_status_label}
              </Badge>
            ) : null}
            <Link to="/pricing" className="inline-flex h-10 items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.04] px-4 text-[13px] font-medium text-ink transition-colors hover:border-white/[0.15]">
              <Wallet className="h-4 w-4 text-accent" /> Pricing & payment
            </Link>
          </>
        }
      />

      {qrQuery.error ? <ErrorBanner message={`Live QR refresh failed: ${errorMessage(qrQuery.error)}`} onRetry={qrQuery.refresh} /> : null}

      {!server?.running ? (
        <InlineNote tone="warning" icon={AlertTriangle}>
          The streaming server is stopped. You can prepare a QR code, but phones will see “Streaming server unavailable” until you{" "}
          <Link to="/streaming" className="font-semibold text-warning underline underline-offset-2">
            start the server
          </Link>
          .
        </InlineNote>
      ) : null}
      {server && !server.lan_available ? (
        <InlineNote tone="warning" icon={WifiOff}>
          No active LAN interface was found. The viewer link falls back to 127.0.0.1, which phones cannot reach. Connect this computer to the cinema network and select an adapter in Network Manager before sharing the QR code.
        </InlineNote>
      ) : null}

      {!hasMovie ? (
        <Card className="p-0">
          <EmptyState
            icon={Film}
            title="No authorized movie for this hall"
            message={`Choose a movie in Movie Manager and authorize it for ${data.hall.name}. The movie must have a ready HLS stream before a QR code can be generated.`}
            action={
              <Link to="/movies" className="inline-flex h-10 items-center gap-2 rounded-xl bg-gradient-to-r from-accent via-accent to-accent-2 px-4 text-[13px] font-semibold text-accent-ink">
                Open Movie Manager
              </Link>
            }
          />
        </Card>
      ) : !movieReady ? (
        <InlineNote tone="warning" icon={AlertTriangle}>
          The authorized movie for this hall does not have a ready HLS stream right now. Open Movie Manager, wait for preparation to finish (or start it), then return here.
        </InlineNote>
      ) : null}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,0.88fr)_minmax(0,1.12fr)]">
        {/* Access settings */}
        <div className="space-y-4">
          <Card className="p-5 sm:p-6">
            <div className="mb-5 flex items-start gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-accent/20 bg-accent/[0.1] text-accent">
                <ShieldCheck className="h-4 w-4" />
              </div>
              <div>
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Access settings</h2>
                <p className="mt-0.5 text-xs leading-relaxed text-muted">Applied when you generate the next QR code.</p>
              </div>
            </div>

            <div className="space-y-4">
              <Field label="Access expiration" hint="Minutes from generation. Expired links are rejected even if someone saved the QR image.">
                <div className="flex gap-2.5">
                  <Input type="number" min={5} max={720} step={1} value={form.expires_minutes} onChange={(event) => setForm((previous) => ({ ...previous, expires_minutes: Number(event.target.value) }))} className="w-[120px] shrink-0" aria-label="Access expiration in minutes" />
                  <div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                    {EXPIRY_PRESETS.map((minutes) => (
                      <button
                        key={minutes}
                        type="button"
                        onClick={() => setForm((previous) => ({ ...previous, expires_minutes: minutes }))}
                        className={cn(
                          "rounded-lg border px-2 py-1.5 text-[11px] font-medium transition-colors",
                          Number(form.expires_minutes) === minutes ? "border-accent/35 bg-accent/[0.12] text-accent" : "border-white/[0.07] bg-white/[0.025] text-muted hover:border-white/[0.15] hover:text-ink",
                        )}
                      >
                        {minutes >= 60 ? `${minutes / 60}h` : `${minutes}m`}
                      </button>
                    ))}
                  </div>
                </div>
              </Field>

              <Field label="Maximum simultaneous viewers" hint={data ? `Allowed: 1–${maxAllowedLimit}. The effective limit is the lower of this value, the hall limit (${data.hall.max_viewers ?? data.defaults.hall_max_viewers}) and the global limit (${data.defaults.global_limit}).` : undefined}>
                <Input type="number" min={1} max={maxAllowedLimit} step={1} value={form.max_viewers} onChange={(event) => setForm((previous) => ({ ...previous, max_viewers: Number(event.target.value) }))} />
              </Field>

              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-4 py-3.5">
                <Toggle
                  checked={form.watermark_enabled}
                  onChange={(value) => setForm((previous) => ({ ...previous, watermark_enabled: value }))}
                  label="Visible session watermark"
                  description={`Shows “${data.defaults.watermark_label} · session ID” over the video. It identifies the session, never the viewer.`}
                />
              </div>

              {validationError ? <p className="text-xs text-warning">{validationError}</p> : null}

              <Button variant="primary" size="lg" fullWidth icon={qr ? RefreshCw : QrCode} loading={busy === "generate"} disabled={!hasMovie || !movieReady || Boolean(validationError) || busy !== null} onClick={requestGenerate}>
                {qr ? "Regenerate QR code" : "Generate QR code"}
              </Button>
              {qr?.is_active ? (
                <p className="text-center text-[11.5px] leading-relaxed text-muted">
                  Regenerating revokes the current link and ends {qr.active_viewers} active viewer{qr.active_viewers === 1 ? "" : "s"}. Set a new expiration and viewer limit first.
                </p>
              ) : (
                <p className="text-center text-[11.5px] leading-relaxed text-muted">Only current, unexpired QR access works. Signed-in viewers are authorized for up to {durationWords(Number(form.expires_minutes) * 60)}.</p>
              )}
            </div>
          </Card>

          <Card className="p-5">
            <h3 className="font-display text-[14px] font-semibold tracking-[-0.01em]">How the QR credential works</h3>
            <ul className="mt-3 space-y-2.5 text-xs leading-relaxed text-muted">
              <li className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-accent" />The QR image contains a signed link with a random session ID, hall, movie reference and expiry time.</li>
              <li className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-accent" />When a phone scans it, CinemaCast checks the signature, expiry, approved network and viewer limit before creating a separate stream session.</li>
              <li className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-accent" />The movie file path and the real HLS playlist are never placed in the QR code.</li>
              <li className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-accent" />A printed QR code works only while the server is running and the link is active.</li>
            </ul>
          </Card>
        </div>

        {/* Preview */}
        <Card className="flex flex-col p-5 sm:p-6">
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Live QR preview</h2>
              <p className="mt-0.5 text-xs text-muted">{qr ? `${qr.movie_title} · ${qr.hall_name}` : "Generate a code to preview it here."}</p>
              {qr?.billing ? (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] leading-relaxed text-muted">
                  <span>Billing:</span>
                  <span className="font-medium text-ink/80">{qr.billing.billing_plan_label || "No plan chosen"}</span>
                  <span>·</span>
                  <span>{qr.billing.billable_viewers} unique viewer{qr.billing.billable_viewers === 1 ? "" : "s"}</span>
                  {qr.billing.payment_status === "awaiting_payment" || qr.billing.payment_status === "payment_failed" || qr.billing.payment_status === "not_paid" ? (
                    <span className="text-warning">· viewers cannot join until payment is verified</span>
                  ) : null}
                </div>
              ) : null}
            </div>
            {qr && statusMeta ? (
              <Badge tone={statusMeta.tone} dot pulse={qr.is_active}>
                {statusMeta.label}
              </Badge>
            ) : (
              <Badge tone="neutral" dot>
                Not generated
              </Badge>
            )}
          </div>

          <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-white/[0.055] bg-card-2/70 px-4 py-6 sm:px-8">
            {canShowPreview && qr ? (
              <div className="relative w-full max-w-[336px]">
                <div className="relative aspect-square w-full overflow-hidden rounded-[22px] bg-[#ffffff] p-3 shadow-[0_28px_70px_-20px_rgba(148,163,184,0.4)]">
                  <AuthImage src={`/api/qr/${qr.id}/png?box_size=10`} alt={`QR code for ${qr.movie_title} in ${qr.hall_name}`} className="h-full w-full rounded-lg" contain fallback={<QrCode className="h-16 w-16 text-[#0b1525]/30" />} />
                  {qr.status === "disabled" ? (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-[22px] bg-[#04101c]/80 text-center backdrop-blur-[2px]">
                      <Ban className="h-10 w-10 text-warning" />
                      <span className="text-sm font-semibold text-warning">Access disabled</span>
                      <span className="max-w-[220px] text-[11.5px] leading-relaxed text-[#c8d7e9]">Scans are rejected until you enable access again.</span>
                    </div>
                  ) : null}
                </div>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2 text-center text-[11px] text-muted">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.07] bg-white/[0.03] px-2.5 py-1 font-mono text-[10.5px]">
                    {qr.url.replace(/\/m\/.*$/, "/m/…")}
                  </span>
                  <span>signed link · token hidden</span>
                </div>
              </div>
            ) : (
              <EmptyState
                icon={QrCode}
                title={qr ? "This QR code is no longer usable" : "No QR code yet"}
                message={qr ? "The previous access link was revoked or expired. Generate a new code to get a fresh live preview." : "Pick the access settings, then generate a signed QR code for the authorized movie."}
                compact
              />
            )}
          </div>

          {qr && canShowPreview ? (
            <div className="mt-4 grid grid-cols-3 gap-2.5">
              {[
                { label: "Expires in", value: qr.is_expired ? "Expired" : durationWords(remaining / 1000), icon: Clock3, tone: remaining < 300000 ? "text-warning" : "text-ink" },
                { label: "Viewers", value: `${qr.active_viewers} / ${qr.effective_max_viewers}`, icon: Users, tone: "text-ink" },
                { label: "Total joins", value: String(qr.total_joins), icon: ShieldCheck, tone: "text-ink" },
              ].map((item) => (
                <div key={item.label} className="rounded-xl border border-white/[0.055] bg-white/[0.022] px-3 py-2.5 text-center">
                  <div className="flex items-center justify-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.1em] text-muted/75">
                    <item.icon className="h-3 w-3" /> {item.label}
                  </div>
                  <div className={cn("mt-1 font-display text-[15px] font-semibold leading-tight", item.tone)}>{item.value}</div>
                </div>
              ))}
            </div>
          ) : null}

          <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <Button variant="secondary" icon={Download} loading={busy === "png"} disabled={!canShowPreview || busy !== null} onClick={() => void downloadPng()}>
              Download PNG
            </Button>
            <Button variant="secondary" icon={FileText} loading={busy === "pdf"} disabled={!canShowPreview || busy !== null} onClick={() => void downloadPdf()}>
              Export poster PDF
            </Button>
            <Button variant="ghost" icon={Copy} disabled={!qr || busy !== null} onClick={() => void copyLink()} className="justify-center">
              Copy viewer link
            </Button>
            <Button variant="primary" icon={RefreshCw} loading={busy === "generate"} disabled={!hasMovie || !movieReady || qr?.is_active || busy !== null} onClick={requestGenerate}>
              {qr ? "Regenerate" : "Generate"}
            </Button>
          </div>

          {qr ? (
            <div className="mt-5 space-y-3 border-t border-white/[0.06] pt-4">
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-4 py-3.5">
                <Toggle
                  checked={qr.enabled && !qr.revoked && !qr.is_expired}
                  disabled={qr.revoked || qr.is_expired || busy !== null}
                  onChange={(value) => void toggleEnabled(value)}
                  label="QR access enabled"
                  description={qr.revoked ? "This link was permanently revoked." : qr.is_expired ? "This link has expired. Generate a new one." : "Disabling rejects new scans with this code and ends its active viewing sessions."}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2.5 text-[11.5px] text-muted">
                <span>
                  Created {dateTime(qr.created_at)} · expires {dateTime(qr.expires_at)}
                </span>
                {!qr.revoked ? (
                  <Button variant="ghost" size="sm" icon={Ban} disabled={busy !== null} onClick={() => setConfirmRevoke(true)} className="text-danger hover:bg-danger/[0.08] hover:text-danger">
                    Revoke access
                  </Button>
                ) : null}
              </div>
              {qr.max_viewers > qr.effective_max_viewers ? (
                <p className="flex items-start gap-2 text-[11.5px] leading-relaxed text-warning">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  This QR code requests {qr.max_viewers} viewers, but the global limit ({qr.global_max_viewers}) caps it at {qr.effective_max_viewers}.
                </p>
              ) : null}
            </div>
          ) : null}

          {qr?.watermark_enabled ? (
            <p className="mt-3 flex items-start gap-2 text-[11px] leading-relaxed text-muted/80">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent/65" />
              The viewer page overlays a moving watermark with the session identifier. A watermark is a visible deterrent, not DRM.
            </p>
          ) : null}
        </Card>
      </div>

      <ConfirmDialog
        open={confirmRegenerate}
        onClose={() => (!busy ? setConfirmRegenerate(false) : undefined)}
        onConfirm={() => void generate()}
        title="Regenerate QR access?"
        message={
          <>
            A new signed link will be created for <span className="font-medium text-ink">{qr?.hall_name}</span>. The current QR code is revoked immediately, and{" "}
            <span className="font-medium text-ink">{qr?.active_viewers ?? 0} active viewer{(qr?.active_viewers ?? 0) === 1 ? "" : "s"}</span> will be disconnected. The new code expires in {form.expires_minutes} minutes.
          </>
        }
        confirmLabel="Regenerate QR code"
        tone="warning"
        icon={RefreshCw}
        loading={busy === "generate"}
      />

      <ConfirmDialog
        open={confirmRevoke}
        onClose={() => (!busy ? setConfirmRevoke(false) : undefined)}
        onConfirm={() => void revoke()}
        title="Revoke this QR access?"
        message={
          <>
            This permanently revokes the current access link for <span className="font-medium text-ink">{qr?.hall_name}</span>. Active viewers ({qr?.active_viewers ?? 0}) are disconnected and this QR code stops working. You must generate a new QR code to allow access again.
          </>
        }
        confirmLabel="Revoke access"
        tone="danger"
        icon={Ban}
        loading={busy === "revoke"}
      />
    </div>
  );
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "hall";
}
