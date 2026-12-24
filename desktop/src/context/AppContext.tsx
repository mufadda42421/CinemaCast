import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { errorMessage } from "../lib/format";
import type { AppAccessStatus, Cinema, Hall } from "../lib/types";

interface AppContextValue {
  halls: Hall[];
  cinemas: Cinema[];
  hallId: number | null;
  hall: Hall | null;
  setHallId: (id: number) => void;
  refreshHalls: () => Promise<void>;
  hallsLoading: boolean;
  hallsError: string | null;
  serverTick: number;
  bumpServerTick: () => void;
  theme: string;
  applyThemeLocal: (theme: string) => void;
  notificationsEnabled: boolean;
  setNotificationsLocal: (value: boolean) => void;
  access: AppAccessStatus | null;
  accessLoading: boolean;
  unlocked: boolean;
  refreshAccess: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);
const HALL_KEY = "cinemacast.selectedHall";
const THEME_KEY = "cinemacast.localTheme";

function readStoredHallId(): number | null {
  try {
    const raw = window.localStorage.getItem(HALL_KEY);
    const parsed = raw ? Number(raw) : NaN;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeTheme(theme: string): "dark" | "light" {
  return theme === "light" ? "light" : "dark";
}

function readStoredTheme(): "dark" | "light" {
  try {
    return normalizeTheme(window.localStorage.getItem(THEME_KEY) ?? "dark");
  } catch {
    return "dark";
  }
}

function applyThemeAttribute(theme: string): void {
  document.documentElement.dataset.theme = normalizeTheme(theme);
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [cinemas, setCinemas] = useState<Cinema[]>([]);
  const [halls, setHalls] = useState<Hall[]>([]);
  const [hallId, setHallIdState] = useState<number | null>(() => readStoredHallId());
  const [hallsLoading, setHallsLoading] = useState(true);
  const [hallsError, setHallsError] = useState<string | null>(null);
  const [serverTick, setServerTick] = useState(0);
  const [theme, setTheme] = useState<"dark" | "light">(() => readStoredTheme());
  const [notificationsEnabled, setNotificationsEnabled] = useState(true);
  const [access, setAccess] = useState<AppAccessStatus | null>(null);
  const [accessLoading, setAccessLoading] = useState(true);
  const hallsRef = useRef<Hall[]>([]);
  hallsRef.current = halls;

  useEffect(() => {
    applyThemeAttribute(theme);
  }, [theme]);

  const refreshHalls = useCallback(async () => {
    try {
      const [cinemaResponse, hallResponse] = await Promise.all([
        api<{ items: Cinema[] }>("/api/cinemas"),
        api<{ items: Hall[] }>("/api/halls"),
      ]);
      setCinemas(cinemaResponse.items);
      setHalls(hallResponse.items);
      setHallsError(null);
    } catch (error) {
      setHallsError(errorMessage(error));
    } finally {
      setHallsLoading(false);
    }
  }, []);

  const refreshAccess = useCallback(async () => {
    try {
      const status = await api<AppAccessStatus>("/api/access/status");
      setAccess(status);
    } catch {
      /* keep the previous state; the backend still enforces the gate */
    } finally {
      setAccessLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAccess();
    const timer = window.setInterval(() => void refreshAccess(), 5000);
    const onChange = () => void refreshAccess();
    window.addEventListener("cinemacast:access-changed", onChange);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("cinemacast:access-changed", onChange);
    };
  }, [refreshAccess]);

  useEffect(() => {
    void refreshHalls();
    api<{ values: Record<string, any> }>("/api/settings")
      .then((response) => {
        const nextTheme = normalizeTheme(response.values.app_theme);
        setTheme(nextTheme);
        try {
          window.localStorage.setItem(THEME_KEY, nextTheme);
        } catch {
          /* ignore */
        }
        setNotificationsEnabled(response.values.app_notifications !== false);
        try {
          window.localStorage.setItem("cinemacast.openLastPage", response.values.app_reopen_last_page === false ? "0" : "1");
        } catch {
          /* ignore */
        }
      })
      .catch(() => {
        try {
          const localTheme = window.localStorage.getItem(THEME_KEY);
          if (localTheme) setTheme(normalizeTheme(localTheme));
        } catch {
          /* ignore */
        }
      });
  }, [refreshHalls]);

  // Keep the selected hall valid when halls are added, edited or deleted.
  useEffect(() => {
    if (halls.length === 0) {
      if (hallId !== null) setHallIdState(null);
      return;
    }
    if (hallId === null || !halls.some((hall) => hall.id === hallId)) {
      const fallback = halls[0].id;
      setHallIdState(fallback);
      try {
        window.localStorage.setItem(HALL_KEY, String(fallback));
      } catch {
        /* ignore */
      }
    }
  }, [halls, hallId]);

  const setHallId = useCallback((id: number) => {
    setHallIdState(id);
    try {
      window.localStorage.setItem(HALL_KEY, String(id));
    } catch {
      /* ignore */
    }
  }, []);

  const bumpServerTick = useCallback(() => setServerTick((value) => value + 1), []);

  const applyThemeLocal = useCallback((nextTheme: string) => {
    const normalized = normalizeTheme(nextTheme);
    setTheme(normalized);
    applyThemeAttribute(normalized);
    try {
      window.localStorage.setItem(THEME_KEY, normalized);
    } catch {
      /* ignore */
    }
  }, []);

  const setNotificationsLocal = useCallback((value: boolean) => setNotificationsEnabled(value), []);

  const hall = useMemo(() => halls.find((item) => item.id === hallId) ?? null, [halls, hallId]);

  const unlocked = access ? access.unlocked : true;

  const value = useMemo<AppContextValue>(
    () => ({
      halls,
      cinemas,
      hallId,
      hall,
      setHallId,
      refreshHalls,
      hallsLoading,
      hallsError,
      serverTick,
      bumpServerTick,
      theme,
      applyThemeLocal,
      notificationsEnabled,
      setNotificationsLocal,
      access,
      accessLoading,
      unlocked,
      refreshAccess,
    }),
    [halls, cinemas, hallId, hall, setHallId, refreshHalls, hallsLoading, hallsError, serverTick, bumpServerTick, theme, applyThemeLocal, notificationsEnabled, setNotificationsLocal, access, accessLoading, unlocked, refreshAccess],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const context = useContext(AppContext);
  if (!context) throw new Error("useApp must be used inside AppProvider");
  return context;
}
