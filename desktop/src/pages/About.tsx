import {
  AlertTriangle,
  CheckCircle2,
  Clapperboard,
  Cpu,
  Database,
  Film,
  Gauge,
  Globe,
  HardDrive,
  Info,
  RefreshCw,
  Scale,
  Server,
  ShieldAlert,
  Smartphone,
  Terminal,
  XCircle,
} from "lucide-react";
import { api } from "../lib/api";
import { cn, dateTime, durationWords, errorMessage } from "../lib/format";
import { usePolling } from "../hooks/useApi";
import { Badge, Button, Card, ErrorBanner, InlineNote, PageHeader, Spinner } from "../components/ui";

interface ToolInfo {
  available: boolean;
  path?: string | null;
  version?: string | null;
  error?: string | null;
}

interface AboutInfo {
  system: {
    app_name: string;
    app_version: string;
    backend_started_at: string;
    backend_uptime_seconds: number;
    python_version: string;
    platform: string;
    frozen: boolean;
    data_dir: string;
    database_path: string;
    schema_version: number;
    port: number;
    bind_host: string;
    ffmpeg: ToolInfo;
    ffprobe: ToolInfo;
    mobile_bundle_present: boolean;
    https_enabled: boolean;
    https_note: string;
  };
  checks: {
    ok: boolean;
    checked_at: string;
    checks: Array<{ id: string; label: string; ok: boolean; detail: string }>;
  };
  legal: {
    content_policy: string;
    drm: string;
    piracy: string;
    privacy: string;
  };
  limitations: string[];
}

const STACK = [
  { name: "Tauri 2", note: "Desktop shell" },
  { name: "React + TypeScript", note: "Operator interface" },
  { name: "Vite + Tailwind CSS", note: "Build and styling" },
  { name: "FastAPI + Uvicorn", note: "Local backend" },
  { name: "SQLite", note: "Local data store" },
  { name: "FFmpeg / FFprobe", note: "Inspection and HLS packaging" },
  { name: "HLS.js + native HLS", note: "Mobile playback" },
  { name: "ReportLab + QRCode", note: "QR poster PDF and PNG" },
];

export default function About() {
  const about = usePolling(() => api<AboutInfo>("/api/about"), [], { intervalMs: 15000 });
  const data = about.data;

  if (!data && about.loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Loading application information…
      </div>
    );
  }

  if (!data) {
    return (
      <>
        <PageHeader title="About CinemaCast" description="Application version, environment checks, legal notes and limitations." />
        <ErrorBanner message={about.error ? errorMessage(about.error) : "No application information is available."} onRetry={about.refresh} />
      </>
    );
  }

  const system = data.system;
  const passed = data.checks.checks.filter((item) => item.ok).length;

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow="Application"
        title="About CinemaCast"
        description="Private local-network movie streaming for cinemas. This page shows the live runtime environment, dependency checks and the responsible-use rules built into the product."
        actions={
          <>
            <Badge tone="accent" dot>Version {system.app_version}</Badge>
            <Button variant="secondary" icon={RefreshCw} loading={about.refreshing} onClick={about.refresh}>Refresh checks</Button>
          </>
        }
      />

      {about.error ? <ErrorBanner message={`About refresh failed: ${errorMessage(about.error)}`} onRetry={about.refresh} /> : null}

      {/* Hero */}
      <Card className="relative overflow-hidden p-6 sm:p-7">
        <div className="pointer-events-none absolute -right-24 -top-28 h-72 w-72 rounded-full bg-accent/[0.1] blur-[90px]" aria-hidden="true" />
        <div className="relative flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-start gap-5">
            <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-[22px] border border-accent/25 bg-gradient-to-br from-card to-card-2 text-accent shadow-[0_18px_50px_-18px_rgba(148,163,184,0.6)]">
              <Clapperboard className="h-8 w-8" strokeWidth={1.7} />
            </div>
            <div className="min-w-0">
              <h2 className="font-display text-[26px] font-semibold leading-tight tracking-[-0.025em]">{system.app_name}</h2>
              <p className="mt-1.5 max-w-2xl text-[13.5px] leading-relaxed text-muted">
                CinemaCast turns a cinema computer into a private local streaming host. Operators choose authorized movie files, prepare HLS renditions, print hall QR codes and monitor every viewer session. Viewers watch in the phone browser; no app install is required.
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                <Badge tone={system.mobile_bundle_present ? "success" : "danger"} dot>{system.mobile_bundle_present ? "Mobile viewer bundled" : "Mobile viewer missing"}</Badge>
                <Badge tone={system.ffmpeg.available && system.ffprobe.available ? "success" : "danger"} dot>{system.ffmpeg.available && system.ffprobe.available ? "FFmpeg ready" : "FFmpeg missing"}</Badge>
                <Badge tone={data.checks.ok ? "success" : "warning"} dot>{passed} of {data.checks.checks.length} checks pass</Badge>
                <Badge tone="neutral">{system.frozen ? "Packaged backend" : "Source backend"}</Badge>
              </div>
            </div>
          </div>
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        {/* Environment checks */}
        <Card className="p-5 xl:col-span-2">
          <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-success/20 bg-success/[0.08] text-success"><Gauge className="h-4 w-4" /></div>
              <div>
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Environment checks</h2>
                <p className="mt-0.5 text-xs text-muted">Live checks against this computer. Checked {dateTime(data.checks.checked_at)}.</p>
              </div>
            </div>
            <Badge tone={data.checks.ok ? "success" : "warning"} dot>{data.checks.ok ? "All critical checks pass" : "Attention needed"}</Badge>
          </div>
          <div className="space-y-2.5">
            {data.checks.checks.map((check) => (
              <div key={check.id} className={cn("flex items-start gap-3 rounded-xl border px-4 py-3", check.ok ? "border-success/15 bg-success/[0.04]" : "border-danger/20 bg-danger/[0.055]")}>
                {check.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[13px] font-medium text-ink">{check.label}</span>
                    <span className={cn("text-[10.5px] font-semibold uppercase tracking-[0.09em]", check.ok ? "text-success" : "text-danger")}>{check.ok ? "Pass" : "Fail"}</span>
                  </div>
                  <p className="mt-1 break-words text-[11.5px] leading-relaxed text-ink/80">{check.detail}</p>
                </div>
              </div>
            ))}
          </div>
          <p className="mt-3 text-[11.5px] leading-relaxed text-muted/80">FFmpeg and FFprobe are required to inspect movies and prepare HLS streams. The mobile viewer bundle is required for phone playback. Local playback tests are not part of this check list; use a real phone on the cinema network to verify end-to-end playback.</p>
        </Card>

        {/* Runtime */}
        <Card className="p-5">
          <div className="mb-4 flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/20 bg-accent/[0.08] text-accent"><Server className="h-4 w-4" /></div>
            <div>
              <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Runtime</h2>
              <p className="mt-0.5 text-xs text-muted">Live backend process details.</p>
            </div>
          </div>
          <dl className="space-y-3 text-xs">
            {[
              ["Backend uptime", durationWords(system.backend_uptime_seconds)],
              ["Started", dateTime(system.backend_started_at)],
              ["Python", system.python_version],
              ["Platform", system.platform],
              ["Listening", `${system.bind_host}:${system.port}`],
              ["Database schema", `v${system.schema_version}`],
              ["HTTPS", system.https_enabled ? "Enabled" : "HTTP on LAN"],
            ].map(([label, value]) => (
              <div key={label} className="flex items-start justify-between gap-4 border-b border-white/[0.045] pb-3 last:border-0 last:pb-0">
                <dt className="shrink-0 text-muted">{label}</dt>
                <dd className="break-words text-right font-medium text-ink/80">{value}</dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {/* Tools & paths */}
        <Card className="p-5">
          <div className="mb-4 flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent-2/25 bg-accent-2/[0.1] text-accent-2"><Terminal className="h-4 w-4" /></div>
            <div>
              <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Tools & local paths</h2>
              <p className="mt-0.5 text-xs text-muted">Media tools found by the backend and where CinemaCast stores data.</p>
            </div>
          </div>
          <div className="space-y-3">
            {[
              { icon: Film, label: "FFmpeg", info: system.ffmpeg },
              { icon: Cpu, label: "FFprobe", info: system.ffprobe },
            ].map((tool) => (
              <div key={tool.label} className="rounded-xl border border-white/[0.06] bg-card-2/60 px-4 py-3">
                <div className="flex items-center justify-between gap-3">
                  <span className="flex items-center gap-2 text-[13px] font-medium text-ink"><tool.icon className="h-3.5 w-3.5 text-accent" /> {tool.label}</span>
                  <Badge tone={tool.info.available ? "success" : "danger"} dot>{tool.info.available ? "Available" : "Not found"}</Badge>
                </div>
                <p className="mt-1.5 break-words text-[11.5px] leading-relaxed text-ink/80">{tool.info.version || tool.info.error || "No version information."}</p>
                {tool.info.path ? <p className="mt-1 break-all font-mono text-[10.5px] text-muted/70">{tool.info.path}</p> : null}
              </div>
            ))}
            <div className="rounded-xl border border-white/[0.06] bg-card-2/60 px-4 py-3">
              <div className="flex items-center gap-2 text-[13px] font-medium text-ink"><Database className="h-3.5 w-3.5 text-accent-2" /> Data folder</div>
              <p className="mt-1.5 break-all font-mono text-[10.5px] leading-relaxed text-muted">{system.data_dir}</p>
            </div>
            <div className="rounded-xl border border-white/[0.06] bg-card-2/60 px-4 py-3">
              <div className="flex items-center gap-2 text-[13px] font-medium text-ink"><HardDrive className="h-3.5 w-3.5 text-accent-2" /> Database file</div>
              <p className="mt-1.5 break-all font-mono text-[10.5px] leading-relaxed text-muted">{system.database_path}</p>
            </div>
          </div>
        </Card>

        {/* Stack */}
        <Card className="p-5">
          <div className="mb-4 flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-success/20 bg-success/[0.08] text-success"><Globe className="h-4 w-4" /></div>
            <div>
              <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Built with</h2>
              <p className="mt-0.5 text-xs text-muted">Open-source components used by the desktop operator app, backend and mobile viewer.</p>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {STACK.map((item) => (
              <div key={item.name} className="rounded-xl border border-white/[0.06] bg-card-2/60 px-4 py-3">
                <div className="text-[12.5px] font-medium text-ink/80">{item.name}</div>
                <div className="mt-0.5 text-[11px] text-muted">{item.note}</div>
              </div>
            ))}
          </div>
          <div className="mt-4 flex items-start gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-4 py-3">
            <Smartphone className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
            <p className="text-[11.5px] leading-relaxed text-muted">The mobile viewer is served by the same local backend at <span className="font-mono text-[11px] text-ink/80">/m/&lt;token&gt;</span>. It supports HLS.js on most phones and native HLS on iPhone and iPad.</p>
          </div>
        </Card>
      </div>

      {/* Legal */}
      <Card className="p-5 sm:p-6">
        <div className="mb-4 flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-warning/20 bg-warning/[0.08] text-warning"><Scale className="h-4 w-4" /></div>
          <div>
            <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Responsible use</h2>
            <p className="mt-0.5 text-xs text-muted">Rules built into CinemaCast and what they mean in practice.</p>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {[
            { icon: ShieldAlert, title: "Authorized content only", text: data.legal.content_policy },
            { icon: XCircle, title: "No DRM bypass", text: data.legal.drm },
            { icon: AlertTriangle, title: "No absolute piracy prevention", text: data.legal.piracy },
            { icon: Info, title: "Operational data only", text: data.legal.privacy },
          ].map((item) => (
            <div key={item.title} className="rounded-xl border border-white/[0.06] bg-card-2/60 px-4 py-4">
              <div className="flex items-center gap-2 text-[13px] font-medium text-ink"><item.icon className="h-4 w-4 text-warning" /> {item.title}</div>
              <p className="mt-1.5 text-xs leading-relaxed text-ink/80">{item.text}</p>
            </div>
          ))}
        </div>
        <InlineNote tone="accent" icon={Info} className="mt-4">
          CinemaCast never edits, moves or deletes your original movie files. Removing a movie from the library only removes its database record, thumbnails and prepared HLS copies.
        </InlineNote>
      </Card>

      {/* Limitations */}
      <Card className="p-5 sm:p-6">
        <div className="mb-4 flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-danger/20 bg-danger/[0.08] text-danger"><AlertTriangle className="h-4 w-4" /></div>
          <div>
            <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Known limitations</h2>
            <p className="mt-0.5 text-xs text-muted">Things CinemaCast does not do or cannot guarantee.</p>
          </div>
        </div>
        <ul className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
          {data.limitations.map((item) => (
            <li key={item} className="flex gap-2.5 rounded-xl border border-white/[0.055] bg-white/[0.018] px-4 py-3 text-xs leading-relaxed text-ink/80">
              <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-danger/80" />
              {item}
            </li>
          ))}
        </ul>
        <p className="mt-4 text-[11.5px] leading-relaxed text-muted/75">
          Open Settings to see exact disk usage for HLS files, thumbnails, backups and the database.
        </p>
      </Card>
    </div>
  );
}
