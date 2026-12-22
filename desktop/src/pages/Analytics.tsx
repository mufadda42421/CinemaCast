import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDownUp,
  BarChart3,
  Clock3,
  Download,
  Hourglass,
  Info,
  MonitorPlay,
  PlayCircle,
  Timer,
  Users,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Line,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api, downloadFromApi } from "../lib/api";
import { bytes, cn, dateShort, daysAgo, durationWords, errorMessage, isoDate } from "../lib/format";
import { usePolling } from "../hooks/useApi";
import { Badge, Button, Card, EmptyState, ErrorBanner, InlineNote, Input, PageHeader, Select, Spinner, StatCard, useToast } from "../components/ui";
import { CHART_COLORS, ChartCard, ChartTooltip } from "../components/Charts";

interface DailyRow {
  day: string;
  sessions_started: number;
  sessions_completed: number;
  viewing_seconds: number;
  viewing_minutes: number;
  bandwidth_bytes: number;
  peak_viewers: number;
  failures: number;
  expired_sessions: number;
  average_session_seconds: number;
}

interface AnalyticsSummary {
  range: { from: string; to: string };
  total_sessions: number;
  completed_sessions: number;
  total_viewing_seconds: number;
  average_session_seconds: number;
  peak_concurrent_viewers: number;
  total_bandwidth_bytes: number;
  connection_failures: number;
  expired_sessions: number;
  most_common_quality: string | null;
  quality_distribution: Array<{ quality: string; sessions: number }>;
  daily: DailyRow[];
  live_sessions: number;
  live_bytes_not_yet_settled: number;
  generated_at: string;
}

const PIE_COLORS = ["#55DFFF", "#8B7CFF", "#35D39A", "#F6B94A", "#FF5F70", "#5BA7FF", "#FF9F7A"];

function presetRange(days: number): { from: string; to: string } {
  return { from: daysAgo(days - 1), to: isoDate(new Date()) };
}

export default function Analytics() {
  const { push } = useToast();
  const today = isoDate(new Date());
  const [dateFrom, setDateFrom] = useState(daysAgo(29));
  const [dateTo, setDateTo] = useState(today);
  const [exporting, setExporting] = useState(false);

  const analytics = usePolling(
    () => api<AnalyticsSummary>("/api/analytics", { query: { date_from: dateFrom, date_to: dateTo } }),
    [dateFrom, dateTo],
    { intervalMs: 10000 },
  );
  const data = analytics.data;

  const presets = useMemo(
    () => [
      { label: "Today", range: { from: today, to: today } },
      { label: "7 days", range: presetRange(7) },
      { label: "30 days", range: presetRange(30) },
      { label: "90 days", range: presetRange(90) },
      { label: "12 months", range: presetRange(365) },
    ],
    [today],
  );

  const exportCsv = async () => {
    setExporting(true);
    try {
      await downloadFromApi("/api/analytics/export", `cinemacast-analytics-${dateFrom}-to-${dateTo}.csv`, { date_from: dateFrom, date_to: dateTo });
      push({ title: "Analytics exported", message: "The CSV report was saved with one row per day in the selected range.", tone: "success" });
    } catch (error) {
      push({ title: "Export failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setExporting(false);
    }
  };

  const dailySeries = useMemo(
    () =>
      (data?.daily ?? []).map((row) => ({
        label: dateShort(new Date(`${row.day}T12:00:00`)),
        started: row.sessions_started,
        completed: row.sessions_completed,
        viewing_minutes: row.viewing_minutes,
        bandwidth_gb: Math.round((row.bandwidth_bytes / 1024 ** 3) * 1000) / 1000,
        failures: row.failures,
        expired: row.expired_sessions,
      })),
    [data],
  );

  const qualityData = data?.quality_distribution ?? [];
  const noActivity = Boolean(data && data.total_sessions === 0 && data.connection_failures === 0 && data.expired_sessions === 0);
  const reversedDaily = useMemo(() => [...(data?.daily ?? [])].reverse(), [data]);

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow="Reports"
        title="Analytics"
        description="Real usage totals and daily aggregates from the local database. CinemaCast records operational data only: session counts, viewing time, bandwidth, quality and access failures. No customer identities are collected."
        actions={
          <>
            <Badge tone="neutral" dot>{dateFrom} → {dateTo}</Badge>
            <Button variant="primary" icon={Download} loading={exporting} onClick={() => void exportCsv()}>
              Export CSV
            </Button>
          </>
        }
      />

      {/* Filters */}
      <Card className="p-4">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-end xl:justify-between">
          <div className="flex flex-wrap items-end gap-3">
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-ink/80">From</span>
              <Input type="date" value={dateFrom} max={dateTo || today} onChange={(event) => setDateFrom(event.target.value)} className="w-[160px]" />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-ink/80">To</span>
              <Input type="date" value={dateTo} min={dateFrom} max={today} onChange={(event) => setDateTo(event.target.value)} className="w-[160px]" />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {presets.map((preset) => {
              const active = preset.range.from === dateFrom && preset.range.to === dateTo;
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => {
                    setDateFrom(preset.range.from);
                    setDateTo(preset.range.to);
                  }}
                  className={cn("h-9 rounded-xl border px-3.5 text-xs font-medium transition-colors", active ? "border-accent/35 bg-accent/[0.12] text-accent" : "border-white/[0.07] bg-white/[0.025] text-muted hover:border-white/[0.15] hover:text-ink")}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>
      </Card>

      {analytics.error ? <ErrorBanner message={errorMessage(analytics.error)} onRetry={analytics.refresh} /> : null}

      {!data && analytics.loading ? (
        <div className="flex items-center justify-center py-24 text-muted">
          <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Building analytics report…
        </div>
      ) : null}

      {data ? (
        <>
          <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
            <StatCard label="Total streaming sessions" value={data.total_sessions} sub={`${data.completed_sessions} completed · ${data.live_sessions} live now`} icon={PlayCircle} tone="accent" />
            <StatCard label="Total viewing time" value={durationWords(data.total_viewing_seconds)} sub={`${Math.round(data.total_viewing_seconds / 60)} minutes watched in range`} icon={Clock3} tone="violet" />
            <StatCard label="Average session" value={durationWords(data.average_session_seconds)} sub="Viewing time divided by completed sessions" icon={Timer} tone="success" />
            <StatCard label="Peak concurrent viewers" value={data.peak_concurrent_viewers} sub="Highest sampled active viewer count in range" icon={Users} tone="warning" />
            <StatCard label="Total bandwidth used" value={bytes(data.total_bandwidth_bytes)} sub="HLS bytes served to viewers" icon={ArrowDownUp} tone="accent" />
            <StatCard label="Connection failures" value={data.connection_failures} sub="Rejected scans, network denials and capacity blocks" icon={AlertTriangle} tone={data.connection_failures > 0 ? "danger" : "neutral"} />
            <StatCard label="Expired sessions" value={data.expired_sessions} sub="Sessions ended by access expiry" icon={Hourglass} tone={data.expired_sessions > 0 ? "warning" : "neutral"} />
            <StatCard label="Most common quality" value={data.most_common_quality ?? "—"} sub={qualityData.length ? `${qualityData[0].sessions} of ${qualityData.reduce((sum, item) => sum + item.sessions, 0)} completed sessions` : "No completed sessions in range"} icon={MonitorPlay} tone="violet" />
          </div>

          {data.live_sessions > 0 ? (
            <InlineNote tone="accent" icon={Info}>
              {data.live_sessions} session{data.live_sessions === 1 ? " is" : "s are"} still live. Their {bytes(data.live_bytes_not_yet_settled)} of traffic and viewing time will settle into the aggregates when those sessions end.
            </InlineNote>
          ) : null}

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
            <ChartCard
              title="Daily sessions and viewing time"
              subtitle="Sessions started (bars) and viewing minutes (line) per day"
              icon={BarChart3}
              className="xl:col-span-2"
              empty={dailySeries.length === 0}
              emptyMessage="No daily aggregate rows exist in this date range."
            >
              <div className="h-[260px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={dailySeries} margin={{ top: 8, right: 6, left: -20, bottom: 0 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} vertical={false} />
                    <XAxis dataKey="label" tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={24} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                    <YAxis yAxisId="left" allowDecimals={false} tickLine={false} axisLine={false} width={42} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                    <YAxis yAxisId="right" orientation="right" tickLine={false} axisLine={false} width={42} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                    <Tooltip
                      cursor={{ fill: "rgba(148,163,184,0.05)" }}
                      content={<ChartTooltip valueFormatter={(value: number, name: string) => (name === "Sessions started" ? `${value}` : `${value} min`)} />}
                    />
                    <Bar yAxisId="left" dataKey="started" name="Sessions started" fill={CHART_COLORS.accent} radius={[5, 5, 1, 1]} maxBarSize={22} isAnimationActive={false} />
                    <Line yAxisId="right" type="monotone" dataKey="viewing_minutes" name="Viewing minutes" stroke={CHART_COLORS.success} strokeWidth={2.3} dot={{ r: 2.5, fill: CHART_COLORS.success, strokeWidth: 0 }} activeDot={{ r: 4 }} isAnimationActive={false} />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </ChartCard>

            <ChartCard title="Streaming quality mix" subtitle="Quality of completed sessions in range" icon={MonitorPlay} empty={qualityData.length === 0} emptyMessage="Quality distribution appears after sessions complete.">
              <div className="flex h-full flex-col">
                <div className="h-[178px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={qualityData} dataKey="sessions" nameKey="quality" innerRadius={52} outerRadius={78} paddingAngle={3} stroke="none" isAnimationActive={false}>
                        {qualityData.map((entry, index) => (
                          <Cell key={entry.quality} fill={PIE_COLORS[index % PIE_COLORS.length]} />
                        ))}
                      </Pie>
                      <Tooltip content={<ChartTooltip valueFormatter={(value: number) => `${value} session${value === 1 ? "" : "s"}`} />} />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
                <div className="mt-2 flex flex-wrap justify-center gap-x-4 gap-y-2">
                  {qualityData.map((item, index) => (
                    <div key={item.quality} className="flex items-center gap-2 text-xs">
                      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: PIE_COLORS[index % PIE_COLORS.length] }} />
                      <span className="font-medium text-ink/80">{item.quality}</span>
                      <span className="text-muted">{item.sessions}</span>
                    </div>
                  ))}
                </div>
              </div>
            </ChartCard>
          </div>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
            <ChartCard title="Bandwidth consumption per day" subtitle="Gigabytes of HLS data served to viewers" icon={ArrowDownUp} className="xl:col-span-2" empty={dailySeries.length === 0} emptyMessage="Bandwidth usage appears after sessions complete.">
              <div className="h-[230px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={dailySeries} margin={{ top: 8, right: 8, left: -20, bottom: 0 }}>
                    <defs>
                      <linearGradient id="analyticsBandwidthFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor={CHART_COLORS.violet} stopOpacity={0.95} />
                        <stop offset="100%" stopColor={CHART_COLORS.accent} stopOpacity={0.35} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid stroke={CHART_COLORS.grid} vertical={false} />
                    <XAxis dataKey="label" tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={24} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                    <YAxis tickLine={false} axisLine={false} width={46} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                    <Tooltip cursor={{ fill: "rgba(139,124,255,0.06)" }} content={<ChartTooltip valueFormatter={(value: number) => `${Number(value).toFixed(3)} GB`} />} />
                    <Bar dataKey="bandwidth_gb" name="Bandwidth" fill="url(#analyticsBandwidthFill)" radius={[6, 6, 2, 2]} maxBarSize={34} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </ChartCard>

            <ChartCard title="Access failures" subtitle="Rejected attempts, capacity blocks and expired sessions" icon={AlertTriangle} empty={dailySeries.length === 0} emptyMessage="Failure counts appear when viewers attempt to connect.">
              <div className="h-[230px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={dailySeries} margin={{ top: 8, right: 8, left: -22, bottom: 0 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} vertical={false} />
                    <XAxis dataKey="label" tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={24} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                    <YAxis allowDecimals={false} tickLine={false} axisLine={false} width={42} tick={{ fill: CHART_COLORS.tick, fontSize: 11 }} />
                    <Tooltip cursor={{ fill: "rgba(255,95,112,0.05)" }} content={<ChartTooltip valueFormatter={(value: number) => `${value}`} />} />
                    <Bar dataKey="failures" name="Connection failures" fill={CHART_COLORS.danger} radius={[4, 4, 1, 1]} maxBarSize={16} isAnimationActive={false} />
                    <Bar dataKey="expired" name="Expired sessions" fill={CHART_COLORS.warning} radius={[4, 4, 1, 1]} maxBarSize={16} isAnimationActive={false} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </ChartCard>
          </div>

          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-4 pt-5">
              <div>
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Daily breakdown</h2>
                <p className="mt-0.5 text-xs text-muted">All aggregates use UTC days. Only days with recorded activity have rows.</p>
              </div>
              <Badge tone="neutral">{data.daily.length} day{data.daily.length === 1 ? "" : "s"}</Badge>
            </div>
            {noActivity || reversedDaily.length === 0 ? (
              <EmptyState icon={BarChart3} title="No activity in this range" message="Start the server, authorize a movie and share a QR code. Sessions, viewing time and bandwidth will appear here." compact />
            ) : (
              <div className="max-h-[420px] overflow-auto">
                <table className="w-full min-w-[980px] text-left text-[12.5px]">
                  <thead className="sticky top-0 z-10 bg-card-2">
                    <tr className="border-y border-white/[0.055] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                      <th className="px-5 py-3 font-medium">Day (UTC)</th>
                      <th className="px-4 py-3 text-right font-medium">Started</th>
                      <th className="px-4 py-3 text-right font-medium">Completed</th>
                      <th className="px-4 py-3 text-right font-medium">Viewing time</th>
                      <th className="px-4 py-3 text-right font-medium">Avg session</th>
                      <th className="px-4 py-3 text-right font-medium">Bandwidth</th>
                      <th className="px-4 py-3 text-right font-medium">Peak viewers</th>
                      <th className="px-4 py-3 text-right font-medium">Failures</th>
                      <th className="px-5 py-3 text-right font-medium">Expired</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reversedDaily.map((row) => (
                      <tr key={row.day} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.022]">
                        <td className="px-5 py-3 font-mono text-[11.5px] text-ink/80">{row.day}</td>
                        <td className="px-4 py-3 text-right text-ink/80">{row.sessions_started}</td>
                        <td className="px-4 py-3 text-right text-ink/80">{row.sessions_completed}</td>
                        <td className="px-4 py-3 text-right text-ink/80">{durationWords(row.viewing_seconds)}</td>
                        <td className="px-4 py-3 text-right font-mono text-[11.5px] text-muted">{durationWords(row.average_session_seconds)}</td>
                        <td className="px-4 py-3 text-right text-ink/80">{bytes(row.bandwidth_bytes)}</td>
                        <td className="px-4 py-3 text-right text-ink/80">{row.peak_viewers}</td>
                        <td className={cn("px-4 py-3 text-right", row.failures > 0 ? "text-danger" : "text-muted")}>{row.failures}</td>
                        <td className={cn("px-5 py-3 text-right", row.expired_sessions > 0 ? "text-warning" : "text-muted")}>{row.expired_sessions}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      ) : null}
    </div>
  );
}
