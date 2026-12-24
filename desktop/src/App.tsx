import { useCallback, useEffect, useState } from "react";
import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { AlertTriangle, Clapperboard, Loader2, RefreshCw } from "lucide-react";
import { initApi, isTauriRuntime, resetApi } from "./lib/api";
import { errorMessage } from "./lib/format";
import { AppProvider, useApp } from "./context/AppContext";
import { Button, Input, ToastProvider } from "./components/ui";
import Layout from "./components/Layout";
import SetupWizard from "./components/SetupWizard";
import Dashboard from "./pages/Dashboard";
import Movies from "./pages/Movies";
import Streaming from "./pages/Streaming";
import QrGenerator from "./pages/QrGenerator";
import Pricing from "./pages/Pricing";
import Unlock from "./pages/Unlock";
import Revenue from "./pages/Revenue";
import CinemaConfig from "./pages/CinemaConfig";
import NetworkManager from "./pages/NetworkManager";
import SecurityCenter from "./pages/SecurityCenter";
import Viewers from "./pages/Viewers";
import Analytics from "./pages/Analytics";
import Logs from "./pages/Logs";
import SettingsPage from "./pages/Settings";
import About from "./pages/About";

function BootScreen() {
  return (
    <div className="flex h-screen w-screen flex-col items-center justify-center bg-bg px-6 text-center text-ink">
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div className="bg-grid absolute inset-0" />
        <div className="absolute left-1/2 top-1/3 h-[480px] w-[480px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent/[0.1] blur-[130px]" />
      </div>
      <div className="relative flex flex-col items-center">
        <div className="relative mb-7 flex h-20 w-20 items-center justify-center rounded-[26px] border border-accent/20 bg-gradient-to-br from-card to-card-2 shadow-[0_24px_70px_-20px_rgba(148,163,184,0.55)]">
          <div className="absolute inset-0 animate-pulse rounded-[26px] bg-accent/[0.07]" />
          <Clapperboard className="relative h-9 w-9 text-accent" />
        </div>
        <div className="font-display text-[28px] font-semibold tracking-[-0.025em]">CinemaCast</div>
        <div className="mt-2 flex items-center gap-2.5 text-sm text-muted">
          <Loader2 className="h-4 w-4 animate-spin text-accent" />
          Starting the local streaming service…
        </div>
        <div className="mt-8 h-1 w-52 overflow-hidden rounded-full bg-white/[0.06]">
          <div className="h-full w-1/2 animate-[pulse_1.3s_ease-in-out_infinite] rounded-full bg-gradient-to-r from-accent to-accent-2" />
        </div>
      </div>
    </div>
  );
}

function BootError({ message, onRetry, retrying }: { message: string; onRetry: (devToken?: string) => void; retrying: boolean }) {
  const [devToken, setDevToken] = useState("");
  return (
    <div className="flex h-screen w-screen items-center justify-center bg-bg px-6 text-ink">
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div className="bg-grid absolute inset-0" />
        <div className="absolute -left-32 -top-40 h-[480px] w-[480px] rounded-full bg-danger/[0.07] blur-[130px]" />
      </div>
      <div className="panel relative w-full max-w-lg p-7">
        <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl border border-danger/25 bg-danger/[0.1] text-danger">
          <AlertTriangle className="h-5 w-5" />
        </div>
        <h1 className="font-display text-xl font-semibold tracking-[-0.015em]">CinemaCast could not start</h1>
        <p className="mt-2 text-[13px] leading-relaxed text-muted">{message}</p>
        {!isTauriRuntime() ? (
          <div className="mt-5">
            <label className="mb-1.5 block text-xs font-medium text-ink/80" htmlFor="dev-token">
              Local admin token (browser development only)
            </label>
            <Input id="dev-token" type="password" value={devToken} onChange={(event) => setDevToken(event.target.value)} placeholder="Paste the contents of data/admin_token.txt" autoComplete="off" />
            <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted/80">
              Browser development mode cannot read the admin token by itself. In the desktop app this is automatic. The backend must also allow this page's origin.
            </p>
          </div>
        ) : null}
        <div className="mt-6">
          <Button variant="primary" icon={RefreshCw} loading={retrying} onClick={() => onRetry(devToken)}>
            Try again
          </Button>
        </div>
      </div>
    </div>
  );
}

function AppRoutes() {
  const { halls, hallsLoading, hallsError, refreshHalls, hallId, access, accessLoading, unlocked } = useApp();

  useEffect(() => {
    if (!hallsLoading && halls.length > 0 && hallId !== null) {
      try {
        const reopen = window.localStorage.getItem("cinemacast.openLastPage") !== "0";
        const saved = window.sessionStorage.getItem("cinemacast.lastPath");
        if (reopen && saved && saved !== "/" && window.location.hash === "#/" && saved.startsWith("/")) {
          window.location.hash = `#${saved}`;
        }
      } catch {
        /* ignore */
      }
    }
  }, [hallsLoading, halls.length, hallId]);

  if (hallsLoading && halls.length === 0) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg text-muted">
        <Loader2 className="mr-2.5 h-4 w-4 animate-spin text-accent" /> Loading cinema configuration…
      </div>
    );
  }

  if (accessLoading && !access && halls.length === 0) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg text-muted">
        <Loader2 className="mr-2.5 h-4 w-4 animate-spin text-accent" /> Checking access…
      </div>
    );
  }

  if (halls.length === 0 && hallsError) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg px-6">
        <div className="panel w-full max-w-md p-6 text-center">
          <AlertTriangle className="mx-auto mb-3 h-6 w-6 text-danger" />
          <h1 className="font-display text-lg font-semibold">Could not load cinema configuration</h1>
          <p className="mt-2 text-[13px] leading-relaxed text-muted">{hallsError}</p>
          <Button className="mt-5" variant="primary" icon={RefreshCw} onClick={() => void refreshHalls()}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  if (halls.length === 0) {
    if (!unlocked) {
      return (
        <div className="relative h-screen w-screen overflow-y-auto bg-bg px-5 py-8 text-ink lg:px-8">
          <div className="pointer-events-none fixed inset-0 overflow-hidden" aria-hidden="true">
            <div className="bg-grid absolute inset-0" />
            <div className="absolute -left-40 -top-52 h-[540px] w-[540px] rounded-full bg-accent/[0.075] blur-[130px]" />
            <div className="absolute -right-40 top-10 h-[480px] w-[480px] rounded-full bg-accent-2/[0.075] blur-[130px]" />
          </div>
          <div className="relative">
            <Unlock standalone />
          </div>
        </div>
      );
    }
    return <SetupWizard />;
  }

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Dashboard />} />
        <Route path="movies" element={<Movies />} />
        <Route path="streaming" element={<Streaming />} />
        <Route path="qr" element={<QrGenerator />} />
        <Route path="pricing" element={<Pricing />} />
        <Route path="unlock" element={<Unlock />} />
        <Route path="revenue" element={<Revenue />} />
        <Route path="cinemas" element={<CinemaConfig />} />
        <Route path="network" element={<NetworkManager />} />
        <Route path="security" element={<SecurityCenter />} />
        <Route path="viewers" element={<Viewers />} />
        <Route path="analytics" element={<Analytics />} />
        <Route path="logs" element={<Logs />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="about" element={<About />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

export default function App() {
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [initialized, setInitialized] = useState(false);

  const boot = useCallback(async (devToken?: string) => {
    setBooting(true);
    setBootError(null);
    try {
      resetApi();
      if (devToken && devToken.trim()) {
        try {
          window.sessionStorage.setItem("cinemacast.dev.admin_token", devToken.trim());
        } catch {
          /* ignore */
        }
      }
      await initApi(true);
      setInitialized(true);
    } catch (error) {
      setBootError(errorMessage(error));
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    void boot();
  }, [boot]);

  if (booting) return <BootScreen />;
  if (bootError || !initialized) return <BootError message={bootError ?? "The backend is not available."} onRetry={(token) => void boot(token)} retrying={booting} />;

  return (
    <ToastProvider>
      <AppProvider>
        <HashRouter>
          <LastPathTracker />
          <AppRoutes />
        </HashRouter>
      </AppProvider>
    </ToastProvider>
  );
}

function LastPathTracker() {
  useEffect(() => {
    const record = () => {
      try {
        if (window.location.hash && !window.location.hash.startsWith("#/m/")) {
          window.sessionStorage.setItem("cinemacast.lastPath", window.location.hash.replace(/^#/, "") || "/");
        }
      } catch {
        /* ignore */
      }
    };
    record();
    window.addEventListener("hashchange", record);
    return () => window.removeEventListener("hashchange", record);
  }, []);
  return null;
}
