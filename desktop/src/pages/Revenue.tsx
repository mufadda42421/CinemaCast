import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  BadgeCheck,
  CalendarDays,
  CircleDollarSign,
  CreditCard,
  ExternalLink,
  Filter,
  ReceiptText,
  RefreshCw,
  RotateCcw,
  Ticket,
  TrendingUp,
  Users,
  Wallet,
  XCircle,
} from "lucide-react";
import { api, downloadFromApi } from "../lib/api";
import { cn, dateTime, errorMessage } from "../lib/format";
import type { BillingConfig, PaymentRecord, RevenueDashboard, ShowPaymentStatus } from "../lib/types";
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
  Select,
  Spinner,
  StatCard,
  useToast,
} from "../components/ui";
import type { Tone } from "../lib/types";

const SHOW_TONE: Record<ShowPaymentStatus, Tone> = {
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

function money(minor: number, currency: string): string {
  const symbol = currency === "INR" ? "₹" : currency === "USD" ? "$" : `${currency} `;
  const major = minor / 100;
  return `${symbol}${Number.isInteger(major) ? major : major.toFixed(2)}`;
}

function currencyLine(map: Record<string, number> | undefined): string {
  const entries = Object.entries(map ?? {}).filter(([, value]) => value > 0);
  if (entries.length === 0) return "—";
  return entries.map(([currency, value]) => money(value, currency)).join(" · ");
}

export default function Revenue() {
  const { push } = useToast();
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [showId, setShowId] = useState("");
  const [plan, setPlan] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [refundTarget, setRefundTarget] = useState<PaymentRecord | null>(null);
  const { serverTick, refreshHalls } = useApp();

  const configQuery = usePolling(() => api<BillingConfig>("/api/billing/config"), [], { intervalMs: 60000 });
  const showsQuery = usePolling(() => api<{ items: Array<{ show_id: string; hall_name: string; movie_title: string }> }>("/api/billing/shows"), [], { intervalMs: 15000 });
  const dashboard = usePolling(
    () =>
      api<RevenueDashboard>("/api/billing/dashboard", {
        query: { date_from: dateFrom || undefined, date_to: dateTo || undefined, show_id: showId || undefined, plan: plan || undefined },
      }),
    [dateFrom, dateTo, showId, plan, serverTick],
    { intervalMs: 6000 },
  );
  const data = dashboard.data;
  const config = configQuery.data;

  const currencies = useMemo(() => {
    const codes = new Set<string>(["INR", "USD"]);
    for (const code of Object.keys(data?.revenue_by_currency ?? {})) codes.add(code);
    return Array.from(codes);
  }, [data]);

  const refreshAll = () => {
    dashboard.refresh();
    showsQuery.refresh();
    configQuery.refresh();
    refreshHalls();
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

  const verifyPayment = async (paymentId: number) => {
    setBusy(`verify-${paymentId}`);
    try {
      const result = await api<{ payment: PaymentRecord; changed: boolean }>(`/api/billing/payments/${paymentId}/verify`, { method: "POST" });
      refreshAll();
      if (result.payment.status === "success") push({ title: "Payment verified", message: "The provider confirmed the payment on the server.", tone: "success" });
      else if (result.payment.status === "failed") push({ title: "Payment failed", message: result.payment.failure_reason || "The provider did not confirm this payment.", tone: "danger" });
      else if (result.payment.status === "cancelled") push({ title: "Payment cancelled", message: "This checkout expired or was cancelled.", tone: "warning" });
      else push({ title: "Payment not confirmed yet", message: "The provider has not confirmed this payment yet.", tone: "warning" });
    } catch (error) {
      push({ title: "Verification failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const openCheckout = async (paymentId: number) => {
    setBusy(`open-${paymentId}`);
    try {
      const result = await api<{ opened: boolean; checkout_url: string }>(`/api/billing/payments/${paymentId}/open`, { method: "POST" });
      if (!result.opened) {
        try {
          await navigator.clipboard.writeText(result.checkout_url);
          push({ title: "Browser did not open", message: "The secure checkout link was copied to the clipboard.", tone: "warning" });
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

  const cancelPayment = async (paymentId: number) => {
    setBusy(`cancel-${paymentId}`);
    try {
      await api(`/api/billing/payments/${paymentId}/cancel`, { method: "POST" });
      refreshAll();
      push({ title: "Payment cancelled", message: "The checkout was cancelled.", tone: "warning" });
    } catch (error) {
      push({ title: "Could not cancel payment", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  const refundPayment = async () => {
    if (!refundTarget) return;
    setBusy(`refund-${refundTarget.id}`);
    try {
      await api(`/api/billing/payments/${refundTarget.id}/refund`, { method: "POST", body: { reason: "Refund requested by cinema staff" } });
      push({ title: "Refund processed", message: "The provider accepted the refund. The show entitlement was updated.", tone: "success" });
      setRefundTarget(null);
      refreshAll();
    } catch (error) {
      setRefundTarget(null);
      push({ title: "Refund failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  if (!data && dashboard.loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Loading revenue and billing…
      </div>
    );
  }

  const hasFilters = Boolean(dateFrom || dateTo || showId || plan);
  const resetFilters = () => {
    setDateFrom("");
    setDateTo("");
    setShowId("");
    setPlan("");
  };

  const revenue = data?.revenue_by_currency ?? {};
  const totalMinor = currencies.reduce((sum, code) => sum + (revenue[code]?.total_minor ?? 0), 0);
  const totalPaidViewers = currencies.reduce((sum, code) => sum + (revenue[code]?.paid_viewers ?? 0), 0);
  const totalPassPurchases = currencies.reduce((sum, code) => sum + (revenue[code]?.pass_purchases ?? 0), 0);
  const providersReady = Object.values(config?.currencies ?? {}).map((item) => `${item.currency} (${item.provider})`);

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow="Revenue & Billing"
        title="Revenue & Billing"
        description="Show-level revenue, pass sales, per-viewer billing, payment history, failed payments and refunds. All amounts are stored in the exact regional currency, with no conversion."
        actions={
          <>
            <Badge tone="neutral">INR and USD kept separate</Badge>
            <Button variant="secondary" icon={RefreshCw} loading={dashboard.loading} onClick={() => refreshAll()}>
              Refresh
            </Button>
            <Link to="/pricing" className="inline-flex h-10 items-center gap-2 rounded-xl bg-gradient-to-r from-accent via-accent to-accent-2 px-4 text-[13px] font-semibold text-accent-ink shadow-[0_10px_28px_-10px_rgba(148,163,184,0.55)] transition-all hover:brightness-110">
              Show pricing <ExternalLink className="h-3.5 w-3.5" />
            </Link>
          </>
        }
      />

      {dashboard.error ? <ErrorBanner message={`Revenue refresh failed: ${errorMessage(dashboard.error)}`} onRetry={dashboard.refresh} /> : null}

      {config ? (
        <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
          <span>Configured providers:</span>
          {Object.values(config.currencies).map((item) => (
            <Badge key={item.currency} tone={item.provider_ready ? "success" : "warning"} dot>
              {item.currency} · {item.provider} · {item.provider_ready ? "ready" : "not configured"} · {money(item.pay_per_viewer_minor, item.currency)}/viewer · {money(item.unlimited_pass_minor, item.currency)}/pass
            </Badge>
          ))}
        </div>
      ) : null}

      {/* Filters */}
      <Card className="p-4 sm:p-5">
        <div className="mb-3.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.15em] text-muted">
          <Filter className="h-3.5 w-3.5 text-accent" /> Filters
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Field label="From date">
            <Input type="date" value={dateFrom} onChange={(event) => setDateFrom(event.target.value)} />
          </Field>
          <Field label="To date">
            <Input type="date" value={dateTo} onChange={(event) => setDateTo(event.target.value)} />
          </Field>
          <Field label="Show">
            <Select value={showId} onChange={(event) => setShowId(event.target.value)}>
              <option value="">All shows</option>
              {(showsQuery.data?.items ?? []).map((item) => (
                <option key={item.show_id} value={item.show_id}>
                  {item.hall_name} · {item.movie_title || "Movie"} · {item.show_id.slice(0, 8)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Payment type">
            <Select value={plan} onChange={(event) => setPlan(event.target.value)}>
              <option value="">All payment types</option>
              <option value="pay_per_viewer">Pay Per Viewer</option>
              <option value="unlimited_pass">Unlimited Show Pass</option>
            </Select>
          </Field>
        </div>
        {hasFilters ? (
          <div className="mt-3.5 flex items-center justify-between gap-3">
            <span className="text-[11.5px] text-muted">Filters apply to revenue totals, payment history, failed payments, refunds and revenue by date.</span>
            <Button size="sm" variant="ghost" icon={RotateCcw} onClick={resetFilters}>
              Clear filters
            </Button>
          </div>
        ) : null}
      </Card>

      {!data ? (
        <ErrorBanner message="No revenue data is available." onRetry={dashboard.refresh} />
      ) : (
        <>
          {/* Totals */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6">
            <StatCard
              label="Total revenue"
              value={totalMinor > 0 ? currencies.filter((code) => (revenue[code]?.total_minor ?? 0) > 0).map((code) => money(revenue[code].total_minor, code)).join(" · ") : money(0, "INR")}
              sub={providersReady.length ? `Separate regional currencies · ${providersReady.join(", ")}` : "Verified payments only"}
              icon={CircleDollarSign}
              tone="success"
            />
            <StatCard label="Total shows" value={data.shows_total} sub="QR shows created in CinemaCast" icon={CalendarDays} tone="accent" />
            <StatCard label="Total paid viewers" value={totalPaidViewers} sub="Unique billable viewers on Pay Per Viewer" icon={Users} tone="accent" />
            <StatCard label="Unlimited Show Pass purchases" value={totalPassPurchases} sub="One payment unlocks unlimited viewers for one show" icon={Ticket} tone="violet" />
            <StatCard label="Pay Per Viewer revenue" value={currencyLine(data.pay_per_viewer_revenue)} sub="₹50 / $0.50 per unique billable viewer" icon={TrendingUp} tone="accent" />
            <StatCard label="Pass revenue" value={currencyLine(data.unlimited_pass_revenue)} sub="₹499 / $4.90 per show" icon={Wallet} tone="violet" />
          </div>

          {/* Revenue by date + shows */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[0.9fr_1.1fr]">
            <Card className="overflow-hidden">
              <div className="px-5 pb-3 pt-5">
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Revenue by date</h2>
                <p className="mt-0.5 text-xs text-muted">Verified payments grouped by the day they were paid.</p>
              </div>
              {data.revenue_by_date.length === 0 ? (
                <EmptyState icon={CalendarDays} title="No revenue in this range" message="Verified payments appear here by date." compact />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[460px] text-left text-[12.5px]">
                    <thead>
                      <tr className="border-y border-white/[0.055] bg-white/[0.018] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                        <th className="px-5 py-3 font-medium">Date</th>
                        <th className="px-4 py-3 font-medium">Pay per viewer</th>
                        <th className="px-4 py-3 font-medium">Show passes</th>
                        <th className="px-5 py-3 text-right font-medium">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.revenue_by_date.map((row) => (
                        <tr key={String(row.date)} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.022]">
                          <td className="px-5 py-3 font-mono text-[11.5px] text-ink/80">{String(row.date)}</td>
                          <td className="px-4 py-3 text-ink/80">
                            {currencies.filter((code) => row[code]).map((code) => money(row[code].ppv_minor, code)).join(" · ") || "—"}
                          </td>
                          <td className="px-4 py-3 text-ink/80">
                            {currencies.filter((code) => row[code]).map((code) => money(row[code].pass_minor, code)).join(" · ") || "—"}
                          </td>
                          <td className="px-5 py-3 text-right font-medium text-ink">
                            {currencies.filter((code) => row[code]).map((code) => money(row[code].total_minor, code)).join(" · ") || "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <Card className="overflow-hidden">
              <div className="px-5 pb-3 pt-5">
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Shows and billing status</h2>
                <p className="mt-0.5 text-xs text-muted">Every show with its plan, payment status, viewers, amount charged and transaction reference.</p>
              </div>
              {data.shows.length === 0 ? (
                <EmptyState icon={BadgeCheck} title="No shows yet" message="Generate a QR code and choose a pricing plan to start a show." compact />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[820px] text-left text-[12.5px]">
                    <thead>
                      <tr className="border-y border-white/[0.055] bg-white/[0.018] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                        <th className="px-5 py-3 font-medium">Show</th>
                        <th className="px-4 py-3 font-medium">Plan</th>
                        <th className="px-4 py-3 font-medium">Status</th>
                        <th className="px-4 py-3 font-medium">Viewers</th>
                        <th className="px-4 py-3 font-medium">Charged</th>
                        <th className="px-5 py-3 font-medium">Transaction</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.shows.map((item) => (
                        <tr key={`${item.qr_id}-${item.show_id}`} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.022]">
                          <td className="px-5 py-3.5">
                            <div className="font-medium text-ink/80">{item.movie_title || "Movie"}</div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                              <span>{item.hall_name}</span>
                              <span className="font-mono text-[10.5px] text-accent" title={item.show_id}>{item.show_id.slice(0, 10)}…</span>
                            </div>
                          </td>
                          <td className="px-4 py-3.5 text-[11.5px] text-ink/80">{item.billing_plan_label || "—"}</td>
                          <td className="px-4 py-3.5">
                            <Badge tone={SHOW_TONE[item.payment_status]} dot pulse={item.payment_status === "active"}>
                              {item.payment_status_label}
                            </Badge>
                          </td>
                          <td className="px-4 py-3.5 text-[11.5px] text-ink/80">
                            {item.billable_viewers}
                            {item.unlimited_viewers ? " · unlimited" : item.billing_plan === "pay_per_viewer" ? ` / ${item.prepaid_viewers} paid` : ""}
                          </td>
                          <td className="px-4 py-3.5 text-[12px] font-medium text-ink">
                            {item.amount_charged_minor > 0 ? money(item.amount_charged_minor, item.billing_currency || "INR") : "—"}
                          </td>
                          <td className="px-5 py-3.5 font-mono text-[10.5px] text-muted" title={item.last_transaction_id ?? ""}>
                            {item.last_transaction_id ? `${item.last_transaction_id.slice(0, 14)}…` : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </div>

          {/* Payment history */}
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-3 pt-5">
              <div>
                <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Payment history</h2>
                <p className="mt-0.5 text-xs text-muted">Complete audit trail with unique transaction IDs and provider references. Card details are never stored.</p>
              </div>
              <Badge tone="neutral">{data.payments.length} record{data.payments.length === 1 ? "" : "s"}</Badge>
            </div>
            {data.payments.length === 0 ? (
              <EmptyState icon={CreditCard} title="No payments yet" message="Payments created from the Show Pricing screen appear here." compact />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1000px] text-left text-[12.5px]">
                  <thead>
                    <tr className="border-y border-white/[0.055] bg-white/[0.018] text-[10.5px] uppercase tracking-[0.11em] text-muted/80">
                      <th className="px-5 py-3 font-medium">Transaction</th>
                      <th className="px-4 py-3 font-medium">Show</th>
                      <th className="px-4 py-3 font-medium">Type</th>
                      <th className="px-4 py-3 font-medium">Amount</th>
                      <th className="px-4 py-3 font-medium">Status</th>
                      <th className="px-4 py-3 font-medium">Created</th>
                      <th className="px-5 py-3 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.payments.map((item) => (
                      <tr key={item.id} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.022]">
                        <td className="px-5 py-3.5">
                          <div className="font-mono text-[11px] text-accent">{item.transaction_id}</div>
                          <div className="mt-0.5 font-mono text-[10px] text-muted" title={item.provider_payment_id}>{item.provider} · {item.provider_payment_id ? item.provider_payment_id.slice(0, 16) : "no provider reference"}</div>
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="font-medium text-ink/80">{item.movie_title || "Movie"}</div>
                          <div className="mt-0.5 text-[11px] text-muted">{item.hall_name} · <span className="font-mono">{item.show_id.slice(0, 8)}</span></div>
                        </td>
                        <td className="px-4 py-3.5 text-[11.5px] text-ink/80">
                          {item.plan_label}
                          {item.plan === "pay_per_viewer" ? <div className="mt-0.5 text-[10.5px] text-muted">{item.viewers_covered} viewer slot{item.viewers_covered === 1 ? "" : "s"}</div> : null}
                        </td>
                        <td className="px-4 py-3.5 font-medium text-ink">{money(item.amount_minor, item.currency)} <span className="text-[10.5px] font-normal text-muted">{item.currency}</span></td>
                        <td className="px-4 py-3.5">
                          <Badge tone={PAYMENT_TONE[item.status] ?? "neutral"} dot>{item.status_label}</Badge>
                          {item.status === "failed" && item.failure_reason ? <div className="mt-1 max-w-[180px] truncate text-[10.5px] text-danger" title={item.failure_reason}>{item.failure_reason}</div> : null}
                          {item.status === "refunded" ? <div className="mt-1 text-[10.5px] text-muted">Refunded {item.refunded_at ? dateTime(item.refunded_at) : ""}</div> : null}
                        </td>
                        <td className="px-4 py-3.5 text-[11.5px] text-muted">{dateTime(item.created_at)}</td>
                        <td className="px-5 py-3.5">
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            {item.status === "pending" ? (
                              <>
                                <Button size="sm" variant="primary" icon={ExternalLink} loading={busy === `open-${item.id}`} onClick={() => void openCheckout(item.id)}>
                                  Open
                                </Button>
                                <Button size="sm" variant="secondary" icon={RefreshCw} loading={busy === `verify-${item.id}`} onClick={() => void verifyPayment(item.id)}>
                                  Verify
                                </Button>
                                <Button size="sm" variant="ghost" icon={XCircle} disabled={busy !== null} onClick={() => void cancelPayment(item.id)}>
                                  Cancel
                                </Button>
                              </>
                            ) : null}
                            {item.status === "failed" ? (
                              <Button size="sm" variant="secondary" icon={RefreshCw} loading={busy === `verify-${item.id}`} onClick={() => void verifyPayment(item.id)}>
                                Recheck
                              </Button>
                            ) : null}
                            {item.status === "success" || item.status === "refunded" ? (
                              <Button size="sm" variant="secondary" icon={ReceiptText} loading={busy === `receipt-${item.id}`} onClick={() => void downloadReceipt(item.id)}>
                                Receipt
                              </Button>
                            ) : null}
                            {item.status === "success" ? (
                              <Button size="sm" variant="danger" icon={RotateCcw} disabled={busy !== null} onClick={() => setRefundTarget(item)}>
                                Refund
                              </Button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {/* Failed payments & refunds */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <Card className="p-5 sm:p-6">
              <div className="mb-4 flex items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-danger/25 bg-danger/[0.1] text-danger">
                    <AlertTriangle className="h-4 w-4" />
                  </div>
                  <div>
                    <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Failed payments</h2>
                    <p className="mt-0.5 text-xs text-muted">Failed or declined payments never unlock a show.</p>
                  </div>
                </div>
                <Badge tone={data.failed_payments.length ? "danger" : "neutral"}>{data.failed_payments.length}</Badge>
              </div>
              {data.failed_payments.length === 0 ? (
                <p className="rounded-xl border border-white/[0.055] bg-card-2/50 px-4 py-3 text-xs text-muted">No failed payments in this range.</p>
              ) : (
                <div className="space-y-2">
                  {data.failed_payments.slice(0, 20).map((item) => (
                    <div key={item.id} className="flex items-center justify-between gap-3 rounded-xl border border-danger/15 bg-danger/[0.04] px-3.5 py-2.5">
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11px] text-ink/80">{item.transaction_id}</div>
                        <div className="mt-0.5 truncate text-[11px] text-muted">{item.plan_label} · {money(item.amount_minor, item.currency)} · {item.failure_reason || "Payment failed"}</div>
                      </div>
                      <span className="shrink-0 text-[10.5px] text-muted">{dateTime(item.created_at)}</span>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            <Card className="p-5 sm:p-6">
              <div className="mb-4 flex items-start justify-between gap-3">
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent-2/25 bg-accent-2/[0.1] text-accent-2">
                    <RotateCcw className="h-4 w-4" />
                  </div>
                  <div>
                    <h2 className="font-display text-[16px] font-semibold tracking-[-0.01em]">Refund records</h2>
                    <p className="mt-0.5 text-xs text-muted">Refunds sent through the provider. A full refund removes the show entitlement.</p>
                  </div>
                </div>
                <Badge tone={data.refunds.length ? "violet" : "neutral"}>{data.refunds.length}</Badge>
              </div>
              {data.refunds.length === 0 ? (
                <p className="rounded-xl border border-white/[0.055] bg-card-2/50 px-4 py-3 text-xs text-muted">No refunds in this range.</p>
              ) : (
                <div className="space-y-2">
                  {data.refunds.slice(0, 20).map((item) => (
                    <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.055] bg-white/[0.02] px-3.5 py-2.5">
                      <div className="min-w-0">
                        <div className="truncate font-mono text-[11px] text-ink/80">{item.transaction_id}</div>
                        <div className="mt-0.5 truncate text-[11px] text-muted">{item.plan_label} · {money(item.refunded_amount_minor || item.amount_minor, item.currency)} · refunded {item.refunded_at ? dateTime(item.refunded_at) : "—"}</div>
                        {item.provider_refund_id ? <div className="mt-0.5 truncate font-mono text-[10px] text-muted">refund ref {item.provider_refund_id}</div> : null}
                      </div>
                      <Button size="sm" variant="secondary" icon={ReceiptText} loading={busy === `receipt-${item.id}`} onClick={() => void downloadReceipt(item.id)}>
                        Receipt
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>

          <div className={cn("rounded-2xl border border-white/[0.07] bg-card-2/70 px-5 py-4 text-[11.5px] leading-relaxed text-muted")}>
            <span className="font-medium text-ink">Billing rules.</span> CinemaCast is free to download. Each show uses one plan: Pay Per Viewer ({money(config?.currencies.INR.pay_per_viewer_minor ?? 5000, "INR")} or {money(config?.currencies.USD.pay_per_viewer_minor ?? 50, "USD")} per unique billable viewer) or Unlimited Show Pass ({money(config?.currencies.INR.unlimited_pass_minor ?? 49900, "INR")} or {money(config?.currencies.USD.unlimited_pass_minor ?? 490, "USD")} per show, unlimited viewers for that show only). Prices come from the server configuration. Payments unlock only after a signed provider webhook or an authoritative server-side check. No hidden fees, no recurring subscriptions.
          </div>

          <ConfirmDialog
            open={Boolean(refundTarget)}
            onClose={() => (!busy ? setRefundTarget(null) : undefined)}
            onConfirm={() => void refundPayment()}
            title="Refund this payment?"
            message={
              <>
                CinemaCast will send a full refund of{" "}
                <span className="font-semibold text-ink">{refundTarget ? money(refundTarget.amount_minor, refundTarget.currency) : ""}</span>{" "}
                through {refundTarget?.provider === "razorpay" ? "Razorpay" : "Stripe"} for transaction{" "}
                <span className="font-mono text-[12px] text-ink">{refundTarget?.transaction_id}</span>. The refund is recorded only after the provider accepts it. Viewer access for the show changes if the refund removes the show entitlement.
              </>
            }
            confirmLabel="Send refund"
            tone="danger"
            icon={RotateCcw}
            loading={Boolean(busy)}
          />
        </>
      )}
    </div>
  );
}
