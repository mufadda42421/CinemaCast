import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Film,
  Info,
  Loader2,
  X,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import type { Tone } from "../lib/types";
import { apiBlob } from "../lib/api";
import { cn } from "../lib/format";

// ---------------------------------------------------------------------------
// Spinner / Button

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn("h-4 w-4 animate-spin", className)} aria-hidden="true" />;
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "outline" | "danger" | "success" | "subtle";
type ButtonSize = "sm" | "md" | "lg";

const buttonVariants: Record<ButtonVariant, string> = {
  primary:
    "bg-gradient-to-r from-accent via-accent to-accent-2 text-accent-ink font-semibold shadow-[0_10px_28px_-10px_rgba(148,163,184,0.55)] hover:brightness-110 active:brightness-95",
  secondary: "border border-white/[0.08] bg-white/[0.045] text-ink hover:bg-white/[0.08] hover:border-white/[0.14]",
  ghost: "text-muted hover:text-ink hover:bg-white/[0.055]",
  outline: "border border-line/90 bg-transparent text-ink hover:border-accent/35 hover:bg-accent/[0.06]",
  danger: "border border-danger/25 bg-danger/[0.12] text-danger hover:bg-danger/[0.2] hover:border-danger/40",
  success: "border border-success/25 bg-success/[0.12] text-success hover:bg-success/[0.2] hover:border-success/40",
  subtle: "bg-accent/[0.1] text-accent border border-accent/20 hover:bg-accent/[0.16] hover:border-accent/35",
};

const buttonSizes: Record<ButtonSize, string> = {
  sm: "h-8 px-3 text-xs rounded-lg gap-1.5",
  md: "h-10 px-4 text-[13px] rounded-xl gap-2",
  lg: "h-11 px-5 text-sm rounded-xl gap-2",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: LucideIcon;
  iconRight?: LucideIcon;
  fullWidth?: boolean;
}

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  icon: Icon,
  iconRight: IconRight,
  fullWidth,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={cn(
        "inline-flex select-none items-center justify-center whitespace-nowrap font-medium transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:cursor-not-allowed disabled:opacity-45",
        buttonVariants[variant],
        buttonSizes[size],
        fullWidth && "w-full",
        className,
      )}
      {...rest}
    >
      {loading ? <Spinner className="h-4 w-4" /> : Icon ? <Icon className={cn(size === "sm" ? "h-3.5 w-3.5" : "h-4 w-4", "shrink-0")} aria-hidden="true" /> : null}
      {children}
      {IconRight && !loading ? <IconRight className="h-4 w-4 shrink-0" aria-hidden="true" /> : null}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Cards and layout primitives

export function Card({ className, children, ...rest }: { className?: string; children: ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("panel", className)} {...rest}>
      {children}
    </div>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  eyebrow,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  eyebrow?: string;
}) {
  return (
    <div className="mb-6 flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
      <div className="min-w-0">
        {eyebrow ? <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.2em] text-accent/85">{eyebrow}</p> : null}
        <h1 className="font-display text-[26px] font-semibold leading-tight tracking-[-0.02em] text-ink lg:text-[30px]">{title}</h1>
        {description ? <p className="mt-2 max-w-3xl text-sm leading-relaxed text-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2.5">{actions}</div> : null}
    </div>
  );
}

export const toneStyles: Record<Tone, { text: string; bg: string; border: string; icon: string; bar: string; dot: string }> = {
  accent: { text: "text-accent", bg: "bg-accent/[0.1]", border: "border-accent/20", icon: "from-accent/20 to-accent-2/10 text-accent", bar: "bg-gradient-to-r from-accent to-accent", dot: "bg-accent" },
  violet: { text: "text-accent-2", bg: "bg-accent-2/[0.12]", border: "border-accent-2/25", icon: "from-accent-2/25 to-accent-2/5 text-accent-2", bar: "bg-gradient-to-r from-accent-2 to-accent-2", dot: "bg-accent-2" },
  success: { text: "text-success", bg: "bg-success/[0.1]", border: "border-success/20", icon: "from-success/20 to-success/5 text-success", bar: "bg-gradient-to-r from-success to-success", dot: "bg-success" },
  warning: { text: "text-warning", bg: "bg-warning/[0.1]", border: "border-warning/20", icon: "from-warning/20 to-warning/5 text-warning", bar: "bg-gradient-to-r from-warning to-warning", dot: "bg-warning" },
  danger: { text: "text-danger", bg: "bg-danger/[0.1]", border: "border-danger/20", icon: "from-danger/20 to-danger/5 text-danger", bar: "bg-gradient-to-r from-danger to-danger", dot: "bg-danger" },
  neutral: { text: "text-ink/80", bg: "bg-white/[0.05]", border: "border-white/[0.08]", icon: "from-white/[0.09] to-white/[0.02] text-ink/80", bar: "bg-gradient-to-r from-muted to-ink/80", dot: "bg-muted" },
};

export function StatCard({
  label,
  value,
  sub,
  icon: Icon,
  tone = "accent",
  className,
  children,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  icon?: LucideIcon;
  tone?: Tone;
  className?: string;
  children?: ReactNode;
}) {
  const style = toneStyles[tone];
  return (
    <div className={cn("panel group relative overflow-hidden p-5 transition-colors duration-300 hover:border-white/[0.13]", className)}>
      <div className={cn("pointer-events-none absolute -right-10 -top-12 h-32 w-32 rounded-full bg-gradient-to-br opacity-[0.12] blur-2xl", style.icon)} />
      <div className="relative flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11.5px] font-medium uppercase tracking-[0.11em] text-muted">{label}</p>
          <div className="mt-2.5 font-display text-[26px] font-semibold leading-none tracking-[-0.02em] text-ink">{value}</div>
          {sub ? <div className="mt-2.5 text-xs leading-relaxed text-muted">{sub}</div> : null}
        </div>
        {Icon ? (
          <div className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border bg-gradient-to-br", style.border, style.icon)}>
            <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

export function Badge({
  children,
  tone = "neutral",
  dot = false,
  pulse = false,
  className,
}: {
  children: ReactNode;
  tone?: Tone;
  dot?: boolean;
  pulse?: boolean;
  className?: string;
}) {
  const style = toneStyles[tone];
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium leading-none", style.bg, style.border, style.text, className)}>
      {dot ? (
        <span className="relative flex h-1.5 w-1.5">
          {pulse ? <span className={cn("absolute inline-flex h-full w-full animate-ping rounded-full opacity-70", style.dot)} /> : null}
          <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", style.dot)} />
        </span>
      ) : null}
      {children}
    </span>
  );
}

export function ProgressBar({ value, tone = "accent", className }: { value: number; tone?: Tone; className?: string }) {
  return (
    <div className={cn("h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]", className)}>
      <div className={cn("h-full rounded-full transition-[width] duration-500 ease-out", toneStyles[tone].bar)} style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Form controls

export const inputClass =
  "h-10 w-full rounded-xl border border-white/[0.08] bg-card-2/85 px-3.5 text-[13px] text-ink placeholder:text-muted/55 transition-colors duration-200 focus:border-accent/45 focus:outline-none focus:ring-2 focus:ring-accent/10 disabled:cursor-not-allowed disabled:opacity-50";

export const selectClass = cn(inputClass, "cursor-pointer appearance-none bg-card-2 pr-8 [background-image:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%238294ae' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")] [background-repeat:no-repeat] [background-position:right_0.8rem_center]");

export const textareaClass =
  "w-full rounded-xl border border-white/[0.08] bg-card-2/85 px-3.5 py-2.5 text-[13px] leading-relaxed text-ink placeholder:text-muted/55 transition-colors duration-200 focus:border-accent/45 focus:outline-none focus:ring-2 focus:ring-accent/10 disabled:cursor-not-allowed disabled:opacity-50";

export function Field({
  label,
  hint,
  error,
  children,
  className,
  optional,
}: {
  label?: string;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  className?: string;
  optional?: boolean;
}) {
  return (
    <label className={cn("block", className)}>
      {label ? (
        <span className="mb-1.5 flex items-center justify-between gap-2 text-xs font-medium text-ink/80">
          <span>{label}</span>
          {optional ? <span className="text-[10.5px] font-normal text-muted/70">Optional</span> : null}
        </span>
      ) : null}
      {children}
      {error ? <span className="mt-1.5 block text-xs text-danger">{error}</span> : hint ? <span className="mt-1.5 block text-[11.5px] leading-relaxed text-muted/80">{hint}</span> : null}
    </label>
  );
}

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(inputClass, className)} {...rest} />;
}

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={cn(selectClass, className)} {...rest}>
      {children}
    </select>
  );
}

export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(textareaClass, className)} {...rest} />;
}

export function Toggle({
  checked,
  onChange,
  disabled,
  label,
  description,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label?: ReactNode;
  description?: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      {label || description ? (
        <div className="min-w-0">
          {label ? <div className="text-[13px] font-medium text-ink">{label}</div> : null}
          {description ? <div className="mt-0.5 text-xs leading-relaxed text-muted">{description}</div> : null}
        </div>
      ) : null}
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={typeof label === "string" ? label : "Toggle"}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          "relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-45",
          checked ? "border-accent/40 bg-accent/30" : "border-white/[0.1] bg-white/[0.06]",
        )}
      >
        <span className={cn("inline-block h-4 w-4 rounded-full shadow-sm transition-transform duration-200", checked ? "translate-x-[22px] bg-accent" : "translate-x-[3px] bg-muted")} />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal / confirm / empty / error

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = "md",
  icon: Icon,
  tone = "accent",
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
  icon?: LucideIcon;
  tone?: Tone;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  const widths = { sm: "max-w-md", md: "max-w-xl", lg: "max-w-3xl", xl: "max-w-5xl" };
  const style = toneStyles[tone];
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6" role="dialog" aria-modal="true" aria-label={typeof title === "string" ? title : "Dialog"}>
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div className={cn("panel-solid modal-panel relative flex max-h-[90vh] w-full flex-col overflow-hidden shadow-[0_40px_100px_-20px_rgba(0,0,0,0.85)]", widths[size])}>
        <div className="flex items-start justify-between gap-4 border-b border-white/[0.06] px-6 py-5">
          <div className="flex min-w-0 items-start gap-3.5">
            {Icon ? (
              <div className={cn("mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border bg-gradient-to-br", style.border, style.icon)}>
                <Icon className="h-[18px] w-[18px]" />
              </div>
            ) : null}
            <div className="min-w-0">
              <h2 className="font-display text-lg font-semibold leading-snug tracking-[-0.01em] text-ink">{title}</h2>
              {description ? <p className="mt-1.5 text-[13px] leading-relaxed text-muted">{description}</p> : null}
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close dialog" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-white/[0.06] hover:text-ink">
            <X className="h-4 w-4" />
          </button>
        </div>
        {children ? <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">{children}</div> : null}
        {footer ? <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-white/[0.06] bg-white/[0.015] px-6 py-4">{footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel = "Confirm",
  tone = "danger",
  loading = false,
  icon,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  tone?: Tone;
  loading?: boolean;
  icon?: LucideIcon;
}) {
  const variant: ButtonVariant = tone === "danger" ? "danger" : tone === "warning" ? "primary" : "primary";
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      icon={icon ?? AlertTriangle}
      tone={tone}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={loading}>
            Cancel
          </Button>
          <Button variant={variant} loading={loading} onClick={() => void onConfirm()}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="text-[13px] leading-relaxed text-ink/80">{message}</div>
    </Modal>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  message,
  action,
  className,
  compact,
}: {
  icon: LucideIcon;
  title: string;
  message?: ReactNode;
  action?: ReactNode;
  className?: string;
  compact?: boolean;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center text-center", compact ? "px-4 py-8" : "px-6 py-12", className)}>
      <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-white/[0.07] bg-gradient-to-br from-white/[0.06] to-transparent text-muted">
        <Icon className="h-6 w-6" />
      </div>
      <h3 className="font-display text-base font-semibold text-ink">{title}</h3>
      {message ? <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-muted">{message}</p> : null}
      {action ? <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">{action}</div> : null}
    </div>
  );
}

export function ErrorBanner({ message, onRetry, className }: { message: ReactNode; onRetry?: () => void; className?: string }) {
  return (
    <div className={cn("flex items-start gap-3 rounded-xl border border-danger/25 bg-danger/[0.08] px-4 py-3 text-[13px] leading-relaxed text-danger", className)} role="alert">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
      <div className="min-w-0 flex-1">{message}</div>
      {onRetry ? (
        <button type="button" onClick={onRetry} className="shrink-0 text-xs font-semibold text-danger underline-offset-2 hover:underline">
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function InlineNote({ children, tone = "accent", icon: Icon = Info, className }: { children: ReactNode; tone?: Tone; icon?: LucideIcon; className?: string }) {
  const style = toneStyles[tone];
  return (
    <div className={cn("flex items-start gap-3 rounded-xl border px-4 py-3 text-[12.5px] leading-relaxed", style.bg, style.border, "text-ink/80", className)}>
      <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", style.text)} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// AuthImage: loads admin-protected images (thumbnails, QR PNG) with the admin token.

export function AuthImage({
  src,
  alt,
  className,
  fallback,
  contain = false,
}: {
  src: string | null | undefined;
  alt: string;
  className?: string;
  fallback?: ReactNode;
  contain?: boolean;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    if (!src) {
      setUrl(null);
      setFailed(true);
      return;
    }
    setFailed(false);
    apiBlob(src)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (cancelled) return;
        setUrl(null);
        setFailed(true);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [src]);

  if (!url || failed) {
    return (
      <div className={cn("flex items-center justify-center bg-gradient-to-br from-card to-card-2 text-muted", className)}>
        {fallback ?? <Film className="h-7 w-7 opacity-50" />}
      </div>
    );
  }
  return <img src={url} alt={alt} className={cn(contain ? "object-contain" : "object-cover", className)} draggable={false} />;
}

// ---------------------------------------------------------------------------
// Toasts

export interface ToastInput {
  title?: string;
  message: ReactNode;
  tone?: Tone;
  durationMs?: number;
}

interface ToastItem extends ToastInput {
  id: number;
  tone: Tone;
}

const ToastContext = createContext<{ push: (toast: ToastInput) => void } | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const remove = useCallback((id: number) => {
    setToasts((previous) => previous.filter((toast) => toast.id !== id));
  }, []);

  const push = useCallback(
    (input: ToastInput) => {
      const id = Date.now() + Math.random();
      const toast: ToastItem = { ...input, id, tone: input.tone ?? "accent" };
      setToasts((previous) => [...previous.slice(-3), toast]);
      window.setTimeout(() => remove(id), input.durationMs ?? 4800);
    },
    [remove],
  );

  const value = useMemo(() => ({ push }), [push]);

  const icons: Record<Tone, LucideIcon> = {
    accent: Info,
    violet: Info,
    success: CheckCircle2,
    warning: AlertTriangle,
    danger: XCircle,
    neutral: Info,
  };

  return (
    <ToastContext.Provider value={value}>
      {children}
      {createPortal(
        <div className="pointer-events-none fixed bottom-5 right-5 z-[70] flex w-[min(380px,calc(100vw-2.5rem))] flex-col gap-2.5">
          {toasts.map((toast) => {
            const Icon = icons[toast.tone];
            const style = toneStyles[toast.tone];
            return (
              <div key={toast.id} className="toast-item pointer-events-auto flex items-start gap-3 rounded-2xl border border-white/[0.09] bg-card-2/95 px-4 py-3.5 shadow-[0_20px_50px_-12px_rgba(0,0,0,0.8)] backdrop-blur-xl">
                <div className={cn("mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border", style.bg, style.border, style.text)}>
                  <Icon className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  {toast.title ? <p className="text-[13px] font-semibold leading-snug text-ink">{toast.title}</p> : null}
                  <div className={cn("text-xs leading-relaxed text-muted", toast.title && "mt-0.5")}>{toast.message}</div>
                </div>
                <button type="button" className="text-muted/70 transition-colors hover:text-ink" onClick={() => remove(toast.id)} aria-label="Dismiss notification">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) throw new Error("useToast must be used inside ToastProvider");
  return context;
}
