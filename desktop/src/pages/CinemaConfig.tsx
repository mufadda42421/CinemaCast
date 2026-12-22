import { useState } from "react";
import {
  Building2,
  Check,
  Film,
  Info,
  MapPin,
  Pencil,
  Plus,
  Ruler,
  Trash2,
  Users,
  Wifi,
} from "lucide-react";
import { api } from "../lib/api";
import { cn, errorMessage } from "../lib/format";
import type { Cinema, Hall } from "../lib/types";
import { useApp } from "../context/AppContext";
import HallFormWizard from "../components/HallFormWizard";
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
  Modal,
  PageHeader,
  Spinner,
  useToast,
} from "../components/ui";

export default function CinemaConfig() {
  const { halls, cinemas, hallId, setHallId, refreshHalls, hallsLoading, hallsError } = useApp();
  const { push } = useToast();

  const [hallModalOpen, setHallModalOpen] = useState(false);
  const [editingHall, setEditingHall] = useState<Hall | null>(null);
  const [modalCinemaId, setModalCinemaId] = useState<number | null>(null);
  const [cinemaModalOpen, setCinemaModalOpen] = useState(false);
  const [cinemaName, setCinemaName] = useState("");
  const [renameTarget, setRenameTarget] = useState<Cinema | null>(null);
  const [renameName, setRenameName] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Hall | null>(null);
  const [deleteCinemaTarget, setDeleteCinemaTarget] = useState<Cinema | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const openNewHall = (cinemaId: number | null) => {
    setEditingHall(null);
    setModalCinemaId(cinemaId);
    setModalError(null);
    setHallModalOpen(true);
  };

  const openEditHall = (hall: Hall) => {
    setEditingHall(hall);
    setModalCinemaId(hall.cinema_id);
    setModalError(null);
    setHallModalOpen(true);
  };

  const createCinema = async () => {
    const name = cinemaName.trim();
    if (!name) {
      setModalError("Enter a cinema name.");
      return;
    }
    setBusy(true);
    setModalError(null);
    try {
      const response = await api<{ cinema: Cinema }>("/api/cinemas", { method: "POST", body: { name } });
      await refreshHalls();
      setCinemaModalOpen(false);
      setCinemaName("");
      push({ title: "Cinema created", message: `${response.cinema.name} is ready. Add a hall to start planning its network.`, tone: "success" });
    } catch (error) {
      setModalError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const renameCinema = async () => {
    if (!renameTarget) return;
    const name = renameName.trim();
    if (!name) {
      setModalError("Enter a cinema name.");
      return;
    }
    setBusy(true);
    setModalError(null);
    try {
      await api(`/api/cinemas/${renameTarget.id}`, { method: "PUT", body: { name } });
      await refreshHalls();
      setRenameTarget(null);
      push({ title: "Cinema updated", message: "The cinema name was changed.", tone: "success" });
    } catch (error) {
      setModalError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const deleteHall = async () => {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await api(`/api/halls/${deleteTarget.id}`, { method: "DELETE" });
      await refreshHalls();
      push({ title: "Hall deleted", message: `${deleteTarget.name} and its QR access were removed.`, tone: "success" });
      setDeleteTarget(null);
    } catch (error) {
      push({ title: "Could not delete hall", message: errorMessage(error), tone: "danger" });
      setDeleteTarget(null);
    } finally {
      setBusy(false);
    }
  };

  const deleteCinema = async () => {
    if (!deleteCinemaTarget) return;
    setBusy(true);
    try {
      await api(`/api/cinemas/${deleteCinemaTarget.id}`, { method: "DELETE" });
      await refreshHalls();
      push({ title: "Cinema deleted", message: `${deleteCinemaTarget.name} and its halls were removed.`, tone: "success" });
      setDeleteCinemaTarget(null);
    } catch (error) {
      push({ title: "Could not delete cinema", message: errorMessage(error), tone: "danger" });
      setDeleteCinemaTarget(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="animate-in space-y-6">
      <PageHeader
        eyebrow="Venue setup"
        title="Cinema Configuration"
        description="Manage cinemas and halls. Each hall has its own authorized movie, streaming sessions and QR access. Hall dimensions produce planning estimates only; use Smart Cinema Calibration and an on-site walk test for real measurements."
        actions={
          <>
            <Button variant="secondary" icon={Building2} onClick={() => { setCinemaName(""); setModalError(null); setCinemaModalOpen(true); }}>
              New cinema
            </Button>
            <Button variant="primary" icon={Plus} disabled={cinemas.length === 0} onClick={() => openNewHall(null)}>
              Add hall
            </Button>
          </>
        }
      />

      {hallsError ? <ErrorBanner message={hallsError} onRetry={() => void refreshHalls()} /> : null}

      {hallsLoading && halls.length === 0 ? (
        <div className="flex items-center justify-center py-24 text-muted">
          <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Loading venues…
        </div>
      ) : cinemas.length === 0 ? (
        <Card>
          <EmptyState icon={Building2} title="No cinemas configured" message="Create a cinema, then add at least one hall." action={<Button variant="primary" icon={Plus} onClick={() => setCinemaModalOpen(true)}>New cinema</Button>} />
        </Card>
      ) : (
        <div className="space-y-8">
          {cinemas.map((cinema) => {
            const cinemaHalls = halls.filter((hall) => hall.cinema_id === cinema.id);
            return (
              <section key={cinema.id}>
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-accent/20 bg-accent/[0.08] text-accent">
                      <Building2 className="h-[18px] w-[18px]" />
                    </div>
                    <div className="min-w-0">
                      <h2 className="font-display text-[20px] font-semibold leading-tight tracking-[-0.015em]">{cinema.name}</h2>
                      <p className="mt-0.5 text-xs text-muted">
                        {cinemaHalls.length} hall{cinemaHalls.length === 1 ? "" : "s"} · estimated {cinemaHalls.reduce((sum, hall) => sum + (hall.estimate?.estimated_streaming_bandwidth_mbps ?? 0), 0).toFixed(1)} Mbps total planned capacity
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button variant="ghost" size="sm" icon={Pencil} onClick={() => { setRenameTarget(cinema); setRenameName(cinema.name); setModalError(null); }}>
                      Rename
                    </Button>
                    <Button variant="ghost" size="sm" icon={Trash2} onClick={() => setDeleteCinemaTarget(cinema)} className="text-muted hover:bg-danger/[0.08] hover:text-danger">
                      Delete
                    </Button>
                    <Button variant="subtle" size="sm" icon={Plus} onClick={() => openNewHall(cinema.id)}>
                      Add hall
                    </Button>
                  </div>
                </div>

                {cinemaHalls.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-white/[0.1] bg-white/[0.015] px-6 py-9 text-center">
                    <MapPin className="mb-3 h-5 w-5 text-muted/60" />
                    <p className="text-sm font-medium text-ink/80">No halls in this cinema yet</p>
                    <p className="mt-1 max-w-md text-xs leading-relaxed text-muted">Add a hall with its dimensions and Wi-Fi details to plan viewer capacity.</p>
                    <Button className="mt-4" variant="secondary" size="sm" icon={Plus} onClick={() => openNewHall(cinema.id)}>
                      Add a hall
                    </Button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
                    {cinemaHalls.map((hall) => {
                      const estimate = hall.estimate;
                      const selected = hall.id === hallId;
                      const activeMovie = hall.active_movie;
                      return (
                        <div key={hall.id} className={cn("panel flex flex-col p-5 transition-colors duration-300", selected ? "border-accent/25 shadow-[0_0_0_1px_rgba(148,163,184,0.1),0_18px_44px_-24px_rgba(0,0,0,0.7)]" : "hover:border-white/[0.14]")}>
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <h3 className="font-display text-[17px] font-semibold leading-tight tracking-[-0.01em]">{hall.name}</h3>
                                {selected ? <Badge tone="accent" dot>Selected hall</Badge> : null}
                              </div>
                              <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-muted">
                                <span className="inline-flex items-center gap-1"><Ruler className="h-3 w-3" /> {hall.width_m} × {hall.length_m} × {hall.height_m} m</span>
                                <span className="text-muted/40">·</span>
                                <span className="inline-flex items-center gap-1"><Users className="h-3 w-3" /> {hall.capacity} seats</span>
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <button type="button" onClick={() => openEditHall(hall)} aria-label={`Edit ${hall.name}`} title="Edit hall" className="flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-white/[0.06] hover:text-ink">
                                <Pencil className="h-3.5 w-3.5" />
                              </button>
                              <button type="button" onClick={() => setDeleteTarget(hall)} aria-label={`Delete ${hall.name}`} title="Delete hall" className="flex h-8 w-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-danger/[0.09] hover:text-danger">
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>

                          <div className="mt-4 rounded-xl border border-white/[0.055] bg-card-2/55 px-3.5 py-3">
                            <div className="flex items-center justify-between gap-3">
                              <span className="flex items-center gap-2 text-xs text-muted"><Film className="h-3.5 w-3.5 text-accent/75" /> Authorized movie</span>
                              {activeMovie ? <Badge tone={activeMovie.stream_ready ? "success" : "warning"}>{activeMovie.stream_ready ? activeMovie.hls_quality ?? "Ready" : "Not ready"}</Badge> : <Badge tone="neutral">None</Badge>}
                            </div>
                            <div className="mt-1.5 truncate text-[13px] font-medium text-ink/80" title={activeMovie?.title}>
                              {activeMovie ? activeMovie.title : "No movie selected for this hall"}
                            </div>
                          </div>

                          <div className="mt-3 grid grid-cols-3 gap-2">
                            {[
                              { label: "Floor area", value: estimate ? `${estimate.floor_area_m2} m²` : "—" },
                              { label: "Planned load", value: estimate ? `${estimate.estimated_streaming_bandwidth_mbps} Mbps` : "—" },
                              { label: "Max viewers", value: String(hall.max_viewers) },
                            ].map((item) => (
                              <div key={item.label} className="rounded-xl border border-white/[0.05] bg-white/[0.02] px-2.5 py-2.5">
                                <div className="text-[9.5px] font-medium uppercase tracking-[0.09em] text-muted/75">{item.label}</div>
                                <div className="mt-1 font-display text-[14px] font-semibold leading-tight text-ink/80">{item.value}</div>
                              </div>
                            ))}
                          </div>

                          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11.5px] text-muted">
                            <span className="inline-flex items-center gap-1.5"><Wifi className="h-3.5 w-3.5 text-accent/65" /> {hall.wifi_ap_count} AP{hall.wifi_ap_count === 1 ? "" : "s"} · {hall.wifi_frequency}</span>
                            {estimate ? (
                              <span className={estimate.access_point_gap > 0 ? "text-warning" : "text-success"}>
                                {estimate.access_point_gap > 0 ? `${estimate.access_point_gap} more AP${estimate.access_point_gap === 1 ? "" : "s"} estimated` : "AP count meets estimate"}
                              </span>
                            ) : null}
                          </div>

                          <div className="mt-auto flex items-center justify-between gap-3 pt-4">
                            <span className="truncate font-mono text-[10.5px] text-muted/65" title={hall.network_interface || "Automatic"}>
                              {hall.network_interface || "Automatic interface"}
                            </span>
                            {selected ? (
                              <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-accent"><Check className="h-3.5 w-3.5" /> Active in control room</span>
                            ) : (
                              <Button variant="subtle" size="sm" onClick={() => { setHallId(hall.id); push({ title: "Hall selected", message: `${hall.name} is now the active hall in the control room.`, tone: "accent" }); }}>
                                Select hall
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      <InlineNote tone="accent" icon={Info}>
        <span className="font-medium text-ink">Estimates, not measurements.</span> Floor area, bandwidth and access point counts are calculated from hall dimensions, viewer limits and quality settings. Real coverage depends on walls, materials, seating and access point models. Use Smart Cinema Calibration in Network Manager for measured tests.
      </InlineNote>

      {/* Add / edit hall */}
      <Modal
        open={hallModalOpen}
        onClose={() => (!busy ? setHallModalOpen(false) : undefined)}
        title={editingHall ? `Edit ${editingHall.name}` : "Add a hall"}
        description={editingHall ? "Update hall dimensions, capacity and network planning details." : "Configure a hall and review its planning estimate before saving."}
        icon={editingHall ? Pencil : Plus}
        size="lg"
      >
        <HallFormWizard
          key={editingHall ? `edit-${editingHall.id}` : `new-${modalCinemaId ?? "any"}-${cinemaModalOpen ? "o" : "c"}`}
          cinemas={cinemas}
          initialHall={editingHall}
          initialCinemaId={modalCinemaId}
          onCancel={() => setHallModalOpen(false)}
          submitLabel={editingHall ? "Save hall" : "Create hall"}
          onSaved={async (hall) => {
            await refreshHalls();
            setHallId(hall.id);
            setHallModalOpen(false);
            setEditingHall(null);
            push({ title: editingHall ? "Hall updated" : "Hall created", message: `${hall.name} is ready. Planning estimate: ${hall.estimate?.estimated_streaming_bandwidth_mbps ?? "—"} Mbps for ${hall.max_viewers} viewers.`, tone: "success" });
          }}
        />
      </Modal>

      {/* New cinema */}
      <Modal
        open={cinemaModalOpen}
        onClose={() => (!busy ? setCinemaModalOpen(false) : undefined)}
        title="New cinema"
        description="A cinema groups one or more halls at the same venue."
        icon={Building2}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCinemaModalOpen(false)} disabled={busy}>Cancel</Button>
            <Button variant="primary" icon={Plus} loading={busy} onClick={() => void createCinema()}>Create cinema</Button>
          </>
        }
      >
        <div className="space-y-4">
          {modalError ? <ErrorBanner message={modalError} /> : null}
          <Field label="Cinema name">
            <Input value={cinemaName} onChange={(event) => setCinemaName(event.target.value)} placeholder="e.g. Grand Cinema Downtown" maxLength={100} autoFocus onKeyDown={(event) => { if (event.key === "Enter") void createCinema(); }} />
          </Field>
        </div>
      </Modal>

      {/* Rename cinema */}
      <Modal
        open={renameTarget !== null}
        onClose={() => (!busy ? setRenameTarget(null) : undefined)}
        title="Rename cinema"
        description="The new name appears on QR posters and in the control room."
        icon={Pencil}
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenameTarget(null)} disabled={busy}>Cancel</Button>
            <Button variant="primary" loading={busy} onClick={() => void renameCinema()}>Save name</Button>
          </>
        }
      >
        <div className="space-y-4">
          {modalError ? <ErrorBanner message={modalError} /> : null}
          <Field label="Cinema name">
            <Input value={renameName} onChange={(event) => setRenameName(event.target.value)} maxLength={100} autoFocus onKeyDown={(event) => { if (event.key === "Enter") void renameCinema(); }} />
          </Field>
        </div>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => (!busy ? setDeleteTarget(null) : undefined)}
        onConfirm={() => void deleteHall()}
        title="Delete this hall?"
        message={
          <>
            <span className="font-medium text-ink">{deleteTarget?.name}</span> will be removed with its QR access and session history. Analytics totals remain. CinemaCast refuses this action while viewers are connected, so end all sessions first. This cannot be undone.
          </>
        }
        confirmLabel="Delete hall"
        tone="danger"
        icon={Trash2}
        loading={busy}
      />

      <ConfirmDialog
        open={deleteCinemaTarget !== null}
        onClose={() => (!busy ? setDeleteCinemaTarget(null) : undefined)}
        onConfirm={() => void deleteCinema()}
        title="Delete this cinema?"
        message={
          <>
            <span className="font-medium text-ink">{deleteCinemaTarget?.name}</span> and all of its halls, QR access and hall session records will be removed. Aggregate analytics remain. CinemaCast refuses this action while any viewer is connected. This cannot be undone.
          </>
        }
        confirmLabel="Delete cinema"
        tone="danger"
        icon={Trash2}
        loading={busy}
      />
    </div>
  );
}
