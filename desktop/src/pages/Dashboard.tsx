import { useState } from "react";
import { Link } from "react-router-dom";
import {
  Activity,
  ArrowDownUp,
  ArrowUpRight,
  Clock3,
  Cpu,
  Film,
  HardDrive,
  MemoryStick,
  Play,
  PlayCircle,
  QrCode,
  RadioTower,
  RefreshCw,
  Server,
  ShieldCheck,
  Square,
  Users,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api } from "../lib/api";
import { bytes, cn, dateShort, durationWords, errorMessage, mbps, timeAgo, timeOnly, titleCase } from "../lib/format";
import type { DashboardData } from "../lib/types";
import { usePolling } from "../hooks/useApi";
import { useApp } from "../context/AppContext";
import { AuthImage, Badge, Button, Card, EmptyState, ErrorBanner, PageHeader, ProgressBar, Spinner, StatCard, useToast } from "../components/ui";
import { CHART_COLORS, ChartCard, ChartTooltip, chartMargin } from "../components/Charts";

const ACTIVITY_ICONS: Record<string, typeof Activity> = {
  server: RadioTower,
  movies: Film,
  sessions: Users,
  qr: QrCode,
  auth: ShieldCheck,
  security: ShieldCheck,
  network: Wifi,
  transcode: RefreshCw,
  viewers: Users,
  backup: HardDrive,
  settings: Server,
};

export default function Dashboard() {
  const { hallId, hall, bumpServerTick, hallsLoading } = useApp();
  const { push } = useToast();
  const [serverBusy, setServerBusy] = useState(false);

  const dashboard = usePolling(
    () => (hallId ? api<DashboardData>("/api/dashboard", { query: { hall_id: hallId } }) : Promise.reject(new Error("No hall selected."))),
    [hallId],
    { intervalMs: 2500, enabled: hallId !== null },
  );

  const data = dashboard.data;

  const toggleServer = async () => {
    if (!data || serverBusy) return;
    const running = data.server.running;
    setServerBusy(true);
    try {
      const next = await api<DashboardData["server"]>(running ? "/api/server/stop" : "/api/server/start", { method: "POST" });
      bumpServerTick();
      dashboard.refresh();
      push({
        title: running ? "Streaming server stopped" : "Streaming server started",
        message: running ? "Active viewing sessions were ended. QR links cannot be opened until the server is running again." : `The server is available at ${next.base_url}. Generate a QR code when your movie is ready.`,
        tone: running ? "warning" : "success",
      });
    } catch (error) {
      push({ title: "Server control failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setServerBusy(false);
    }
  };

  if (!data && (dashboard.loading || hallsLoading)) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center text-muted">
        <Spinner className="mb-3 h-5 w-5 text-accent" />
        Loading live dashboard…
      </div>
    );
  }

  if (!data) {
    return (
      <>
        <PageHeader title="Dashboard" description="Live operational overview for your cinema." />
        <ErrorBanner message={dashboard.error ? errorMessage(dashboard.error) : "No dashboard data is available."} onRetry={dashboard.refresh} />
      </>
    );
  }

  const server = data.server;
  const running = server.running;
  const movie = data.current_movie;
  const viewerPct = data.viewers.max_allowed > 0 ? (data.viewers.connected / data.viewers.max_allowed) * 100 : 0;
  const networkHealthy = data.network.health === "healthy";
  const networkLabel = networkHealthy ? "Online" : data.network.health === "degraded" ? "LAN only" : "Offline";
  const networkTone = networkHealthy ? "success" : data.network.health === "degraded" ? "warning" : "neutral";
  const preferred = data.network.preferred;
  const storage = data.storage;
  const disk = storage.disk || {};

  const viewersSeries = data.charts.viewers_over_time.map((item) => ({ label: timeOnly(item.time, false), viewers: item.viewers, ts: item.ts }));
  const bandwidthSeries = data.charts.bandwidth_over_time.map((item) => ({ label: timeOnly(item.time, false), mbps: item.mbps, ts: item.ts }));
  const durationSeries = data.charts.session_durations.map((item, index) => ({
    label: `#${index + 1}`,
    minutes: Math.round((item.duration_seconds / 60) * 10) / 10,
    movie: item.movie_title,
    quality: item.playback_quality,
    raw: item,
  }));
  const dailySeries = data.charts.daily_usage.map((item) => ({
    label: dateShort(new Date(`${item.day}T12:00:00`)),
    sessions: item.sessions,
    viewing_minutes: item.viewing_minutes,
    bandwidth_gb: Math.round((item.bandwidth_bytes / 1024 ** 3) * 100) / 100,
  }));

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow={data.hall ? `${data.hall.cinema_name} · ${data.hall.name}` : undefined}
        title="Dashboard"
        description="Live server health, audience activity and resource use. Every value comes from the local backend."
        actions={
          <>
            <Badge tone={running ? "success" : "neutral"} dot pulse={running}>
              {running ? "Streaming live" : "Server stopped"}
            </Badge>
            <Button variant={running ? "danger" : "primary"} icon={running ? Square : Play} loading={serverBusy} onClick={() => void toggleServer()}>
              {running ? "Stop Server" : "Start Server"}
            </Button>
          </>
        }
      />

      {dashboard.error ? <ErrorBanner message={`Live refresh failed: ${errorMessage(dashboard.error)}`} onRetry={dashboard.refresh} className="mb-4" /> : null}

      {/* Primary statistics */}
      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard
          label="Connected viewers"
          value={
            <>
              {data.viewers.connected}
              <span className="ml-1.5 font-sans text-base font-medium text-muted">/ {data.viewers.max_allowed}</span>
            </>
          }
          sub={`${data.viewers.hall_connected} in ${data.hall?.name ?? "this hall"} · ${data.viewers.global_max} global limit`}
          icon={Users}
          tone="accent"
        />
        <StatCard
          label="Bandwidth now"
          value={mbps(data.bandwidth.current_mbps)}
          sub={`Stream traffic · LAN sent ${mbps(data.bandwidth.network_sent_mbps)} · received ${mbps(data.bandwidth.network_received_mbps)}`}
          icon={ArrowDownUp}
          tone="violet"
        />
        <StatCard
          label="Active sessions"
          value={data.active_sessions.length}
          sub={running ? `Server uptime ${durationWords(data.uptime_seconds)}` : "Server is stopped · no sessions"}
          icon={PlayCircle}
          tone="success"
        />
        <StatCard
          label="Network status"
          value={<span className={cn(networkHealthy ? "text-success" : data.network.health === "degraded" ? "text-warning" : "text-ink")}>{networkLabel}</span>}
          sub={preferred ? `${preferred.name} · ${preferred.address} · port ${server.port}` : "No network adapter detected"}
          icon={networkHealthy ? Wifi : WifiOff}
          tone={networkTone}
        />
      </div>

      {/* Server + current movie + resources */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-4">
        <Card className="relative overflow-hidden p-5 xl:col-span-2">
          <div className={cn("pointer-events-none absolute -right-16 -top-20 h-64 w-64 rounded-full blur-3xl", running ? "bg-success/[0.13]" : "bg-accent/[0.07]")} />
          <div className="relative flex h-full flex-col">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">Streaming server</p>
                <h2 className="mt-2.5 font-display text-[28px] font-semibold leading-none tracking-[-0.025em]">
                  {running ? "Ready for viewers" : "Waiting to start"}
                </h2>
                <p className="mt-3 max-w-lg text-[13px] leading-relaxed text-muted">
                  {running
                    ? `Phones on the approved cinema network can open a valid QR link and stream ${data.hall?.name ?? "the active hall"} through ${server.base_url}.`
                    : "The backend is online, but viewer access is paused. Start the server before handing out QR codes."}
                </p>
              </div>
              <div className={cn("relative hidden h-[74px] w-[74px] shrink-0 items-center justify-center rounded-full border sm:flex", running ? "border-success/25 bg-success/[0.07]" : "border-white/[0.08] bg-white/[0.025]")}>
                {running ? <span className="absolute inset-0 animate-ping rounded-full border border-success/20" /> : null}
                <Server className={cn("h-8 w-8", running ? "text-success" : "text-muted")} strokeWidth={1.6} />
              </div>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-x-5 gap-y-3 rounded-xl border border-white/[0.055] bg-card-2/55 px-4 py-3.5 sm:grid-cols-4">
              {[
                ["Address", server.base_url.replace(/^https?:\/\//, "")],
                ["Uptime", running ? durationWords(data.uptime_seconds) : "—"],
                ["Port", String(server.port)],
                ["Allowed LAN", data.network.allowed_networks.length ? `${data.network.allowed_networks.length} range${data.network.allowed_networks.length === 1 ? "" : "s"}` : "None"],
              ].map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/75">{label}</div>
                  <div className="mt-1 truncate font-mono text-[11.5px] text-ink/80" title={value}>
                    {value}
                  </div>
                </div>
              ))}
            </div>

            <div className="mt-auto flex flex-wrap items-center gap-2.5 pt-5">
              <Button variant={running ? "danger" : "primary"} icon={running ? Square : Play} loading={serverBusy} onClick={() => void toggleServer()}>
                {running ? "Stop Server" : "Start Server"}
              </Button>
              <Link
                to="/qr"
                className="inline-flex h-10 items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.04] px-4 text-[13px] font-medium text-ink transition-colors hover:border-white/[0.15] hover:bg-white/[0.075]"
              >
                <QrCode className="h-4 w-4 text-accent" /> Open QR Generator <ArrowUpRight className="h-3.5 w-3.5 text-muted" />
              </Link>
              {!server.lan_available ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-warning">
                  <WifiOff className="h-3.5 w-3.5" /> No LAN interface for viewers
                </span>
              ) : null}
            </div>
          </div>
        </Card>

        <Card className="flex flex-col overflow-hidden">
          <div className="flex items-center justify-between px-5 pt-5">
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">Now streaming</p>
              <h2 className="mt-1.5 font-display text-[17px] font-semibold tracking-[-0.01em]">{data.hall?.name ?? "Selected hall"}</h2>
            </div>
            {movie?.hls_quality ? <Badge tone="accent">{movie.hls_quality}</Badge> : null}
          </div>

          {movie ? (
            <div className="flex flex-1 flex-col px-5 pb-5 pt-4">
              <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-white/[0.07] bg-black">
                <AuthImage src={movie.thumbnail_url} alt={movie.title} className="h-full w-full" fallback={<Film className="h-8 w-8 opacity-40" />} />
                <div className="absolute inset-0 bg-gradient-to-t from-black/65 via-transparent to-transparent" />
                <div className="absolute bottom-2.5 left-2.5 flex items-center gap-1.5 rounded-full border border-white/[0.12] bg-black/55 px-2.5 py-1 text-[10.5px] font-medium text-[#ffffff] backdrop-blur">
                  <Film className="h-3 w-3" /> {movie.resolution || "Video"} · {durationWords(movie.duration_sec)}
                </div>
              </div>
              <h3 className="mt-3.5 truncate font-display text-[18px] font-semibold tracking-[-0.01em]" title={movie.title}>
                {movie.title}
              </h3>
              <p className="mt-0.5 truncate text-xs text-muted" title={movie.filename}>
                {movie.filename}
              </p>
              <div className="mt-4">
                <div className="mb-2 flex items-center justify-between text-[11.5px]">
                  <span className="text-muted">Hall viewers</span>
                  <span className="font-medium text-ink/80">
                    {data.viewers.hall_connected} / {data.viewers.max_allowed}
                  </span>
                </div>
                <ProgressBar value={viewerPct} tone={viewerPct >= 90 ? "warning" : "accent"} />
              </div>
            </div>
          ) : (
            <EmptyState
              icon={Film}
              title="No movie authorized yet"
              message="Add a movie, prepare its HLS stream, then authorize it for this hall."
              action={
                <Link to="/movies" className="inline-flex h-9 items-center gap-2 rounded-xl border border-accent/25 bg-accent/[0.1] px-3.5 text-xs font-semibold text-accent transition-colors hover:bg-accent/[0.16]">
                  Open Movie Manager <ArrowUpRight className="h-3.5 w-3.5" />
                </Link>
              }
              compact
              className="flex-1"
            />
          )}
        </Card>

        <Card className="flex flex-col p-5">
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">System resources</p>
          <h2 className="mt-1.5 font-display text-[17px] font-semibold tracking-[-0.01em]">Cinema computer</h2>
          <div className="mt-5 flex flex-1 flex-col justify-between gap-5">
            <div>
              <div className="mb-2 flex items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-2 text-ink/80"><Cpu className="h-3.5 w-3.5 text-accent" /> CPU usage</span>
                <span className="font-mono text-[11.5px] text-ink">{Math.round(data.system.cpu_percent)}%</span>
              </div>
              <ProgressBar value={data.system.cpu_percent} tone={data.system.cpu_percent > 85 ? "danger" : data.system.cpu_percent > 65 ? "warning" : "accent"} />
            </div>
            <div>
              <div className="mb-2 flex items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-2 text-ink/80"><MemoryStick className="h-3.5 w-3.5 text-accent-2" /> RAM usage</span>
                <span className="font-mono text-[11.5px] text-ink">{Math.round(data.system.ram_percent)}%</span>
              </div>
              <ProgressBar value={data.system.ram_percent} tone={data.system.ram_percent > 90 ? "danger" : "violet"} />
              <div className="mt-1.5 text-[10.5px] text-muted/75">Total {bytes(data.system.ram_total_bytes)} installed</div>
            </div>
            <div>
              <div className="mb-2 flex items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-2 text-ink/80"><HardDrive className="h-3.5 w-3.5 text-success" /> Available storage</span>
                <span className="font-mono text-[11.5px] text-ink">{bytes(disk.free_bytes)}</span>
              </div>
              <ProgressBar value={Number(disk.percent_used || 0)} tone={Number(disk.percent_used || 0) > 90 ? "danger" : "success"} />
              <div className="mt-1.5 text-[10.5px] leading-relaxed text-muted/75">
                {bytes(disk.free_bytes)} free of {bytes(disk.total_bytes)} · HLS cache {bytes(storage.hls_bytes)} · database {bytes(storage.database_bytes)}
              </div>
            </div>
          </div>
        </Card>
      </div>

      {/* Charts row 1 */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <ChartCard
          title="Viewer count over time"
          subtitle="Connected viewers sampled every 2 seconds (last 60 minutes)"
          icon={Users}
          className="xl:col-span-2"
          actions={<Badge tone="accent" dot pulse={running}>Live</Badge>}
          empty={viewersSeries.length === 0}
          emptyMessage="Viewer history appears as soon as the backend starts sampling."
        >
          <div className="h-[230px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={viewersSeries} margin={{ top: 6, right: 10, left: -18, bottom: 0 }}>
                <defs>
                  <linearGradient id="viewersFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={CHART_COLORS.accent} stopOpacity={0.34} />
                    <stop offset="100%" stopColor={CHART_COLORS.accent} stopOpacity={0.01} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke={CHART_COLORS.grid} vertical={false} />
                <XAxis dataKey="label" tickLine={false} axisLine={false} minTickGap={42} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                <YAxis allowDecimals={false} tickLine={false} axisLine={false} width={46} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                <Tooltip content={<ChartTooltip valueFormatter={(value: number) => `${value} viewer${value === 1 ? "" : "s"}`} />} cursor={{ stroke: "rgba(148,163,184,0.22)", strokeDasharray: "4 4" }} />
                <Area type="monotone" dataKey="viewers" name="Viewers" stroke={CHART_COLORS.accent} strokeWidth={2.2} fill="url(#viewersFill)" activeDot={{ r: 4, fill: CHART_COLORS.accent, stroke: "#071019", strokeWidth: 2 }} isAnimationActive={false} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>

        <ChartCard
          title="Bandwidth consumption"
          subtitle="Active stream delivery rate (Mbps)"
          icon={ArrowDownUp}
          empty={bandwidthSeries.length === 0}
          emptyMessage="Bandwidth history appears when the sampler runs."
        >
          <div className="h-[230px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={bandwidthSeries} margin={{ top: 6, right: 10, left: -18, bottom: 0 }}>
                <defs>
                  <linearGradient id="bandwidthFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={CHART_COLORS.violet} stopOpacity={0.36} />
                    <stop offset="100%" stopColor={CHART_COLORS.violet} stopOpacity={0.01} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke={CHART_COLORS.grid} vertical={false} />
                <XAxis dataKey="label" tickLine={false} axisLine={false} minTickGap={42} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                <YAxis tickLine={false} axisLine={false} width={46} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                <Tooltip content={<ChartTooltip valueFormatter={(value: number) => `${Number(value).toFixed(2)} Mbps`} />} cursor={{ stroke: "rgba(139,124,255,0.25)", strokeDasharray: "4 4" }} />
                <Area type="monotone" dataKey="mbps" name="Bandwidth" stroke={CHART_COLORS.violet} strokeWidth={2.2} fill="url(#bandwidthFill)" activeDot={{ r: 4, fill: CHART_COLORS.violet, stroke: "#071019", strokeWidth: 2 }} isAnimationActive={false} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>
      </div>

      {/* Charts row 2 + activity */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <ChartCard
          title="Session duration"
          subtitle="Most recent completed viewing sessions"
          icon={Clock3}
          empty={durationSeries.length === 0}
          emptyMessage="Completed session durations appear here after viewers finish watching."
        >
          <div className="h-[220px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={durationSeries} margin={{ top: 6, right: 8, left: -20, bottom: 0 }}>
                <CartesianGrid stroke={CHART_COLORS.grid} vertical={false} />
                <XAxis dataKey="label" tickLine={false} axisLine={false} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                <YAxis tickLine={false} axisLine={false} width={46} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                <Tooltip
                  cursor={{ fill: "rgba(139,124,255,0.07)" }}
                  content={
                    <ChartTooltip
                      labelFormatter={(label: string) => {
                        const item = durationSeries[Number(String(label).replace("#", "")) - 1];
                        return item ? `${item.movie} · ${item.quality || "auto"}` : label;
                      }}
                      valueFormatter={(value: number) => `${value} min`}
                    />
                  }
                />
                <Bar dataKey="minutes" name="Duration" radius={[6, 6, 2, 2]} fill={CHART_COLORS.violet} maxBarSize={26} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>

        <ChartCard title="Daily usage" subtitle="Sessions started and viewing minutes · last 14 days" icon={Activity} empty={dailySeries.length === 0} emptyMessage="Daily usage is recorded as viewers watch.">
          <div className="h-[220px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={dailySeries} margin={{ top: 6, right: 4, left: -22, bottom: 0 }}>
                <CartesianGrid stroke={CHART_COLORS.grid} vertical={false} />
                <XAxis dataKey="label" tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={18} tick={{ fill: CHART_COLORS.tick, fontSize: 10.5 }} />
                <YAxis yAxisId="left" allowDecimals={false} tickLine={false} axisLine={false} width={42} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                <YAxis yAxisId="right" orientation="right" tickLine={false} axisLine={false} width={38} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                <Tooltip content={<ChartTooltip valueFormatter={(value: number, name: string) => (name === "Sessions" ? `${value}` : `${value} min`)} />} cursor={{ fill: "rgba(148,163,184,0.05)" }} />
                <Bar yAxisId="left" dataKey="sessions" name="Sessions" fill={CHART_COLORS.accent} radius={[4, 4, 1, 1]} maxBarSize={18} isAnimationActive={false} />
                <Line yAxisId="right" type="monotone" dataKey="viewing_minutes" name="Viewing minutes" stroke={CHART_COLORS.success} strokeWidth={2.2} dot={{ r: 2.5, fill: CHART_COLORS.success, strokeWidth: 0 }} activeDot={{ r: 4 }} isAnimationActive={false} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>

        <Card className="flex flex-col overflow-hidden">
          <div className="flex items-center justify-between px-5 pb-3 pt-5">
            <div>
              <h3 className="font-display text-[15px] font-semibold tracking-[-0.01em]">Live activity feed</h3>
              <p className="mt-0.5 text-xs text-muted">Latest operational events</p>
            </div>
            <Link to="/logs" className="inline-flex items-center gap-1 text-[11.5px] font-medium text-accent transition-colors hover:text-accent">
              All logs <ArrowUpRight className="h-3 w-3" />
            </Link>
          </div>
          <div className="max-h-[220px] flex-1 space-y-0.5 overflow-y-auto px-3 pb-3">
            {data.activity.length === 0 ? (
              <EmptyState icon={Activity} title="No activity yet" message="Server starts, movie changes and viewer sessions will appear here." compact />
            ) : (
              data.activity.map((item) => {
                const Icon = ACTIVITY_ICONS[item.category] ?? Activity;
                const tone = item.level === "ERROR" ? "text-danger bg-danger/[0.1]" : item.level === "WARNING" ? "text-warning bg-warning/[0.1]" : "text-accent bg-accent/[0.08]";
                return (
                  <div key={item.id} className="flex items-start gap-3 rounded-xl px-2.5 py-2.5 transition-colors hover:bg-white/[0.03]">
                    <div className={cn("mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg", tone)}>
                      <Icon className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="line-clamp-2 text-[12.5px] leading-snug text-ink/80">{item.message}</p>
                      <p className="mt-1 text-[10.5px] text-muted/75">
                        {titleCase(item.category)} · {timeAgo(item.timestamp)}
                      </p>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}
