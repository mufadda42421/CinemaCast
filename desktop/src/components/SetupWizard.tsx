import { Clapperboard, ShieldCheck, Wifi } from "lucide-react";
import { useApp } from "../context/AppContext";
import HallFormWizard from "./HallFormWizard";
import { useToast } from "./ui";

export default function SetupWizard() {
  const app = useApp();
  const { push } = useToast();

  return (
    <div className="h-full overflow-y-auto bg-bg text-ink">
      <div className="pointer-events-none fixed inset-0 overflow-hidden" aria-hidden="true">
        <div className="bg-grid absolute inset-0" />
        <div className="absolute -left-40 -top-48 h-[560px] w-[560px] rounded-full bg-accent/[0.1] blur-[130px]" />
        <div className="absolute -right-40 top-24 h-[520px] w-[520px] rounded-full bg-accent-2/[0.1] blur-[140px]" />
      </div>

      <div className="relative mx-auto flex min-h-full w-full max-w-[1000px] flex-col px-5 py-8 lg:px-8 lg:py-12">
        <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-gradient-to-br from-accent via-accent to-accent-2 text-accent-ink shadow-[0_12px_30px_-8px_rgba(148,163,184,0.6)]">
              <Clapperboard className="h-5 w-5" />
            </div>
            <div>
              <div className="font-display text-xl font-bold leading-none tracking-[-0.02em]">CinemaCast</div>
              <div className="mt-1.5 text-[10px] font-semibold uppercase tracking-[0.2em] text-accent/70">First-run setup</div>
            </div>
          </div>
          <div className="flex items-center gap-4 text-[11.5px] text-muted">
            <span className="inline-flex items-center gap-1.5"><Wifi className="h-3.5 w-3.5 text-accent/80" /> Local network only</span>
            <span className="inline-flex items-center gap-1.5"><ShieldCheck className="h-3.5 w-3.5 text-success/80" /> Private by design</span>
          </div>
        </div>

        <div className="mb-7 max-w-2xl">
          <h1 className="font-display text-[30px] font-semibold leading-tight tracking-[-0.025em] lg:text-[36px]">
            Welcome to your <span className="text-gradient">cinema control room.</span>
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-muted">
            Configure your cinema and first hall. CinemaCast uses these details to plan viewer capacity and network needs. You can add more halls and cinemas later.
          </p>
        </div>

        <div className="panel p-5 sm:p-6 lg:p-7">
          <HallFormWizard
            cinemas={app.cinemas}
            initialCinemaId={app.cinemas[0]?.id ?? null}
            submitLabel="Finish setup"
            onSaved={async (hall) => {
              await app.refreshHalls();
              app.setHallId(hall.id);
              push({ title: "CinemaCast is ready", message: `${hall.name} was created. Add a movie and prepare the HLS stream to start streaming.`, tone: "success" });
            }}
          />
        </div>

        <p className="mt-5 text-center text-[11.5px] leading-relaxed text-muted/75">
          Stream only movie files that you are authorized to show and to send to personal devices on your premises. CinemaCast does not bypass DRM or cinema content protection.
        </p>
      </div>
    </div>
  );
}
