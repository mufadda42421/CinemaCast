import { useCallback, useEffect, useRef, useState, type DependencyList } from "react";
import type { ApiError } from "../lib/api";

export interface PollingResult<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  refreshing: boolean;
  refresh: () => void;
  setData: (value: T | null | ((previous: T | null) => T | null)) => void;
}

/**
 * Run a backend request immediately and optionally poll it.
 * The latest fetcher is kept in a ref, so callers can pass inline functions safely.
 */
export function usePolling<T>(
  fetcher: () => Promise<T>,
  deps: DependencyList,
  options: { intervalMs?: number; enabled?: boolean } = {},
): PollingResult<T> {
  const { intervalMs = 0, enabled = true } = options;
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const [data, setDataState] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [tick, setTick] = useState(0);
  const hasLoadedRef = useRef(false);

  const refresh = useCallback(() => setTick((value) => value + 1), []);
  const setData = useCallback((value: T | null | ((previous: T | null) => T | null)) => {
    setDataState((previous) => (typeof value === "function" ? (value as (p: T | null) => T | null)(previous) : value));
  }, []);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    let timer: number | undefined;

    const run = async () => {
      if (hasLoadedRef.current) setRefreshing(true);
      try {
        const result = await fetcherRef.current();
        if (cancelled) return;
        hasLoadedRef.current = true;
        setDataState(result);
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err as ApiError);
      } finally {
        if (!cancelled) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    };

    void run();
    if (intervalMs > 0) {
      timer = window.setInterval(() => {
        if (typeof document !== "undefined" && document.hidden) return;
        void run();
      }, intervalMs);
    }
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, enabled, intervalMs]);

  return { data, error, loading, refreshing, refresh, setData };
}

/** Fetch once per dependency change, without polling. */
export function useAsync<T>(fetcher: () => Promise<T>, deps: DependencyList, enabled = true): PollingResult<T> {
  return usePolling(fetcher, deps, { intervalMs: 0, enabled });
}

export function useDebouncedValue<T>(value: T, delayMs = 350): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

export function useNow(intervalMs = 1000, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs, enabled]);
  return now;
}
