import { useEffect, useState } from "react";
import { Activity, Ban, Clock3, PauseCircle, PlayCircle, ShieldCheck, Trash2, Users, XCircle } from "lucide-react";
import { api } from "../lib/api";
import { bytes, cn, clock, dateTime, durationWords, errorMessage, timeAgo, titleCase } from "../lib/format";
import type { SessionRow } from "../lib/types";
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
  Input,
  PageHeader,
  Spinner,
  StatCard,
  Toggle,
  useToast,
} from "../components/ui";

interface ViewersResponse {
  sessions: SessionRow[];
  active_count: number;
  paused_count: number;
  blocked: boolean;
  global_limit: number;
  global_active_count: number;
  hall: { id: number; name: string; max_viewers: number } | null;
  effective_limit: number;
}

const END_REASONS: Record<string, string> = {
  operator_terminated: "Terminated by operator",
  expired: "Expired",
  access_revoked: "Access revoked",
  network_revoked: "Network no longer approved",
  server_stopped: "Server stopped",
  movie_changed: "Authorized movie changed",
  movie_unavailable: "Stream unavailable",
  token_reuse: "Token reuse blocked",
  replaced: "Replaced on same device",
  inactive: "Idle timeout",
  user_closed: "Viewer closed page",
  server_restart: "Backend restarted",
  network_changed: "Network binding changed",
};

export default function Viewers() {
  const { hallId, hall, refreshHalls, serverTick } = useApp();
  const { push } = useToast();

  const viewers = usePolling(
    () => (hallId ? api<ViewersResponse>("/api/viewers", { query: { hall_id: hallId, include_ended: true } }) : Promise.reject(new Error("No hall selected."))),
    [hallId, serverTick],
    { intervalMs: 2000, enabled: hallId !== null },
  );
  const data = viewers.data;

  const [blockBusy, setBlockBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [limitDraft, setLimitDraft] = useState("");
  const [limitBusy, setLimitBusy] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  useEffect(() => {
    if (data?.hall) setLimitDraft(String(data.hall.max_viewers));
  }, [data?.hall?.id, data?.hall?.max_viewers]);

  const toggleBlock = async (next: boolean) => {
    setBlockBusy(true);
    try {
      await api("/api/viewers/block", { method: "POST", body: { blocked: next } });
      viewers.refresh();
      push({
        title: next ? "New viewers blocked" : "New viewers allowed",
        message: next ? "Scans from new viewers are rejected. Existing sessions continue until they end." : "New viewers can join again while they are within the hall and global limits.",
        tone: next ? "warning" : "success",
      });
    } catch (error) {
      push({ title: "Could not change viewer access", message: errorMessage(error), tone: "danger" });
    } finally {
      setBlockBusy(false);
    }
  };

  const saveLimit = async () => {
    if (!hallId) return;
    const value = Number(limitDraft);
    if (!Number.isInteger(value) || value < 1 || value > 500) {
      push({ title: "Invalid viewer limit", message: "Enter a whole number between 1 and 500.", tone: "warning" });
      return;
    }
    setLimitBusy(true);
    try {
      const response = await api<{ max_viewers: number; effective_limit: number }>("/api/viewers/limit", { method: "PUT", body: { hall_id: hallId, max_viewers: value } });
      await refreshHalls();
      viewers.refresh();
      push({ title: "Viewer limit updated", message: `Hall limit is ${response.max_viewers}. Effective limit for this hall is ${response.effective_limit}, after the global cap. Existing sessions are not disconnected.`, tone: "success" });
    } catch (error) {
      push({ title: "Could not update viewer limit", message: errorMessage(error), tone: "danger" });
    } finally {
      setLimitBusy(false);
    }
  };

  const terminateOne = async (session: SessionRow) => {
    setBusyId(session.id);
    try {
      await api(`/api/viewers/${session.id}/terminate`, { method: "POST" });
      viewers.refresh();
      push({ title: "Session terminated", message: `${session.id} was ended. The viewer's phone will show that staff ended the session.`, tone: "warning" });
    } catch (error) {
      push({ title: "Could not terminate session", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusyId(null);
    }
  };

  const terminateAll = async () => {
    if (!hallId) return;
    setBulkBusy(true);
    try {
      const response = await api<{ terminated: number }>("/api/viewers/terminate-all", { method: "POST", body: { hall_id: hallId } });
      viewers.refresh();
      setConfirmAll(false);
      push({ title: "All sessions terminated", message: `${response.terminated} active session${response.terminated === 1 ? "" : "s"} in ${hall?.name ?? "this hall"} ended. QR links stay valid for new viewers.`, tone: "warning" });
    } catch (error) {
      push({ title: "Could not terminate sessions", message: errorMessage(error), tone: "danger" });
    } finally {
      setBulkBusy(false);
      setConfirmAll(false);
    }
  };

  const revokeAccess = async () => {
    if (!hallId) return;
    setBulkBusy(true);
    try {
      const response = await api<{ revoked: number }>("/api/viewers/revoke-access", { method: "POST", body: { hall_id: hallId } });
      viewers.refresh();
      setConfirmRevoke(false);
      push({ title: "QR access revoked", message: `${response.revoked} active QR link${response.revoked === 1 ? "" : "s"} revoked. Active viewers were disconnected. Generate a new QR code to allow access again.`, tone: "warning" });
    } catch (error) {
      push({ title: "Could not revoke access", message: errorMessage(error), tone: "danger" });
    } finally {
      setBulkBusy(false);
      setConfirmRevoke(false);
    }
  };

  if (!data && (viewers.loading || !hallId)) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Loading viewer sessions…
      </div>
    );
  }

  if (!data) {
    return (
      <>
        <PageHeader title="Viewer Management" description="Monitor and control live viewing sessions." />
        <ErrorBanner message={viewers.error ? errorMessage(viewers.error) : "No viewer data is available."} onRetry={viewers.refresh} />
      </>
    );
  }

  const activeSessions = data.sessions.filter((session) => session.status !== "ended");
  const endedSessions = data.sessions.filter((session) => session.status === "ended");
  const limitDirty = data.hall ? String(data.hall.max_viewers) !== limitDraft.trim() : false;

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow={`${hall?.cinema_name ?? "Cinema"} · ${hall?.name ?? "Hall"}`}
        title="Viewer Management"
        description="See who is connected to the selected hall, watch playback and network status, and act immediately. Only operational session data is shown; CinemaCast does not collect customer identities."
        actions={
          <>
            {data.blocked ? <Badge tone="warning" dot pulse>New viewers blocked</Badge> : <Badge tone="success" dot pulse={data.active_count > 0}>{data.active_count > 0 ? "Viewers connected" : "Waiting for viewers"}</Badge>}
            <Button variant="danger" icon={Ban} disabled={bulkBusy} onClick={() => setConfirmRevoke(true)}>
              Revoke QR access
            </Button>
          </>
        }
      />

      {viewers.error ? <ErrorBanner message={`Live refresh failed: ${errorMessage(viewers.error)}`} onRetry={viewers.refresh} /> : null}

      <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
        <StatCard label="Active in this hall" value={data.active_count} sub={`${data.paused_count} paused · limit ${data.effective_limit}`} icon={Users} tone="accent" />
        <StatCard label="Active in all halls" value={data.global_active_count} sub={`Global limit ${data.global_limit} viewers`} icon={Activity} tone="violet" />
        <StatCard label="Hall viewer limit" value={data.effective_limit} sub={`Hall setting ${data.hall?.max_viewers ?? "—"} · global cap ${data.global_limit}`} icon={ShieldCheck} tone="success" />
        <StatCard label="New viewers" value={data.blocked ? "Blocked" : "Allowed"} sub={data.blocked ? "Scans from new viewers are rejected" : "New scans can join within limits"} icon={data.blocked ? XCircle : PlayCircle} tone={data.blocked ? "warning" : "accent"} />
      </div>

      {/* Controls */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card className="p-5">
          <h3 className="font-display text-[15px] font-semibold tracking-[-0.01em]">New viewer access</h3>
          <p className="mb-4 mt-0.5 text-xs leading-relaxed text-muted">A quick switch for busy moments.</p>
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-4 py-3.5">
            <Toggle
              checked={data.blocked}
              disabled={blockBusy}
              onChange={(value) => void toggleBlock(value)}
              label="Temporarily block new viewers"
              description="Existing sessions keep watching. New scans receive “New viewers are temporarily blocked”."
            />
          </div>
        </Card>

        <Card className="p-5">
          <h3 className="font-display text-[15px] font-semibold tracking-[-0.01em]">Hall viewer limit</h3>
          <p className="mb-4 mt-0.5 text-xs leading-relaxed text-muted">The effective limit is the lower of this value and the global cap ({data.global_limit}).</p>
          <div className="flex items-end gap-2.5">
            <Field label={`Maximum viewers for ${data.hall?.name ?? "this hall"}`} className="flex-1">
              <Input type="number" min={1} max={500} step={1} value={limitDraft} onChange={(event) => setLimitDraft(event.target.value)} />
            </Field>
            <Button variant="primary" loading={limitBusy} disabled={!limitDirty || limitBusy} onClick={() => void saveLimit()} className="mb-[1px]">
              Save limit
            </Button>
          </div>
          <p className="mt-2.5 text-[11.5px] leading-relaxed text-muted">Changing the limit does not disconnect current viewers. New viewers are blocked when the active count reaches the effective limit.</p>
        </Card>

        <Card className="p-5">
          <h3 className="font-display text-[15px] font-semibold tracking-[-0.01em]">Session controls</h3>
          <p className="mb-4 mt-0.5 text-xs leading-relaxed text-muted">Bulk actions for the selected hall only.</p>
          <div className="flex flex-col gap-2.5">
            <Button variant="danger" icon={Trash2} disabled={data.active_count === 0 || bulkBusy} onClick={() => setConfirmAll(true)} className="justify-start">
              Terminate all sessions in {data.hall?.name ?? "hall"} ({data.active_count})
            </Button>
            <Button variant="secondary" icon={Ban} disabled={bulkBusy} onClick={() => setConfirmRevoke(true)} className="justify-start">
              Revoke QR access for {data.hall?.name ?? "hall"}
            </Button>
          </div>
          <p className="mt-3 text-[11.5px] leading-relaxed text-muted">Terminating sessions keeps the QR link valid for new viewers. Revoking QR access ends sessions and requires a new QR code.</p>
        </Card>
      </div>

      {/* Sessions table */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-4 pt-5">
          <div>
            <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Viewing sessions</h2>
            <p className="mt-0.5 text-xs text-muted">Live sessions refresh every 2 seconds. Ended sessions are kept for troubleshooting until the retention policy removes them.</p>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted">
            <span className="inline-flex items-center gap-1.5"><span className="h-1.5 w-1.5 rounded-full bg-success" /> {activeSessions.length} live</span>
            <span className="text-muted/40">·</span>
            <span>{endedSessions.length} ended</span>
          </div>
        </div>

        {data.sessions.length === 0 ? (
          <EmptyState icon={Users} title="No viewing sessions yet" message="When a viewer scans the active QR code on the cinema network, the session appears here with connection, playback and network status." compact />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1220px] text-left text-[12.5px]">
              <thead>
                <tr className="border-y border-white/[0.055] bg-white/[0.018] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                  <th className="px-5 py-3 font-medium">Session</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Movie</th>
                  <th className="px-4 py-3 font-medium">Connection</th>
                  <th className="px-4 py-3 font-medium">Playback</th>
                  <th className="px-4 py-3 font-medium">Network</th>
                  <th className="px-4 py-3 font-medium">Quality</th>
                  <th className="px-4 py-3 font-medium">Data</th>
                  <th className="px-4 py-3 font-medium">Last activity</th>
                  <th className="px-5 py-3 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {data.sessions.map((session) => {
                  const ended = session.status === "ended";
                  const paused = session.status === "paused" || session.playback_state === "paused";
                  return (
                    <tr key={session.id} className={cn("border-b border-white/[0.04] last:border-0 transition-colors hover:bg-white/[0.022]", ended && "opacity-60")}>
                      <td className="px-5 py-3.5">
                        <div className="font-mono text-[11.5px] text-accent">{session.id}</div>
                        <div className="mt-0.5 text-[11px] text-muted">{session.device}</div>
                      </td>
                      <td className="px-4 py-3.5">
                        {ended ? (
                          <Badge tone="neutral">Ended</Badge>
                        ) : paused ? (
                          <Badge tone="warning" dot>Paused</Badge>
                        ) : (
                          <Badge tone="success" dot pulse>Live</Badge>
                        )}
                        {ended && session.end_reason ? <div className="mt-1 text-[10.5px] text-muted">{END_REASONS[session.end_reason] ?? titleCase(session.end_reason)}</div> : null}
                      </td>
                      <td className="max-w-[210px] px-4 py-3.5">
                        <div className="truncate font-medium text-ink/80" title={session.movie_title}>{session.movie_title}</div>
                        <div className="mt-0.5 truncate text-[11px] text-muted">{session.hall_name}</div>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="whitespace-nowrap text-ink/80">{dateTime(session.started_at)}</div>
                        <div className="mt-0.5 font-mono text-[11px] text-muted">{durationWords(session.duration_seconds)}</div>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="flex items-center gap-1.5 text-ink/80">
                          {paused ? <PauseCircle className="h-3.5 w-3.5 text-warning" /> : <PlayCircle className="h-3.5 w-3.5 text-accent" />}
                          <span>{ended ? titleCase(session.end_reason ?? "ended") : titleCase(session.playback_state)}</span>
                        </div>
                        <div className="mt-0.5 font-mono text-[10.5px] text-muted">
                          {session.playback_duration > 0 ? `${clock(session.playback_position)} / ${clock(session.playback_duration)}` : "No playback data"}
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <Badge tone={session.network_ok ? "success" : "danger"}>{session.network_ok ? "Approved" : "Not approved"}</Badge>
                        <div className="mt-1 font-mono text-[10.5px] text-muted">{session.client_ip}</div>
                      </td>
                      <td className="px-4 py-3.5 font-mono text-[11.5px] text-ink/80">{session.playback_quality || "Auto"}</td>
                      <td className="px-4 py-3.5">
                        <div className="text-ink/80">{bytes(session.bytes_sent)}</div>
                        <div className="mt-0.5 font-mono text-[10.5px] text-muted">{ended ? "settled" : `${session.last_bandwidth_kbps.toFixed(0)} kbps now`}</div>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="inline-flex items-center gap-1.5 text-ink/80">
                          <Clock3 className="h-3.5 w-3.5 text-muted/70" /> {ended ? (session.ended_at ? dateTime(session.ended_at) : "—") : timeAgo(session.last_seen_at)}
                        </div>
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        {!ended ? (
                          <Button variant="danger" size="sm" loading={busyId === session.id} onClick={() => void terminateOne(session)}>
                            Terminate
                          </Button>
                        ) : (
                          <span className="text-[11px] text-muted/60">No action</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <ConfirmDialog
        open={confirmAll}
        onClose={() => (!bulkBusy ? setConfirmAll(false) : undefined)}
        onConfirm={() => void terminateAll()}
        title="Terminate all sessions in this hall?"
        message={
          <>
            This ends all <span className="font-medium text-ink">{data.active_count}</span> active viewing session{data.active_count === 1 ? "" : "s"} in {data.hall?.name ?? "this hall"}. Viewers will see that the session was ended. Current QR links remain valid, so viewers can scan again and start new sessions.
          </>
        }
        confirmLabel="Terminate all sessions"
        tone="danger"
        icon={Trash2}
        loading={bulkBusy}
      />

      <ConfirmDialog
        open={confirmRevoke}
        onClose={() => (!bulkBusy ? setConfirmRevoke(false) : undefined)}
        onConfirm={() => void revokeAccess()}
        title="Revoke QR access for this hall?"
        message={
          <>
            This revokes every active QR link for <span className="font-medium text-ink">{data.hall?.name ?? "this hall"}</span> and ends its active viewing sessions. Printed QR codes stop working immediately. You must generate a new QR code before viewers can join again.
          </>
        }
        confirmLabel="Revoke access"
        tone="danger"
        icon={Ban}
        loading={bulkBusy}
      />
    </div>
  );
}
