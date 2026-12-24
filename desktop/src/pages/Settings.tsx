import { useEffect, useMemo, useState } from "react";
import {
  Archive,
  Bell,
  Database,
  FolderOpen,
  HardDrive,
  Info,
  Lock,
  Palette,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Wifi,
} from "lucide-react";
import { api, isTauriRuntime, restartBackend } from "../lib/api";
import { bytes, cn, dateTime, errorMessage } from "../lib/format";
import type { BackupItem, NetworkStatus, SettingsResponse } from "../lib/types";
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
  Input,
  PageHeader,
  ProgressBar,
  Select,
  Spinner,
  Textarea,
  Toggle,
  useToast,
} from "../components/ui";
import { ScoreRing } from "../components/Charts";

const FIELD_INFO: Record<string, { label: string; hint?: string }> = {
  streaming_default_quality: { label: "Default streaming quality", hint: "Starting quality for new viewers. “Auto” adapts to measured viewer bandwidth." },
  streaming_max_quality: { label: "Maximum streaming quality", hint: "Upper limit for prepared HLS renditions and playback." },
  streaming_hls_segment_seconds: { label: "HLS segment length (seconds)", hint: "Shorter segments start faster but add request overhead. Takes effect for newly prepared movies." },
  streaming_max_viewers: { label: "Maximum viewers overall", hint: "Global cap on active viewing sessions across all halls." },
  streaming_session_duration_minutes: { label: "Session duration limit (minutes)", hint: "Maximum viewing time. Each QR code also has its own expiry." },
  streaming_idle_timeout_seconds: { label: "Idle timeout (seconds)", hint: "A viewer with no heartbeat or stream activity for this long is treated as disconnected." },
  streaming_auto_expire_idle: { label: "End idle sessions automatically", hint: "When off, idle sessions are marked idle but not ended automatically." },
  streaming_live_mode: { label: "Live playback from the server", hint: "When on, the server decides the playback position. Every viewer joins the same live point and cannot pause, seek, rewind or change the speed." },
  billing_viewer_identity: { label: "Billable viewer identity rule", hint: "Device + IP counts one device on one network address as one viewer (best protection against cleared cookies). Device counts only the device cookie. Reconnects are never charged again with either rule." },
  server_port: { label: "Server port", hint: "Local port for the admin interface and viewer pages. Changing it requires a backend restart." },
  network_interface: { label: "Viewer network interface", hint: "Automatic uses the active local adapter. Binding an adapter ends active sessions and revokes every QR link." },
  allowed_subnets: { label: "Allowed viewer networks", hint: "Optional comma-separated private IPv4 ranges (for example 192.168.10.0/24). Leave empty to allow only the connected local subnets of the chosen viewer interface. Loopback is always allowed." },
  auto_start_server: { label: "Start streaming automatically when CinemaCast opens", hint: "When off, press Start Server on the Dashboard or Streaming page after launch." },
  security_qr_token_minutes: { label: "Default QR lifetime (minutes)", hint: "Default validity for newly generated QR codes. The QR page lets you choose a shorter time." },
  security_max_sessions_per_device: { label: "Maximum sessions per device", hint: "Limits how many concurrent sessions one device (cookie + IP) can hold." },
  security_rate_limit_attempts: { label: "Failed authorization attempts before lockout", hint: "Per client IP address." },
  security_rate_limit_window_seconds: { label: "Rate-limit window (seconds)", hint: "The lockout lasts until this window passes." },
  security_watermark_enabled: { label: "Add a watermark to new QR sessions by default", hint: "Shows a moving session label on the viewer player for new QR codes." },
  security_watermark_label: { label: "Watermark label", hint: "Short text shown with the session code, for example the cinema name. Do not use personal data." },
  viewers_blocked: { label: "Block new viewers", hint: "When on, new viewer authorizations are rejected. Existing sessions continue until they end or are terminated." },
  storage_hls_dir: { label: "HLS streaming files folder", hint: "Prepared HLS renditions are stored here. Changing it moves existing HLS files immediately if no preparation job is running and the target folder has no name conflicts." },
  storage_backup_dir: { label: "Backups folder", hint: "Database backups are written here." },
  log_retention_days: { label: "Keep system logs for (days)", hint: "Older log rows are removed by daily maintenance." },
  session_retention_days: { label: "Keep ended session records for (days)", hint: "Older ended session rows are removed by daily maintenance. Daily analytics aggregates stay." },
  auto_backup_enabled: { label: "Create a daily database backup automatically", hint: "Maintenance creates one backup per day when the backend starts or runs its daily check." },
  app_theme: { label: "Interface theme", hint: "Dark uses black and grey. Light uses white and blue." },
  app_language: { label: "Interface language", hint: "English is the only bundled language. The setting is stored for future language packs." },
  app_notifications: { label: "Show in-app notifications", hint: "Controls whether CinemaCast shows status toasts. Errors still appear inline." },
  app_reopen_last_page: { label: "Reopen the last page at startup", hint: "Returns to the last page used in the previous session when it is safe to do so." },
};

const SECTIONS: Array<{ id: string; title: string; description: string; icon: typeof Server; keys: string[] }> = [
  {
    id: "streaming",
    title: "Streaming",
    description: "Quality, duration and viewer limits for HLS playback.",
    icon: SlidersHorizontal,
    keys: ["streaming_default_quality", "streaming_max_quality", "streaming_hls_segment_seconds", "streaming_max_viewers", "streaming_session_duration_minutes", "streaming_idle_timeout_seconds", "streaming_auto_expire_idle", "streaming_live_mode", "billing_viewer_identity"],
  },
  {
    id: "server",
    title: "Server & network",
    description: "Port, viewer interface and network allow-list. Interface changes end sessions and revoke QR links.",
    icon: Server,
    keys: ["server_port", "network_interface", "allowed_subnets", "auto_start_server"],
  },
  {
    id: "security",
    title: "Security & watermark",
    description: "Access lifetimes, rate limits, watermarks and the viewer block switch.",
    icon: ShieldCheck,
    keys: ["security_qr_token_minutes", "security_max_sessions_per_device", "security_rate_limit_attempts", "security_rate_limit_window_seconds", "security_watermark_enabled", "security_watermark_label", "viewers_blocked"],
  },
  {
    id: "storage",
    title: "Storage, retention & backups",
    description: "Move streaming files or backups, set retention windows and control automatic backups.",
    icon: HardDrive,
    keys: ["storage_hls_dir", "storage_backup_dir", "auto_backup_enabled", "log_retention_days", "session_retention_days"],
  },
  {
    id: "application",
    title: "Application",
    description: "Theme, language, notifications and startup behaviour for this desktop app.",
    icon: Palette,
    keys: ["app_theme", "app_language", "app_notifications", "app_reopen_last_page"],
  },
];

const CHOICE_LABELS: Record<string, string> = {
  auto: "Auto",
  "360p": "360p",
  "480p": "480p",
  "720p": "720p",
  "1080p": "1080p",
  dark: "Dark (black and grey)",
  light: "Light (white and blue)",
  en: "English (only bundled language)",
  device_ip: "Device + IP address",
  device: "Device cookie only",
};

const SECTION_ICON_TONE: Record<string, string> = {
  streaming: "border-accent/20 bg-accent/[0.08] text-accent",
  server: "border-accent/20 bg-accent/[0.08] text-accent",
  security: "border-success/20 bg-success/[0.08] text-success",
  storage: "border-accent-2/25 bg-accent-2/[0.1] text-accent-2",
  application: "border-warning/20 bg-warning/[0.08] text-warning",
};

export default function SettingsPage() {
  const { applyThemeLocal, setNotificationsLocal, refreshHalls, bumpServerTick, halls } = useApp();
  const { push } = useToast();
  const settings = usePolling(() => api<SettingsResponse>("/api/settings"), [], { intervalMs: 20000 });
  const network = usePolling(() => api<NetworkStatus>("/api/network/status"), [], { intervalMs: 15000 });
  const backups = usePolling(() => api<{ items: BackupItem[]; backup_dir: string }>("/api/backups"), [], { intervalMs: 0 });
  const data = settings.data;

  const [draft, setDraft] = useState<Record<string, any> | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmNetwork, setConfirmNetwork] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [dbPath, setDbPath] = useState("");
  const [confirmDb, setConfirmDb] = useState(false);
  const [dbBusy, setDbBusy] = useState(false);

  useEffect(() => {
    if (data && !dbPath) setDbPath(data.runtime.configured_db_path);
  }, [data, dbPath]);

  const values: Record<string, any> = draft ?? data?.values ?? {};
  const specs = data?.specs ?? {};

  const dirtyKeys = useMemo(() => {
    if (!draft || !data) return [];
    return Object.keys(data.values).filter((key) => JSON.stringify(draft[key]) !== JSON.stringify(data.values[key]));
  }, [draft, data]);

  const setValue = (key: string, value: any) => {
    setDraft((previous) => ({ ...(previous ?? data?.values ?? {}), [key]: value }));
  };

  const usableInterfaces = useMemo(() => (network.data?.interfaces ?? []).filter((item) => !item.is_loopback && item.is_up), [network.data]);

  const save = async () => {
    if (!data || !draft || dirtyKeys.length === 0) return;
    setSaving(true);
    try {
      const updates: Record<string, any> = {};
      for (const key of dirtyKeys) updates[key] = draft[key];
      const response = await api<SettingsResponse>("/api/settings", { method: "PUT", body: { updates } });
      settings.setData(response);
      setDraft(null);
      setConfirmNetwork(false);

      applyThemeLocal(response.values.app_theme);
      setNotificationsLocal(response.values.app_notifications !== false);
      try {
        window.localStorage.setItem("cinemacast.openLastPage", response.values.app_reopen_last_page === false ? "0" : "1");
      } catch {
        /* ignore */
      }

      const result = response.result ?? {};
      const notes: string[] = [];
      if (result.network_binding?.changed) notes.push(`${result.network_binding.sessions_ended ?? 0} session(s) ended and ${result.network_binding.qr_revoked ?? 0} QR link(s) revoked because the viewer interface changed.`);
      if (result.hls_moved) notes.push("Existing HLS files were moved to the new folder.");
      if (result.sessions_ended_by_subnet_change) notes.push(`${result.sessions_ended_by_subnet_change} session(s) outside the new allowed networks were ended.`);
      if (response.runtime.restart_required) notes.push("A backend restart is required to apply the port or database change.");
      push({
        title: "Settings saved",
        message: notes.length ? notes.join(" ") : `${dirtyKeys.length} setting${dirtyKeys.length === 1 ? "" : "s"} updated.`,
        tone: notes.length ? "warning" : "success",
      });
      network.refresh();
      backups.refresh();
      refreshHalls();
      bumpServerTick();
    } catch (error) {
      push({ title: "Could not save settings", message: errorMessage(error), tone: "danger" });
      setConfirmNetwork(false);
    } finally {
      setSaving(false);
    }
  };

  const requestSave = () => {
    if (dirtyKeys.length === 0) return;
    if (dirtyKeys.includes("network_interface")) {
      setConfirmNetwork(true);
      return;
    }
    void save();
  };

  const restart = async () => {
    setRestarting(true);
    try {
      await restartBackend();
      push({ title: "Backend restarted", message: "CinemaCast is reloading with the new runtime configuration.", tone: "success" });
      window.setTimeout(() => window.location.reload(), 600);
    } catch (error) {
      setRestarting(false);
      push({ title: "Backend restart failed", message: errorMessage(error), tone: "danger" });
    }
  };

  const createBackup = async () => {
    setBackupBusy(true);
    try {
      const result = await api<{ name: string; size_bytes: number; created_at: string }>("/api/backups", { method: "POST" });
      backups.refresh();
      settings.refresh();
      push({ title: "Backup created", message: `${result.name} (${bytes(result.size_bytes)}) was saved to the backups folder.`, tone: "success" });
    } catch (error) {
      push({ title: "Backup failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setBackupBusy(false);
    }
  };

  const moveDatabase = async () => {
    const target = dbPath.trim();
    if (!target) {
      push({ title: "Enter a database file path", message: "Use an absolute path that ends with .db, .sqlite or .sqlite3.", tone: "warning" });
      return;
    }
    setDbBusy(true);
    try {
      const response = await api<{ prepared: boolean; restart_required: boolean; configured_db_path: string; message: string }>("/api/settings/database-path", { method: "PUT", body: { path: target } });
      setConfirmDb(false);
      setDbPath(response.configured_db_path);
      settings.refresh();
      push({ title: response.prepared ? "Database copied" : "Database location unchanged", message: response.message, tone: response.restart_required ? "warning" : "accent" });
    } catch (error) {
      setConfirmDb(false);
      push({ title: "Could not move database", message: errorMessage(error), tone: "danger" });
    } finally {
      setDbBusy(false);
    }
  };

  if (!data && settings.loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Loading settings…
      </div>
    );
  }

  if (!data) {
    return (
      <>
        <PageHeader title="Settings" description="Configure streaming, security, storage and application behaviour." />
        <ErrorBanner message={settings.error ? errorMessage(settings.error) : "No settings are available."} onRetry={settings.refresh} />
      </>
    );
  }

  const meta = data.meta;
  const runtime = data.runtime;
  const storage = data.storage;
  const disk = storage.disk ?? { total_bytes: 0, used_bytes: 0, free_bytes: 0, percent_used: 0 };

  const renderField = (key: string) => {
    const info = FIELD_INFO[key] ?? { label: key.replace(/_/g, " ") };
    const spec = specs[key] ?? { kind: "str", extra: {} };
    const value = values[key];
    const kind = spec.kind as string;
    const extra = spec.extra ?? {};

    if (key === "network_interface") {
      return (
        <Field key={key} label={info.label} hint={<>{info.hint} Current viewer address: <span className="font-mono text-[11px] text-accent">{network.data?.preferred ? `${network.data.preferred.address}:${network.data.port}` : "not available"}</span>.</>} className="xl:col-span-2">
          <Select value={String(value ?? "")} onChange={(event) => setValue(key, event.target.value)}>
            <option value="">Automatic · {network.data?.preferred ? `preferred (${network.data.preferred.name})` : "no active adapter"}</option>
            {usableInterfaces.map((item) => (
              <option key={item.name} value={item.name}>
                {item.name} — {item.address}
              </option>
            ))}
          </Select>
        </Field>
      );
    }

    if (key === "allowed_subnets") {
      return (
        <Field key={key} label={info.label} hint={info.hint} className="xl:col-span-2">
          <Textarea rows={3} value={String(value ?? "")} onChange={(event) => setValue(key, event.target.value)} placeholder="192.168.10.0/24, 192.168.20.0/24" spellCheck={false} className="font-mono text-xs" />
        </Field>
      );
    }

    if (key === "storage_hls_dir" || key === "storage_backup_dir") {
      const defaultPath = key === "storage_hls_dir" ? meta.default_hls_dir : meta.default_backup_dir;
      return (
        <Field key={key} label={info.label} hint={<>{info.hint} Default: <span className="break-all font-mono text-[10.5px]">{defaultPath}</span></>} className="xl:col-span-2">
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input value={String(value ?? "")} onChange={(event) => setValue(key, event.target.value)} spellCheck={false} className="font-mono text-xs" />
            <Button variant="secondary" icon={RotateCcw} onClick={() => setValue(key, defaultPath)} className="shrink-0">
              Use default
            </Button>
          </div>
        </Field>
      );
    }

    if (kind === "bool") {
      return (
        <div key={key} className="rounded-xl border border-white/[0.055] bg-card-2/55 px-4 py-3.5">
          <Toggle checked={Boolean(value)} onChange={(next) => setValue(key, next)} label={info.label} description={info.hint} />
        </div>
      );
    }

    if (kind === "choice") {
      const choices: string[] = extra.choices ?? [];
      return (
        <Field key={key} label={info.label} hint={info.hint}>
          <Select value={String(value ?? "")} onChange={(event) => setValue(key, event.target.value)}>
            {choices.map((choice) => (
              <option key={choice} value={choice}>
                {CHOICE_LABELS[choice] ?? choice}
              </option>
            ))}
          </Select>
        </Field>
      );
    }

    if (kind === "int") {
      return (
        <Field key={key} label={info.label} hint={<>{info.hint} Range: {extra.min}–{extra.max}.</>}>
          <Input
            type="number"
            min={extra.min}
            max={extra.max}
            step={1}
            value={value ?? ""}
            onChange={(event) => setValue(key, event.target.value === "" ? "" : Number(event.target.value))}
          />
        </Field>
      );
    }

    return (
      <Field key={key} label={info.label} hint={info.hint}>
        <Input value={String(value ?? "")} maxLength={extra.max ?? 256} onChange={(event) => setValue(key, event.target.value)} />
      </Field>
    );
  };

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow="Configuration"
        title="Settings"
        description="Real backend settings stored in the local database. Changes apply when you save. Port and database relocation need a backend restart, and changing the viewer interface ends active sessions and revokes QR links."
        actions={
          <>
            {dirtyKeys.length > 0 ? <Badge tone="warning" dot>{dirtyKeys.length} unsaved change{dirtyKeys.length === 1 ? "" : "s"}</Badge> : <Badge tone="neutral">No unsaved changes</Badge>}
            <Button variant="ghost" icon={RotateCcw} disabled={dirtyKeys.length === 0 || saving} onClick={() => setDraft(null)}>
              Discard
            </Button>
            <Button variant="primary" icon={Save} loading={saving} disabled={dirtyKeys.length === 0 || saving} onClick={requestSave}>
              Save changes
            </Button>
          </>
        }
      />

      {settings.error ? <ErrorBanner message={`Settings refresh failed: ${errorMessage(settings.error)}`} onRetry={settings.refresh} /> : null}

      {/* Restart banner */}
      {runtime.restart_required ? (
        <div className="flex flex-col gap-4 rounded-2xl border border-warning/30 bg-warning/[0.07] px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <RefreshCw className={cn("mt-0.5 h-5 w-5 shrink-0 text-warning", restarting && "animate-spin")} />
            <div>
              <h2 className="font-display text-[15px] font-semibold text-ink">Backend restart required</h2>
              <p className="mt-1 text-[12.5px] leading-relaxed text-warning">
                The saved configuration needs a restart to take effect.
                {runtime.configured_port !== runtime.active_port ? ` Port: active ${runtime.active_port} → configured ${runtime.configured_port}.` : ""}
                {runtime.configured_db_path !== runtime.active_db_path ? ` Database: active path → new path.` : ""}
              </p>
              {!isTauriRuntime() ? <p className="mt-1 text-[11.5px] leading-relaxed text-muted">Restart the backend process manually in browser development mode.</p> : null}
            </div>
          </div>
          {isTauriRuntime() ? (
            <Button variant="primary" icon={RefreshCw} loading={restarting} onClick={() => void restart()} className="shrink-0">
              Restart backend now
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Runtime summary strip */}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {[
          { label: "Active port", value: String(runtime.active_port), sub: `Configured ${runtime.configured_port} · bind ${runtime.bind_host}` },
          { label: "Database schema", value: `v${(storage as any).schema_version ?? 1}`, sub: bytes(storage.database_bytes) + " database" },
          { label: "Free disk space", value: bytes(disk.free_bytes), sub: `${disk.percent_used}% of ${bytes(disk.total_bytes)} used` },
          { label: "Halls", value: String(halls.length), sub: "Configured cinema halls" },
        ].map((item) => (
          <div key={item.label} className="panel px-4 py-3.5">
            <div className="text-[10px] font-medium uppercase tracking-[0.11em] text-muted/75">{item.label}</div>
            <div className="mt-1.5 font-display text-[21px] font-semibold leading-none text-ink">{item.value}</div>
            <div className="mt-1.5 truncate text-[11px] text-muted">{item.sub}</div>
          </div>
        ))}
      </div>

      {SECTIONS.map((section) => {
        const Icon = section.icon;
        return (
          <Card key={section.id} className="p-5 sm:p-6">
            <div className="mb-5 flex items-start gap-3">
              <div className={cn("flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border", SECTION_ICON_TONE[section.id])}>
                <Icon className="h-4 w-4" />
              </div>
              <div>
                <h2 className="font-display text-[17px] font-semibold tracking-[-0.012em]">{section.title}</h2>
                <p className="mt-0.5 text-xs leading-relaxed text-muted">{section.description}</p>
              </div>
            </div>
            <div className={cn("grid grid-cols-1 gap-x-5 gap-y-4", section.id === "streaming" || section.id === "security" ? "md:grid-cols-2 xl:grid-cols-3" : "md:grid-cols-2")}>
              {section.keys.map((key) => renderField(key))}
            </div>
            {section.id === "server" ? (
              <InlineNote tone="accent" icon={Wifi} className="mt-4">
                Admin API request protection uses the local token stored in the CinemaCast data folder. CinemaCast does not modify router administration, DHCP, VLANs or access points; use the Network Manager page for adapter binding, subnet rules and calibration.
              </InlineNote>
            ) : null}
            {section.id === "storage" ? (
              <div className="mt-4 grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-3 xl:grid-cols-6">
                {[
                  ["HLS files", storage.hls_bytes],
                  ["Thumbnails", storage.thumbnails_bytes],
                  ["Backups", storage.backups_bytes],
                  ["Database", storage.database_bytes],
                  ["Temporary files", storage.temp_bytes],
                  ["Free disk", disk.free_bytes],
                ].map(([label, value]) => (
                  <div key={String(label)} className="rounded-xl border border-white/[0.055] bg-card-2/55 px-3 py-2.5">
                    <div className="text-[10px] font-medium uppercase tracking-[0.09em] text-muted/70">{label}</div>
                    <div className="mt-1 font-medium text-ink/80">{bytes(Number(value || 0))}</div>
                  </div>
                ))}
              </div>
            ) : null}
          </Card>
        );
      })}

      {/* Database location + backups */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <Card className="p-5 sm:p-6">
          <div className="mb-4 flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/20 bg-accent/[0.08] text-accent"><Database className="h-4 w-4" /></div>
            <div>
              <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Database location</h2>
              <p className="mt-0.5 text-xs leading-relaxed text-muted">Move the SQLite database to another folder. CinemaCast copies the live database safely, then uses the new file after a restart.</p>
            </div>
          </div>
          <div className="rounded-xl border border-white/[0.06] bg-card-2/60 px-4 py-3">
            <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/75">Active database file</div>
            <div className="mt-1.5 break-all font-mono text-[11px] leading-relaxed text-ink/80">{runtime.active_db_path}</div>
            {runtime.configured_db_path !== runtime.active_db_path ? (
              <>
                <div className="mt-3 text-[10px] font-medium uppercase tracking-[0.1em] text-warning/85">Configured for next restart</div>
                <div className="mt-1.5 break-all font-mono text-[11px] leading-relaxed text-warning">{runtime.configured_db_path}</div>
              </>
            ) : null}
          </div>
          <Field label="New database file path" hint="Use an absolute path ending with .db, .sqlite or .sqlite3. The target must not exist yet. The current database is copied; the original file is kept." className="mt-4">
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input value={dbPath} onChange={(event) => setDbPath(event.target.value)} spellCheck={false} className="font-mono text-xs" placeholder="D:\CinemaData\cinemacast.db" />
              <Button variant="secondary" icon={FolderOpen} disabled={dbBusy || dbPath.trim() === runtime.configured_db_path} onClick={() => setConfirmDb(true)} className="shrink-0">
                Move database
              </Button>
            </div>
          </Field>
          <p className="mt-3 text-[11.5px] leading-relaxed text-muted/80">The original database file is not deleted. If the copy fails, the current location stays active.</p>
        </Card>

        <Card className="p-5 sm:p-6">
          <div className="mb-4 flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent-2/25 bg-accent-2/[0.1] text-accent-2"><Archive className="h-4 w-4" /></div>
              <div>
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Database backups</h2>
                <p className="mt-0.5 text-xs leading-relaxed text-muted">Backups contain the database only: halls, movie records, QR records, sessions, logs, analytics and settings. They do not contain movie files, HLS renditions or thumbnails.</p>
              </div>
            </div>
            <Button variant="primary" icon={Archive} loading={backupBusy} onClick={() => void createBackup()} className="shrink-0">
              Create backup
            </Button>
          </div>
          <div className="rounded-xl border border-white/[0.06] bg-card-2/60 px-4 py-3">
            <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/75">Backups folder</div>
            <div className="mt-1.5 break-all font-mono text-[11px] leading-relaxed text-ink/80">{backups.data?.backup_dir ?? storage.backup_dir}</div>
          </div>
          {backups.error ? <ErrorBanner className="mt-3" message={`Could not list backups: ${errorMessage(backups.error)}`} onRetry={backups.refresh} /> : null}
          <div className="mt-3.5 max-h-[230px] space-y-2 overflow-y-auto pr-0.5">
            {!backups.data && backups.loading ? (
              <div className="flex items-center gap-2 py-4 text-xs text-muted"><Spinner className="h-3.5 w-3.5 text-accent" /> Loading backups…</div>
            ) : backups.data && backups.data.items.length > 0 ? (
              backups.data.items.map((item) => (
                <div key={item.name} className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.055] bg-white/[0.02] px-3.5 py-2.5">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[11.5px] text-ink/80">{item.name}</div>
                    <div className="mt-0.5 text-[10.5px] text-muted">{item.modified_at ? dateTime(item.modified_at) : "Unknown date"}</div>
                  </div>
                  <span className="shrink-0 text-[11.5px] font-medium text-muted">{bytes(item.size_bytes)}</span>
                </div>
              ))
            ) : (
              <EmptyState icon={Archive} title="No backups yet" message="Create a backup now, or let the daily automatic backup run when enabled." compact />
            )}
          </div>
          <div className="mt-3.5 flex items-center gap-2 text-[11.5px] text-muted">
            <Lock className="h-3.5 w-3.5 text-muted/70" /> Backups contain settings and operational records. Store them somewhere only staff can read.
          </div>
        </Card>
      </div>

      <InlineNote tone="warning" icon={Info}>
        Changing <span className="font-medium text-ink">Viewer network interface</span> ends active sessions and revokes all QR links. Changing <span className="font-medium text-ink">Allowed viewer networks</span> ends active sessions outside the new ranges on the next check. Changing the <span className="font-medium text-ink">server port</span> or <span className="font-medium text-ink">database location</span> needs a backend restart.
      </InlineNote>

      {/* Sticky-ish save footer */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/[0.07] bg-card-2/80 px-5 py-4">
        <div className="text-xs text-muted">
          {dirtyKeys.length > 0 ? (
            <span><span className="font-medium text-warning">{dirtyKeys.length} unsaved change{dirtyKeys.length === 1 ? "" : "s"}:</span> {dirtyKeys.map((key) => FIELD_INFO[key]?.label ?? key).join(", ")}</span>
          ) : (
            "All changes are saved. Settings refresh automatically every 20 seconds."
          )}
        </div>
        <div className="flex items-center gap-2.5">
          <Button variant="ghost" icon={RotateCcw} disabled={dirtyKeys.length === 0 || saving} onClick={() => setDraft(null)}>
            Discard
          </Button>
          <Button variant="primary" icon={Save} loading={saving} disabled={dirtyKeys.length === 0 || saving} onClick={requestSave}>
            Save changes
          </Button>
        </div>
      </div>

      <ConfirmDialog
        open={confirmNetwork}
        onClose={() => (!saving ? setConfirmNetwork(false) : undefined)}
        onConfirm={() => void save()}
        title="Save settings and change the viewer interface?"
        message={
          <>
            The viewer interface setting changed. Saving ends all active sessions and revokes every QR link in every hall because the viewer address may change. Valid printed QR codes will stop working and must be regenerated.
          </>
        }
        confirmLabel="Save and switch interface"
        tone="warning"
        icon={RefreshCw}
        loading={saving}
      />

      <ConfirmDialog
        open={confirmDb}
        onClose={() => (!dbBusy ? setConfirmDb(false) : undefined)}
        onConfirm={() => void moveDatabase()}
        title="Move the database file?"
        message={
          <>
            CinemaCast will copy the active database to <span className="break-all font-mono text-[12px] text-ink">{dbPath.trim()}</span> and use that file after the next backend restart. The current database file stays where it is. The new file must not exist yet.
          </>
        }
        confirmLabel="Copy database"
        tone="warning"
        icon={Database}
        loading={dbBusy}
      />
    </div>
  );
}
