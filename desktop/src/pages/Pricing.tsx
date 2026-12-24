import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  BadgeCheck,
  Check,
  Clock3,
  CreditCard,
  ExternalLink,
  Flame,
  Info,
  Lock,
  ReceiptText,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
  Wallet,
  XCircle,
} from "lucide-react";
import { api, downloadFromApi } from "../lib/api";
import { cn, dateTime, errorMessage } from "../lib/format";
import type { BillingConfig, PaymentRecord, QrResponse, QrSession, ShowPaymentStatus } from "../lib/types";
import { usePolling } from "../hooks/useApi";
import { useApp } from "../context/AppContext";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  InlineNote,
  PageHeader,
  Spinner,
  useToast,
} from "../components/ui";
import type { Tone } from "../lib/types";

type PlanId = "pay_per_viewer" | "unlimited_pass";
type CurrencyId = "INR" | "USD";

const STATUS_TONE: Record<ShowPaymentStatus, Tone> = {
  not_paid: "neutral",
  awaiting_payment: "warning",
  payment_verified: "accent",
  active: "success",
  completed: "neutral",
  expired: "warning",
  payment_failed: "danger",
};

const PAYMENT_TONE: Record<string, Tone> = {
  pending: "warning",
  success: "success",
  failed: "danger",
  cancelled: "neutral",
  refunded: "violet",
};

export function formatMoney(minor: number, symbol: string): string {
  const major = minor / 100;
  const text = Number.isInteger(major) ? String(major) : major.toFixed(2);
  return `${symbol}${text}`;
}

function priceLabel(minor: number, symbol: string): string {
  return formatMoney(minor, symbol);
}

export default function Pricing() {
  const { hallId, hall, serverTick, bumpServerTick } = useApp();
  const { push } = useToast();

  const qrQuery = usePolling(
    () => (hallId ? api<QrResponse>("/api/qr", { query: { hall_id: hallId } }) : Promise.reject(new Error("No hall selected."))),
    [hallId, serverTick],
    { intervalMs: 3000, enabled: hallId !== null },
  );
  const configQuery = usePolling(() => api<BillingConfig>("/api/billing/config"), [], { intervalMs: 30000 });
  const qr: QrSession | null = qrQuery.data?.qr ?? null;
  const summary = qr?.billing ?? null;
  const config = configQuery.data;
  const server = qrQuery.data?.server;

  const [selectedPlan, setSelectedPlan] = useState<PlanId | null>(null);
  const [currency, setCurrency] = useState<CurrencyId>("INR");
  const [estimate, setEstimate] = useState(10);
  const [activePaymentId, setActivePaymentId] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [initializedShow, setInitializedShow] = useState<number | null>(null);

  const showQuery = usePolling(
    () => (qr?.id ? api<{ show: NonNullable<QrSession["billing"]>; payments: PaymentRecord[] }>(`/api/billing/shows/${qr.id}`) : Promise.resolve(null)),
    [qr?.id],
    { intervalMs: 5000, enabled: Boolean(qr?.id) },
  );
  const paymentRows: PaymentRecord[] = showQuery.data?.payments ?? [];

  // Initialize the screen for each show.
  useEffect(() => {
    if (!qr || !summary) return;
    if (initializedShow === qr.id) return;
    setInitializedShow(qr.id);
    setActivePaymentId(null);
    setSelectedPlan(null);
    const lockedPlan = summary.billing_plan === "pay_per_viewer" || summary.billing_plan === "unlimited_pass" ? summary.billing_plan : null;
    setSelectedPlan(lockedPlan);
    setCurrency(summary.billing_currency === "USD" || summary.billing_currency === "INR" ? summary.billing_currency : "INR");
  }, [qr, summary, initializedShow]);

  const currencyInfo = config?.currencies[currency];
  const unitMinor = currencyInfo?.pay_per_viewer_minor ?? 0;
  const passMinor = currencyInfo?.unlimited_pass_minor ?? 0;
  const symbol = currencyInfo?.symbol ?? (currency === "INR" ? "₹" : "$");

  // Track the current pending payment (from local action or from the show summary).
  const pendingPaymentId = activePaymentId ?? summary?.pending_payment?.id ?? null;
  const paymentQuery = usePolling(
    () => (pendingPaymentId ? api<PaymentRecord>(`/api/billing/payments/${pendingPaymentId}`) : Promise.resolve(null)),
    [pendingPaymentId],
    { intervalMs: 3000, enabled: pendingPaymentId !== null },
  );
  const livePayment = paymentQuery.data && paymentQuery.data.id === pendingPaymentId ? paymentQuery.data : null;
  const lastPaymentStatus = useRef<number | null>(null);

  useEffect(() => {
    if (!livePayment || livePayment.id !== pendingPaymentId) return;
    if (livePayment.status === "success" && lastPaymentStatus.current !== livePayment.id) {
      lastPaymentStatus.current = livePayment.id;
      qrQuery.refresh();
      showQuery.refresh();
      bumpServerTick();
      push({
        title: "Payment verified",
        message: `${formatMoney(livePayment.amount_minor, livePayment.currency_symbol)} received. The show is unlocked.`,
        tone: "success",
      });
    } else if (livePayment.status === "failed" && lastPaymentStatus.current !== -livePayment.id) {
      lastPaymentStatus.current = -livePayment.id;
      qrQuery.refresh();
      showQuery.refresh();
      push({ title: "Payment failed", message: livePayment.failure_reason || "The payment did not complete.", tone: "danger" });
    }
  }, [livePayment, pendingPaymentId, qrQuery, showQuery, bumpServerTick, push]);

  const planLocked = Boolean(summary?.billing_plan) && summary?.billing_plan !== "";
  const passPaid = Boolean(summary?.unlimited_viewers);
  const ppvPaidSlots = summary?.billing_plan === "pay_per_viewer" && summary.billing_currency === currency ? summary.prepaid_viewers : 0;
  const ppvSlotsNeeded = Math.max(0, estimate - ppvPaidSlots);
  const ppvDueMinor = ppvSlotsNeeded * unitMinor;
  const ppvTotalMinor = estimate * unitMinor;
  const passIsCheaper = passMinor < ppvTotalMinor;
  const ppvIsCheaper = ppvTotalMinor < passMinor;
  const showEnded = summary?.payment_status === "expired" || summary?.payment_status === "completed";

  const successPayments = useMemo(() => paymentRows.filter((item) => item.status === "success" || item.status === "refunded"), [paymentRows]);
  const latestSuccess = successPayments[0] ?? null;
  const pendingPayment = pendingPaymentId ? livePayment ?? paymentRows.find((item) => item.id === pendingPaymentId) ?? null : null;

  const refreshAll = () => {
    qrQuery.refresh();
    showQuery.refresh();
    paymentQuery.refresh();
  };

  const chooseCurrency = (next: CurrencyId) => {
    if (planLocked && summary?.billing_currency && summary.billing_currency !== next) return;
    if (selectedPlan && summary?.billing_currency && summary.billing_currency !== next && (ppvPaidSlots > 0 || passPaid)) return;
    setCurrency(next);
    setActivePaymentId(null);
  };

  const createPayment = async () => {
    if (!qr || !selectedPlan) return;
    setBusy("checkout");
    try {
      if (selectedPlan === "pay_per_viewer" && ppvSlotsNeeded <= 0) {
        push({
          title: "No payment needed",
          message: summary?.billing_plan === "pay_per_viewer" && summary.prepaid_viewers > 0
            ? `This show already has ${summary.prepaid_viewers} paid viewer slot(s). Lower the estimate or keep the current slots.`
            : "Choose at least one viewer slot.",
          tone: "warning",
        });
        return;
      }
      const response = await api<{ payment: PaymentRecord; show: NonNullable<QrSession["billing"]> }>(`/api/billing/shows/${qr.id}/checkout`, {
        method: "POST",
        body: { plan: selectedPlan, currency, viewers: selectedPlan === "pay_per_viewer" ? estimate : null },
      });
      setActivePaymentId(response.payment.id);
      refreshAll();
      push({
        title: "Payment created",
        message: `${formatMoney(response.payment.amount_minor, response.payment.currency_symbol)} · transaction ${response.payment.transaction_id}. Open the secure payment page to pay.`,
        tone: "accent",
      });
    } catch (error) {
      push({ title: "Could not start payment", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const openCheckout = async (paymentId: number) => {
    setBusy(`open-${paymentId}`);
    try {
      const result = await api<{ opened: boolean; checkout_url: string }>(`/api/billing/payments/${paymentId}/open`, { method: "POST" });
      if (result.opened) {
        push({ title: "Payment page opened", message: "Complete the payment in your browser, then return here. CinemaCast verifies the payment on the server.", tone: "accent" });
      } else {
        try {
          await navigator.clipboard.writeText(result.checkout_url);
          push({ title: "Browser did not open", message: "The secure checkout link was copied to the clipboard. Paste it in a browser to pay.", tone: "warning" });
        } catch {
          push({ title: "Browser did not open", message: "Open the checkout link from the payment details in a browser.", tone: "warning" });
        }
      }
    } catch (error) {
      push({ title: "Could not open the payment page", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const verifyPayment = async (paymentId: number) => {
    setBusy(`verify-${paymentId}`);
    try {
      const result = await api<{ payment: PaymentRecord; show: NonNullable<QrSession["billing"]>; changed: boolean }>(`/api/billing/payments/${paymentId}/verify`, { method: "POST" });
      refreshAll();
      if (result.payment.status === "success") {
        push({ title: "Payment verified", message: "The provider confirmed the payment on the server. The show is unlocked.", tone: "success" });
      } else if (result.payment.status === "failed") {
        push({ title: "Payment failed", message: result.payment.failure_reason || "The provider did not confirm this payment.", tone: "danger" });
      } else if (result.payment.status === "cancelled") {
        push({ title: "Payment cancelled", message: "This checkout expired or was cancelled.", tone: "warning" });
      } else {
        push({ title: "Payment not confirmed yet", message: "The provider has not confirmed this payment yet. Finish the payment page, then verify again in a few seconds.", tone: "warning" });
      }
    } catch (error) {
      push({ title: "Verification failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const cancelPayment = async (paymentId: number) => {
    setBusy(`cancel-${paymentId}`);
    try {
      await api(`/api/billing/payments/${paymentId}/cancel`, { method: "POST" });
      setActivePaymentId(null);
      setConfirmCancel(false);
      refreshAll();
      push({ title: "Payment cancelled", message: "The checkout was cancelled. No viewer access was unlocked.", tone: "warning" });
    } catch (error) {
      setConfirmCancel(false);
      push({ title: "Could not cancel payment", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const downloadReceipt = async (paymentId: number) => {
    setBusy(`receipt-${paymentId}`);
    try {
      await downloadFromApi(`/api/billing/payments/${paymentId}/receipt`, `cinemacast-receipt-${paymentId}.html`);
      push({ title: "Receipt saved", message: "Open the HTML receipt in any browser to view or print it.", tone: "success" });
    } catch (error) {
      push({ title: "Could not download receipt", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  if (!qrQuery.data && (qrQuery.loading || hallId === null)) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Loading show pricing…
      </div>
    );
  }

  if (!qrQuery.data) {
    return (
      <>
        <PageHeader title="Show Pricing" description="Choose how the selected show is billed." />
        <InlineNote tone="danger" icon={AlertTriangle}>
          {qrQuery.error ? errorMessage(qrQuery.error) : "No show data is available."}
        </InlineNote>
      </>
    );
  }

  const status = summary?.payment_status ?? "not_paid";

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow={`${qrQuery.data.hall.cinema_name} · ${qrQuery.data.hall.name}`}
        title="Show Pricing"
        description="CinemaCast is free to download. Each show uses one paid plan. Pay per unique viewer or buy an Unlimited Show Pass for this show only."
        actions={
          <>
            <Badge tone={STATUS_TONE[status]} dot pulse={status === "active"}>
              {summary?.payment_status_label ?? "Not Paid"}
            </Badge>
            <Badge tone={server?.running ? "success" : "neutral"} dot pulse={Boolean(server?.running)}>
              {server?.running ? "Server online" : "Server stopped"}
            </Badge>
            <Link to="/qr" className="inline-flex h-10 items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.04] px-4 text-[13px] font-medium text-ink transition-colors hover:border-white/[0.15]">
              Open QR Generator
            </Link>
          </>
        }
      />

      {qrQuery.error ? (
        <InlineNote tone="warning" icon={AlertTriangle}>
          Live refresh failed: {errorMessage(qrQuery.error)}
        </InlineNote>
      ) : null}

      {!qr ? (
        <Card className="p-0">
          <EmptyState
            icon={Users}
            title="No show for this hall yet"
            message="Generate a QR code for the selected hall first. That QR code creates the show you price and pay for here."
            action={
              <Link to="/qr" className="inline-flex h-10 items-center gap-2 rounded-xl bg-gradient-to-r from-accent via-accent to-accent-2 px-4 text-[13px] font-semibold text-accent-ink">
                Open QR Generator
              </Link>
            }
          />
        </Card>
      ) : !summary ? (
        <Card className="p-6 text-sm text-muted">The show billing summary is loading…</Card>
      ) : (
        <>
          {/* Show status strip */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            {[
              { label: "Show ID", value: summary.show_id, mono: true },
              { label: "Plan", value: summary.billing_plan_label || "Not chosen yet", mono: false },
              { label: "Unique viewers", value: summary.unlimited_viewers ? `${summary.billable_viewers} · unlimited` : `${summary.billable_viewers}${summary.billing_plan === "pay_per_viewer" ? ` / ${summary.prepaid_viewers} paid` : ""}`, mono: false },
              { label: "Amount paid", value: summary.amount_charged_minor > 0 ? formatMoney(summary.amount_charged_minor, config?.currencies[summary.billing_currency as CurrencyId]?.symbol ?? "₹") : "—", mono: false },
              { label: "Show expires", value: summary.expires_at ? dateTime(summary.expires_at) : "—", mono: false },
            ].map((item) => (
              <div key={item.label} className="panel px-4 py-3.5">
                <div className="text-[10px] font-medium uppercase tracking-[0.11em] text-muted/75">{item.label}</div>
                <div className={cn("mt-1.5 truncate text-[13px] font-medium text-ink", item.mono && "font-mono text-[11px]", !summary.billing_plan_label && item.label === "Plan" && "text-muted")} title={item.value}>
                  {item.value}
                </div>
              </div>
            ))}
          </div>

          {showEnded ? (
            <InlineNote tone="warning" icon={Clock3}>
              This show is {summary.payment_status_label.toLowerCase()}. Choose another plan only on a new show: generate a new QR code in the{" "}
              <Link to="/qr" className="font-semibold text-warning underline underline-offset-2">
                QR Generator
              </Link>
              .
            </InlineNote>
          ) : null}

          {!server?.running ? (
            <InlineNote tone="accent" icon={Info}>
              The streaming server is stopped. You can still choose a plan and pay, but viewers cannot join until the server is running.
            </InlineNote>
          ) : null}

          {/* Currency choice */}
          <Card className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/20 bg-accent/[0.1] text-accent">
                <Wallet className="h-4 w-4" />
              </div>
              <div>
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Regional pricing</h2>
                <p className="mt-0.5 text-xs leading-relaxed text-muted">
                  Choose the price region for this show. INR and USD use their own listed prices. No currency conversion is applied.
                </p>
              </div>
            </div>
            <div className="inline-flex shrink-0 rounded-xl border border-white/[0.08] bg-white/[0.03] p-1">
              {(["INR", "USD"] as CurrencyId[]).map((code) => {
                const info = config?.currencies[code];
                const disabled = planLocked && summary.billing_currency !== "" && summary.billing_currency !== code;
                return (
                  <button
                    key={code}
                    type="button"
                    disabled={disabled}
                    onClick={() => chooseCurrency(code)}
                    className={cn(
                      "rounded-lg px-4 py-2 text-[12.5px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                      currency === code ? "bg-accent/[0.16] text-accent shadow-[inset_0_0_0_1px_rgba(148,163,184,0.25)]" : "text-muted hover:text-ink",
                    )}
                  >
                    {info?.label ?? code}
                  </button>
                );
              })}
            </div>
          </Card>

          {/* Pricing cards */}
          <div className="grid grid-cols-1 items-stretch gap-5 lg:grid-cols-2">
            {/* Pay Per Viewer */}
            <button
              type="button"
              disabled={planLocked && summary.billing_plan !== "pay_per_viewer"}
              onClick={() => setSelectedPlan("pay_per_viewer")}
              aria-pressed={selectedPlan === "pay_per_viewer"}
              className={cn("pricing-card", selectedPlan === "pay_per_viewer" && "pricing-card-selected")}
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-accent/20 bg-accent/[0.1] text-accent">
                      <Users className="h-4 w-4" />
                    </div>
                    <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">Pay Per Viewer</span>
                  </div>
                  <h2 className="mt-4 font-display text-[22px] font-semibold tracking-[-0.02em] text-ink">Pay Per Viewer</h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted">Flexible pricing · ideal for smaller audiences</p>
                </div>
                <span
                  className={cn(
                    "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border transition-colors",
                    selectedPlan === "pay_per_viewer" ? "border-accent bg-accent text-accent-ink" : "border-white/[0.16] bg-white/[0.03] text-transparent",
                  )}
                  aria-hidden="true"
                >
                  <Check className="h-3.5 w-3.5" />
                </span>
              </div>
              <div className="mt-5 flex items-end gap-2">
                <span className="font-display text-[38px] font-semibold leading-none tracking-[-0.03em] text-ink">{priceLabel(unitMinor, symbol)}</span>
                <span className="pb-1 text-[12.5px] text-muted">/ viewer</span>
              </div>
              <p className="mt-1 text-[11px] text-muted">{currency === "INR" ? "₹50 listed price if not changed in server configuration" : "$0.50 listed price if not changed in server configuration"}</p>
              <ul className="mt-5 space-y-2.5 text-[12.5px] leading-relaxed text-ink/80">
                {["Flexible pricing for any audience size", "Pay only for unique billable viewers", "Live cost calculation below", "Reconnects never charge twice"].map((line) => (
                  <li key={line} className="flex items-start gap-2.5">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
              {planLocked && summary.billing_plan !== "pay_per_viewer" ? (
                <div className="mt-5 flex items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.025] px-3 py-2 text-[11.5px] text-muted">
                  <Lock className="h-3.5 w-3.5" /> This show already uses another plan.
                </div>
              ) : (
                <div className={cn("mt-5 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium", ppvIsCheaper ? "border-success/30 bg-success/[0.1] text-success" : "border-white/[0.07] bg-white/[0.025] text-muted")}>
                  <Sparkles className="h-3 w-3" /> {ppvIsCheaper ? `Cheaper at ${estimate} viewers` : `Total at ${estimate} viewers: ${priceLabel(ppvTotalMinor, symbol)}`}
                </div>
              )}
            </button>

            {/* Unlimited Show Pass */}
            <button
              type="button"
              disabled={planLocked && summary.billing_plan !== "unlimited_pass"}
              onClick={() => setSelectedPlan("unlimited_pass")}
              aria-pressed={selectedPlan === "unlimited_pass"}
              className={cn("pricing-card pricing-card-popular", selectedPlan === "unlimited_pass" && "pricing-card-selected")}
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <span className="popular-badge">🔥 POPULAR</span>
                  <div className="mt-3 flex items-center gap-2">
                    <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-orange-400/30 bg-orange-400/[0.12] text-orange-300">
                      <Flame className="h-4 w-4" />
                    </div>
                    <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted">Unlimited Show Pass</span>
                  </div>
                  <h2 className="mt-4 font-display text-[24px] font-semibold tracking-[-0.02em] text-ink">Unlimited Show Pass</h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted">Unlimited viewers for one show · one payment per show</p>
                </div>
                <span
                  className={cn(
                    "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border transition-colors",
                    selectedPlan === "unlimited_pass" ? "border-orange-300 bg-orange-300 text-[#1c1006]" : "border-white/[0.16] bg-white/[0.03] text-transparent",
                  )}
                  aria-hidden="true"
                >
                  <Check className="h-3.5 w-3.5" />
                </span>
              </div>
              <div className="mt-5 flex items-end gap-2">
                <span className="font-display text-[42px] font-semibold leading-none tracking-[-0.03em] text-ink">{priceLabel(passMinor, symbol)}</span>
                <span className="pb-1 text-[12.5px] text-muted">/ show</span>
              </div>
              <p className="mt-1 text-[11px] text-muted">One payment · unlimited viewers for this show only · never carried to another show</p>
              <ul className="mt-5 space-y-2.5 text-[12.5px] leading-relaxed text-ink/80">
                {["Unlimited viewers for this one show", "One payment per show", "No per-viewer charges", "Ideal for larger audiences"].map((line) => (
                  <li key={line} className="flex items-start gap-2.5">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-orange-300" />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
              {planLocked && summary.billing_plan !== "unlimited_pass" ? (
                <div className="mt-5 flex items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.025] px-3 py-2 text-[11.5px] text-muted">
                  <Lock className="h-3.5 w-3.5" /> This show already uses another plan.
                </div>
              ) : (
                <div className={cn("mt-5 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium", passIsCheaper ? "border-success/30 bg-success/[0.1] text-success" : "border-orange-400/25 bg-orange-400/[0.08] text-orange-200")}>
                  <Sparkles className="h-3 w-3" /> {passIsCheaper ? `Cheaper at ${estimate} viewers` : `Pay per viewer total: ${priceLabel(ppvTotalMinor, symbol)}`}
                </div>
              )}
              {passPaid ? (
                <div className="mt-4 flex items-center gap-2 rounded-xl border border-success/25 bg-success/[0.08] px-3 py-2 text-[11.5px] text-success">
                  <BadgeCheck className="h-4 w-4" /> Unlimited Show Pass paid for this show.
                </div>
              ) : null}
            </button>
          </div>

          {/* Comparison calculator */}
          <Card className="p-5 sm:p-6">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Live comparison calculator</h2>
                <p className="mt-0.5 text-xs leading-relaxed text-muted">
                  Estimate the audience for this show. The calculator highlights the cheaper option. You can still choose either plan.
                </p>
              </div>
              <Badge tone="neutral">{currency} · {symbol}</Badge>
            </div>
            <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-[1.1fr_0.9fr]">
              <div>
                <div className="flex items-center justify-between gap-3">
                  <label htmlFor="estimate-viewers" className="text-xs font-medium text-ink/80">
                    Estimated audience
                  </label>
                  <span className="rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 font-mono text-[12px] text-ink">{estimate} viewer{estimate === 1 ? "" : "s"}</span>
                </div>
                <input
                  id="estimate-viewers"
                  type="range"
                  min={1}
                  max={100}
                  step={1}
                  value={estimate}
                  onChange={(event) => setEstimate(Number(event.target.value))}
                  className="mt-3 w-full accent-[var(--color-accent)]"
                />
                <div className="mt-3 flex flex-wrap gap-2">
                  {[5, 10, 20, 50].map((count) => (
                    <button
                      key={count}
                      type="button"
                      onClick={() => setEstimate(count)}
                      className={cn(
                        "rounded-lg border px-3 py-1.5 text-[11.5px] font-medium transition-colors",
                        estimate === count ? "border-accent/40 bg-accent/[0.12] text-accent" : "border-white/[0.07] bg-white/[0.025] text-muted hover:border-white/[0.15] hover:text-ink",
                      )}
                    >
                      {count} viewers
                    </button>
                  ))}
                </div>
                <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className={cn("rounded-xl border px-4 py-3", ppvIsCheaper ? "border-success/30 bg-success/[0.08]" : "border-white/[0.06] bg-white/[0.02]")}>
                    <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/80">Pay Per Viewer ({estimate} viewers)</div>
                    <div className="mt-1 font-display text-[20px] font-semibold text-ink">{priceLabel(ppvTotalMinor, symbol)}</div>
                    {ppvIsCheaper ? <div className="mt-1 text-[11px] font-medium text-success">Cheaper option</div> : null}
                  </div>
                  <div className={cn("rounded-xl border px-4 py-3", passIsCheaper ? "border-success/30 bg-success/[0.08]" : "border-orange-400/20 bg-orange-400/[0.05]")}>
                    <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted/80">Unlimited Show Pass</div>
                    <div className="mt-1 font-display text-[20px] font-semibold text-ink">{priceLabel(passMinor, symbol)}</div>
                    {passIsCheaper ? <div className="mt-1 text-[11px] font-medium text-success">Cheaper option · unlimited viewers</div> : <div className="mt-1 text-[11px] text-muted">Unlimited viewers, one payment</div>}
                  </div>
                </div>
              </div>
              <div className="rounded-xl border border-white/[0.06] bg-card-2/60 p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.11em] text-muted/75">Quick examples</div>
                <table className="mt-2.5 w-full text-left text-[12px]">
                  <thead>
                    <tr className="text-[10.5px] uppercase tracking-[0.08em] text-muted/70">
                      <th className="py-1.5 font-medium">Audience</th>
                      <th className="py-1.5 font-medium">Pay Per Viewer</th>
                      <th className="py-1.5 font-medium">Show Pass</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[5, 10, 20].map((count) => (
                      <tr key={count} className="border-t border-white/[0.05]">
                        <td className="py-2 text-ink/80">{count} viewers</td>
                        <td className={cn("py-2 font-medium", count * unitMinor < passMinor ? "text-success" : "text-ink/80")}>{priceLabel(count * unitMinor, symbol)}</td>
                        <td className={cn("py-2 font-medium", passMinor <= count * unitMinor ? "text-success" : "text-ink/80")}>{priceLabel(passMinor, symbol)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="mt-3 text-[11px] leading-relaxed text-muted">
                  Pay Per Viewer total = viewers × {priceLabel(unitMinor, symbol)}. Unlimited Show Pass = {priceLabel(passMinor, symbol)} for this show only.
                </p>
              </div>
            </div>
          </Card>

          {/* Payment action / confirmation */}
          {passPaid && summary.payment_status !== "expired" ? (
            <Card className="relative overflow-hidden p-5 sm:p-6">
              <div className="pointer-events-none absolute -right-16 -top-20 h-64 w-64 rounded-full bg-success/[0.14] blur-3xl" />
              <div className="relative flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div className="flex items-start gap-3.5">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-success/25 bg-success/[0.1] text-success">
                    <BadgeCheck className="h-5 w-5" />
                  </div>
                  <div>
                    <h2 className="font-display text-[17px] font-semibold tracking-[-0.01em]">Unlimited Show Pass active</h2>
                    <p className="mt-1 max-w-xl text-xs leading-relaxed text-muted">
                      Unlimited viewers can join this show. No per-viewer charges apply. The pass covers this show only and does not carry over to another show.
                    </p>
                    {latestSuccess ? (
                      <div className="mt-3 flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
                        <span className="rounded-full border border-white/[0.07] bg-white/[0.03] px-2.5 py-1 font-mono text-[10.5px]">{latestSuccess.transaction_id}</span>
                        <span>{formatMoney(latestSuccess.amount_minor, latestSuccess.currency_symbol)} · {latestSuccess.status_label}</span>
                        {latestSuccess.paid_at ? <span>· paid {dateTime(latestSuccess.paid_at)}</span> : null}
                      </div>
                    ) : null}
                  </div>
                </div>
                {latestSuccess ? (
                  <Button variant="secondary" icon={ReceiptText} loading={busy === `receipt-${latestSuccess.id}`} onClick={() => void downloadReceipt(latestSuccess.id)}>
                    Download receipt
                  </Button>
                ) : null}
              </div>
            </Card>
          ) : null}

          {pendingPayment && pendingPayment.status === "pending" ? (
            <Card className="border-warning/30 p-5 sm:p-6">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                <div className="flex items-start gap-3.5">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-warning/25 bg-warning/[0.1] text-warning">
                    <CreditCard className="h-5 w-5" />
                  </div>
                  <div>
                    <h2 className="font-display text-[17px] font-semibold tracking-[-0.01em]">Awaiting payment confirmation</h2>
                    <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
                      {pendingPayment.plan_label} · {formatMoney(pendingPayment.amount_minor, pendingPayment.currency_symbol)} {pendingPayment.currency}
                      {pendingPayment.viewers_covered > 0 ? ` for ${pendingPayment.viewers_covered} viewer slot${pendingPayment.viewers_covered === 1 ? "" : "s"}` : " for unlimited viewers"}
                      . Pay on the secure hosted page from {pendingPayment.provider === "razorpay" ? "Razorpay" : "Stripe"}. The show unlocks only after the server verifies the payment.
                    </p>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
                      <span className="rounded-full border border-white/[0.07] bg-white/[0.03] px-2.5 py-1 font-mono text-[10.5px]">{pendingPayment.transaction_id}</span>
                      <span>Created {dateTime(pendingPayment.created_at)}</span>
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                  <Button variant="primary" icon={ExternalLink} loading={busy === `open-${pendingPayment.id}`} onClick={() => void openCheckout(pendingPayment.id)}>
                    Open secure payment page
                  </Button>
                  <Button variant="secondary" icon={RefreshCw} loading={busy === `verify-${pendingPayment.id}`} onClick={() => void verifyPayment(pendingPayment.id)}>
                    Verify payment
                  </Button>
                  <Button variant="ghost" icon={XCircle} disabled={busy !== null} onClick={() => setConfirmCancel(true)}>
                    Cancel
                  </Button>
                </div>
              </div>
              <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3.5 py-3 text-[11.5px] leading-relaxed text-muted">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success/80" />
                CinemaCast never stores card details and never trusts a browser "success" page. The server checks the signed provider webhook or asks the provider directly.
              </div>
            </Card>
          ) : null}

          {!passPaid && summary.payment_status === "payment_failed" && !pendingPayment ? (
            <InlineNote tone="danger" icon={XCircle}>
              The last payment failed{summary.latest_payment?.failure_reason ? `: ${summary.latest_payment.failure_reason}` : "."} No viewer access was unlocked. You can create a new payment below.
            </InlineNote>
          ) : null}

          {!showEnded && !passPaid && !(pendingPayment && pendingPayment.status === "pending") ? (
            <Card className="p-5 sm:p-6">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Confirm payment</h2>
                  {selectedPlan === "pay_per_viewer" ? (
                    <>
                      <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
                        {ppvDueMinor > 0 ? (
                          <>
                            Pay <span className="font-semibold text-ink">{priceLabel(ppvDueMinor, symbol)}</span> for{" "}
                            <span className="font-semibold text-ink">{ppvSlotsNeeded} new viewer slot{ppvSlotsNeeded === 1 ? "" : "s"}</span> ({estimate} viewer{estimate === 1 ? "" : "s"} at {priceLabel(unitMinor, symbol)} each{ppvPaidSlots > 0 ? `; ${ppvPaidSlots} already paid` : ""}).
                          </>
                        ) : (
                          <>This show already has {ppvPaidSlots} paid viewer slot{ppvPaidSlots === 1 ? "" : "s"}. Lower the estimate or keep the current slots.</>
                        )}
                      </p>
                      <p className="mt-1 text-[11.5px] text-muted">
                        Unique viewers who join are counted once. Reconnecting to an existing session is never charged again. The total charged is always calculated on the server.
                      </p>
                    </>
                  ) : selectedPlan === "unlimited_pass" ? (
                    <>
                      <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
                        Pay <span className="font-semibold text-ink">{priceLabel(passMinor, symbol)}</span> once to unlock <span className="font-semibold text-ink">unlimited viewers for this show only</span>. No per-viewer charges. The pass does not carry over to another show.
                      </p>
                      <p className="mt-1 text-[11.5px] text-muted">Estimated audience: {estimate} viewer{estimate === 1 ? "" : "s"}. You pay the same {priceLabel(passMinor, symbol)} no matter how many viewers join.</p>
                    </>
                  ) : (
                    <p className="mt-1 text-xs text-muted">Select a plan card above to see the amount before you pay.</p>
                  )}
                  {currencyInfo && !currencyInfo.provider_ready ? (
                    <InlineNote tone="warning" icon={AlertTriangle} className="mt-3">
                      Online payments for {currency} are not configured on this server yet. Add the {currencyInfo.provider === "razorpay" ? "Razorpay" : "Stripe"} keys, the webhook secret and CINEMACAST_PUBLIC_BASE_URL to the server environment. No payment is taken until then.
                    </InlineNote>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-col items-stretch gap-2">
                  <Button
                    variant="primary"
                    size="lg"
                    icon={CreditCard}
                    loading={busy === "checkout"}
                    disabled={!selectedPlan || busy !== null || (selectedPlan === "pay_per_viewer" && ppvSlotsNeeded <= 0)}
                    onClick={() => void createPayment()}
                  >
                    {selectedPlan === "pay_per_viewer"
                      ? ppvSlotsNeeded > 0
                        ? `Pay ${priceLabel(ppvDueMinor, symbol)} for ${ppvSlotsNeeded} viewer slot${ppvSlotsNeeded === 1 ? "" : "s"}`
                        : "No new viewer slots needed"
                      : selectedPlan === "unlimited_pass"
                        ? `Pay ${priceLabel(passMinor, symbol)} for Unlimited Show Pass`
                        : "Choose a plan"}
                  </Button>
                  <span className="text-center text-[11px] text-muted">
                    {selectedPlan === "unlimited_pass" ? "Unlimited viewers · one show only" : "One-time payment · no subscription"}
                  </span>
                </div>
              </div>
            </Card>
          ) : null}

          {paymentRows.length > 0 ? (
            <Card className="overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-3 pt-5">
                <div>
                  <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Payments for this show</h2>
                  <p className="mt-0.5 text-xs text-muted">Complete payment history with unique transaction IDs. Receipts are generated from server records.</p>
                </div>
                <Link to="/revenue" className="inline-flex items-center gap-1.5 text-xs font-medium text-accent transition-colors hover:text-accent">
                  Revenue & Billing <ExternalLink className="h-3.5 w-3.5" />
                </Link>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] text-left text-[12.5px]">
                  <thead>
                    <tr className="border-y border-white/[0.055] bg-white/[0.018] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                      <th className="px-5 py-3 font-medium">Transaction</th>
                      <th className="px-4 py-3 font-medium">Plan</th>
                      <th className="px-4 py-3 font-medium">Amount</th>
                      <th className="px-4 py-3 font-medium">Status</th>
                      <th className="px-4 py-3 font-medium">Created</th>
                      <th className="px-5 py-3 text-right font-medium">Receipt</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paymentRows.slice(0, 8).map((item) => (
                      <tr key={item.id} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.022]">
                        <td className="px-5 py-3 font-mono text-[11px] text-accent">{item.transaction_id}</td>
                        <td className="px-4 py-3 text-ink/80">
                          {item.plan_label}
                          {item.viewers_covered > 0 ? ` · ${item.viewers_covered} slot${item.viewers_covered === 1 ? "" : "s"}` : ""}
                        </td>
                        <td className="px-4 py-3 font-medium text-ink">{formatMoney(item.amount_minor, item.currency_symbol)} {item.currency}</td>
                        <td className="px-4 py-3">
                          <Badge tone={PAYMENT_TONE[item.status] ?? "neutral"} dot>{item.status_label}</Badge>
                        </td>
                        <td className="px-4 py-3 text-[11.5px] text-muted">{dateTime(item.created_at)}</td>
                        <td className="px-5 py-3 text-right">
                          {item.status === "success" || item.status === "refunded" ? (
                            <Button size="sm" variant="secondary" icon={ReceiptText} loading={busy === `receipt-${item.id}`} onClick={() => void downloadReceipt(item.id)}>
                              Receipt
                            </Button>
                          ) : (
                            <span className="text-[11px] text-muted">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          ) : null}

          <InlineNote tone="accent" icon={Info}>
            <span className="font-medium text-ink">How billing stays fair.</span> All prices and totals come from the server. Each show has a unique unguessable show ID. A unique viewer is counted once per show; reconnects and resumed sessions are never charged again. The Unlimited Show Pass unlocks unlimited viewers for this show only and is never carried over to another show.
          </InlineNote>

          <ConfirmDialog
            open={confirmCancel}
            onClose={() => (!busy ? setConfirmCancel(false) : undefined)}
            onConfirm={() => (pendingPayment ? void cancelPayment(pendingPayment.id) : setConfirmCancel(false))}
            title="Cancel this payment?"
            message="The checkout link will stop working and no viewer access will be unlocked. You can create a new payment later."
            confirmLabel="Cancel payment"
            tone="danger"
            icon={XCircle}
            loading={Boolean(busy)}
          />
        </>
      )}
    </div>
  );
}
