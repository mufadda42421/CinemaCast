import { useState } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  CircleSlash,
  Play,
  RadioTower,
  Server,
  ShieldCheck,
  Square,
  Users,
  Wifi,
  WifiOff,
  XCircle,
} from "lucide-react";
import { api } from "../lib/api";
import { bytes, cn, durationWords, errorMessage, mbps, timeAgo } from "../lib/format";
import type { NetworkStatus, SessionRow } from "../lib/types";
import { usePolling } from "../hooks/useApi";
import { useApp } from "../context/AppContext";
import { Badge, Button, Card, EmptyState, ErrorBanner, InlineNote, PageHeader, Spinner, useToast } from "../components/ui";

interface HealthCheck {
  id: string;
  label: string;
  status: "ok" | "warning" | "error" | "stopped" | string;
  detail: string;
}

interface ServerState {
  running: boolean;
  started_at: string | null;
  uptime_seconds: number;
  port: number;
  address: string;
  base_url: string;
  lan_available: boolean;
  interface: NetworkStatus["preferred"];
  stop_reason: string | null;
  active_viewers: number;
  global_viewer_limit: number;
  live_mode?: boolean;
}

interface HealthResponse {
  overall: string;
  server: ServerState;
  sessions: SessionRow[];
  checks: HealthCheck[];
  network: NetworkStatus;
  generated_at: string;
}

const CHECK_STYLES: Record<string, { icon: typeof CheckCircle2; text: string; bg: string; border: string }> = {
  ok: { icon: CheckCircle2, text: "text-success", bg: "bg-success/[0.08]", border: "border-success/20" },
  warning: { icon: AlertTriangle, text: "text-warning", bg: "bg-warning/[0.08]", border: "border-warning/20" },
  error: { icon: XCircle, text: "text-danger", bg: "bg-danger/[0.08]", border: "border-danger/20" },
  stopped: { icon: CircleSlash, text: "text-muted", bg: "bg-white/[0.03]", border: "border-white/[0.07]" },
};

const OVERALL_META: Record<string, { label: string; tone: "success" | "warning" | "danger" | "neutral" }> = {
  healthy: { label: "Healthy", tone: "success" },
  degraded: { label: "Needs attention", tone: "warning" },
  error: { label: "Health check failed", tone: "danger" },
  stopped: { label: "Stopped", tone: "neutral" },
};

const STEPS = [
  { title: "Phone joins cinema Wi-Fi", detail: "The viewer connects to the approved cinema network. CinemaCast rejects requests from other networks." },
  { title: "Viewer scans signed QR", detail: "The phone opens the mobile page. The backend verifies the token signature, expiry, enabled state and network." },
  { title: "Access session is created", detail: "CinemaCast checks the viewer limit and per-device limit, then issues a random session token. The device also gets a private device cookie." },
  { title: "HLS playlist and segments", detail: "Every playlist and segment request is revalidated for session status, client IP, expiry, QR state and network. Bytes are counted for bandwidth analytics." },
  { title: "Live playback clock", detail: "When live mode is on in Settings, the server sets the playback position, serves a sliding live playlist and refuses segments outside the live window. Viewers cannot pause, seek or rewind." },
];

export default function Streaming() {
  const { serverTick, bumpServerTick } = useApp();
  const { push } = useToast();
  const [busy, setBusy] = useState(false);
  const health = usePolling(() => api<HealthResponse>("/api/server/health"), [serverTick], { intervalMs: 3000 });
  const data = health.data;

  const toggle = async () => {
    if (!data || busy) return;
    const running = data.server.running;
    setBusy(true);
    try {
      await api(running ? "/api/server/stop" : "/api/server/start", { method: "POST" });
      bumpServerTick();
      health.refresh();
      push({
        title: running ? "Streaming server stopped" : "Streaming server started",
        message: running ? "All viewing sessions were ended gracefully. Start the server when you want viewers to connect again." : "Viewers on the approved cinema network can now use active QR codes.",
        tone: running ? "warning" : "success",
      });
    } catch (error) {
      push({ title: "Server control failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };

  if (!data && health.loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Checking streaming server health…
      </div>
    );
  }

  if (!data) {
    return (
      <>
        <PageHeader title="Streaming Server" description="Control and monitor the local HLS delivery service." />
        <ErrorBanner message={health.error ? errorMessage(health.error) : "No server health data is available."} onRetry={health.refresh} />
      </>
    );
  }

  const { server, network, checks, sessions } = data;
  const running = server.running;
  const overall = OVERALL_META[data.overall] ?? { label: data.overall, tone: "neutral" as const };

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow="Local delivery service"
        title="Streaming Server"
        description="CinemaCast serves HLS playlists and segments only through the configured cinema network. Viewer sessions are authorized per QR code, revalidated continuously and closed cleanly."
        actions={
          <>
            {server.live_mode ? (
              <Badge tone="accent" dot>
                Live playback on
              </Badge>
            ) : null}
            <Badge tone={overall.tone as any} dot pulse={running && data.overall === "healthy"}>
              {overall.label}
            </Badge>
            <Button variant={running ? "danger" : "primary"} icon={running ? Square : Play} loading={busy} onClick={() => void toggle()}>
              {running ? "Stop Server" : "Start Server"}
            </Button>
          </>
        }
      />

      {health.error ? <ErrorBanner message={`Health refresh failed: ${errorMessage(health.error)}`} onRetry={health.refresh} /> : null}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[1.18fr_0.82fr]">
        <Card className="relative overflow-hidden p-5 sm:p-6">
          <div className={cn("pointer-events-none absolute -right-20 -top-24 h-72 w-72 rounded-full blur-3xl", running ? "bg-success/[0.12]" : "bg-accent/[0.06]")} />
          <div className="relative">
            <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
              <div className="max-w-xl">
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">
                  <RadioTower className="h-3.5 w-3.5 text-accent" /> HLS origin
                </div>
                <h2 className="mt-2.5 font-display text-[28px] font-semibold leading-tight tracking-[-0.025em]">{running ? "Server is live" : "Server is stopped"}</h2>
                <p className="mt-3 text-[13px] leading-relaxed text-muted">
                  {running
                    ? `The origin is listening on ${server.base_url}. Mobile players fetch the master playlist, variant playlist and transport-stream segments from this address.`
                    : "Admin tools still work, but viewer links return “Streaming server unavailable”. Active sessions are closed whenever the server stops."}
                </p>
              </div>
              <div className={cn("flex h-[82px] w-[82px] shrink-0 items-center justify-center rounded-2xl border", running ? "border-success/25 bg-success/[0.07]" : "border-white/[0.08] bg-white/[0.025]")}>
                {running ? <Activity className="h-9 w-9 text-success" strokeWidth={1.5} /> : <Server className="h-9 w-9 text-muted" strokeWidth={1.5} />}
              </div>
            </div>

            <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[
                { label: "Viewer address", value: server.base_url.replace(/^https?:\/\//, ""), mono: true },
                { label: "Uptime", value: running ? durationWords(server.uptime_seconds) : "Stopped", mono: false },
                { label: "Active viewers", value: `${server.active_viewers} / ${server.global_viewer_limit}`, mono: false },
                { label: "Started", value: server.started_at ? timeAgo(server.started_at) : "Not in this run", mono: false },
              ].map((item) => (
                <div key={item.label} className="rounded-xl border border-white/[0.055] bg-card-2/60 px-3.5 py-3">
                  <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/75">{item.label}</div>
                  <div className={cn("mt-1.5 truncate text-[13px] font-medium text-ink/80", item.mono && "font-mono text-[11.5px]")} title={item.value}>
                    {item.value}
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-5 flex flex-wrap items-center gap-2.5">
              <Button variant={running ? "danger" : "primary"} icon={running ? Square : Play} loading={busy} onClick={() => void toggle()}>
                {running ? "Stop streaming server" : "Start streaming server"}
              </Button>
              <Link to="/qr" className="inline-flex h-10 items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.04] px-4 text-[13px] font-medium text-ink transition-colors hover:border-white/[0.15] hover:bg-white/[0.075]">
                QR Generator <ArrowUpRight className="h-3.5 w-3.5 text-muted" />
              </Link>
              <Link to="/network" className="inline-flex h-10 items-center gap-2 rounded-xl px-3.5 text-[13px] font-medium text-muted transition-colors hover:bg-white/[0.04] hover:text-ink">
                Network settings
              </Link>
            </div>
          </div>
        </Card>

        <Card className="p-5 sm:p-6">
          <div className="mb-4 flex items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Delivery path</h2>
              <p className="mt-0.5 text-xs leading-relaxed text-muted">Every viewer request passes these gates.</p>
            </div>
            <ShieldCheck className="h-5 w-5 text-success/80" />
          </div>
          <ol className="space-y-4">
            {STEPS.map((step, index) => (
              <li key={step.title} className="flex gap-3.5">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/20 bg-accent/[0.08] font-mono text-[11px] font-semibold text-accent">{index + 1}</span>
                <div className="min-w-0">
                  <div className="text-[13px] font-medium leading-snug text-ink">{step.title}</div>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted">{step.detail}</p>
                </div>
              </li>
            ))}
          </ol>
        </Card>
      </div>

      {/* Health checks */}
      <div>
        <div className="mb-3.5 flex items-center justify-between">
          <h2 className="font-display text-[17px] font-semibold tracking-[-0.01em]">Server health checks</h2>
          <span className="text-[11.5px] text-muted">Updated {timeAgo(data.generated_at)}</span>
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {checks.map((check) => {
            const style = CHECK_STYLES[check.status] ?? CHECK_STYLES.stopped;
            const Icon = style.icon;
            return (
              <div key={check.id} className={cn("flex items-start gap-3 rounded-2xl border px-4 py-3.5", style.bg, style.border)}>
                <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", style.text)} />
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-ink">{check.label}</div>
                  <div className="mt-1 break-words text-[11.5px] leading-relaxed text-ink/80" title={check.detail}>
                    {check.detail}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Active sessions */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-4 pt-5">
          <div>
            <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Active streaming sessions</h2>
            <p className="mt-0.5 text-xs text-muted">All halls combined. Use Viewer Management to terminate sessions or revoke access.</p>
          </div>
          <Link to="/viewers" className="inline-flex items-center gap-1.5 text-xs font-medium text-accent transition-colors hover:text-accent">
            Viewer Management <ArrowUpRight className="h-3.5 w-3.5" />
          </Link>
        </div>
        {sessions.length === 0 ? (
          <EmptyState
            icon={Users}
            title={running ? "No viewers connected" : "No active sessions"}
            message={running ? "Generate a QR code and let viewers scan it on the cinema network. Sessions will appear here in real time." : "Start the server, then share an active QR code with your audience."}
            compact
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-[12.5px]">
              <thead>
                <tr className="border-y border-white/[0.055] bg-white/[0.018] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                  <th className="px-5 py-3 font-medium">Session</th>
                  <th className="px-4 py-3 font-medium">Movie</th>
                  <th className="px-4 py-3 font-medium">Viewer</th>
                  <th className="px-4 py-3 font-medium">Playback</th>
                  <th className="px-4 py-3 font-medium">Quality</th>
                  <th className="px-4 py-3 font-medium">Data served</th>
                  <th className="px-4 py-3 font-medium">Duration</th>
                  <th className="px-5 py-3 text-right font-medium">Now</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((session) => (
                  <tr key={session.id} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.022]">
                    <td className="px-5 py-3.5">
                      <span className="font-mono text-[11.5px] text-accent">{session.id}</span>
                      <div className="mt-0.5 text-[11px] text-muted">{session.network_status}</div>
                    </td>
                    <td className="max-w-[220px] px-4 py-3.5">
                      <div className="truncate font-medium text-ink/80" title={session.movie_title}>{session.movie_title}</div>
                      <div className="mt-0.5 truncate text-[11px] text-muted">{session.cinema_name} · {session.hall_name}</div>
                    </td>
                    <td className="px-4 py-3.5">
                      <div className="font-mono text-[11.5px] text-ink/80">{session.client_ip}</div>
                      <div className="mt-0.5 text-[11px] text-muted">{session.device}</div>
                    </td>
                    <td className="px-4 py-3.5">
                      <Badge tone={session.playback_state === "paused" ? "warning" : "accent"} dot>
                        {session.playback_state}
                      </Badge>
                    </td>
                    <td className="px-4 py-3.5 font-mono text-[11.5px] text-ink/80">{session.playback_quality || "Auto"}</td>
                    <td className="px-4 py-3.5 text-ink/80">{bytes(session.bytes_sent)}</td>
                    <td className="px-4 py-3.5 font-mono text-[11.5px] text-ink/80">{durationWords(session.duration_seconds)}</td>
                    <td className="px-5 py-3.5 text-right font-mono text-[11.5px] text-accent">{session.last_bandwidth_kbps.toFixed(0)} kbps</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <InlineNote tone="accent" icon={Wifi}>
          <span className="font-medium text-ink">Network scope.</span> Allowed viewer networks:{" "}
          <span className="font-mono text-[11.5px] text-accent">{network.allowed_networks.join(", ") || "none"}</span> ({network.allowed_networks_mode}).{" "}
          {network.preferred ? `Viewer traffic currently uses ${network.preferred.name} (${network.preferred.address}).` : "No active LAN adapter is selected."} The server listens on all local interfaces, but rejects viewer requests from networks outside this list.
        </InlineNote>
        <InlineNote tone="warning" icon={AlertTriangle}>
          <span className="font-medium text-ink">No public exposure by default.</span> CinemaCast does not configure router port forwarding or change firewall rules. Do not expose port {server.port} to the internet. HTTPS is off because phones reject self-signed certificates; use HTTP only on a trusted cinema LAN.
        </InlineNote>
      </div>
    </div>
  );
}
