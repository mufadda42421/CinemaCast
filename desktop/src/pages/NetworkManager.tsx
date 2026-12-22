import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDownUp,
  Cable,
  CheckCircle2,
  CircleSlash,
  Gauge,
  Info,
  MapPin,
  Network,
  Play,
  RefreshCw,
  Router,
  ShieldCheck,
  Signal,
  Wifi,
  WifiOff,
  XCircle,
} from "lucide-react";
import { api } from "../lib/api";
import { bytes, cn, dateTime, errorMessage, mbps, timeAgo } from "../lib/format";
import type { CalibrationReport, CalibrationStep, HallEstimate, NetworkStatus } from "../lib/types";
import { usePolling } from "../hooks/useApi";
import { useApp } from "../context/AppContext";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Field,
  InlineNote,
  PageHeader,
  Select,
  Spinner,
  Textarea,
  useToast,
} from "../components/ui";
import { ScoreRing } from "../components/Charts";

type Tab = "overview" | "calibration" | "access";

interface ConnectivityResult {
  connectivity: {
    interface: any;
    gateway: string | null;
    gateway_reachable: boolean;
    gateway_latency_ms: number | null;
    internet_reachable: boolean;
    lan_link_up: boolean;
    note: string;
    checked_at: string;
  };
  server: {
    reachable: boolean;
    latency_ms: number | null;
    url?: string;
    address?: string;
    port?: number;
    error?: string;
    status_code?: number;
  };
}

const SIGNAL_ICON: Record<string, typeof CheckCircle2> = { ok: CheckCircle2, warning: AlertTriangle, error: XCircle, skipped: CircleSlash };
const SIGNAL_STYLE: Record<string, string> = { ok: "text-success bg-success/[0.08] border-success/20", warning: "text-warning bg-warning/[0.08] border-warning/20", error: "text-danger bg-danger/[0.08] border-danger/20", skipped: "text-muted bg-white/[0.03] border-white/[0.07]" };

function configuredSubnetsOf(status: NetworkStatus): string {
  if (status.allowed_networks_mode !== "manual") return "";
  return status.allowed_networks.filter((item) => item !== "127.0.0.0/8" && item !== "::1/128").join("\n");
}

function PlanningMetrics({ estimate }: { estimate: HallEstimate }) {
  const metrics = [
    { label: "Floor area", value: `${estimate.floor_area_m2} m²`, hint: `${estimate.volume_m3} m³ volume` },
    { label: "Estimated streaming load", value: `${estimate.estimated_streaming_bandwidth_mbps} Mbps`, hint: `${estimate.max_viewers} viewers × ${estimate.assumed_bitrate_per_viewer_mbps} Mbps at ${estimate.assumed_quality}` },
    { label: "Recommended network capacity", value: `${estimate.recommended_network_capacity_mbps} Mbps`, hint: "Includes 35% headroom" },
    { label: "Estimated access points", value: `${estimate.estimated_access_points} needed`, hint: `${estimate.installed_access_points} installed · ${estimate.wifi_frequency}` },
  ];
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {metrics.map((metric) => (
          <div key={metric.label} className="rounded-xl border border-white/[0.06] bg-card-2/60 px-4 py-3.5">
            <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/75">{metric.label}</div>
            <div className="mt-1.5 font-display text-[19px] font-semibold leading-tight text-ink">{metric.value}</div>
            <div className="mt-1 text-[11px] leading-relaxed text-muted">{metric.hint}</div>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div>
          <h4 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.13em] text-muted/80">Placement considerations</h4>
          <ul className="space-y-2 text-xs leading-relaxed text-ink/80">
            {estimate.placement_considerations.map((item) => (
              <li key={item} className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-accent" />{item}</li>
            ))}
          </ul>
        </div>
        <div>
          <h4 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.13em] text-muted/80">Planning assumptions</h4>
          <ul className="space-y-2 text-xs leading-relaxed text-ink/80">
            {estimate.assumptions.map((item) => (
              <li key={item} className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-accent-2" />{item}</li>
            ))}
            {estimate.access_point_gap > 0 ? (
              <li className="flex gap-2.5 text-warning"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />{estimate.access_point_gap} additional access point{estimate.access_point_gap === 1 ? "" : "s"} may be needed to meet the planning estimate.</li>
            ) : (
              <li className="flex gap-2.5 text-success"><CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />Installed access points meet the planning estimate for this hall.</li>
            )}
          </ul>
        </div>
      </div>
    </div>
  );
}

function ReportCard({ report }: { report: CalibrationReport }) {
  const scoreTone = report.readiness === "ready" ? "success" : report.readiness === "needs_attention" ? "warning" : "danger";
  const scoreColor = report.readiness === "ready" ? "success" : report.readiness === "needs_attention" ? "warning" : "danger";
  const measured = report.measurements;
  const latency = measured.server_reachability?.latency_ms;
  return (
    <Card className="p-5 sm:p-6">
      <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-5">
          <ScoreRing score={report.score} size={116} tone={scoreColor} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-display text-[20px] font-semibold leading-tight tracking-[-0.015em]">{report.readiness_label}</h3>
              <Badge tone={scoreTone as any} dot>{report.readiness.replace("_", " ")}</Badge>
            </div>
            <p className="mt-2 max-w-2xl text-[13px] leading-relaxed text-muted">{report.summary}</p>
            <p className="mt-1.5 text-[11.5px] text-muted/70">Report generated {dateTime(report.generated_at)} · {report.cinema_name} · {report.hall_name}</p>
          </div>
        </div>
      </div>

      <div className="mt-6 grid grid-cols-2 gap-3 xl:grid-cols-4">
        {[
          { label: "Measured LAN path throughput", value: measured.bandwidth?.ok ? `${measured.measured_bandwidth_mbps} Mbps` : "Not measured", sub: "Server ↔ its own LAN address", measured: true, tone: "text-accent" },
          { label: "Viewer capacity from measurement", value: `${measured.estimated_viewer_capacity_from_measurement} viewers`, sub: `70% of measured path ÷ ${report.estimate.assumed_bitrate_per_viewer_mbps} Mbps`, measured: true, tone: "text-success" },
          { label: "Required for hall viewers", value: `${measured.required_bandwidth_mbps} Mbps`, sub: `Planning target · ${measured.planning_viewer_capacity} viewers`, measured: false, tone: "text-accent-2" },
          { label: "Access points installed / estimated", value: `${report.estimate.installed_access_points} / ${report.estimate.estimated_access_points}`, sub: measured.server_reachability?.reachable ? `Server answered in ${latency} ms` : "Server not reachable", measured: false, tone: measured.server_reachability?.reachable ? "text-ink" : "text-danger" },
        ].map((item) => (
          <div key={item.label} className="rounded-xl border border-white/[0.06] bg-card-2/60 px-4 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/75">{item.label}</span>
              <span className={cn("rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-[0.08em]", item.measured ? "bg-accent/[0.12] text-accent" : "bg-white/[0.05] text-muted")}>{item.measured ? "Measured" : "Estimate"}</span>
            </div>
            <div className={cn("mt-2 font-display text-[19px] font-semibold leading-tight", item.tone)}>{item.value}</div>
            <div className="mt-1 text-[11px] leading-relaxed text-muted">{item.sub}</div>
          </div>
        ))}
      </div>

      <div className="mt-6 grid grid-cols-1 gap-5 xl:grid-cols-[1.05fr_0.95fr]">
        <div>
          <h4 className="mb-3 text-[11px] font-semibold uppercase tracking-[0.13em] text-muted/80">Calibration steps</h4>
          <div className="space-y-2.5">
            {report.steps.map((step: CalibrationStep, index: number) => {
              const Icon = SIGNAL_ICON[step.status] ?? CircleSlash;
              return (
                <div key={step.id} className={cn("flex items-start gap-3 rounded-xl border px-3.5 py-3", SIGNAL_STYLE[step.status] ?? SIGNAL_STYLE.skipped)}>
                  <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-current/20 bg-black/10 font-mono text-[10.5px] font-semibold">{index + 1}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[12.5px] font-medium text-ink">{step.label}</span>
                      <Icon className="h-4 w-4 shrink-0" />
                    </div>
                    <p className="mt-1 break-words text-[11.5px] leading-relaxed text-ink/80">{step.summary}</p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <div className="space-y-4">
          <div>
            <h4 className="mb-2.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.13em] text-warning/90"><AlertTriangle className="h-3.5 w-3.5" /> Limitations</h4>
            <ul className="space-y-2 text-xs leading-relaxed text-ink/80">
              {report.limitations.map((item) => (
                <li key={item} className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-warning/80" />{item}</li>
              ))}
            </ul>
          </div>
          <div>
            <h4 className="mb-2.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.13em] text-success/90"><CheckCircle2 className="h-3.5 w-3.5" /> Recommended improvements</h4>
            <ul className="space-y-2 text-xs leading-relaxed text-ink/80">
              {report.recommended_improvements.map((item) => (
                <li key={item} className="flex gap-2.5"><span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-success/80" />{item}</li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </Card>
  );
}

export default function NetworkManager() {
  const { hall, hallId, serverTick, bumpServerTick, refreshHalls } = useApp();
  const { push } = useToast();
  const [tab, setTab] = useState<Tab>("overview");

  const status = usePolling(() => api<NetworkStatus>("/api/network/status"), [serverTick], { intervalMs: 4000 });
  const data = status.data;

  const [connectivity, setConnectivity] = useState<ConnectivityResult | null>(null);
  const [connectivityBusy, setConnectivityBusy] = useState(false);
  const [bindTarget, setBindTarget] = useState<{ name: string; label: string } | null>(null);
  const [binding, setBinding] = useState(false);
  const [subnetsDraft, setSubnetsDraft] = useState("");
  const [subnetsDirty, setSubnetsDirty] = useState(false);
  const [subnetsBusy, setSubnetsBusy] = useState(false);
  const [accessInterface, setAccessInterface] = useState("");
  const [report, setReport] = useState<CalibrationReport | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [calibrating, setCalibrating] = useState(false);

  useEffect(() => {
    if (data && !subnetsDirty) setSubnetsDraft(configuredSubnetsOf(data));
  }, [data, subnetsDirty]);

  useEffect(() => {
    setAccessInterface(data?.selected_interface ?? "");
  }, [data?.selected_interface]);

  useEffect(() => {
    if (tab !== "calibration" || !hallId) return;
    let cancelled = false;
    setReportLoading(true);
    api<{ report: CalibrationReport | null }>("/api/network/calibration/latest", { query: { hall_id: hallId } })
      .then((response) => {
        if (!cancelled) setReport(response.report);
      })
      .catch(() => {
        if (!cancelled) setReport(null);
      })
      .finally(() => {
        if (!cancelled) setReportLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, hallId]);

  const usableInterfaces = useMemo(() => (data?.interfaces ?? []).filter((item) => !item.is_loopback && item.is_up), [data]);

  const testConnectivity = async () => {
    setConnectivityBusy(true);
    try {
      const response = await api<ConnectivityResult>("/api/network/connectivity");
      setConnectivity(response);
      push({ title: "Connectivity test complete", message: response.server.reachable ? "The server is reachable through the selected LAN address." : "The server was not reachable through the selected LAN address. Check the adapter and server binding.", tone: response.server.reachable ? "success" : "warning" });
    } catch (error) {
      push({ title: "Connectivity test failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setConnectivityBusy(false);
    }
  };

  const confirmBinding = async () => {
    if (!bindTarget) return;
    setBinding(true);
    try {
      const response = await api<{ result: { changed: boolean; sessions_ended: number; qr_revoked: number }; network: NetworkStatus }>("/api/network/binding", { method: "PUT", body: { network_interface: bindTarget.name } });
      status.setData(response.network);
      bumpServerTick();
      refreshHalls();
      push({
        title: response.result.changed ? "Viewer interface updated" : "No change",
        message: response.result.changed ? `${bindTarget.label} is now used for viewer links. ${response.result.sessions_ended} session(s) ended and ${response.result.qr_revoked} QR link(s) were revoked. Generate a new QR code.` : "The selected interface was already in use.",
        tone: response.result.changed ? "warning" : "accent",
      });
      setBindTarget(null);
    } catch (error) {
      push({ title: "Could not change viewer interface", message: errorMessage(error), tone: "danger" });
      setBindTarget(null);
    } finally {
      setBinding(false);
    }
  };

  const saveSubnets = async () => {
    setSubnetsBusy(true);
    try {
      const response = await api<{ allowed_subnets: string; sessions_ended: number; network: NetworkStatus }>("/api/network/subnets", { method: "PUT", body: { allowed_subnets: subnetsDraft } });
      status.setData(response.network);
      setSubnetsDirty(false);
      push({
        title: "Allowed viewer networks saved",
        message: `${response.network.allowed_networks_mode === "manual" ? "Manual allow-list active" : "Automatic detection active"}.${response.sessions_ended ? ` ${response.sessions_ended} session(s) outside the new ranges were ended.` : ""}`,
        tone: "success",
      });
    } catch (error) {
      push({ title: "Could not save allowed networks", message: errorMessage(error), tone: "danger" });
    } finally {
      setSubnetsBusy(false);
    }
  };

  const runCalibration = async () => {
    if (!hallId || calibrating) return;
    setCalibrating(true);
    try {
      const response = await api<{ report: CalibrationReport }>("/api/network/calibration", { method: "POST", body: { hall_id: hallId } });
      setReport(response.report);
      push({ title: "Calibration complete", message: `${response.report.readiness_label} · score ${response.report.score}/100 · measured LAN path ${response.report.measurements.measured_bandwidth_mbps} Mbps.`, tone: response.report.readiness === "ready" ? "success" : "warning" });
    } catch (error) {
      push({ title: "Calibration failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setCalibrating(false);
    }
  };

  if (!data && status.loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Inspecting network adapters…
      </div>
    );
  }

  if (!data) {
    return (
      <>
        <PageHeader title="Network Manager" description="Detect adapters, test connectivity and calibrate the cinema network." />
        <ErrorBanner message={status.error ? errorMessage(status.error) : "No network data is available."} onRetry={status.refresh} />
      </>
    );
  }

  const preferred = data.preferred;
  const estimate = hall?.estimate ?? report?.estimate ?? null;

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow="Connectivity"
        title="Network Manager"
        description="See which local adapters exist, test real reachability, restrict viewer access to approved cinema subnets and measure the server LAN path. CinemaCast never changes router, VLAN, DHCP or access point settings."
        actions={
          <>
            <Badge tone={data.has_lan_address ? "success" : "warning"} dot>{data.has_lan_address ? "LAN available" : "No LAN address"}</Badge>
            <Badge tone="neutral">Port {data.port}</Badge>
            <Button variant="secondary" icon={RefreshCw} loading={status.refreshing} onClick={status.refresh}>
              Refresh adapters
            </Button>
          </>
        }
      />

      {status.error ? <ErrorBanner message={`Network refresh failed: ${errorMessage(status.error)}`} onRetry={status.refresh} /> : null}

      {/* Tabs */}
      <div className="inline-flex flex-wrap gap-1 rounded-2xl border border-white/[0.07] bg-white/[0.025] p-1">
        {(
          [
            { id: "overview", label: "Overview & adapters", icon: Network },
            { id: "calibration", label: "Smart Cinema Calibration", icon: Gauge },
            { id: "access", label: "Access rules & AP planning", icon: ShieldCheck },
          ] as Array<{ id: Tab; label: string; icon: typeof Network }>
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={cn("inline-flex h-10 items-center gap-2 rounded-xl px-4 text-[12.5px] font-medium transition-colors", tab === item.id ? "bg-gradient-to-r from-accent/[0.16] to-accent-2/[0.12] text-ink shadow-[inset_0_0_0_1px_rgba(148,163,184,0.18)]" : "text-muted hover:bg-white/[0.04] hover:text-ink")}
          >
            <item.icon className={cn("h-4 w-4", tab === item.id ? "text-accent" : "text-muted/70")} /> {item.label}
          </button>
        ))}
      </div>

      {tab === "overview" ? (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Card className="p-5 xl:col-span-2">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.15em] text-muted"><Cable className="h-3.5 w-3.5 text-accent" /> Active connection</div>
                  <h2 className="mt-2 font-display text-[22px] font-semibold leading-tight tracking-[-0.02em]">{preferred ? preferred.name : "No interface detected"}</h2>
                  <p className="mt-1.5 text-[13px] text-muted">
                    {preferred ? (
                      <>
                        <span className="font-mono text-accent">{preferred.address}</span> · subnet <span className="font-mono text-ink/80">{preferred.cidr}</span> · {data.selected_interface ? `bound to ${data.selected_interface}` : "automatic adapter selection"}
                      </>
                    ) : (
                      "Connect the cinema computer to the cinema network."
                    )}
                  </p>
                </div>
                <div className={cn("flex h-[68px] w-[68px] shrink-0 items-center justify-center rounded-2xl border", data.has_lan_address ? "border-success/25 bg-success/[0.07] text-success" : "border-warning/25 bg-warning/[0.07] text-warning")}>
                  {data.has_lan_address ? <Wifi className="h-8 w-8" strokeWidth={1.6} /> : <WifiOff className="h-8 w-8" strokeWidth={1.6} />}
                </div>
              </div>
              <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  ["Link state", data.link_up ? "Up" : "Down"],
                  ["Default route IP", data.default_route_address ?? "None"],
                  ["Active streams", String(data.active_streams ?? 0)],
                  ["Server state", data.server_running ? "Running" : "Stopped"],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl border border-white/[0.055] bg-card-2/60 px-3.5 py-3">
                    <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/75">{label}</div>
                    <div className="mt-1.5 truncate text-[13px] font-medium text-ink/80">{value}</div>
                  </div>
                ))}
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-2.5">
                <Button variant="primary" icon={Activity} loading={connectivityBusy} onClick={() => void testConnectivity()}>
                  Test connectivity
                </Button>
                {data.selected_interface ? (
                  <Button variant="ghost" icon={RefreshCw} onClick={() => setBindTarget({ name: "", label: "Automatic adapter selection" })}>
                    Return to automatic binding
                  </Button>
                ) : null}
              </div>
            </Card>

            <Card className="p-5">
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.15em] text-muted"><ArrowDownUp className="h-3.5 w-3.5 text-accent-2" /> Throughput</div>
              <div className="mt-4 space-y-4">
                <div>
                  <div className="text-xs text-muted">Sent now</div>
                  <div className="mt-1 font-display text-[25px] font-semibold leading-none text-ink">{mbps(data.throughput.sent_bps * 8 / 1_000_000)}</div>
                </div>
                <div>
                  <div className="text-xs text-muted">Received now</div>
                  <div className="mt-1 font-display text-[25px] font-semibold leading-none text-ink">{mbps(data.throughput.recv_bps * 8 / 1_000_000)}</div>
                </div>
                <div className="border-t border-white/[0.06] pt-3.5 text-[11.5px] leading-relaxed text-muted">
                  Aggregate non-loopback adapters: {bytes(data.throughput.total_sent_bytes)} sent, {bytes(data.throughput.total_recv_bytes)} received since the backend started. Sampled {timeAgo(data.checked_at)}.
                </div>
              </div>
            </Card>
          </div>

          {/* Connectivity result */}
          {connectivity ? (
            <Card className="p-5">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-display text-[15px] font-semibold tracking-[-0.01em]">Connectivity test results</h3>
                  <p className="mt-0.5 text-xs text-muted">Checked {timeAgo(connectivity.connectivity.checked_at)} from the cinema computer.</p>
                </div>
                <Badge tone={connectivity.server.reachable ? "success" : "warning"} dot>{connectivity.server.reachable ? "Server reachable on LAN" : "Server not reachable on LAN"}</Badge>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                {[
                  { label: "LAN link", ok: connectivity.connectivity.lan_link_up, detail: connectivity.connectivity.interface ? `${connectivity.connectivity.interface.name} · ${connectivity.connectivity.interface.address}` : "No active interface" },
                  { label: "Gateway reachability", ok: connectivity.connectivity.gateway_reachable, detail: connectivity.connectivity.gateway ? `${connectivity.connectivity.gateway}${connectivity.connectivity.gateway_latency_ms !== null ? ` · ${connectivity.connectivity.gateway_latency_ms} ms` : " · no ping reply"}` : "No gateway found" },
                  { label: "Internet reachability", ok: connectivity.connectivity.internet_reachable, detail: connectivity.connectivity.internet_reachable ? "Public DNS reachable" : "Not reachable (streaming still works locally)" },
                  { label: "Server reachability", ok: connectivity.server.reachable, detail: connectivity.server.reachable ? `${connectivity.server.url} · ${connectivity.server.latency_ms} ms` : connectivity.server.error || `HTTP ${connectivity.server.status_code ?? "error"}` },
                ].map((item) => (
                  <div key={item.label} className={cn("rounded-xl border px-4 py-3.5", item.ok ? "border-success/20 bg-success/[0.055]" : "border-warning/20 bg-warning/[0.055]")}>
                    <div className="flex items-center gap-2 text-xs font-medium text-ink">
                      {item.ok ? <CheckCircle2 className="h-4 w-4 text-success" /> : <AlertTriangle className="h-4 w-4 text-warning" />} {item.label}
                    </div>
                    <p className="mt-1.5 break-words text-[11.5px] leading-relaxed text-ink/80">{item.detail}</p>
                  </div>
                ))}
              </div>
              <p className="mt-3 text-[11.5px] leading-relaxed text-muted/80">{connectivity.connectivity.note}</p>
            </Card>
          ) : null}

          {/* Interfaces table */}
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-4 pt-5">
              <div>
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Detected network interfaces</h2>
                <p className="mt-0.5 text-xs text-muted">Choose which adapter supplies the viewer address. Binding is automatic unless you pin an adapter.</p>
              </div>
              <Badge tone="neutral">{data.interfaces.length} IPv4 interface{data.interfaces.length === 1 ? "" : "s"}</Badge>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[980px] text-left text-[12.5px]">
                <thead>
                  <tr className="border-y border-white/[0.055] bg-white/[0.018] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                    <th className="px-5 py-3 font-medium">Interface</th>
                    <th className="px-4 py-3 font-medium">IPv4 address</th>
                    <th className="px-4 py-3 font-medium">Subnet</th>
                    <th className="px-4 py-3 font-medium">MAC</th>
                    <th className="px-4 py-3 font-medium">Link</th>
                    <th className="px-4 py-3 font-medium">Speed</th>
                    <th className="px-4 py-3 font-medium">Role</th>
                    <th className="px-5 py-3 text-right font-medium">Binding</th>
                  </tr>
                </thead>
                <tbody>
                  {data.interfaces.map((item) => {
                    const isSelected = data.selected_interface === item.name;
                    const isAutoPreferred = data.selected_interface === "" && preferred?.name === item.name && preferred?.address === item.address;
                    const usable = item.is_up && !item.is_loopback;
                    return (
                      <tr key={`${item.name}-${item.address}`} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.022]">
                        <td className="px-5 py-3.5">
                          <div className="flex items-center gap-2.5">
                            <span className={cn("flex h-7 w-7 items-center justify-center rounded-lg border", item.is_up ? "border-accent/20 bg-accent/[0.08] text-accent" : "border-white/[0.07] bg-white/[0.03] text-muted")}>
                              {item.is_wifi ? <Wifi className="h-3.5 w-3.5" /> : <Cable className="h-3.5 w-3.5" />}
                            </span>
                            <div>
                              <div className="font-medium text-ink/80">{item.name}</div>
                              <div className="text-[10.5px] text-muted/70">{item.is_wifi ? "Wi-Fi" : item.is_loopback ? "Loopback" : "Ethernet / virtual"}</div>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3.5 font-mono text-[11.5px] text-ink/80">{item.address}</td>
                        <td className="px-4 py-3.5 font-mono text-[11.5px] text-muted">{item.cidr}</td>
                        <td className="px-4 py-3.5 font-mono text-[11px] text-muted">{item.mac || "—"}</td>
                        <td className="px-4 py-3.5">{item.is_up ? <Badge tone="success" dot>Up</Badge> : <Badge tone="neutral">Down</Badge>}</td>
                        <td className="px-4 py-3.5 text-ink/80">{item.speed_mbps > 0 ? `${item.speed_mbps} Mbps` : "—"}</td>
                        <td className="px-4 py-3.5">
                          {isSelected ? <Badge tone="accent" dot>Bound</Badge> : isAutoPreferred ? <Badge tone="success" dot>Auto preferred</Badge> : item.is_loopback ? <Badge tone="neutral">Local only</Badge> : <Badge tone="neutral">Available</Badge>}
                        </td>
                        <td className="px-5 py-3.5 text-right">
                          {usable && !isSelected ? (
                            <Button variant="secondary" size="sm" onClick={() => setBindTarget({ name: item.name, label: `${item.name} (${item.address})` })}>
                              Use for viewers
                            </Button>
                          ) : isSelected ? (
                            <span className="text-[11px] text-muted/65">In use</span>
                          ) : (
                            <span className="text-[11px] text-muted/50">Unavailable</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>

          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <InlineNote tone="accent" icon={Info}>
              <span className="font-medium text-ink">Allowed viewer networks:</span>{" "}
              <span className="font-mono text-[11.5px] text-accent">{data.allowed_networks.join(", ") || "none"}</span> ({data.allowed_networks_mode}). Viewers outside these ranges are rejected even if they know a QR link.
            </InlineNote>
            <InlineNote tone="warning" icon={AlertTriangle}>
              Changing the viewer interface ends all active sessions and revokes every QR link, because viewer addresses change. It does not change router or firewall configuration.
            </InlineNote>
          </div>
        </div>
      ) : null}

      {tab === "calibration" ? (
        <div className="space-y-5">
          <Card className="p-5 sm:p-6">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="max-w-3xl">
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.15em] text-muted"><Gauge className="h-3.5 w-3.5 text-accent" /> Smart Cinema Calibration</div>
                <h2 className="mt-2 font-display text-[21px] font-semibold leading-tight tracking-[-0.02em]">Measure the real network path for {hall?.name ?? "your hall"}</h2>
                <p className="mt-2 text-[13px] leading-relaxed text-muted">
                  CinemaCast detects the active interface, tests gateway and server reachability, transfers a real 8 MB diagnostic payload across the server LAN address, reads Wi-Fi adapter signal where Windows supports it, and compares the measurements with the hall's planning estimate.
                </p>
              </div>
              <Button variant="primary" size="lg" icon={calibrating ? RefreshCw : Play} loading={calibrating} disabled={!hallId || calibrating} onClick={() => void runCalibration()}>
                {calibrating ? "Running calibration…" : "Run calibration"}
              </Button>
            </div>
            <div className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-6">
              {["Detect network", "Check connectivity", "Test server reachability", "Measure LAN path bandwidth", "Read adapter signal", "Generate coverage report"].map((label, index) => (
                <div key={label} className="flex items-center gap-2.5 rounded-xl border border-white/[0.055] bg-white/[0.02] px-3 py-2.5 text-[11.5px] text-ink/80">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-accent/[0.1] font-mono text-[10px] text-accent">{index + 1}</span>
                  {label}
                </div>
              ))}
            </div>
          </Card>

          {calibrating ? (
            <Card className="p-5">
              <div className="flex items-center gap-3 text-sm text-muted">
                <Spinner className="h-5 w-5 text-accent" /> Calibration is running real network tests. This can take several seconds…
              </div>
            </Card>
          ) : null}

          {!calibrating && reportLoading && !report ? (
            <Card className="p-5"><div className="flex items-center gap-3 text-sm text-muted"><Spinner className="h-4 w-4 text-accent" /> Loading latest calibration report…</div></Card>
          ) : null}

          {!calibrating && report ? <ReportCard report={report} /> : null}

          {!calibrating && !report && !reportLoading ? (
            <Card>
              <EmptyState icon={Gauge} title="No calibration report for this hall yet" message="Run calibration to measure real connectivity and the server LAN path, then get a readiness score with limitations and recommended improvements." compact />
            </Card>
          ) : null}

          {estimate ? (
            <Card className="p-5 sm:p-6">
              <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Planning estimate for {hall?.name}</h3>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted">Calculated from hall dimensions and settings. These are estimates, not measured radio coverage.</p>
                </div>
                <Badge tone="neutral">Estimate only</Badge>
              </div>
              <PlanningMetrics estimate={estimate} />
              <InlineNote tone="warning" icon={AlertTriangle} className="mt-4">{estimate.disclaimer}</InlineNote>
            </Card>
          ) : null}
        </div>
      ) : null}

      {tab === "access" ? (
        <div className="space-y-5">
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <Card className="p-5 sm:p-6">
              <div className="mb-4 flex items-start gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/20 bg-accent/[0.08] text-accent"><ShieldCheck className="h-4 w-4" /></div>
                <div>
                  <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Allowed viewer networks</h2>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted">Only private RFC1918 IPv4 ranges are accepted. Loopback is always allowed for local testing.</p>
                </div>
              </div>
              <div className="mb-4 rounded-xl border border-white/[0.055] bg-card-2/60 px-4 py-3">
                <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/75">Effective allow-list · {data.allowed_networks_mode}</div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {data.allowed_networks.map((item) => (
                    <span key={item} className="rounded-lg border border-accent/20 bg-accent/[0.08] px-2 py-1 font-mono text-[11px] text-accent">{item}</span>
                  ))}
                </div>
              </div>
              <Field label="Manual subnets" hint="Enter one subnet per line or separate them with commas, for example 192.168.10.0/24. Leave empty to automatically use the connected local subnets of the chosen viewer interface.">
                <Textarea rows={5} value={subnetsDraft} onChange={(event) => { setSubnetsDraft(event.target.value); setSubnetsDirty(true); }} placeholder={"192.168.10.0/24\n192.168.20.0/24"} spellCheck={false} className="font-mono text-[12px]" />
              </Field>
              <div className="mt-3.5 flex flex-wrap items-center gap-2.5">
                <Button variant="primary" icon={ShieldCheck} loading={subnetsBusy} disabled={!subnetsDirty || subnetsBusy} onClick={() => void saveSubnets()}>
                  Save allowed networks
                </Button>
                <Button variant="ghost" disabled={!subnetsDirty || subnetsBusy} onClick={() => { setSubnetsDraft(configuredSubnetsOf(data)); setSubnetsDirty(false); }}>
                  Discard changes
                </Button>
              </div>
              <p className="mt-3 text-[11.5px] leading-relaxed text-muted">When you save a narrower list, active sessions from removed ranges are ended on the next revalidation check.</p>
            </Card>

            <Card className="p-5 sm:p-6">
              <div className="mb-4 flex items-start gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent-2/25 bg-accent-2/[0.1] text-accent-2"><Router className="h-4 w-4" /></div>
                <div>
                  <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Server binding interface</h2>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted">Choose the adapter that supplies the viewer address. The server listens on all interfaces but accepts viewer traffic only from approved networks.</p>
                </div>
              </div>
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-end">
                <Field label="Adapter for viewer links" className="flex-1">
                  <Select value={accessInterface} onChange={(event) => setAccessInterface(event.target.value)}>
                    <option value="">Automatic · {preferred ? `currently ${preferred.name}` : "no active adapter"}</option>
                    {usableInterfaces.map((item) => (
                      <option key={item.name} value={item.name}>
                        {item.name} — {item.address}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Button
                  variant="primary"
                  icon={Cable}
                  disabled={binding || accessInterface === data.selected_interface}
                  onClick={() => setBindTarget({ name: accessInterface, label: accessInterface === "" ? "Automatic adapter selection" : `${accessInterface} (${usableInterfaces.find((item) => item.name === accessInterface)?.address ?? "current address"})` })}
                >
                  Apply binding
                </Button>
              </div>
              <div className="mt-4 rounded-xl border border-white/[0.055] bg-card-2/60 px-4 py-3 text-xs leading-relaxed text-muted">
                Current viewer address: <span className="font-mono text-[11.5px] text-accent">{preferred ? `http://${preferred.address}:${data.port}` : "not available"}</span>
                {" · "}Mode: <span className="text-ink/80">{data.selected_interface ? `bound to ${data.selected_interface}` : "automatic"}</span>
              </div>
              <InlineNote tone="warning" icon={AlertTriangle} className="mt-4">
                Applying a different binding ends active sessions and revokes all QR links. This is required because the viewer address may change.
              </InlineNote>
              <p className="mt-3 text-[11.5px] leading-relaxed text-muted/75">CinemaCast does not modify router administration, VLANs, DHCP scopes or access point settings. Configure those on your network equipment.</p>
            </Card>
          </div>

          {estimate ? (
            <Card className="p-5 sm:p-6">
              <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Wi-Fi access point recommendations</h2>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted">Based on {hall?.name}: {estimate.floor_area_m2} m², {estimate.max_viewers} viewers, {estimate.wifi_frequency}{estimate.ap_models ? ` · ${estimate.ap_models}` : ""}.</p>
                </div>
                <Badge tone={estimate.access_point_gap > 0 ? "warning" : "success"} dot>{estimate.access_point_gap > 0 ? `${estimate.access_point_gap} AP gap` : "AP count meets estimate"}</Badge>
              </div>
              <PlanningMetrics estimate={estimate} />
              <InlineNote tone="warning" icon={AlertTriangle} className="mt-4">{estimate.disclaimer}</InlineNote>
            </Card>
          ) : (
            <Card><EmptyState icon={Wifi} title="No hall selected" message="Select a hall to see access point planning recommendations." compact /></Card>
          )}
        </div>
      ) : null}

      <ConfirmDialog
        open={bindTarget !== null}
        onClose={() => (!binding ? setBindTarget(null) : undefined)}
        onConfirm={() => void confirmBinding()}
        title="Change the viewer interface?"
        message={
          <>
            Viewer links will use <span className="font-medium text-ink">{bindTarget?.label}</span>. All active viewing sessions will end and every QR code will be revoked because the viewer address may change. Generate new QR codes after the switch.
          </>
        }
        confirmLabel="Apply binding"
        tone="warning"
        icon={Cable}
        loading={binding}
      />
    </div>
  );
}
