import { useState } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Ban,
  Clock3,
  Fingerprint,
  Gauge,
  Info,
  KeyRound,
  Lock,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Users,
  Wifi,
  WifiOff,
} from "lucide-react";
import { api } from "../lib/api";
import { cn, dateTime, errorMessage, timeAgo } from "../lib/format";
import type { LogEntry, SessionRow } from "../lib/types";
import { usePolling } from "../hooks/useApi";
import { useApp } from "../context/AppContext";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  InlineNote,
  PageHeader,
  Spinner,
  StatCard,
  Toggle,
  useToast,
} from "../components/ui";

interface SecurityOverview {
  generated_at: string;
  network: {
    server_running: boolean;
    lan_available: boolean;
    address: string;
    port: number;
    allowed_networks: { networks: string[]; mode: string; configured_value: string };
    https_enabled: boolean;
    https_note: string;
    bind_host: string;
  };
  policy: {
    admin_api_protected: boolean;
    qr_token_minutes: number;
    session_duration_minutes: number;
    idle_timeout_seconds: number;
    auto_expire_idle: boolean;
    max_viewers_global: number;
    max_sessions_per_device: number;
    rate_limit_attempts: number;
    rate_limit_window_seconds: number;
    watermark_enabled: boolean;
    watermark_label: string;
    viewers_blocked: boolean;
    session_retention_days: number;
    log_retention_days: number;
    session_retention: string;
  };
  events_24h: { failed_admin_auth: number; failed_viewer_auth: number; network_rejections: number; suspicious_sources: number };
  suspicious: Array<{ type: string; ip: string | null; count: number; reasons: string[]; message: string }>;
  active_sessions: SessionRow[];
  recent_events: LogEntry[];
  watermark_note: string;
  limitations: string[];
}

export default function SecurityCenter() {
  const { serverTick, refreshHalls, bumpServerTick } = useApp();
  const { push } = useToast();
  const overview = usePolling(() => api<SecurityOverview>("/api/security/overview"), [serverTick], { intervalMs: 3000 });
  const data = overview.data;
  const [watermarkBusy, setWatermarkBusy] = useState(false);
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false);
  const [confirmTerminateAll, setConfirmTerminateAll] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const toggleDefaultWatermark = async (next: boolean) => {
    setWatermarkBusy(true);
    try {
      await api("/api/settings", { method: "PUT", body: { updates: { security_watermark_enabled: next } } });
      overview.refresh();
      push({
        title: next ? "Watermark enabled by default" : "Watermark disabled by default",
        message: next ? "New QR codes will include the moving session watermark unless you turn it off when generating them." : "New QR codes will not include a watermark unless you turn it on when generating them. Existing QR codes keep their setting.",
        tone: next ? "success" : "warning",
      });
    } catch (error) {
      push({ title: "Could not update watermark default", message: errorMessage(error), tone: "danger" });
    } finally {
      setWatermarkBusy(false);
    }
  };

  const terminateOne = async (session: SessionRow) => {
    setBusyId(session.id);
    try {
      await api(`/api/viewers/${session.id}/terminate`, { method: "POST" });
      overview.refresh();
      push({ title: "Session terminated", message: `${session.id} was ended. The viewer will see that staff ended the session.`, tone: "warning" });
    } catch (error) {
      push({ title: "Could not terminate session", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusyId(null);
    }
  };

  const terminateAll = async () => {
    setBulkBusy(true);
    try {
      const response = await api<{ terminated: number }>("/api/viewers/terminate-all", { method: "POST", body: {} });
      overview.refresh();
      setConfirmTerminateAll(false);
      push({ title: "All sessions terminated", message: `${response.terminated} active viewing session${response.terminated === 1 ? "" : "s"} ended. Valid QR links can still be used to start new sessions.`, tone: "warning" });
    } catch (error) {
      push({ title: "Could not terminate sessions", message: errorMessage(error), tone: "danger" });
    } finally {
      setBulkBusy(false);
      setConfirmTerminateAll(false);
    }
  };

  const revokeAll = async () => {
    setBulkBusy(true);
    try {
      const response = await api<{ revoked: number }>("/api/viewers/revoke-access", { method: "POST", body: {} });
      overview.refresh();
      refreshHalls();
      bumpServerTick();
      setConfirmRevokeAll(false);
      push({ title: "All QR access revoked", message: `${response.revoked} active QR link${response.revoked === 1 ? "" : "s"} revoked and their sessions ended. Generate new QR codes to allow viewers again.`, tone: "warning" });
    } catch (error) {
      push({ title: "Could not revoke access", message: errorMessage(error), tone: "danger" });
    } finally {
      setBulkBusy(false);
      setConfirmRevokeAll(false);
    }
  };

  if (!data && overview.loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Reviewing security posture…
      </div>
    );
  }

  if (!data) {
    return (
      <>
        <PageHeader title="Security Center" description="Network restrictions, session security, rate limits and privacy controls." />
        <ErrorBanner message={overview.error ? errorMessage(overview.error) : "No security data is available."} onRetry={overview.refresh} />
      </>
    );
  }

  const policy = data.policy;
  const activeCount = data.active_sessions.length;

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow="Protection"
        title="Security Center"
        description="CinemaCast layers signed short-lived QR credentials, per-session tokens, approved-network checks, rate limits and session revocation. These controls reduce unauthorized access. They cannot prevent a viewer from recording a screen with another device."
        actions={
          <>
            <Badge tone="success" dot><Lock className="h-3 w-3" /> Admin API protected</Badge>
            <Badge tone={data.network.allowed_networks.networks.length > 0 ? "accent" : "warning"} dot>{data.network.allowed_networks.networks.length} allowed network{data.network.allowed_networks.networks.length === 1 ? "" : "s"}</Badge>
            <Button variant="secondary" icon={RefreshCw} loading={overview.refreshing} onClick={overview.refresh}>Refresh</Button>
          </>
        }
      />

      {overview.error ? <ErrorBanner message={`Security refresh failed: ${errorMessage(overview.error)}`} onRetry={overview.refresh} /> : null}

      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard label="Active sessions" value={activeCount} sub={`${policy.max_viewers_global} global viewer limit · ${policy.max_sessions_per_device} per device`} icon={Users} tone="accent" />
        <StatCard label="Failed authorizations (24h)" value={data.events_24h.failed_viewer_auth + data.events_24h.failed_admin_auth} sub={`${data.events_24h.failed_viewer_auth} viewer · ${data.events_24h.failed_admin_auth} admin`} icon={ShieldAlert} tone={data.events_24h.failed_viewer_auth + data.events_24h.failed_admin_auth > 0 ? "warning" : "success"} />
        <StatCard label="Network rejections (24h)" value={data.events_24h.network_rejections} sub="Requests rejected from unapproved networks" icon={WifiOff} tone={data.events_24h.network_rejections > 0 ? "warning" : "success"} />
        <StatCard label="Suspicious sources" value={data.events_24h.suspicious_sources} sub="IPs or devices with repeated failures or many sessions" icon={Fingerprint} tone={data.events_24h.suspicious_sources > 0 ? "danger" : "success"} />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {/* Network restrictions */}
        <Card className="p-5">
          <div className="mb-4 flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/20 bg-accent/[0.08] text-accent"><Wifi className="h-4 w-4" /></div>
              <div>
                <h2 className="font-display text-[15px] font-semibold tracking-[-0.01em]">Network restrictions</h2>
                <p className="mt-0.5 text-xs text-muted">Viewer access stays on approved cinema networks.</p>
              </div>
            </div>
          </div>
          <dl className="space-y-3 text-xs">
            {[
              ["Server state", data.network.server_running ? `Running at ${data.network.address}:${data.network.port}` : "Stopped"],
              ["Listen address", `${data.network.bind_host}:${data.network.port} (admin API requires local token)`],
              ["Allow-list mode", data.network.allowed_networks.mode],
              ["HTTPS", data.network.https_enabled ? "Enabled" : "HTTP on LAN"],
            ].map(([label, value]) => (
              <div key={label} className="flex items-start justify-between gap-4 border-b border-white/[0.045] pb-3 last:border-0 last:pb-0">
                <dt className="shrink-0 text-muted">{label}</dt>
                <dd className="text-right font-medium text-ink/80">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-3.5 flex flex-wrap gap-1.5">
            {data.network.allowed_networks.networks.map((item) => (
              <span key={item} className="rounded-lg border border-accent/20 bg-accent/[0.07] px-2 py-1 font-mono text-[10.5px] text-accent">{item}</span>
            ))}
          </div>
          <p className="mt-3 text-[11.5px] leading-relaxed text-muted">{data.network.https_note}</p>
          <Link to="/network" className="mt-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:text-accent">Manage allowed networks <ArrowUpRight className="h-3.5 w-3.5" /></Link>
        </Card>

        {/* Session security */}
        <Card className="p-5">
          <div className="mb-4 flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent-2/25 bg-accent-2/[0.1] text-accent-2"><KeyRound className="h-4 w-4" /></div>
            <div>
              <h2 className="font-display text-[15px] font-semibold tracking-[-0.01em]">Session security</h2>
              <p className="mt-0.5 text-xs text-muted">Signed credentials and enforced expiry.</p>
            </div>
          </div>
          <dl className="space-y-3 text-xs">
            {[
              ["QR credential lifetime", `Up to ${policy.qr_token_minutes} min`],
              ["Viewing session maximum", `${policy.session_duration_minutes} min or QR expiry`],
              ["Idle timeout", `${policy.idle_timeout_seconds} s${policy.auto_expire_idle ? " · automatic" : " · automatic idle expiry off"}`],
              ["Sessions per device", `${policy.max_sessions_per_device} · device cookie + IP bound`],
              ["Token reuse outside session", "Blocked · IP mismatch ends session"],
              ["Session record retention", `${policy.session_retention_days} days`],
            ].map(([label, value]) => (
              <div key={label} className="flex items-start justify-between gap-4 border-b border-white/[0.045] pb-3 last:border-0 last:pb-0">
                <dt className="shrink-0 text-muted">{label}</dt>
                <dd className="text-right font-medium text-ink/80">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-[11.5px] leading-relaxed text-muted">QR tokens are HMAC-SHA256 signed and contain no file paths. Session tokens are random 256-bit values; only their hashes are stored.</p>
          <Link to="/settings" className="mt-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:text-accent">Adjust security settings <ArrowUpRight className="h-3.5 w-3.5" /></Link>
        </Card>

        {/* Access protection + rate limits */}
        <Card className="p-5">
          <div className="mb-4 flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-success/20 bg-success/[0.08] text-success"><Gauge className="h-4 w-4" /></div>
            <div>
              <h2 className="font-display text-[15px] font-semibold tracking-[-0.01em]">Access protection</h2>
              <p className="mt-0.5 text-xs text-muted">Rate limits and input validation.</p>
            </div>
          </div>
          <dl className="space-y-3 text-xs">
            {[
              ["Authorization rate limit", `${policy.rate_limit_attempts} failed attempts / ${policy.rate_limit_window_seconds} s per IP`],
              ["Admin API authentication", "Local 288-bit token · rate-limited failures"],
              ["Input validation", "Typed and length-limited API payloads"],
              ["HLS asset access", "Filename allow-list · resolved inside HLS folder"],
              ["Security headers", "CSP, nosniff, no-referrer, frame deny"],
              ["Viewer block switch", policy.viewers_blocked ? "New viewers blocked" : "New viewers allowed"],
            ].map(([label, value]) => (
              <div key={label} className="flex items-start justify-between gap-4 border-b border-white/[0.045] pb-3 last:border-0 last:pb-0">
                <dt className="shrink-0 text-muted">{label}</dt>
                <dd className="text-right font-medium text-ink/80">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-[11.5px] leading-relaxed text-muted">Failed admin and viewer authentication attempts are counted in the last 24 hours. Passwords and tokens are never logged.</p>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[0.9fr_1.1fr]">
        {/* Watermark */}
        <Card className="p-5">
          <div className="mb-4 flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/20 bg-accent/[0.08] text-accent"><Fingerprint className="h-4 w-4" /></div>
            <div>
              <h2 className="font-display text-[15px] font-semibold tracking-[-0.01em]">Visible watermark</h2>
              <p className="mt-0.5 text-xs text-muted">A session-specific deterrent on the mobile player.</p>
            </div>
          </div>
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-4 py-3.5">
            <Toggle
              checked={policy.watermark_enabled}
              disabled={watermarkBusy}
              onChange={(value) => void toggleDefaultWatermark(value)}
              label="Watermark new QR sessions by default"
              description={`The viewer page shows a moving label such as “${policy.watermark_label} · A1B2C3”. It identifies the session, not the person. Existing QR codes keep their own setting.`}
            />
          </div>
          <p className="mt-3 text-[11.5px] leading-relaxed text-muted">{data.watermark_note}</p>
          <Link to="/qr" className="mt-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:text-accent">Configure watermark label <ArrowUpRight className="h-3.5 w-3.5" /></Link>
        </Card>

        {/* Privacy */}
        <Card className="p-5">
          <div className="mb-4 flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-success/20 bg-success/[0.08] text-success"><ShieldCheck className="h-4 w-4" /></div>
            <div>
              <h2 className="font-display text-[15px] font-semibold tracking-[-0.01em]">Privacy & retention</h2>
              <p className="mt-0.5 text-xs text-muted">Collect only what operations need.</p>
            </div>
          </div>
          <ul className="space-y-2.5 text-xs leading-relaxed text-ink/80">
            <li className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-success" />No names, emails, phone numbers or accounts are collected from viewers.</li>
            <li className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-success" />Sessions store an IP address, a hashed random device cookie, a browser user-agent summary, playback state and byte counts for access control and troubleshooting.</li>
            <li className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-success" />{policy.session_retention}</li>
            <li className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-success" />System logs are kept for {policy.log_retention_days} days. Log retention and session retention are configured in Settings.</li>
          </ul>
        </Card>
      </div>

      {/* Suspicious activity + events */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card className="p-5">
          <div className="mb-4 flex items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Suspicious patterns</h2>
              <p className="mt-0.5 text-xs text-muted">Derived from real authentication and session events in the last 24 hours.</p>
            </div>
            <Badge tone={data.suspicious.length > 0 ? "danger" : "success"} dot>{data.suspicious.length} flagged</Badge>
          </div>
          {data.suspicious.length === 0 ? (
            <EmptyState icon={ShieldCheck} title="No suspicious patterns detected" message="There are no repeated authorization failures, token reuse events, or unusual session concentrations in the last 24 hours." compact />
          ) : (
            <div className="space-y-2.5">
              {data.suspicious.map((item, index) => (
                <div key={`${item.type}-${item.ip ?? index}`} className="flex items-start gap-3 rounded-xl border border-danger/20 bg-danger/[0.055] px-4 py-3">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium text-ink">{item.message}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted">
                      {item.ip ? <span className="font-mono text-ink/80">{item.ip}</span> : null}
                      <span>{item.type.replace(/_/g, " ")}</span>
                      {item.reasons.length ? <span>· {item.reasons.join(", ").replace(/_/g, " ")}</span> : null}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>

        <Card className="flex flex-col p-5">
          <div className="mb-3.5 flex items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Recent security events</h2>
              <p className="mt-0.5 text-xs text-muted">Latest authentication, security, session and QR events.</p>
            </div>
            <Link to="/logs" className="inline-flex items-center gap-1 text-[11.5px] font-medium text-accent hover:text-accent">All logs <ArrowUpRight className="h-3 w-3" /></Link>
          </div>
          <div className="max-h-[310px] space-y-1 overflow-y-auto">
            {data.recent_events.length === 0 ? (
              <EmptyState icon={Activity} title="No security events yet" message="Events appear as viewers try to connect and operators manage access." compact />
            ) : (
              data.recent_events.map((event) => (
                <div key={event.id} className="flex items-start gap-3 rounded-xl px-2.5 py-2.5 hover:bg-white/[0.025]">
                  <span className={cn("mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full", event.level === "ERROR" ? "bg-danger" : event.level === "WARNING" ? "bg-warning" : "bg-accent")} />
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 text-[12.5px] leading-snug text-ink/80">{event.message}</p>
                    <p className="mt-1 text-[10.5px] text-muted/75">{event.category} · {event.level} · {timeAgo(event.timestamp)}</p>
                  </div>
                </div>
              ))
            )}
          </div>
        </Card>
      </div>

      {/* Active sessions quick control */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-4 pt-5">
          <div>
            <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Active sessions</h2>
            <p className="mt-0.5 text-xs text-muted">Terminate individual viewers or revoke all access credentials in one step.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Button variant="danger" size="sm" icon={Trash2} disabled={activeCount === 0 || bulkBusy} onClick={() => setConfirmTerminateAll(true)}>
              Terminate all sessions
            </Button>
            <Button variant="danger" size="sm" icon={Ban} disabled={bulkBusy} onClick={() => setConfirmRevokeAll(true)}>
              Revoke all QR access
            </Button>
          </div>
        </div>
        {data.active_sessions.length === 0 ? (
          <EmptyState icon={Users} title="No active viewing sessions" message="When viewers join through an active QR code, their sessions are listed here for quick termination." compact />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] text-left text-[12.5px]">
              <thead>
                <tr className="border-y border-white/[0.055] bg-white/[0.018] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                  <th className="px-5 py-3 font-medium">Session</th>
                  <th className="px-4 py-3 font-medium">Viewer</th>
                  <th className="px-4 py-3 font-medium">Movie / hall</th>
                  <th className="px-4 py-3 font-medium">Network</th>
                  <th className="px-4 py-3 font-medium">Last activity</th>
                  <th className="px-5 py-3 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {data.active_sessions.map((session) => (
                  <tr key={session.id} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.022]">
                    <td className="px-5 py-3.5"><span className="font-mono text-[11.5px] text-accent">{session.id}</span><div className="mt-0.5 text-[11px] text-muted">{session.device}</div></td>
                    <td className="px-4 py-3.5"><div className="font-mono text-[11.5px] text-ink/80">{session.client_ip}</div><div className="mt-0.5 text-[11px] text-muted">{session.playback_state} · {session.playback_quality || "Auto"}</div></td>
                    <td className="max-w-[240px] px-4 py-3.5"><div className="truncate font-medium text-ink/80">{session.movie_title}</div><div className="mt-0.5 truncate text-[11px] text-muted">{session.hall_name}</div></td>
                    <td className="px-4 py-3.5"><Badge tone={session.network_ok ? "success" : "danger"}>{session.network_ok ? "Approved" : "Not approved"}</Badge></td>
                    <td className="px-4 py-3.5 text-ink/80"><span className="inline-flex items-center gap-1.5"><Clock3 className="h-3.5 w-3.5 text-muted/70" />{timeAgo(session.last_seen_at)}</span></td>
                    <td className="px-5 py-3.5 text-right">
                      <Button variant="danger" size="sm" loading={busyId === session.id} onClick={() => void terminateOne(session)}>Terminate</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <InlineNote tone="warning" icon={Info}>
        <span className="font-medium text-ink">Honest limits.</span> {data.limitations.join(" ")}
      </InlineNote>

      <ConfirmDialog
        open={confirmTerminateAll}
        onClose={() => (!bulkBusy ? setConfirmTerminateAll(false) : undefined)}
        onConfirm={() => void terminateAll()}
        title="Terminate all active sessions?"
        message={<>This ends all <span className="font-medium text-ink">{activeCount}</span> active viewing sessions across every hall. Valid QR links keep working for new viewers.</>}
        confirmLabel="Terminate all sessions"
        tone="danger"
        icon={Trash2}
        loading={bulkBusy}
      />

      <ConfirmDialog
        open={confirmRevokeAll}
        onClose={() => (!bulkBusy ? setConfirmRevokeAll(false) : undefined)}
        onConfirm={() => void revokeAll()}
        title="Revoke all QR access?"
        message={<>Every active QR link in every hall will be permanently revoked and all <span className="font-medium text-ink">{activeCount}</span> active session{activeCount === 1 ? "" : "s"} will end. Printed QR codes stop working immediately. Generate new QR codes to allow viewers again.</>}
        confirmLabel="Revoke all QR access"
        tone="danger"
        icon={Ban}
        loading={bulkBusy}
      />
    </div>
  );
}
