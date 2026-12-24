import { useEffect, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import {
  BarChart3,
  Building2,
  ChevronDown,
  Clapperboard,
  Film,
  Info,
  IndianRupee,
  LayoutDashboard,
  Loader2,
  Lock,
  Moon,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  QrCode,
  RadioTower,
  ScrollText,
  Settings,
  ShieldCheck,
  Square,
  Sun,
  Tag,
  Users,
  type LucideIcon,
} from "lucide-react";
import { api } from "../lib/api";
import { cn, errorMessage } from "../lib/format";
import { usePolling } from "../hooks/useApi";
import { useApp } from "../context/AppContext";
import { useToast } from "./ui";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
}

const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "Operations",
    items: [
      { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
      { to: "/movies", label: "Movie Manager", icon: Film },
      { to: "/streaming", label: "Streaming Server", icon: RadioTower },
      { to: "/qr", label: "QR Generator", icon: QrCode },
      { to: "/pricing", label: "Show Pricing", icon: Tag },
      { to: "/revenue", label: "Revenue & Billing", icon: IndianRupee },
      { to: "/cinemas", label: "Cinema Configuration", icon: Building2 },
    ],
  },
  {
    label: "Intelligence",
    items: [
      { to: "/network", label: "Network Manager", icon: Network },
      { to: "/security", label: "Security Center", icon: ShieldCheck },
      { to: "/viewers", label: "Viewer Management", icon: Users },
      { to: "/analytics", label: "Analytics", icon: BarChart3 },
    ],
  },
  {
    label: "System",
    items: [
      { to: "/logs", label: "System Logs", icon: ScrollText },
      { to: "/unlock", label: "Unlock CinemaCast", icon: Lock },
      { to: "/settings", label: "Settings", icon: Settings },
      { to: "/about", label: "About CinemaCast", icon: Info },
    ],
  },
];

const PAGE_HINTS: Record<string, string> = {
  "/": "Live control room",
  "/movies": "Library and HLS preparation",
  "/streaming": "Local delivery service",
  "/qr": "Temporary viewer access",
  "/pricing": "Plans, payment and show billing",
  "/revenue": "Revenue, payments and refunds",
  "/cinemas": "Halls, capacity and network planning",
  "/network": "Adapters, access rules and calibration",
  "/security": "Access policy and threat monitoring",
  "/viewers": "Live session control",
  "/analytics": "Usage and bandwidth reports",
  "/logs": "Operational audit trail",
  "/unlock": "View-only mode and one-time app unlock",
  "/settings": "Streaming, server, security and storage",
  "/about": "Version, environment and legal notes",
};

const SIDEBAR_KEY = "cinemacast.sidebarCollapsed";

interface ServerState {
  running: boolean;
  active_viewers: number;
  port: number;
  base_url: string;
  uptime_seconds: number;
  live_mode?: boolean;
}

export default function Layout() {
  const location = useLocation();
  const { halls, hallId, setHallId, serverTick, bumpServerTick, notificationsEnabled, theme, applyThemeLocal, unlocked } = useApp();
  const { push } = useToast();
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      if (window.localStorage.getItem(SIDEBAR_KEY) === "1") return true;
      return window.innerWidth < 1080;
    } catch {
      return false;
    }
  });
  const [serverBusy, setServerBusy] = useState(false);

  const server = usePolling(() => api<ServerState>("/api/server/state"), [serverTick], { intervalMs: 4000 });

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_KEY, collapsed ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, [collapsed]);

  const activeItem = NAV_GROUPS.flatMap((group) => group.items).find((item) => (item.end ? location.pathname === item.to : location.pathname.startsWith(item.to)));

  const toggleServer = async () => {
    if (serverBusy) return;
    const running = Boolean(server.data?.running);
    setServerBusy(true);
    try {
      const next = await api<ServerState>(running ? "/api/server/stop" : "/api/server/start", { method: "POST" });
      bumpServerTick();
      server.refresh();
      push({
        title: running ? "Streaming server stopped" : "Streaming server started",
        message: running ? "Active viewing sessions were ended and QR links are paused until you start the server again." : `Viewers can now connect on ${next.base_url}. Generate a QR code to invite them.`,
        tone: running ? "warning" : "success",
      });
    } catch (error) {
      push({ title: "Server control failed", message: errorMessage(error), tone: "danger" });
    } finally {
      setServerBusy(false);
    }
  };

  const running = Boolean(server.data?.running);
  const serverOffline = Boolean(server.error) && !server.data;
  const lightTheme = theme === "light";

  const toggleTheme = async () => {
    const next = lightTheme ? "dark" : "light";
    applyThemeLocal(next);
    try {
      await api("/api/settings", { method: "PUT", body: { updates: { app_theme: next } } });
    } catch (error) {
      push({ title: "Theme switched for this window", message: `Could not save the theme to settings: ${errorMessage(error)}`, tone: "warning" });
    }
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-bg text-ink">
      {/* Sidebar */}
      <aside className={cn("relative z-30 flex h-full shrink-0 flex-col border-r border-white/[0.055] bg-sidebar/95 transition-[width] duration-300 ease-out", collapsed ? "w-[86px]" : "w-[270px]")}>
        <div className={cn("flex h-[76px] shrink-0 items-center border-b border-white/[0.045]", collapsed ? "justify-center px-2" : "gap-3 px-5")}>
          <div className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-accent via-accent to-accent-2 text-accent-ink shadow-[0_10px_28px_-8px_rgba(148,163,184,0.65)]">
            <Clapperboard className="h-[21px] w-[21px]" strokeWidth={2.1} />
          </div>
          {!collapsed ? (
            <div className="min-w-0">
              <div className="font-display text-[19px] font-bold leading-none tracking-[-0.02em] text-ink">CinemaCast</div>
              <div className="mt-1.5 text-[10px] font-semibold uppercase tracking-[0.2em] text-accent/70">Control Room</div>
            </div>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => setCollapsed((value) => !value)}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          className="absolute -right-3 top-[88px] z-40 flex h-6 w-6 items-center justify-center rounded-full border border-white/[0.1] bg-card-2 text-muted shadow-lg transition-colors hover:border-accent/35 hover:text-accent"
        >
          {collapsed ? <PanelLeftOpen className="h-3 w-3" /> : <PanelLeftClose className="h-3 w-3" />}
        </button>

        <nav className={cn("min-h-0 flex-1 overflow-y-auto overflow-x-hidden py-5", collapsed ? "px-3" : "px-4")}>
          {NAV_GROUPS.map((group, groupIndex) => (
            <div key={group.label} className={cn(groupIndex > 0 && "mt-6")}>
              {!collapsed ? <p className="mb-2 px-3 text-[10px] font-semibold uppercase tracking-[0.18em] text-muted/55">{group.label}</p> : groupIndex > 0 ? <div className="mx-auto mb-3 h-px w-8 bg-white/[0.07]" /> : null}
              <div className="space-y-1">
                {group.items.map((item) => (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    title={collapsed ? item.label : undefined}
                    className={({ isActive }) =>
                      cn(
                        "group relative flex h-10 items-center rounded-xl text-[13px] font-medium transition-all duration-200",
                        collapsed ? "justify-center px-0" : "gap-3 px-3",
                        isActive
                          ? "bg-gradient-to-r from-accent/[0.16] via-accent-2/[0.1] to-transparent text-ink shadow-[inset_0_0_0_1px_rgba(148,163,184,0.13)]"
                          : "text-muted hover:bg-white/[0.04] hover:text-ink",
                      )
                    }
                  >
                    {({ isActive }) => (
                      <>
                        {isActive ? <span className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-accent shadow-[0_0_12px_rgba(148,163,184,0.8)]" /> : null}
                        <item.icon className={cn("h-[17px] w-[17px] shrink-0 transition-colors", isActive ? "text-accent" : "text-muted/80 group-hover:text-ink/80")} strokeWidth={1.9} />
                        {!collapsed ? <span className="truncate">{item.label}</span> : null}
                      </>
                    )}
                  </NavLink>
                ))}
              </div>
            </div>
          ))}
        </nav>

        <div className={cn("shrink-0 border-t border-white/[0.045] p-3", collapsed && "px-2")}>
          {collapsed ? (
            <div className="flex h-11 items-center justify-center rounded-xl border border-white/[0.06] bg-white/[0.025] font-mono text-[10px] text-muted">v1.0</div>
          ) : (
            <div className="flex items-center justify-between rounded-xl border border-white/[0.06] bg-white/[0.025] px-3.5 py-3">
              <div>
                <div className="text-[11.5px] font-medium text-ink/80">Local. Private. Cinema.</div>
                <div className="mt-0.5 text-[10.5px] text-muted/75">Version 1.0.0</div>
              </div>
              <span className="h-2 w-2 rounded-full bg-success shadow-[0_0_10px_rgba(53,211,154,0.8)]" />
            </div>
          )}
        </div>
      </aside>

      {/* Main */}
      <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
          <div className="bg-grid absolute inset-0" />
          <div className="absolute -left-40 -top-52 h-[540px] w-[540px] rounded-full bg-accent/[0.075] blur-[130px]" />
          <div className="absolute -right-40 top-10 h-[480px] w-[480px] rounded-full bg-accent-2/[0.075] blur-[130px]" />
        </div>

        <header className="relative z-20 flex h-[76px] shrink-0 items-center justify-between gap-4 border-b border-white/[0.05] bg-bg/65 px-6 backdrop-blur-xl lg:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <div className="hidden h-9 w-9 items-center justify-center rounded-xl border border-white/[0.07] bg-white/[0.03] text-accent sm:flex">
              {activeItem ? <activeItem.icon className="h-[17px] w-[17px]" /> : null}
            </div>
            <div className="min-w-0">
              <div className="truncate font-display text-[17px] font-semibold leading-tight tracking-[-0.01em] text-ink">{activeItem?.label ?? "CinemaCast"}</div>
              <div className="mt-0.5 truncate text-[11.5px] text-muted">{PAGE_HINTS[location.pathname] ?? "Cinema operations"}</div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => void toggleTheme()}
              aria-label={lightTheme ? "Switch to dark theme" : "Switch to light theme"}
              title={lightTheme ? "Switch to dark theme (black and grey)" : "Switch to light theme (white and blue)"}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.04] text-muted transition-colors hover:border-accent/35 hover:text-accent"
            >
              {lightTheme ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}
            </button>
            {running && server.data?.live_mode ? (
              <span className="hidden items-center gap-1.5 rounded-full border border-danger/25 bg-danger/[0.08] px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.08em] text-danger lg:inline-flex" title="Live playback: viewers cannot pause or seek">
                <span className="h-1.5 w-1.5 rounded-full bg-danger" /> Live
              </span>
            ) : null}
            {halls.length > 0 ? (
              <div className="relative hidden md:block">
                <select
                  aria-label="Active hall"
                  value={hallId ?? ""}
                  onChange={(event) => setHallId(Number(event.target.value))}
                  className="h-10 max-w-[250px] cursor-pointer appearance-none rounded-xl border border-white/[0.08] bg-white/[0.04] pl-3.5 pr-9 text-[12.5px] font-medium text-ink/80 transition-colors hover:border-white/[0.15] focus:border-accent/40 focus:outline-none"
                >
                  {halls.map((hall) => (
                    <option key={hall.id} value={hall.id} className="bg-card-2">
                      {hall.cinema_name ? `${hall.cinema_name} · ` : ""}
                      {hall.name}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
              </div>
            ) : null}

            <div
              className={cn(
                "hidden items-center gap-2 rounded-full border px-3.5 py-2 text-[11.5px] font-medium sm:flex",
                serverOffline ? "border-danger/25 bg-danger/[0.08] text-danger" : running ? "border-success/20 bg-success/[0.08] text-success" : "border-white/[0.08] bg-white/[0.035] text-muted",
              )}
              title={server.data ? `Viewer address: ${server.data.base_url}` : undefined}
            >
              <span className={cn("relative flex h-1.5 w-1.5", running && !serverOffline && "text-success")}>
                {running && !serverOffline ? <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success opacity-70" /> : null}
                <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", serverOffline ? "bg-danger" : running ? "bg-success" : "bg-muted")} />
              </span>
              {serverOffline ? "Backend offline" : running ? "Server online" : "Server offline"}
              {running && !serverOffline && server.data ? <span className="hidden font-mono text-[10.5px] text-success/75 xl:inline">:{server.data.port}</span> : null}
            </div>

            <button
              type="button"
              onClick={() => void toggleServer()}
              disabled={serverBusy || serverOffline || !unlocked}
              title={!unlocked ? "Pay to unlock CinemaCast before using server features." : undefined}
              className={cn(
                "inline-flex h-10 items-center gap-2 rounded-xl px-4 text-[12.5px] font-semibold transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-45",
                running
                  ? "border border-danger/25 bg-danger/[0.1] text-danger hover:bg-danger/[0.18]"
                  : "bg-gradient-to-r from-accent via-accent to-accent-2 text-accent-ink shadow-[0_10px_28px_-10px_rgba(148,163,184,0.55)] hover:brightness-110",
              )}
            >
              {serverBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : running ? <Square className="h-3.5 w-3.5 fill-current" /> : <Play className="h-3.5 w-3.5 fill-current" />}
              <span>{running ? "Stop Server" : "Start Server"}</span>
            </button>
          </div>
        </header>

        {!unlocked ? (
          <div className="relative z-20 flex flex-wrap items-center justify-between gap-2.5 border-b border-warning/20 bg-warning/[0.08] px-5 py-2.5 text-[12px] text-warning lg:px-8">
            <span className="inline-flex items-center gap-2 font-medium">
              <Lock className="h-3.5 w-3.5 shrink-0" /> View-only mode: you can look around, but all features are locked until payment.
            </span>
            <NavLink to="/unlock" className="rounded-lg border border-warning/30 bg-warning/[0.1] px-3 py-1.5 font-semibold text-warning transition-colors hover:bg-warning/[0.18]">
              Unlock CinemaCast
            </NavLink>
          </div>
        ) : null}

        <div className="app-scroll relative z-10 flex-1">
          <div className="mx-auto w-full max-w-[1580px] px-5 py-6 lg:px-8 lg:py-7">
            <Outlet />
          </div>
        </div>
      </div>
    </div>
  );
}
