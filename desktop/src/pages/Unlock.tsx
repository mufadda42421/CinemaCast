import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  BadgeCheck,
  CreditCard,
  ExternalLink,
  Lock,
  RefreshCw,
  ShieldCheck,
  Unlock as UnlockIcon,
  XCircle,
} from "lucide-react";
import { api } from "../lib/api";
import { cn, dateTime, errorMessage } from "../lib/format";
import type { AppAccessStatus, AppPaymentRecord } from "../lib/types";
import { usePolling } from "../hooks/useApi";
import { useApp } from "../context/AppContext";
import { Badge, Button, Card, InlineNote, PageHeader, Spinner, useToast } from "../components/ui";
import { formatMoney } from "./Pricing";

type CurrencyId = "INR" | "USD";

export default function Unlock({ standalone = false }: { standalone?: boolean }) {
  const { access, unlocked, accessLoading, refreshAccess } = useApp();
  const { push } = useToast();
  const [currency, setCurrency] = useState<CurrencyId>("INR");
  const [busy, setBusy] = useState<string | null>(null);
  const [activePaymentId, setActivePaymentId] = useState<number | null>(null);

  const pendingId = activePaymentId ?? access?.pending_payment?.id ?? null;
  const paymentQuery = usePolling(
    () => (pendingId ? api<AppPaymentRecord>(`/api/access/payments/${pendingId}`) : Promise.resolve(null)),
    [pendingId],
    { intervalMs: 3000, enabled: pendingId !== null },
  );
  const pending: AppPaymentRecord | null =
    paymentQuery.data && paymentQuery.data.id === pendingId
      ? paymentQuery.data
      : access?.pending_payment && access.pending_payment.id === pendingId
        ? access.pending_payment
        : null;
  const lastStatus = useRef<string | null>(null);

  useEffect(() => {
    if (!pending) return;
    const key = `${pending.id}:${pending.status}`;
    if (lastStatus.current === key) return;
    lastStatus.current = key;
    if (pending.status === "success") {
      void refreshAccess().then(() => {
        push({ title: "CinemaCast unlocked", message: "Payment verified. All features are now available.", tone: "success" });
      });
    } else if (pending.status === "failed") {
      push({ title: "Payment failed", message: pending.failure_reason || "The payment did not complete.", tone: "danger" });
      void refreshAccess();
    }
  }, [pending, refreshAccess, push]);

  const currencyInfo = access?.currencies[currency];
  const priceMinor = currencyInfo?.price_minor ?? 0;
  const symbol = currencyInfo?.symbol ?? (currency === "INR" ? "₹" : "$");

  const createPayment = async () => {
    setBusy("checkout");
    try {
      const response = await api<{ payment: AppPaymentRecord; status: AppAccessStatus }>("/api/access/checkout", {
        method: "POST",
        body: { currency },
      });
      setActivePaymentId(response.payment.id);
      await refreshAccess();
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
      const result = await api<{ opened: boolean; checkout_url: string }>(`/api/access/payments/${paymentId}/open`, { method: "POST" });
      if (result.opened) {
        push({ title: "Payment page opened", message: "Complete the payment in your browser, then return here. CinemaCast verifies the payment on the server.", tone: "accent" });
      } else {
        try {
          await navigator.clipboard.writeText(result.checkout_url);
          push({ title: "Browser did not open", message: "The secure checkout link was copied to the clipboard. Paste it in a browser to pay.", tone: "warning" });
        } catch {
          push({ title: "Browser did not open", message: "Open the checkout link in a browser to pay.", tone: "warning" });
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
      const result = await api<{ payment: AppPaymentRecord; status: AppAccessStatus; changed: boolean }>(`/api/access/payments/${paymentId}/verify`, { method: "POST" });
      await refreshAccess();
      if (result.payment.status === "success") {
        push({ title: "CinemaCast unlocked", message: "The provider confirmed the payment on the server. All features are now available.", tone: "success" });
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
      await api(`/api/access/payments/${paymentId}/cancel`, { method: "POST" });
      setActivePaymentId(null);
      await refreshAccess();
      push({ title: "Payment cancelled", message: "The checkout was cancelled. CinemaCast stays in view-only mode.", tone: "warning" });
    } catch (error) {
      push({ title: "Could not cancel payment", message: errorMessage(error), tone: "danger" });
    } finally {
      setBusy(null);
    }
  };

  if (accessLoading && !access) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center text-muted">
        <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Checking access…
      </div>
    );
  }

  return (
    <div className={cn("animate-in space-y-6", standalone && "mx-auto w-full max-w-4xl")}>
      <PageHeader
        eyebrow="CinemaCast access"
        title={unlocked ? "CinemaCast is unlocked" : "Unlock CinemaCast"}
        description={
          unlocked
            ? "All CinemaCast features are available on this installation. The unlock is a one-time payment and does not expire."
            : "CinemaCast is in view-only mode. You can look around the app, but you cannot use any features until you pay once."
        }
        actions={
          <>
            <Badge tone={unlocked ? "success" : "warning"} dot pulse={!unlocked}>
              {unlocked ? "Full access" : "View-only mode"}
            </Badge>
            {unlocked && !standalone ? (
              <Link to="/" className="inline-flex h-10 items-center gap-2 rounded-xl bg-gradient-to-r from-accent via-accent to-accent-2 px-4 text-[13px] font-semibold text-accent-ink">
                Open Dashboard
              </Link>
            ) : null}
          </>
        }
      />

      {unlocked ? (
        <Card className="relative overflow-hidden p-5 sm:p-6">
          <div className="pointer-events-none absolute -right-16 -top-20 h-64 w-64 rounded-full bg-success/[0.14] blur-3xl" />
          <div className="relative flex items-start gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-success/25 bg-success/[0.1] text-success">
              <BadgeCheck className="h-5 w-5" />
            </div>
            <div>
              <h2 className="font-display text-[17px] font-semibold tracking-[-0.01em]">All features unlocked</h2>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
                Create cinemas and halls, add movies, start the streaming server, generate QR shows and use every CinemaCast tool.
                Show-level plans are still required for each show.
              </p>
              {access?.latest_payment ? (
                <div className="mt-3 flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
                  <span className="rounded-full border border-white/[0.07] bg-white/[0.03] px-2.5 py-1 font-mono text-[10.5px]">{access.latest_payment.transaction_id}</span>
                  <span>{formatMoney(access.latest_payment.amount_minor, access.latest_payment.currency_symbol)} · {access.latest_payment.status_label}</span>
                  {access.latest_payment.paid_at ? <span>· paid {dateTime(access.latest_payment.paid_at)}</span> : null}
                </div>
              ) : null}
            </div>
          </div>
        </Card>
      ) : (
        <>
          <InlineNote tone="warning" icon={Lock}>
            <span className="font-medium text-ink">View-only mode is active.</span> Reading pages is allowed, but every feature request is blocked on the server until payment is verified. Nothing is unlocked by a browser success page.
          </InlineNote>

          <Card className="p-5 sm:p-6">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
              <div className="flex items-start gap-3.5">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent/25 bg-accent/[0.1] text-accent">
                  <UnlockIcon className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="font-display text-[18px] font-semibold tracking-[-0.01em]">One-time app unlock</h2>
                  <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
                    Pay once to unlock all CinemaCast features on this installation. No subscription and no recurring charge. INR and USD use their own listed prices. No currency conversion is applied.
                  </p>
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {(["INR", "USD"] as CurrencyId[]).map((code) => {
                      const info = access?.currencies[code];
                      const active = currency === code;
                      return (
                        <button
                          key={code}
                          type="button"
                          onClick={() => {
                            setCurrency(code);
                            setActivePaymentId(null);
                          }}
                          disabled={Boolean(pending && pending.status === "pending")}
                          className={cn(
                            "rounded-xl border px-3.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                            active ? "border-accent/40 bg-accent/[0.12]" : "border-white/[0.08] bg-white/[0.03] hover:border-white/[0.16]",
                          )}
                        >
                          <div className="text-[10px] font-medium uppercase tracking-[0.1em] text-muted">{info?.label ?? code}</div>
                          <div className={cn("mt-0.5 font-display text-[18px] font-semibold", active ? "text-accent" : "text-ink")}>
                            {formatMoney(info?.price_minor ?? 0, info?.symbol ?? (code === "INR" ? "₹" : "$"))}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-stretch gap-2">
                <Button
                  variant="primary"
                  size="lg"
                  icon={CreditCard}
                  loading={busy === "checkout"}
                  disabled={busy !== null || Boolean(pending && pending.status === "pending")}
                  onClick={() => void createPayment()}
                >
                  {pending && pending.status === "pending" ? "Payment waiting" : `Pay ${formatMoney(priceMinor, symbol)} to unlock`}
                </Button>
                <span className="text-center text-[11px] text-muted">One-time payment · no subscription</span>
              </div>
            </div>
            {currencyInfo && !currencyInfo.provider_ready ? (
              <InlineNote tone="warning" icon={AlertTriangle} className="mt-4">
                Online payments for {currency} are not configured on this server yet. Add the {currencyInfo.provider === "razorpay" ? "Razorpay" : "Stripe"} keys, the webhook secret and CINEMACAST_PUBLIC_BASE_URL to the server environment. No payment is taken until then.
              </InlineNote>
            ) : null}
          </Card>

          {pending && pending.status === "pending" ? (
            <Card className="border-warning/30 p-5 sm:p-6">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                <div className="flex items-start gap-3.5">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-warning/25 bg-warning/[0.1] text-warning">
                    <CreditCard className="h-5 w-5" />
                  </div>
                  <div>
                    <h2 className="font-display text-[17px] font-semibold tracking-[-0.01em]">Awaiting payment confirmation</h2>
                    <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted">
                      {formatMoney(pending.amount_minor, pending.currency_symbol)} {pending.currency} · one-time app unlock. Pay on the secure hosted page from {pending.provider === "razorpay" ? "Razorpay" : "Stripe"}. CinemaCast unlocks only after the server verifies the payment.
                    </p>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11.5px] text-muted">
                      <span className="rounded-full border border-white/[0.07] bg-white/[0.03] px-2.5 py-1 font-mono text-[10.5px]">{pending.transaction_id}</span>
                      <span>Created {dateTime(pending.created_at)}</span>
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2.5">
                  <Button variant="primary" icon={ExternalLink} loading={busy === `open-${pending.id}`} onClick={() => void openCheckout(pending.id)}>
                    Open secure payment page
                  </Button>
                  <Button variant="secondary" icon={RefreshCw} loading={busy === `verify-${pending.id}`} onClick={() => void verifyPayment(pending.id)}>
                    Verify payment
                  </Button>
                  <Button variant="ghost" icon={XCircle} disabled={busy !== null} onClick={() => void cancelPayment(pending.id)}>
                    Cancel
                  </Button>
                </div>
              </div>
            </Card>
          ) : null}

          {pending && pending.status === "failed" && !(access?.pending_payment && access.pending_payment.status === "pending") ? (
            <InlineNote tone="danger" icon={XCircle}>
              The last payment failed{pending.failure_reason ? `: ${pending.failure_reason}` : "."} CinemaCast stays in view-only mode. Create a new payment above.
            </InlineNote>
          ) : null}

          <InlineNote tone="accent" icon={ShieldCheck}>
            <span className="font-medium text-ink">Secure by design.</span> CinemaCast never stores card details and never trusts a browser "success" page. The server checks the signed provider webhook or asks the provider directly. A refund removes the unlock.
          </InlineNote>
        </>
      )}
    </div>
  );
}
