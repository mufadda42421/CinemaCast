import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, Building2, Check, CheckCircle2, Info, Loader2, MapPin, Ruler, Save, Users, Wifi } from "lucide-react";
import { api } from "../lib/api";
import { cn, errorMessage } from "../lib/format";
import type { Cinema, Hall, HallEstimate, NetworkInterface } from "../lib/types";
import { Button, ErrorBanner, Field, InlineNote, Input, Select } from "./ui";

const FREQUENCIES = ["2.4 GHz", "5 GHz", "6 GHz", "Mixed / Dual-band"];

interface FormState {
  name: string;
  width_m: string;
  length_m: string;
  height_m: string;
  capacity: string;
  wifi_ap_count: string;
  ap_models: string;
  wifi_frequency: string;
  network_interface: string;
  max_viewers: string;
}

function initialState(hall?: Hall | null): FormState {
  return {
    name: hall?.name ?? "",
    width_m: String(hall?.width_m ?? 18),
    length_m: String(hall?.length_m ?? 24),
    height_m: String(hall?.height_m ?? 6),
    capacity: String(hall?.capacity ?? 120),
    wifi_ap_count: String(hall?.wifi_ap_count ?? 2),
    ap_models: hall?.ap_models ?? "",
    wifi_frequency: hall?.wifi_frequency ?? "5 GHz",
    network_interface: hall?.network_interface ?? "",
    max_viewers: String(hall?.max_viewers ?? 20),
  };
}

function numberValue(text: string): number {
  return Number(String(text).replace(",", ".").trim());
}

function validateBasics(state: FormState, editing: boolean, mode: "existing" | "new", cinemaId: number | "", cinemas: Cinema[], newCinemaName: string): string | null {
  if (!editing) {
    if (mode === "existing") {
      if (!cinemaId || !cinemas.some((cinema) => cinema.id === Number(cinemaId))) return "Select the cinema for this hall.";
    } else if (!newCinemaName.trim()) {
      return "Enter a name for the new cinema.";
    } else if (newCinemaName.trim().length > 100) {
      return "The cinema name must be 100 characters or fewer.";
    }
  }
  if (!state.name.trim()) return "Enter a hall name.";
  if (state.name.trim().length > 100) return "The hall name must be 100 characters or fewer.";
  const width = numberValue(state.width_m);
  const length = numberValue(state.length_m);
  const height = numberValue(state.height_m);
  const capacity = numberValue(state.capacity);
  if (!Number.isFinite(width) || width <= 0 || width > 500) return "Hall width must be between 0 and 500 metres.";
  if (!Number.isFinite(length) || length <= 0 || length > 500) return "Hall length must be between 0 and 500 metres.";
  if (!Number.isFinite(height) || height <= 0 || height > 100) return "Hall height must be between 0 and 100 metres.";
  if (!Number.isInteger(capacity) || capacity < 0 || capacity > 100000) return "Capacity must be a whole number between 0 and 100,000.";
  return null;
}

function validateNetwork(state: FormState): string | null {
  const aps = numberValue(state.wifi_ap_count);
  const viewers = numberValue(state.max_viewers);
  if (!Number.isInteger(aps) || aps < 0 || aps > 500) return "Wi-Fi access points must be a whole number between 0 and 500.";
  if (!Number.isInteger(viewers) || viewers < 1 || viewers > 500) return "Maximum concurrent viewers must be between 1 and 500.";
  if (!FREQUENCIES.includes(state.wifi_frequency)) return "Select the Wi-Fi frequency band.";
  if (state.ap_models.trim().length > 240) return "Access point models must be 240 characters or fewer.";
  return null;
}

function makePayload(state: FormState, cinemaId: number | null): Record<string, any> {
  return {
    cinema_id: cinemaId,
    name: state.name.trim(),
    width_m: numberValue(state.width_m),
    length_m: numberValue(state.length_m),
    height_m: numberValue(state.height_m),
    capacity: Math.round(numberValue(state.capacity)),
    wifi_ap_count: Math.round(numberValue(state.wifi_ap_count)),
    ap_models: state.ap_models.trim(),
    wifi_frequency: state.wifi_frequency,
    network_interface: state.network_interface,
    max_viewers: Math.round(numberValue(state.max_viewers)),
  };
}

const STEPS = [
  { id: 1, label: "Cinema & hall", icon: Building2 },
  { id: 2, label: "Network & viewers", icon: Wifi },
  { id: 3, label: "Review & estimate", icon: CheckCircle2 },
];

export default function HallFormWizard({
  cinemas,
  initialHall,
  initialCinemaId,
  onSaved,
  onCancel,
  submitLabel,
}: {
  cinemas: Cinema[];
  initialHall?: Hall | null;
  initialCinemaId?: number | null;
  onSaved: (hall: Hall) => void | Promise<void>;
  onCancel?: () => void;
  submitLabel?: string;
}) {
  const editing = Boolean(initialHall);
  const [step, setStep] = useState(1);
  const [mode, setMode] = useState<"existing" | "new">(cinemas.length > 0 || editing ? "existing" : "new");
  const [cinemaId, setCinemaId] = useState<number | "">(initialHall?.cinema_id ?? initialCinemaId ?? cinemas[0]?.id ?? "");
  const [newCinemaName, setNewCinemaName] = useState("");
  const [state, setState] = useState<FormState>(() => initialState(initialHall));
  const [interfaces, setInterfaces] = useState<NetworkInterface[]>([]);
  const [estimate, setEstimate] = useState<HallEstimate | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<{ interfaces: NetworkInterface[] }>("/api/network/status")
      .then((response) => {
        if (!cancelled) setInterfaces(response.interfaces || []);
      })
      .catch(() => {
        /* interface list is optional for the wizard */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!editing && cinemas.length > 0 && (cinemaId === "" || !cinemas.some((cinema) => cinema.id === Number(cinemaId)))) {
      setCinemaId(cinemas[0].id);
    }
  }, [cinemas, editing, cinemaId]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setState((previous) => ({ ...previous, [key]: value }));
    setError(null);
  };

  const selectedCinema = useMemo(() => cinemas.find((cinema) => cinema.id === Number(cinemaId)) ?? null, [cinemas, cinemaId]);
  const interfaceNames = useMemo(() => interfaces.map((item) => item.name), [interfaces]);

  const computeEstimate = async () => {
    setEstimating(true);
    setEstimateError(null);
    try {
      const payload = makePayload(state, mode === "existing" && cinemaId !== "" ? Number(cinemaId) : null);
      const response = await api<{ estimate: HallEstimate }>("/api/halls/estimate", { method: "POST", body: payload });
      setEstimate(response.estimate);
    } catch (err) {
      setEstimate(null);
      setEstimateError(errorMessage(err));
    } finally {
      setEstimating(false);
    }
  };

  useEffect(() => {
    if (step === 3) void computeEstimate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const goNext = () => {
    setError(null);
    if (step === 1) {
      const problem = editing ? validateBasics(state, true, mode, cinemaId, cinemas, newCinemaName) : validateBasics(state, false, mode, cinemaId, cinemas, newCinemaName);
      if (problem) {
        setError(problem);
        return;
      }
      setStep(2);
      return;
    }
    if (step === 2) {
      const problem = validateNetwork(state);
      if (problem) {
        setError(problem);
        return;
      }
      setStep(3);
    }
  };

  const submit = async () => {
    setError(null);
    const basicProblem = validateBasics(state, editing, mode, cinemaId, cinemas, newCinemaName);
    if (basicProblem) {
      setError(basicProblem);
      setStep(1);
      return;
    }
    const networkProblem = validateNetwork(state);
    if (networkProblem) {
      setError(networkProblem);
      setStep(2);
      return;
    }
    setSaving(true);
    try {
      if (initialHall) {
        await api(`/api/halls/${initialHall.id}`, { method: "PUT", body: { ...makePayload(state, initialHall.cinema_id), cinema_id: initialHall.cinema_id } });
        const response = await api<{ hall: Hall }>(`/api/halls/${initialHall.id}`);
        await onSaved(response.hall);
        return;
      }
      let targetCinemaId: number;
      if (mode === "existing") {
        targetCinemaId = Number(cinemaId);
      } else {
        const cinemaResponse = await api<{ cinema: Cinema }>("/api/cinemas", { method: "POST", body: { name: newCinemaName.trim() } });
        targetCinemaId = cinemaResponse.cinema.id;
        setMode("existing");
        setCinemaId(targetCinemaId);
      }
      const hallResponse = await api<{ hall: Hall }>("/api/halls", { method: "POST", body: { ...makePayload(state, targetCinemaId), cinema_id: targetCinemaId } });
      await onSaved(hallResponse.hall);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const summaryCinema = editing ? initialHall?.cinema_name ?? selectedCinema?.name ?? "Cinema" : mode === "existing" ? selectedCinema?.name ?? "Cinema" : newCinemaName.trim() || "New cinema";

  return (
    <div className="space-y-6">
      {/* Steps */}
      <div className="flex items-center gap-1.5 sm:gap-3">
        {STEPS.map((item, index) => {
          const active = step === item.id;
          const done = step > item.id;
          return (
            <div key={item.id} className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border text-[11px] font-semibold transition-colors", active ? "border-accent/40 bg-accent/[0.14] text-accent" : done ? "border-success/30 bg-success/[0.12] text-success" : "border-white/[0.08] bg-white/[0.03] text-muted")}>
                  {done ? <Check className="h-3.5 w-3.5" /> : <item.icon className="h-3.5 w-3.5" />}
                </div>
                <span className={cn("hidden truncate text-xs font-medium sm:block", active ? "text-ink" : done ? "text-success" : "text-muted")}>{item.label}</span>
              </div>
              {index < STEPS.length - 1 ? <div className={cn("h-px min-w-3 flex-1 rounded-full", done ? "bg-success/30" : "bg-white/[0.07]")} /> : null}
            </div>
          );
        })}
      </div>

      {error ? <ErrorBanner message={error} /> : null}

      {step === 1 ? (
        <div className="space-y-5">
          {!editing ? (
            <div className="space-y-3">
              {cinemas.length > 0 ? (
                <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.07] bg-white/[0.02] p-1">
                  <button type="button" onClick={() => setMode("existing")} className={cn("h-9 rounded-lg text-xs font-medium transition-colors", mode === "existing" ? "bg-accent/[0.13] text-accent shadow-[inset_0_0_0_1px_rgba(148,163,184,0.18)]" : "text-muted hover:text-ink")}>
                    Existing cinema
                  </button>
                  <button type="button" onClick={() => setMode("new")} className={cn("h-9 rounded-lg text-xs font-medium transition-colors", mode === "new" ? "bg-accent/[0.13] text-accent shadow-[inset_0_0_0_1px_rgba(148,163,184,0.18)]" : "text-muted hover:text-ink")}>
                    New cinema
                  </button>
                </div>
              ) : null}
              {mode === "existing" && cinemas.length > 0 ? (
                <Field label="Cinema">
                  <Select value={cinemaId} onChange={(event) => setCinemaId(event.target.value ? Number(event.target.value) : "")}>
                    {cinemas.map((cinema) => (
                      <option key={cinema.id} value={cinema.id}>
                        {cinema.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : (
                <Field label="Cinema name" hint="For example: Grand Cinema Downtown.">
                  <Input value={newCinemaName} onChange={(event) => setNewCinemaName(event.target.value)} placeholder="Cinema name" maxLength={100} autoFocus />
                </Field>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-white/[0.025] px-4 py-3">
              <Building2 className="h-4 w-4 text-accent" />
              <div>
                <div className="text-[10.5px] uppercase tracking-[0.12em] text-muted">Cinema</div>
                <div className="text-[13px] font-medium text-ink">{summaryCinema}</div>
              </div>
            </div>
          )}

          <Field label="Hall name" hint="Each hall has its own active movie, viewing sessions and QR access.">
            <Input value={state.name} onChange={(event) => set("name", event.target.value)} placeholder="e.g. Screen 1, Main Hall" maxLength={100} />
          </Field>

          <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
            <Field label="Width (m)">
              <Input type="number" min={0.1} max={500} step={0.1} value={state.width_m} onChange={(event) => set("width_m", event.target.value)} />
            </Field>
            <Field label="Length (m)">
              <Input type="number" min={0.1} max={500} step={0.1} value={state.length_m} onChange={(event) => set("length_m", event.target.value)} />
            </Field>
            <Field label="Height (m)">
              <Input type="number" min={0.1} max={100} step={0.1} value={state.height_m} onChange={(event) => set("height_m", event.target.value)} />
            </Field>
            <Field label="Seats">
              <Input type="number" min={0} max={100000} step={1} value={state.capacity} onChange={(event) => set("capacity", event.target.value)} />
            </Field>
          </div>
          <div className="flex items-start gap-2.5 text-xs leading-relaxed text-muted">
            <Ruler className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent/70" />
            <span>Dimensions are used for planning estimates only. They do not measure real radio coverage.</span>
          </div>
        </div>
      ) : null}

      {step === 2 ? (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3.5">
            <Field label="Wi-Fi access points installed">
              <Input type="number" min={0} max={500} step={1} value={state.wifi_ap_count} onChange={(event) => set("wifi_ap_count", event.target.value)} />
            </Field>
            <Field label="Current Wi-Fi frequency">
              <Select value={state.wifi_frequency} onChange={(event) => set("wifi_frequency", event.target.value)}>
                {FREQUENCIES.map((frequency) => (
                  <option key={frequency} value={frequency}>
                    {frequency}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field label="Access point models" optional hint="For example: Ubiquiti U6-Pro, Cisco C9120. Used as a note for your site survey.">
            <Input value={state.ap_models} onChange={(event) => set("ap_models", event.target.value)} placeholder="Models or notes" maxLength={240} />
          </Field>
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <Field label="Network interface for this hall" hint="Informational for hall planning. The server binding interface is set in Network Manager.">
              <Select value={state.network_interface} onChange={(event) => set("network_interface", event.target.value)}>
                <option value="">Automatic / not specified</option>
                {interfaces
                  .filter((item) => !item.is_loopback)
                  .map((item) => (
                    <option key={item.name} value={item.name}>
                      {item.name} — {item.address}
                    </option>
                  ))}
                {state.network_interface && !interfaceNames.includes(state.network_interface) ? <option value={state.network_interface}>{state.network_interface} (recorded)</option> : null}
              </Select>
            </Field>
            <Field label="Maximum concurrent viewers" hint="Combined with the global viewer limit and any per-QR limit.">
              <Input type="number" min={1} max={500} step={1} value={state.max_viewers} onChange={(event) => set("max_viewers", event.target.value)} />
            </Field>
          </div>
          <InlineNote tone="accent" icon={MapPin}>
            CinemaCast uses these values for capacity planning and recommendations only. It never changes router, VLAN, DHCP or access point settings.
          </InlineNote>
        </div>
      ) : null}

      {step === 3 ? (
        <div className="space-y-5">
          <div className="grid gap-4 lg:grid-cols-[0.9fr_1.1fr]">
            <div className="rounded-2xl border border-white/[0.07] bg-white/[0.025] p-4">
              <div className="mb-3.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted">
                <Building2 className="h-3.5 w-3.5 text-accent" /> Hall setup
              </div>
              <dl className="space-y-3 text-[13px]">
                {[
                  ["Cinema", summaryCinema],
                  ["Hall", state.name.trim() || "—"],
                  ["Dimensions", `${state.width_m} × ${state.length_m} × ${state.height_m} m`],
                  ["Capacity", `${state.capacity || 0} seats`],
                  ["Access points", `${state.wifi_ap_count || 0} × ${state.wifi_frequency}${state.ap_models.trim() ? ` · ${state.ap_models.trim()}` : ""}`],
                  ["Network interface", state.network_interface || "Automatic / not specified"],
                  ["Max concurrent viewers", state.max_viewers || "—"],
                ].map(([label, value]) => (
                  <div key={label} className="flex items-start justify-between gap-4 border-b border-white/[0.045] pb-3 last:border-0 last:pb-0">
                    <dt className="shrink-0 text-muted">{label}</dt>
                    <dd className="text-right font-medium text-ink/80">{value}</dd>
                  </div>
                ))}
              </dl>
            </div>

            <div className="rounded-2xl border border-accent/[0.14] bg-gradient-to-br from-accent/[0.06] via-transparent to-accent-2/[0.06] p-4">
              <div className="mb-3.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted">
                  <Wifi className="h-3.5 w-3.5 text-accent" /> Network planning estimate
                </div>
                {estimating ? <Loader2 className="h-4 w-4 animate-spin text-accent" /> : null}
              </div>
              {estimateError ? <ErrorBanner message={estimateError} onRetry={() => void computeEstimate()} /> : null}
              {!estimate && estimating ? (
                <div className="flex flex-col items-center justify-center py-10 text-center text-xs text-muted">
                  <Loader2 className="mb-3 h-5 w-5 animate-spin text-accent" />
                  Calculating planning estimate…
                </div>
              ) : null}
              {estimate ? (
                <div className="space-y-4">
                  <div className="grid grid-cols-2 gap-3">
                    {[
                      { label: "Floor area", value: `${estimate.floor_area_m2} m²`, icon: Ruler, tone: "text-accent" },
                      { label: "Estimated bandwidth", value: `${estimate.estimated_streaming_bandwidth_mbps} Mbps`, icon: Wifi, tone: "text-accent-2" },
                      { label: "Recommended capacity", value: `${estimate.recommended_network_capacity_mbps} Mbps`, icon: Wifi, tone: "text-success" },
                      { label: "Estimated access points", value: `${estimate.estimated_access_points} needed · ${estimate.installed_access_points} installed`, icon: Users, tone: estimate.access_point_gap > 0 ? "text-warning" : "text-success" },
                    ].map((metric) => (
                      <div key={metric.label} className="rounded-xl border border-white/[0.065] bg-card-2/70 px-3.5 py-3">
                        <div className="text-[10.5px] font-medium uppercase tracking-[0.1em] text-muted">{metric.label}</div>
                        <div className={cn("mt-1.5 font-display text-[17px] font-semibold leading-tight", metric.tone)}>{metric.value}</div>
                      </div>
                    ))}
                  </div>
                  <div className="text-xs leading-relaxed text-muted">
                    Assumes {estimate.assumed_bitrate_per_viewer_mbps} Mbps per viewer at {estimate.assumed_quality}, {estimate.max_viewers} concurrent viewers and {estimate.wifi_frequency} with a {estimate.planning_ap_radius_m} m planning radius.{" "}
                    {estimate.access_point_gap > 0 ? `${estimate.access_point_gap} more access point${estimate.access_point_gap === 1 ? "" : "s"} may be needed.` : "Installed access points meet the planning estimate."}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
          <InlineNote tone="warning" icon={Info}>
            {estimate?.disclaimer ?? "These values are planning estimates from hall dimensions and settings. They are not measured radio coverage. Use Smart Cinema Calibration and an on-site walk test for real measurements."}
          </InlineNote>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-5">
        <div>
          {step > 1 ? (
            <Button variant="ghost" icon={ArrowLeft} onClick={() => { setError(null); setStep((value) => value - 1); }} disabled={saving}>
              Back
            </Button>
          ) : onCancel ? (
            <Button variant="ghost" onClick={onCancel} disabled={saving}>
              Cancel
            </Button>
          ) : null}
        </div>
        <div className="flex items-center gap-2.5">
          {step < 3 ? (
            <Button variant="primary" iconRight={ArrowRight} onClick={goNext}>
              Continue
            </Button>
          ) : (
            <Button variant="primary" icon={Save} loading={saving} onClick={() => void submit()}>
              {submitLabel ?? (editing ? "Save changes" : "Create hall")}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
