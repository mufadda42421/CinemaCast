export function cn(...items: Array<string | false | null | undefined>): string {
  return items.filter(Boolean).join(" ");
}

export function bytes(value: number | null | undefined, digits = 1): string {
  const n = Number(value || 0);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const amount = n / Math.pow(1024, index);
  return `${amount.toFixed(index === 0 ? 0 : amount >= 100 ? 0 : digits)} ${units[index]}`;
}

export function clock(totalSeconds: number | null | undefined): string {
  const value = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(value / 3600);
  const m = Math.floor((value % 3600) / 60);
  const s = value % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function durationWords(totalSeconds: number | null | undefined): string {
  const value = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (value < 60) return `${value}s`;
  const h = Math.floor(value / 3600);
  const m = Math.floor((value % 3600) / 60);
  if (h === 0) return `${m}m`;
  if (h >= 24) {
    const d = Math.floor(h / 24);
    const rh = h % 24;
    return rh ? `${d}d ${rh}h` : `${d}d`;
  }
  return m ? `${h}h ${String(m).padStart(2, "0")}m` : `${h}h`;
}

export function uptimeWords(totalSeconds: number | null | undefined): string {
  const value = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  return clock(value);
}

export function mbps(value: number | null | undefined, digits = 2): string {
  const n = Number(value || 0);
  return `${n.toFixed(digits)} Mbps`;
}

function parseDate(value: string | number | Date | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function dateTime(value: string | number | Date | null | undefined, withSeconds = false): string {
  const date = parseDate(value);
  if (!date) return "—";
  return date.toLocaleString(undefined, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    ...(withSeconds ? { second: "2-digit" } : {}),
  });
}

export function timeOnly(value: string | number | Date | null | undefined, withSeconds = true): string {
  const date = parseDate(value);
  if (!date) return "—";
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) });
}

export function dateShort(value: string | number | Date | null | undefined): string {
  const date = parseDate(value);
  if (!date) return "—";
  return date.toLocaleDateString(undefined, { day: "2-digit", month: "short" });
}

export function timeAgo(value: string | number | Date | null | undefined): string {
  const date = parseDate(value);
  if (!date) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return dateShort(date);
}

export function isoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function daysAgo(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return isoDate(date);
}

export function titleCase(value: string | null | undefined): string {
  const text = String(value || "");
  if (!text) return "";
  return text
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function shortId(value: string | null | undefined, length = 8): string {
  const text = String(value || "");
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

export function pct(value: number | null | undefined): string {
  return `${Math.round(Number(value || 0))}%`;
}

export function errorMessage(error: unknown): string {
  if (!error) return "Something went wrong.";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message || "Something went wrong.";
  return String(error);
}
