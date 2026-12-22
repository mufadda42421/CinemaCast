import { useEffect, useState } from "react";
import { Download, Eye, FilterX, RefreshCw, ScrollText, Search, Trash2 } from "lucide-react";
import { api, downloadFromApi } from "../lib/api";
import { cn, dateTime, errorMessage } from "../lib/format";
import type { LogEntry } from "../lib/types";
import { useDebouncedValue, usePolling } from "../hooks/useApi";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Input,
  Modal,
  PageHeader,
  Select,
  Spinner,
  useToast,
} from "../components/ui";

interface LogsResponse {
  items: LogEntry[];
  total: number;
  limit: number;
  offset: number;
  categories: string[];
}

const LEVEL_TONE: Record<string, "accent" | "warning" | "danger" | "neutral"> = {
  DEBUG: "neutral",
  INFO: "accent",
  WARNING: "warning",
  ERROR: "danger",
};

const PAGE_SIZE = 50;

export default function Logs() {
  const { push } = useToast();
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search, 350);
  const [level, setLevel] = useState("");
  const [category, setCategory] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<LogEntry | null>(null);
  const [exporting, setExporting] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  const filters = { q: debouncedSearch, level, category, date_from: dateFrom, date_to: dateTo };

  useEffect(() => {
    setOffset(0);
  }, [debouncedSearch, level, category, dateFrom, dateTo]);

  const logs = usePolling(
    () => api<LogsResponse>("/api/logs", { query: { ...filters, limit: PAGE_SIZE, offset } }),
    [debouncedSearch, level, category, dateFrom, dateTo, offset],
    { intervalMs: 5000 },
  );
  const data = logs.data;
  const hasFilters = Boolean(search || level || category || dateFrom || dateTo);
  const pageStart = data && data.total > 0 ? data.offset + 1 : 0;
  const pageEnd = data ? Math.min(data.offset + data.items.length, data.total) : 0;

  const resetFilters = () => {
    setSearch("");
    setLevel("");
    setCategory("");
    setDateFrom("");
    setDateTo("");
  };

  const exportCsv = async () => {
    setExporting(true);
    try {
      await downloadFromApi("/api/logs/export", "cinemacast-logs.csv", filters);
      push({ title: "Logs exported", message: "The CSV file includes all log rows that match the current filters, up to 20,000 rows.", tone: "success" });
    } catch (error) {
      push({ title: "Export failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setExporting(false);
    }
  };

  const clearLogs = async () => {
    setClearing(true);
    try {
      const response = await api<{ cleared: number }>("/api/logs", { method: "DELETE", query: { confirm: true } });
      setConfirmClear(false);
      setOffset(0);
      logs.refresh();
      push({ title: "Logs cleared", message: `${response.cleared} log entr${response.cleared === 1 ? "y was" : "ies were"} permanently removed. New events will be recorded from now on.`, tone: "warning" });
    } catch (error) {
      push({ title: "Could not clear logs", message: errorMessage(error), tone: "danger" });
      setConfirmClear(false);
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="animate-in space-y-5">
      <PageHeader
        eyebrow="Audit trail"
        title="System Logs"
        description="Real operational events from the backend: server lifecycle, movie selection, transcoding, QR generation, sessions, network errors and authentication failures. Access tokens, session tokens and credentials are never written to logs."
        actions={
          <>
            <Button variant="secondary" icon={RefreshCw} loading={logs.refreshing} onClick={logs.refresh}>
              Refresh
            </Button>
            <Button variant="secondary" icon={Download} loading={exporting} onClick={() => void exportCsv()}>
              Export CSV
            </Button>
            <Button variant="danger" icon={Trash2} disabled={!data || data.total === 0} onClick={() => setConfirmClear(true)}>
              Clear logs
            </Button>
          </>
        }
      />

      <Card className="p-4">
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-[minmax(220px,1.4fr)_0.7fr_0.9fr_0.8fr_0.8fr_auto]">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted/60" />
            <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search messages, details, session ID…" className="pl-10" aria-label="Search logs" />
          </div>
          <Select value={level} onChange={(event) => setLevel(event.target.value)} aria-label="Filter by log level">
            <option value="">All levels</option>
            <option value="DEBUG">Debug</option>
            <option value="INFO">Info</option>
            <option value="WARNING">Warning</option>
            <option value="ERROR">Error</option>
          </Select>
          <Select value={category} onChange={(event) => setCategory(event.target.value)} aria-label="Filter by category">
            <option value="">All categories</option>
            {(data?.categories ?? []).map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </Select>
          <Input type="date" value={dateFrom} max={dateTo || undefined} onChange={(event) => setDateFrom(event.target.value)} aria-label="From date" />
          <Input type="date" value={dateTo} min={dateFrom || undefined} onChange={(event) => setDateTo(event.target.value)} aria-label="To date" />
          <Button variant="ghost" icon={FilterX} disabled={!hasFilters} onClick={resetFilters}>
            Reset
          </Button>
        </div>
      </Card>

      {logs.error ? <ErrorBanner message={`Log refresh failed: ${errorMessage(logs.error)}`} onRetry={logs.refresh} /> : null}

      <Card className="overflow-hidden">
        {!data && logs.loading ? (
          <div className="flex items-center justify-center py-24 text-muted">
            <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Loading system logs…
          </div>
        ) : !data || data.items.length === 0 ? (
          <EmptyState
            icon={ScrollText}
            title={hasFilters ? "No logs match these filters" : "No log entries"}
            message={hasFilters ? "Try a different search term, level, category or date range." : "CinemaCast records server starts, movie changes, QR generation and viewer sessions here."}
            action={hasFilters ? <Button variant="secondary" icon={FilterX} onClick={resetFilters}>Reset filters</Button> : undefined}
            compact
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[960px] text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-white/[0.055] bg-white/[0.018] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                  <th className="px-5 py-3 font-medium">Time</th>
                  <th className="px-4 py-3 font-medium">Level</th>
                  <th className="px-4 py-3 font-medium">Category</th>
                  <th className="px-4 py-3 font-medium">Message</th>
                  <th className="px-4 py-3 font-medium">Session</th>
                  <th className="px-5 py-3 text-right font-medium">Details</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((entry) => (
                  <tr key={entry.id} onClick={() => setSelected(entry)} className="cursor-pointer border-b border-white/[0.04] last:border-0 transition-colors hover:bg-white/[0.028]">
                    <td className="whitespace-nowrap px-5 py-3.5 font-mono text-[11px] text-muted">{dateTime(entry.timestamp, true)}</td>
                    <td className="px-4 py-3.5">
                      <Badge tone={LEVEL_TONE[entry.level] ?? "neutral"} dot={entry.level === "ERROR" || entry.level === "WARNING"}>
                        {entry.level}
                      </Badge>
                    </td>
                    <td className="px-4 py-3.5">
                      <span className="rounded-md border border-white/[0.065] bg-white/[0.03] px-2 py-1 font-mono text-[10.5px] text-ink/80">{entry.category}</span>
                    </td>
                    <td className="max-w-[520px] px-4 py-3.5">
                      <p className={cn("truncate", entry.level === "ERROR" ? "text-danger" : entry.level === "WARNING" ? "text-warning" : "text-ink/80")} title={entry.message}>
                        {entry.message}
                      </p>
                    </td>
                    <td className="px-4 py-3.5 font-mono text-[11px] text-accent/85">{entry.session_id || "—"}</td>
                    <td className="px-5 py-3.5 text-right">
                      <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-muted transition-colors group-hover:text-accent">
                        <Eye className="h-3.5 w-3.5" /> View
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {data && data.total > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.055] px-5 py-3.5 text-xs text-muted">
            <span>
              Showing <span className="font-medium text-ink/80">{pageStart}–{pageEnd}</span> of <span className="font-medium text-ink/80">{data.total}</span> entries
            </span>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" disabled={offset <= 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
                Previous
              </Button>
              <span className="px-1.5 font-mono text-[11px] text-muted/80">
                {Math.floor(offset / PAGE_SIZE) + 1} / {Math.max(1, Math.ceil(data.total / PAGE_SIZE))}
              </span>
              <Button variant="secondary" size="sm" disabled={offset + PAGE_SIZE >= data.total} onClick={() => setOffset(offset + PAGE_SIZE)}>
                Next
              </Button>
            </div>
          </div>
        ) : null}
      </Card>

      <Modal
        open={selected !== null}
        onClose={() => setSelected(null)}
        title={`Log entry #${selected?.id ?? ""}`}
        description={selected ? `${dateTime(selected.timestamp, true)} · ${selected.category} · ${selected.level}` : undefined}
        icon={ScrollText}
        size="lg"
        footer={
          <Button variant="secondary" onClick={() => setSelected(null)}>
            Close
          </Button>
        }
      >
        {selected ? (
          <div className="space-y-4">
            <div>
              <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted/70">Message</p>
              <p className="rounded-xl border border-white/[0.06] bg-white/[0.025] px-4 py-3 text-[13px] leading-relaxed text-ink/80">{selected.message}</p>
            </div>
            {selected.session_id ? (
              <div>
                <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted/70">Session</p>
                <p className="font-mono text-xs text-accent">{selected.session_id}</p>
              </div>
            ) : null}
            <div>
              <p className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted/70">Details</p>
              {selected.details && Object.keys(selected.details).length > 0 ? (
                <pre className="max-h-[320px] overflow-auto rounded-xl border border-white/[0.06] bg-card-2 px-4 py-3 font-mono text-[11.5px] leading-relaxed text-ink/80">{JSON.stringify(selected.details, null, 2)}</pre>
              ) : (
                <p className="text-xs text-muted">No extra details were recorded.</p>
              )}
            </div>
            <p className="text-[11px] leading-relaxed text-muted/70">Secrets are removed before a log row is stored. If a value is missing here, it was intentionally not recorded.</p>
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={confirmClear}
        onClose={() => (!clearing ? setConfirmClear(false) : undefined)}
        onConfirm={() => void clearLogs()}
        title="Clear all system logs?"
        message={
          <>
            This permanently deletes all <span className="font-medium text-ink">{data?.total ?? 0}</span> log entr{(data?.total ?? 0) === 1 ? "y" : "ies"}, including entries that do not match the current filters. Session history and analytics are not affected. This cannot be undone.
          </>
        }
        confirmLabel="Clear all logs"
        tone="danger"
        icon={Trash2}
        loading={clearing}
      />
    </div>
  );
}
