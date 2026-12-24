import { invoke } from "@tauri-apps/api/core";

export interface BackendInfo {
  base_url: string;
  admin_token: string;
  data_dir: string;
  port: number;
  startup_error?: string | null;
}

export class ApiError extends Error {
  status: number;
  code: string;
  data: Record<string, any>;

  constructor(message: string, status = 0, code = "unknown", data: Record<string, any> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

let cachedInfo: BackendInfo | null = null;

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

export function resetApi(): void {
  cachedInfo = null;
}

export async function initApi(force = false): Promise<BackendInfo> {
  if (cachedInfo && !force) return cachedInfo;
  if (isTauriRuntime()) {
    const info = await invoke<BackendInfo>("get_backend_info");
    if (!info || !info.base_url) {
      throw new Error("The CinemaCast backend did not respond.");
    }
    if (info.startup_error) {
      throw new Error(info.startup_error);
    }
    cachedInfo = info;
    return info;
  }
  // Browser-only development mode. Set VITE_ADMIN_TOKEN or paste the token on the startup error screen.
  const base = (import.meta.env.VITE_API_BASE || "http://127.0.0.1:8730").replace(/\/+$/, "");
  const sessionToken = (() => {
    try {
      return window.sessionStorage.getItem("cinemacast.dev.admin_token") || "";
    } catch {
      return "";
    }
  })();
  const token = import.meta.env.VITE_ADMIN_TOKEN || sessionToken || "";
  cachedInfo = { base_url: base, admin_token: token, data_dir: "", port: Number(new URL(base).port || 8730), startup_error: null };
  return cachedInfo;
}

export function getBackendInfo(): BackendInfo | null {
  return cachedInfo;
}

export async function restartBackend(): Promise<BackendInfo> {
  if (!isTauriRuntime()) {
    throw new Error("Backend restart is available in the CinemaCast desktop application. Restart the backend process manually in browser development mode.");
  }
  cachedInfo = null;
  const info = await invoke<BackendInfo>("restart_backend");
  if (!info || !info.base_url) throw new Error("The CinemaCast backend did not restart.");
  if (info.startup_error) throw new Error(info.startup_error);
  cachedInfo = info;
  return info;
}

function buildUrl(path: string, query?: Record<string, string | number | boolean | null | undefined>): string {
  if (!cachedInfo) throw new ApiError("The API client is not initialized.", 0, "not_initialized");
  const url = new URL(path.startsWith("http") ? path : `${cachedInfo.base_url}${path}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === null || value === undefined || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

async function parseFailure(response: Response): Promise<ApiError> {
  let data: Record<string, any> = {};
  try {
    const body = await response.json();
    if (body && typeof body === "object") {
      const detail = body.detail;
      if (detail && typeof detail === "object" && !Array.isArray(detail)) {
        data = detail;
      } else if (typeof detail === "string") {
        data = { message: detail };
      } else {
        data = body;
      }
    }
  } catch {
    /* non-JSON error body */
  }
  let message = typeof data.message === "string" && data.message ? data.message : `Request failed (HTTP ${response.status}).`;
  if (response.status === 401 && !data.message) message = "Admin authentication failed. Check the local admin token.";
  if (response.status === 0) message = "Cannot reach the CinemaCast backend.";
  return new ApiError(message, response.status, typeof data.code === "string" ? data.code : `http_${response.status}`, data);
}

async function request(path: string, init: RequestInit, query?: Record<string, string | number | boolean | null | undefined>): Promise<Response> {
  if (!cachedInfo) await initApi();
  const info = cachedInfo as BackendInfo;
  let response: Response;
  try {
    response = await fetch(buildUrl(path, query), {
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        "X-Admin-Token": info.admin_token,
        ...(init.headers || {}),
      },
    });
  } catch {
    throw new ApiError("Cannot reach the CinemaCast backend. It may still be starting, or it stopped unexpectedly.", 0, "network_error");
  }
  if (!response.ok) {
    const failure = await parseFailure(response);
    if (failure.status === 402 || failure.code === "payment_required") {
      try {
        window.dispatchEvent(new Event("cinemacast:access-changed"));
      } catch {
        /* ignore */
      }
    }
    throw failure;
  }
  return response;
}

export async function api<T = any>(
  path: string,
  options: { method?: string; body?: unknown; query?: Record<string, string | number | boolean | null | undefined> } = {},
): Promise<T> {
  const response = await request(
    path,
    {
      method: options.method || "GET",
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    },
    options.query,
  );
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError("The backend returned an unreadable response.", response.status, "bad_response");
  }
}

export async function apiBlob(path: string, query?: Record<string, string | number | boolean | null | undefined>): Promise<Blob> {
  const response = await request(path, { method: "GET" }, query);
  return response.blob();
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function downloadFromApi(path: string, filename: string, query?: Record<string, string | number | boolean | null | undefined>): Promise<void> {
  const blob = await apiBlob(path, query);
  saveBlob(blob, filename);
}
