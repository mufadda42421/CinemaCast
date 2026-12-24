import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Hls, { type ErrorData, type Events } from "hls.js";

type Phase =
  | "loading"
  | "authorizing"
  | "ready"
  | "expired"
  | "revoked"
  | "terminated"
  | "invalid"
  | "unauthorized_network"
  | "server_unavailable"
  | "stream_unavailable"
  | "viewer_limit"
  | "viewers_blocked"
  | "device_limit"
  | "rate_limited"
  | "error";

type Connection = "connected" | "reconnecting" | "offline";

interface PlaybackInfo {
  position: number;
  duration: number;
  state: string;
}

interface AuthorizedSession {
  session_id: string;
  session_token: string;
  playlist_url: string;
  movie_title: string;
  hall_name: string;
  cinema_name: string;
  quality: string;
  watermark_enabled: boolean;
  watermark_text: string;
  session_expires_at: string;
  qr_expires_at: string;
  heartbeat_interval_seconds: number;
  server_time: string;
  resumed: boolean;
  playback_mode: "live" | "vod";
  playback: PlaybackInfo;
}

interface ErrorInfo {
  phase: Phase;
  title: string;
  message: string;
  canRetry: boolean;
}

interface ApiFailure extends Error {
  code?: string;
  status?: number;
  data?: Record<string, unknown>;
}

interface StoredResume {
  token: string;
  sessionId: string;
}

const RESUME_KEY = "cinemacast.viewer.resume.v1";

function readResume(): StoredResume | null {
  try {
    const raw = window.localStorage.getItem(RESUME_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredResume;
    return typeof parsed.token === "string" && parsed.token.length > 10 ? parsed : null;
  } catch {
    return null;
  }
}

function writeResume(value: StoredResume): void {
  try {
    window.localStorage.setItem(RESUME_KEY, JSON.stringify(value));
  } catch {
    /* storage can be blocked in private mode; resume is best-effort */
  }
}

function clearResume(): void {
  try {
    window.localStorage.removeItem(RESUME_KEY);
  } catch {
    /* ignore */
  }
}

function accessTokenFromLocation(): string {
  const path = window.location.pathname;
  const marker = "/m/";
  const index = path.indexOf(marker);
  if (index < 0) return "";
  const rest = path.slice(index + marker.length);
  return decodeURIComponent(rest.split("/")[0] || "");
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...(init?.headers || {}) },
    });
  } catch {
    const failure = new Error("Network request failed") as ApiFailure;
    failure.code = "__network__";
    throw failure;
  }
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const detail = (data as { detail?: Record<string, unknown> } | null)?.detail;
    const failure = new Error(typeof detail?.message === "string" ? detail.message : "Request failed") as ApiFailure;
    failure.code = typeof detail?.code === "string" ? detail.code : `http_${response.status}`;
    failure.status = response.status;
    failure.data = detail;
    throw failure;
  }
  return data as T;
}

function errorInfoFor(err: unknown, mode: "authorize" | "playback"): ErrorInfo & { transient: boolean } {
  const failure = err as ApiFailure;
  const code = failure?.code;
  const networkFailure = code === "__network__" || code === undefined;
  if (networkFailure) {
    if (mode === "playback") {
      return { phase: "error", title: "", message: "", canRetry: false, transient: true };
    }
    return {
      phase: "server_unavailable",
      title: "Streaming server unavailable",
      message: "Your phone cannot reach the cinema streaming server. Make sure you are connected to the cinema Wi-Fi and try again.",
      canRetry: true,
      transient: false,
    };
  }
  const data = (failure.data || {}) as Record<string, unknown>;
  switch (code) {
    case "access_expired":
      return {
        phase: "expired",
        title: "Access link expired",
        message: "This access link is no longer valid. Ask cinema staff for a new QR code.",
        canRetry: false,
        transient: false,
      };
    case "access_invalid":
    case "stream_denied":
      return {
        phase: "invalid",
        title: "This link is not valid",
        message: "Scan the QR code from the cinema screen again, or ask cinema staff for help.",
        canRetry: false,
        transient: false,
      };
    case "access_revoked":
      return {
        phase: "revoked",
        title: "Access was revoked",
        message: typeof failure.message === "string" && failure.message ? failure.message : "Cinema staff ended this access. Scan the newest QR code to continue.",
        canRetry: true,
        transient: false,
      };
    case "session_terminated":
    case "session_mismatch":
      return {
        phase: "terminated",
        title: "Viewing session ended",
        message: code === "session_mismatch" ? "This viewing session belongs to another device. Scan the QR code on your own phone." : "Cinema staff ended this viewing session. Scan the QR code again to start a new session.",
        canRetry: code !== "session_mismatch",
        transient: false,
      };
    case "network_not_allowed":
      return {
        phase: "unauthorized_network",
        title: "Connect to the cinema Wi-Fi",
        message: "This device is not on the approved cinema network. Join the cinema Wi-Fi, then try again.",
        canRetry: true,
        transient: false,
      };
    case "server_unavailable":
      return {
        phase: "server_unavailable",
        title: "Streaming is paused",
        message: "The cinema streaming server is not running right now. Wait a moment and try again.",
        canRetry: true,
        transient: false,
      };
    case "stream_unavailable":
      return {
        phase: "stream_unavailable",
        title: "Stream unavailable",
        message: "The movie stream is not ready. Ask cinema staff for help, then try again.",
        canRetry: true,
        transient: false,
      };
    case "viewer_limit":
      return {
        phase: "viewer_limit",
        title: "The viewer limit is reached",
        message: `All viewing slots are in use${typeof data.limit === "number" ? ` (${data.limit})` : ""}. Wait for another viewer to leave, then try again.`,
        canRetry: true,
        transient: false,
      };
    case "payment_required":
      return {
        phase: "revoked",
        title: "Show is not active yet",
        message: typeof failure.message === "string" && failure.message ? failure.message : "This show is waiting for cinema staff to activate it. Try again shortly.",
        canRetry: true,
        transient: false,
      };
    case "viewers_blocked":
      return {
        phase: "viewers_blocked",
        title: "New viewers are paused",
        message: "Cinema staff temporarily stopped new viewers from joining. Try again shortly.",
        canRetry: true,
        transient: false,
      };
    case "device_limit":
      return {
        phase: "device_limit",
        title: "Already watching on this device",
        message: "This phone already has the maximum number of viewing sessions. Close the other viewing tab first.",
        canRetry: true,
        transient: false,
      };
    case "rate_limited": {
      const wait = typeof data.retry_after === "number" ? data.retry_after : 60;
      return {
        phase: "rate_limited",
        title: "Too many attempts",
        message: `Wait about ${wait} seconds before you try again.`,
        canRetry: true,
        transient: false,
      };
    }
    default:
      return {
        phase: "error",
        title: mode === "playback" ? "Playback stopped" : "Could not start playback",
        message: typeof failure.message === "string" && failure.message ? failure.message : "Something went wrong. Try again or ask cinema staff for help.",
        canRetry: true,
        transient: false,
      };
  }
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatRemaining(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "Expired";
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

function Icon({ name, size = 22 }: { name: string; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.9,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (name) {
    case "play":
      return (
        <svg {...common} fill="currentColor" stroke="none">
          <path d="M7 4.5v15l13-7.5-13-7.5Z" />
        </svg>
      );
    case "pause":
      return (
        <svg {...common} fill="currentColor" stroke="none">
          <rect x="6" y="4.5" width="4" height="15" rx="1" />
          <rect x="14" y="4.5" width="4" height="15" rx="1" />
        </svg>
      );
    case "volume":
      return (
        <svg {...common}>
          <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Z" />
          <path d="M15.5 9a4.5 4.5 0 0 1 0 6" />
          <path d="M18 6.5a8 8 0 0 1 0 11" />
        </svg>
      );
    case "mute":
      return (
        <svg {...common}>
          <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Z" />
          <path d="m16 9.5 5 5M21 9.5l-5 5" />
        </svg>
      );
    case "expand":
      return (
        <svg {...common}>
          <path d="M8.5 3.5h-5v5M15.5 3.5h5v5M8.5 20.5h-5v-5M15.5 20.5h5v-5" />
        </svg>
      );
    case "collapse":
      return (
        <svg {...common}>
          <path d="M3.5 8.5h5v-5M20.5 8.5h-5v-5M3.5 15.5h5v5M20.5 15.5h-5v5" />
        </svg>
      );
    case "clock":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5V12l3 2" />
        </svg>
      );
    case "wifi-off":
      return (
        <svg {...common}>
          <path d="M3 3l18 18M8.5 13.5a5 5 0 0 1 7 0M5.5 10a9.5 9.5 0 0 1 4-2.3M18.6 10a9.5 9.5 0 0 0-4.2-2.4M12 18.5h.01" />
        </svg>
      );
    case "server":
      return (
        <svg {...common}>
          <rect x="4" y="4" width="16" height="7" rx="2" />
          <rect x="4" y="13" width="16" height="7" rx="2" />
          <path d="M8 7.5h.01M8 16.5h.01M12 7.5h4M12 16.5h4" />
        </svg>
      );
    case "film":
      return (
        <svg {...common}>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
          <path d="M8 4.5v15M16 4.5v15M3.5 9.5h4.5M3.5 14.5h4.5M16 9.5h4.5M16 14.5h4.5" />
        </svg>
      );
    case "link":
      return (
        <svg {...common}>
          <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.3 1.3" />
          <path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.3-1.3" />
        </svg>
      );
    case "alert":
      return (
        <svg {...common}>
          <path d="M12 3.5 2.8 19.5h18.4L12 3.5Z" />
          <path d="M12 9.5v4.5M12 17h.01" />
        </svg>
      );
    case "retry":
      return (
        <svg {...common}>
          <path d="M20 11a8 8 0 1 0-2.3 6.5" />
          <path d="M20 5v6h-6" />
        </svg>
      );
    default:
      return null;
  }
}

function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark">
        <Icon name="play" size={14} />
      </span>
      <span className="brand-name">CINEMACAST</span>
    </div>
  );
}

function StatusScreen({
  info,
  busy,
  onRetry,
}: {
  info: ErrorInfo;
  busy: boolean;
  onRetry?: () => void;
}) {
  const iconName: Record<string, string> = {
    expired: "clock",
    revoked: "clock",
    terminated: "clock",
    invalid: "link",
    unauthorized_network: "wifi-off",
    server_unavailable: "server",
    stream_unavailable: "film",
    viewer_limit: "clock",
    viewers_blocked: "clock",
    device_limit: "film",
    rate_limited: "clock",
    error: "alert",
  };
  return (
    <main className="screen">
      <div className="screen-glow" aria-hidden="true" />
      <header className="screen-header">
        <Brand />
      </header>
      <section className="status-card" role="alert">
        <div className="status-icon">
          <Icon name={iconName[info.phase] || "alert"} size={34} />
        </div>
        <h1>{info.title}</h1>
        <p>{info.message}</p>
        {onRetry && info.canRetry ? (
          <button className="primary-button" type="button" onClick={onRetry} disabled={busy}>
            {busy ? <span className="button-spinner" aria-hidden="true" /> : <Icon name="retry" size={18} />}
            <span>{busy ? "Trying again…" : "Try again"}</span>
          </button>
        ) : null}
        <p className="status-footnote">Only authorized movie content is available. Access is limited to the cinema network and this session.</p>
      </section>
      <footer className="screen-footer">CinemaCast · Local Cinema Streaming</footer>
    </main>
  );
}

export default function App() {
  const token = useMemo(accessTokenFromLocation, []);
  const [phase, setPhase] = useState<Phase>("loading");
  const [errorInfo, setErrorInfo] = useState<ErrorInfo | null>(null);
  const [session, setSession] = useState<AuthorizedSession | null>(null);
  const [connection, setConnection] = useState<Connection>("connected");
  const [started, setStarted] = useState(false);
  const [needsTap, setNeedsTap] = useState(false);
  const [liveEnded, setLiveEnded] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerShellRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const sessionRef = useRef<AuthorizedSession | null>(null);
  const phaseRef = useRef<Phase>("loading");
  const playbackStateRef = useRef("starting");
  const retryTimerRef = useRef<number | null>(null);
  const authInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const liveActiveRef = useRef(false);
  const internalSeekRef = useRef(false);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const stopForFailure = useCallback((err: unknown): boolean => {
    const info = errorInfoFor(err, "playback");
    if (info.transient) {
      setConnection("reconnecting");
      return false;
    }
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (hlsRef.current) {
      try {
        hlsRef.current.destroy();
      } catch {
        /* ignore */
      }
      hlsRef.current = null;
    }
    const video = videoRef.current;
    if (video) {
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {
        /* ignore */
      }
    }
    clearResume();
    setSession(null);
    setConnection("reconnecting");
    setNeedsTap(false);
    setBuffering(false);
    setPhase(info.phase);
    setErrorInfo({ phase: info.phase, title: info.title, message: info.message, canRetry: info.canRetry });
    return true;
  }, []);

  const sendHeartbeat = useCallback(async (): Promise<{ ok: boolean; fatal: boolean }> => {
    const current = sessionRef.current;
    if (!current) return { ok: false, fatal: true };
    const video = videoRef.current;
    const isLive = current.playback_mode === "live";
    const state = isLive ? (liveEnded ? "ended" : "playing") : video && video.ended ? "ended" : playbackStateRef.current;
    try {
      const result = await api<{
        ok: boolean;
        expires_at: string;
        server_time: string;
        playback?: { position: number; duration: number; state: string };
      }>("/api/viewer/heartbeat", {
        method: "POST",
        body: JSON.stringify({
          session_token: current.session_token,
          position: isLive ? 0 : video && Number.isFinite(video.currentTime) ? video.currentTime : 0,
          duration: isLive ? 0 : video && Number.isFinite(video.duration) ? video.duration : 0,
          playback_state: state,
        }),
      });
      if (!mountedRef.current) return { ok: true, fatal: false };
      if (sessionRef.current?.session_token === current.session_token) {
        setConnection("connected");
        const serverNow = Date.parse(result.server_time);
        if (Number.isFinite(serverNow)) setServerOffsetMs(serverNow - Date.now());
        if (isLive && result.playback) {
          // The server owns the live position; the UI only mirrors it.
          setCurrentTime(Number(result.playback.position) || 0);
          setDuration(Number(result.playback.duration) || 0);
          if (result.playback.state === "ended") setLiveEnded(true);
        }
      }
      return { ok: true, fatal: false };
    } catch (err) {
      const fatal = stopForFailure(err);
      return { ok: false, fatal };
    }
  }, [stopForFailure]);

  const authorize = useCallback(async () => {
    if (authInFlightRef.current) return;
    if (!token) {
      const info: ErrorInfo = {
        phase: "invalid",
        title: "This link is not valid",
        message: "Open the link from the QR code shown by cinema staff.",
        canRetry: false,
      };
      setPhase(info.phase);
      setErrorInfo(info);
      return;
    }
    authInFlightRef.current = true;
    setPhase("authorizing");
    setErrorInfo(null);
    setConnection("connected");
    // A stored token is only useful for the QR session that created it. Sending it with a new QR is harmless.
    const stored = readResume();
    try {
      const result = await api<AuthorizedSession>("/api/viewer/authorize", {
        method: "POST",
        body: JSON.stringify({ token, resume_session: stored?.token ?? null }),
      });
      if (!mountedRef.current) return;
      writeResume({ token: result.session_token, sessionId: result.session_id });
      sessionRef.current = result;
      playbackStateRef.current = result.playback.state || "playing";
      setSession(result);
      setConnection("connected");
      setStarted(false);
      setNeedsTap(false);
      setLiveEnded(result.playback_mode === "live" && result.playback.state === "ended");
      setBuffering(true);
      setCurrentTime(Number(result.playback.position) || 0);
      setDuration(Number(result.playback.duration) || 0);
      const serverNow = Date.parse(result.server_time);
      const offset = Number.isFinite(serverNow) ? serverNow - Date.now() : 0;
      setServerOffsetMs(offset);
      const expiry = Date.parse(result.session_expires_at);
      setRemainingSeconds(Number.isFinite(expiry) ? Math.max(0, Math.floor((expiry - (Date.now() + offset)) / 1000)) : 0);
      document.title = `${result.movie_title} · CinemaCast`;
      setPhase("ready");
    } catch (err) {
      if (!mountedRef.current) return;
      clearResume();
      setSession(null);
      const info = errorInfoFor(err, "authorize");
      setPhase(info.phase);
      setErrorInfo({ phase: info.phase, title: info.title, message: info.message, canRetry: info.canRetry });
    } finally {
      authInFlightRef.current = false;
    }
  }, [token]);

  // Initial authorization + browser online/offline awareness.
  useEffect(() => {
    mountedRef.current = true;
    void authorize();
    const onOnline = () => {
      setConnection((prev) => (prev === "offline" ? "reconnecting" : prev));
      if (phaseRef.current === "ready") {
        void sendHeartbeat().then((result) => {
          if (result.ok || !result.fatal) {
            const hls = hlsRef.current;
            const video = videoRef.current;
            if (hls) hls.startLoad();
            else if (video) video.load();
          }
        });
      }
    };
    const onOffline = () => setConnection("offline");
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      if (hlsRef.current) {
        try {
          hlsRef.current.destroy();
        } catch {
          /* ignore */
        }
        hlsRef.current = null;
      }
    };
  }, [authorize, sendHeartbeat]);

  // Set up the player for the authorized session. hls.js is used where native HLS is missing; iPhone Safari uses native HLS.
  useEffect(() => {
    if (phase !== "ready" || !session) return;
    const video = videoRef.current;
    if (!video) return;
    let disposed = false;
    const playlistUrl = session.playlist_url;
    const initialPosition = Number(session.playback.position) || 0;
    const isLive = session.playback_mode === "live";
    liveActiveRef.current = isLive;

    const attemptPlay = () => {
      if (disposed) return;
      const promise = video.play();
      if (promise && typeof promise.catch === "function") {
        promise.catch(() => {
          if (!disposed) {
            setNeedsTap(true);
            setBuffering(false);
          }
        });
      }
    };

    const applyPosition = () => {
      // In live mode the playlist itself starts at the live window. Never seek inside it.
      if (!isLive && initialPosition > 1 && Number.isFinite(video.duration) && initialPosition < video.duration - 1.5) {
        try {
          video.currentTime = initialPosition;
        } catch {
          /* seeking before the stream is seekable is non-fatal */
        }
      }
      setCurrentTime(initialPosition);
    };

    const scheduleReload = () => {
      if (disposed || retryTimerRef.current !== null) return;
      setConnection((prev) => (prev === "offline" ? prev : "reconnecting"));
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null;
        if (disposed) return;
        void sendHeartbeat().then((result) => {
          if (disposed || result.fatal) return;
          const activeHls = hlsRef.current;
          if (activeHls) {
            activeHls.startLoad();
          } else {
            try {
              video.load();
            } catch {
              /* ignore */
            }
          }
        });
      }, 1800);
    };

    const onLoadedMetadata = () => {
      if (disposed) return;
      applyPosition();
      attemptPlay();
    };
    const onNativeError = () => {
      if (disposed) return;
      void sendHeartbeat().then((result) => {
        if (disposed || result.fatal) return;
        scheduleReload();
      });
    };

    const nativeHls = video.canPlayType("application/vnd.apple.mpegurl") !== "" || video.canPlayType("application/x-mpegURL") !== "";
    playbackStateRef.current = "starting";

    if (Hls.isSupported() && !nativeHls) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        manifestLoadingTimeOut: 15000,
        manifestLoadingMaxRetry: 2,
        levelLoadingTimeOut: 15000,
        fragLoadingTimeOut: 30000,
        fragLoadingMaxRetry: 3,
      });
      hlsRef.current = hls;
      hls.on(Hls.Events.MEDIA_ATTACHED, () => {
        if (!disposed) hls.loadSource(playlistUrl);
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (disposed) return;
        applyPosition();
        attemptPlay();
      });
      hls.on(Hls.Events.ERROR, (_event: Events.ERROR, data: ErrorData) => {
        if (disposed || !data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          try {
            hls.recoverMediaError();
          } catch {
            scheduleReload();
          }
          return;
        }
        const status = (data.response as { code?: number } | undefined)?.code;
        if (status && [401, 403, 409, 410, 503].includes(status)) {
          void sendHeartbeat();
          return;
        }
        scheduleReload();
      });
      hls.attachMedia(video);
    } else {
      // Native HLS (iPhone Safari / iPhone Chrome) or a browser with no MSE support.
      video.src = playlistUrl;
      video.addEventListener("loadedmetadata", onLoadedMetadata);
      video.addEventListener("error", onNativeError);
      try {
        video.load();
      } catch {
        /* ignore */
      }
    }

    return () => {
      disposed = true;
      liveActiveRef.current = false;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      video.removeEventListener("loadedmetadata", onLoadedMetadata);
      video.removeEventListener("error", onNativeError);
      if (hlsRef.current) {
        try {
          hlsRef.current.destroy();
        } catch {
          /* ignore */
        }
        hlsRef.current = null;
      }
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {
        /* ignore */
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, session?.session_token]);

  // Video element events -> UI state.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const isLiveSession = () => liveActiveRef.current;
    const onTime = () => {
      // Live position is driven by the server, not by the video element timeline.
      if (isLiveSession()) return;
      setCurrentTime(video.currentTime || 0);
      if (Number.isFinite(video.duration) && video.duration > 0) setDuration(video.duration);
    };
    const onPlay = () => {
      setStarted(true);
      setNeedsTap(false);
      setBuffering(false);
      playbackStateRef.current = "playing";
    };
    const onPlaying = () => {
      setStarted(true);
      setNeedsTap(false);
      setBuffering(false);
      playbackStateRef.current = "playing";
    };
    const onPause = () => {
      if (isLiveSession() && !video.ended && phaseRef.current === "ready") {
        // Live playback cannot be paused: resume immediately.
        void video.play().catch(() => setNeedsTap(true));
        return;
      }
      if (!video.ended && playbackStateRef.current !== "ended") playbackStateRef.current = "paused";
    };
    const onSeeking = () => {
      // Live playback cannot be repositioned: jump back to the live edge.
      if (!isLiveSession() || internalSeekRef.current) return;
      internalSeekRef.current = true;
      try {
        const hls = hlsRef.current;
        if (hls && typeof hls.liveSyncPosition === "number" && Number.isFinite(hls.liveSyncPosition)) {
          video.currentTime = hls.liveSyncPosition;
        } else if (video.seekable.length > 0) {
          video.currentTime = Math.max(0, video.seekable.end(video.seekable.length - 1) - 0.25);
        }
      } catch {
        /* ignore */
      }
    };
    const onSeeked = () => {
      internalSeekRef.current = false;
    };
    const onWaiting = () => {
      playbackStateRef.current = "buffering";
      setBuffering(true);
    };
    const onEnded = () => {
      playbackStateRef.current = "ended";
      setBuffering(false);
      if (isLiveSession()) setLiveEnded(true);
    };
    const onVolume = () => {
      setMuted(video.muted);
      setVolume(video.volume);
    };
    video.addEventListener("timeupdate", onTime);
    video.addEventListener("durationchange", onTime);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("pause", onPause);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("ended", onEnded);
    video.addEventListener("volumechange", onVolume);
    return () => {
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("durationchange", onTime);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("ended", onEnded);
      video.removeEventListener("volumechange", onVolume);
    };
  }, []);

  // Live clock display: ticks every second between heartbeats. The server value replaces it on each heartbeat.
  const liveSession = session?.playback_mode === "live";
  useEffect(() => {
    if (phase !== "ready" || !liveSession || liveEnded) return;
    const timer = window.setInterval(() => {
      setCurrentTime((value) => (duration > 0 ? Math.min(duration, value + 1) : value + 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [phase, liveSession, liveEnded, duration]);

  // Heartbeats while authorized.
  useEffect(() => {
    if (phase !== "ready" || !session) return;
    const interval = Math.max(3, Number(session.heartbeat_interval_seconds) || 5) * 1000;
    const tick = () => {
      void sendHeartbeat();
    };
    const timer = window.setInterval(tick, interval);
    return () => window.clearInterval(timer);
  }, [phase, session, sendHeartbeat]);

  // Expiry countdown. The backend still enforces expiry; this is only the visible timer.
  useEffect(() => {
    if (phase !== "ready" || !session) return;
    const expiry = Date.parse(session.session_expires_at);
    if (!Number.isFinite(expiry)) return;
    const update = () => {
      const remaining = Math.floor((expiry - (Date.now() + serverOffsetMs)) / 1000);
      setRemainingSeconds(Math.max(0, remaining));
      if (remaining <= 0 && sessionRef.current) {
        stopForFailure({ code: "access_expired" } as ApiFailure);
      }
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [phase, session, serverOffsetMs, stopForFailure]);

  useEffect(() => {
    const onChange = () => {
      const active = Boolean(document.fullscreenElement) || Boolean((document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement);
      setFullscreen(active);
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, []);

  const startPlayback = () => {
    const video = videoRef.current;
    if (!video) return;
    video.play().then(
      () => {
        setNeedsTap(false);
        setBuffering(false);
      },
      () => setNeedsTap(true),
    );
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused || video.ended) {
      void video.play().catch(() => setNeedsTap(true));
    } else {
      video.pause();
    }
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  };

  const changeVolume = (value: number) => {
    const video = videoRef.current;
    setVolume(value);
    if (!video) return;
    try {
      video.volume = value;
      if (value > 0 && video.muted) video.muted = false;
    } catch {
      /* iOS does not allow programmatic volume changes; hardware buttons still work */
    }
  };

  const seek = (value: number) => {
    const video = videoRef.current;
    if (!video) return;
    try {
      video.currentTime = value;
      setCurrentTime(value);
    } catch {
      /* ignore */
    }
  };

  const toggleFullscreen = () => {
    const shell = playerShellRef.current;
    const video = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    const doc = document as Document & { webkitExitFullscreen?: () => void; webkitFullscreenElement?: Element };
    try {
      if (document.fullscreenElement || doc.webkitFullscreenElement) {
        if (document.exitFullscreen) void document.exitFullscreen();
        else doc.webkitExitFullscreen?.();
        return;
      }
      if (shell?.requestFullscreen) {
        void shell.requestFullscreen();
      } else if ((shell as (HTMLDivElement & { webkitRequestFullscreen?: () => void }) | null)?.webkitRequestFullscreen) {
        (shell as HTMLDivElement & { webkitRequestFullscreen: () => void }).webkitRequestFullscreen();
      } else if (video?.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
      }
    } catch {
      /* fullscreen can be blocked by browser policy; native controls remain available */
    }
  };

  if (phase === "loading" || phase === "authorizing") {
    return (
      <main className="screen">
        <div className="screen-glow" aria-hidden="true" />
        <header className="screen-header">
          <Brand />
        </header>
        <section className="status-card status-card-loading" aria-live="polite">
          <div className="loader-ring" aria-hidden="true" />
          <h1>{phase === "loading" ? "Opening CinemaCast" : "Checking your access"}</h1>
          <p>Confirming your cinema network and temporary viewing pass…</p>
        </section>
        <footer className="screen-footer">CinemaCast · Local Cinema Streaming</footer>
      </main>
    );
  }

  if (phase !== "ready" || !session) {
    const info: ErrorInfo =
      errorInfo || { phase: "error", title: "Something went wrong", message: "Try again or ask cinema staff for help.", canRetry: true };
    return <StatusScreen info={info} busy={authInFlightRef.current} onRetry={info.canRetry ? () => void authorize() : undefined} />;
  }

  const progressPercent = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;
  const connectionLabel = connection === "connected" ? "Connected" : connection === "offline" ? "Offline" : "Reconnecting";
  const cinemaLine = [session.cinema_name, session.hall_name].filter(Boolean).join(" · ");
  const isPaused = Boolean(videoRef.current?.paused);

  return (
    <main className="viewer">
      <header className="viewer-header">
        <div className="viewer-heading">
          <Brand />
          <h1>{session.movie_title}</h1>
          <p>{cinemaLine || "CinemaCast"}</p>
        </div>
        <div className={`conn-pill conn-${connection}`} role="status" aria-live="polite">
          <span className="conn-dot" aria-hidden="true" />
          <span>{connectionLabel}</span>
        </div>
      </header>

      <div className="player-shell" ref={playerShellRef}>
        <video
          ref={videoRef}
          className="player-video"
          controls={!liveSession}
          playsInline
          preload="auto"
          controlsList="nodownload noplaybackrate"
          disablePictureInPicture={liveSession}
          onContextMenu={(event) => event.preventDefault()}
        />

        {session.watermark_enabled && session.watermark_text ? (
          <div className="watermark-layer" aria-hidden="true">
            <span className="watermark-text">{session.watermark_text}</span>
          </div>
        ) : null}

        {connection !== "connected" ? (
          <div className="net-banner" role="status">
            <span className="net-dot" aria-hidden="true" />
            {connection === "offline" ? "You are offline. Waiting for a network connection…" : "Connection interrupted. Reconnecting…"}
          </div>
        ) : null}

        {buffering && !needsTap ? (
          <div className="center-overlay" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            <span>{started ? "Buffering…" : "Loading your movie…"}</span>
          </div>
        ) : null}

        {needsTap && !liveEnded ? (
          <button className="play-overlay" type="button" onClick={startPlayback} aria-label="Play movie">
            <span className="play-badge">
              <Icon name="play" size={38} />
            </span>
            <span>Tap to play</span>
          </button>
        ) : null}

        {liveSession && liveEnded && !needsTap ? (
          <div className="center-overlay live-ended" role="status">
            <span className="live-chip">
              <span className="live-dot" aria-hidden="true" /> LIVE
            </span>
            <span>The live show has ended</span>
          </div>
        ) : null}
      </div>

      <section className="control-panel" aria-label="Playback controls">
        {liveSession ? (
          <div className="progress-row">
            <span className="live-chip">
              <span className="live-dot" aria-hidden="true" /> LIVE
            </span>
            <div className="progress-track" aria-hidden="true">
              <div className="progress-fill" style={{ width: `${progressPercent}%` }} />
            </div>
            <span>{formatClock(currentTime)}</span>
          </div>
        ) : (
          <div className="progress-row">
            <span>{formatClock(currentTime)}</span>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${progressPercent}%` }} />
              <input
                className="seek-range"
                type="range"
                min={0}
                max={Number.isFinite(duration) && duration > 0 ? duration : 0}
                step={0.1}
                value={Math.min(currentTime, Number.isFinite(duration) && duration > 0 ? duration : 0)}
                onChange={(event) => seek(Number(event.target.value))}
                aria-label="Playback position"
              />
            </div>
            <span>{formatClock(duration)}</span>
          </div>
        )}

        <div className="controls-row">
          {!liveSession ? (
            <button className="icon-button" type="button" onClick={togglePlay} aria-label={isPaused ? "Play" : "Pause"}>
              <Icon name={isPaused ? "play" : "pause"} size={22} />
            </button>
          ) : (
            <span className="live-note">Live from the server · no pause or seek</span>
          )}
          <button className="icon-button" type="button" onClick={toggleMute} aria-label={muted ? "Unmute" : "Mute"}>
            <Icon name={muted || volume === 0 ? "mute" : "volume"} size={22} />
          </button>
          <input
            className="volume-range"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            onChange={(event) => changeVolume(Number(event.target.value))}
            aria-label="Volume"
          />
          <span className="controls-spacer" />
          <button className="icon-button" type="button" onClick={toggleFullscreen} aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}>
            <Icon name={fullscreen ? "collapse" : "expand"} size={21} />
          </button>
        </div>

        <div className="session-row">
          <span className="quality-chip">{session.quality || "Auto"}</span>
          <span className="session-expiry">
            <Icon name="clock" size={14} /> Access ends in {formatRemaining(remainingSeconds)}
          </span>
        </div>
      </section>

      <footer className="viewer-footer">
        {liveSession
          ? "Live playback is controlled by the server. You cannot pause, seek, rewind or change the speed."
          : "Keep this page open while you watch. Playback resumes in this session if your connection drops."}
      </footer>
    </main>
  );
}
