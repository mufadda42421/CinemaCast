import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Inbox } from "lucide-react";
import { Card, EmptyState } from "./ui";
import { cn } from "../lib/format";

// Theme tokens are CSS variables, so charts follow the dark (black/grey) and light (white/blue) themes.
export const CHART_COLORS = {
  accent: "var(--color-accent)",
  violet: "var(--color-accent-2)",
  success: "var(--color-success)",
  warning: "var(--color-warning)",
  danger: "var(--color-danger)",
  muted: "var(--color-muted)",
  grid: "var(--color-chart-grid)",
  tick: "var(--color-muted)",
};

export const chartMargin = { top: 8, right: 12, left: -14, bottom: 0 };

export function ChartTooltip(props: any) {
  const { active, payload, label, labelFormatter, valueFormatter } = props;
  if (!active || !payload || !payload.length) return null;
  const displayLabel = labelFormatter ? labelFormatter(label) : label;
  return (
    <div className="min-w-[140px] rounded-xl border border-white/[0.1] bg-card-2/95 px-3.5 py-3 shadow-[0_18px_40px_-12px_rgba(0,0,0,0.85)] backdrop-blur-xl">
      {displayLabel !== undefined && displayLabel !== null ? <p className="mb-2 text-[11px] font-medium text-muted">{displayLabel}</p> : null}
      <div className="space-y-1.5">
        {payload.map((entry: any, index: number) => (
          <div key={`${entry.dataKey ?? entry.name}-${index}`} className="flex items-center justify-between gap-4 text-xs">
            <span className="flex items-center gap-2 text-ink/80">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: entry.color || entry.payload?.fill || CHART_COLORS.accent }} />
              {entry.name}
            </span>
            <span className="font-mono text-[11.5px] font-medium text-ink">
              {valueFormatter ? valueFormatter(entry.value, entry.name, entry) : entry.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ChartCard({
  title,
  subtitle,
  icon: Icon,
  actions,
  children,
  className,
  empty,
  emptyMessage = "No data has been recorded yet.",
  bodyClassName,
}: {
  title: string;
  subtitle?: string;
  icon?: LucideIcon;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  empty?: boolean;
  emptyMessage?: string;
  bodyClassName?: string;
}) {
  return (
    <Card className={cn("flex flex-col p-5", className)}>
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {Icon ? (
            <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/[0.07] bg-white/[0.035] text-accent">
              <Icon className="h-4 w-4" />
            </div>
          ) : null}
          <div className="min-w-0">
            <h3 className="font-display text-[15px] font-semibold leading-snug tracking-[-0.01em] text-ink">{title}</h3>
            {subtitle ? <p className="mt-0.5 text-xs leading-relaxed text-muted">{subtitle}</p> : null}
          </div>
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
      </div>
      <div className={cn("min-h-0 flex-1", bodyClassName)}>
        {empty ? <EmptyState icon={Inbox} title="Nothing to chart yet" message={emptyMessage} compact /> : children}
      </div>
    </Card>
  );
}

export function ScoreRing({ score, size = 112, tone = "accent" }: { score: number; size?: number; tone?: "accent" | "success" | "warning" | "danger" }) {
  const color = tone === "success" ? "var(--color-success)" : tone === "warning" ? "var(--color-warning)" : tone === "danger" ? "var(--color-danger)" : "var(--color-accent)";
  const radius = (size - 12) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - Math.min(100, Math.max(0, score)) / 100);
  return (
    <div className="relative inline-flex items-center justify-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--color-line)" strokeWidth={8} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth={8}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          style={{ transition: "stroke-dashoffset 700ms cubic-bezier(0.2,0.8,0.2,1)" }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="font-display text-[24px] font-semibold leading-none text-ink">{Math.round(score)}</span>
        <span className="mt-1 text-[10px] font-medium uppercase tracking-[0.12em] text-muted">of 100</span>
      </div>
    </div>
  );
}
