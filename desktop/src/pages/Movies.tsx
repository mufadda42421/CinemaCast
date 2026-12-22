import { useEffect, useMemo, useState } from "react";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronUp,
  Clock3,
  FileVideo,
  Film,
  Folder,
  FolderOpen,
  HardDrive,
  Info,
  MonitorPlay,
  Plus,
  RefreshCw,
  ShieldCheck,
  Star,
  Trash2,
  Wand2,
} from "lucide-react";
import { api, isTauriRuntime } from "../lib/api";
import { bytes, cn, durationWords, errorMessage } from "../lib/format";
import type { Movie } from "../lib/types";
import { usePolling } from "../hooks/useApi";
import { useApp } from "../context/AppContext";
import {
  AuthImage,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Input,
  InlineNote,
  Modal,
  PageHeader,
  ProgressBar,
  Select,
  Spinner,
  useToast,
} from "../components/ui";

interface BrowseResponse {
  current: string;
  parent: string | null;
  roots: Array<{ name: string; path: string }>;
  directories: Array<{ name: string; path: string }>;
  videos: Array<{ name: string; path: string; size_bytes: number }>;
  truncated: boolean;
}

const QUALITY_OPTIONS = [
  { value: "auto", label: "Auto (respects max quality)" },
  { value: "360p", label: "360p · small" },
  { value: "480p", label: "480p · data saver" },
  { value: "720p", label: "720p · balanced" },
  { value: "1080p", label: "1080p · full HD" },
];

const COMPAT_INFO: Record<string, { label: string; tone: "accent" | "violet" | "warning"; detail: string }> = {
  remux: { label: "Direct play · remux", tone: "accent", detail: "H.264/AAC video can be packaged to HLS without re-encoding. This is the fastest option." },
  remux_video: { label: "Copy video · convert audio", tone: "violet", detail: "H.264 video is copied. Audio is converted to stereo AAC for mobile browsers." },
  transcode: { label: "Transcode needed", tone: "warning", detail: "Video is converted to H.264 with stereo AAC so mobile browsers can play it." },
};

function modeLabel(mode?: string): string {
  if (mode === "remux") return "Packaging HLS without re-encoding";
  if (mode === "remux_video") return "Copying video and converting audio";
  if (mode === "transcode") return "Transcoding video for mobile playback";
  return "Preparing";
}

export default function Movies() {
  const { hall, hallId, refreshHalls, hallId: selectedHallId } = useApp();
  const { push } = useToast();
  const [anyRunning, setAnyRunning] = useState(false);

  const moviesQuery = usePolling(() => api<{ items: Movie[] }>("/api/movies"), [], { intervalMs: anyRunning ? 1200 : 4500 });
  const movies = useMemo(() => moviesQuery.data?.items ?? [], [moviesQuery.data]);
  useEffect(() => {
    setAnyRunning(movies.some((movie) => movie.hls_status === "running" || movie.hls_status === "queued"));
  }, [movies]);

  const [qualityByMovie, setQualityByMovie] = useState<Record<number, string>>({});
  const [prepareBusyId, setPrepareBusyId] = useState<number | null>(null);
  const [authorizeBusyId, setAuthorizeBusyId] = useState<number | null>(null);
  const [removeTarget, setRemoveTarget] = useState<Movie | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  const [addOpen, setAddOpen] = useState(false);
  const [addTab, setAddTab] = useState<"browse" | "path">("browse");
  const [browsePath, setBrowsePath] = useState("");
  const [pathInput, setPathInput] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const browse = usePolling(
    () => api<BrowseResponse>("/api/movies/browse", { query: { path: browsePath || undefined } }),
    [browsePath, addOpen, addTab],
    { enabled: addOpen && addTab === "browse" },
  );

  useEffect(() => {
    if (addOpen) {
      setAddTab("browse");
      setAddError(null);
      setBrowsePath("");
      setPathInput("");
    }
  }, [addOpen]);

  const qualityFor = (movie: Movie) => qualityByMovie[movie.id] ?? "auto";

  const addMovie = async (path: string) => {
    if (!path.trim()) {
      setAddError("Select a movie file or enter its full path.");
      return;
    }
    setAdding(true);
    setAddError(null);
    try {
      const response = await api<{ movie: Movie }>("/api/movies", { method: "POST", body: { path: path.trim() } });
      push({ title: "Movie added", message: `${response.movie.title} was inspected with FFprobe and added to the library.`, tone: "success" });
      setAddOpen(false);
      moviesQuery.refresh();
    } catch (error) {
      setAddError(errorMessage(error));
    } finally {
      setAdding(false);
    }
  };

  const chooseFromComputer = async () => {
    setAddError(null);
    if (!isTauriRuntime()) {
      setAddError("The native file picker is available in the desktop app. Use the folder browser or enter a path in browser development mode.");
      return;
    }
    try {
      const selected = await openFileDialog({
        multiple: false,
        directory: false,
        title: "Select an authorized movie file",
        filters: [{ name: "Video files", extensions: ["mp4", "mkv", "mov", "avi", "webm", "m4v", "ts", "mpg", "mpeg"] }],
      });
      if (typeof selected === "string" && selected) {
        await addMovie(selected);
      }
    } catch (error) {
      setAddError(errorMessage(error));
    }
  };

  const prepare = async (movie: Movie) => {
    setPrepareBusyId(movie.id);
    try {
      const quality = qualityFor(movie);
      await api(`/api/movies/${movie.id}/prepare`, { method: "POST", body: { quality } });
      push({ title: "HLS preparation started", message: `${movie.title} is being prepared at ${quality === "auto" ? "automatic quality" : quality}. You can keep working while it runs.`, tone: "accent" });
      moviesQuery.refresh();
    } catch (error) {
      push({ title: "Could not prepare movie", message: errorMessage(error), tone: "danger" });
    } finally {
      setPrepareBusyId(null);
    }
  };

  const authorize = async (movie: Movie) => {
    if (!hallId) return;
    setAuthorizeBusyId(movie.id);
    try {
      const changed = hall?.active_movie_id !== movie.id;
      await api(`/api/halls/${hallId}/active-movie`, { method: "POST", body: { movie_id: movie.id } });
      await refreshHalls();
      moviesQuery.refresh();
      push({
        title: "Streaming movie authorized",
        message: changed && hall?.active_movie_id
          ? `${movie.title} is now the authorized movie for ${hall?.name}. Previous QR links for this hall were revoked and active viewers were disconnected.`
          : `${movie.title} is now the authorized movie for ${hall?.name}. Generate a QR code to invite viewers.`,
        tone: "success",
      });
    } catch (error) {
      push({ title: "Could not authorize movie", message: errorMessage(error), tone: "danger" });
    } finally {
      setAuthorizeBusyId(null);
    }
  };

  const deauthorize = async (movie: Movie) => {
    if (!hallId) return;
    setAuthorizeBusyId(movie.id);
    try {
      await api(`/api/halls/${hallId}/active-movie`, { method: "POST", body: { movie_id: null } });
      await refreshHalls();
      moviesQuery.refresh();
      push({ title: "Movie deauthorized", message: `${movie.title} is no longer streaming in ${hall?.name}. Active viewers were ended and QR links were revoked.`, tone: "warning" });
    } catch (error) {
      push({ title: "Could not deauthorize movie", message: errorMessage(error), tone: "danger" });
    } finally {
      setAuthorizeBusyId(null);
    }
  };

  const removeMovie = async () => {
    if (!removeTarget) return;
    setRemoveBusy(true);
    try {
      await api(`/api/movies/${removeTarget.id}`, { method: "DELETE" });
      push({ title: "Movie removed", message: `${removeTarget.title} was removed from the library. The original file on disk was not touched.`, tone: "success" });
      setRemoveTarget(null);
      moviesQuery.refresh();
      refreshHalls();
    } catch (error) {
      push({ title: "Could not remove movie", message: errorMessage(error), tone: "danger" });
    } finally {
      setRemoveBusy(false);
    }
  };

  return (
    <div className="animate-in space-y-5">
      <PageHeader
        eyebrow={hall ? `${hall.cinema_name ?? "Cinema"} · ${hall.name}` : undefined}
        title="Movie Manager"
        description="Add authorized movie files, inspect them with FFprobe, prepare mobile-friendly HLS streams and choose the movie that plays in the selected hall. Original files are never modified or deleted."
        actions={
          <>
            <Badge tone="neutral" dot>
              {movies.length} title{movies.length === 1 ? "" : "s"} in library
            </Badge>
            <Button variant="primary" icon={Plus} onClick={() => setAddOpen(true)}>
              Add Movie
            </Button>
          </>
        }
      />

      {moviesQuery.error ? <ErrorBanner message={`Could not refresh the library: ${errorMessage(moviesQuery.error)}`} onRetry={moviesQuery.refresh} /> : null}

      {moviesQuery.loading && !moviesQuery.data ? (
        <div className="flex items-center justify-center py-24 text-muted">
          <Spinner className="mr-2.5 h-4 w-4 text-accent" /> Loading movie library…
        </div>
      ) : movies.length === 0 ? (
        <Card>
          <EmptyState
            icon={Film}
            title="Your movie library is empty"
            message="Add a movie file that you are authorized to show and transmit to personal devices on your premises. CinemaCast reads its technical details, creates a thumbnail and prepares an HLS stream for phones."
            action={
              <Button variant="primary" icon={Plus} onClick={() => setAddOpen(true)}>
                Add your first movie
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="space-y-4">
          {movies.map((movie) => {
            const compat = COMPAT_INFO[movie.compatibility] ?? { label: movie.compatibility, tone: "warning" as const, detail: movie.compatibility_notes };
            const activeHere = movie.active_halls.some((item) => item.hall_id === selectedHallId);
            const activeElsewhere = movie.active_halls.filter((item) => item.hall_id !== selectedHallId);
            const running = movie.hls_status === "running" || movie.hls_status === "queued";
            const progress = Math.round((Number(movie.job?.progress ?? movie.hls_progress ?? 0) || 0) * 100);
            const ready = movie.stream_ready;
            return (
              <Card key={movie.id} className="p-4 transition-colors duration-300 hover:border-white/[0.13] sm:p-5">
                <div className="flex flex-col gap-4 xl:flex-row">
                  {/* Thumbnail */}
                  <div className="relative aspect-video w-full shrink-0 overflow-hidden rounded-xl border border-white/[0.07] bg-black xl:w-[236px]">
                    <AuthImage src={movie.thumbnail_url} alt={`${movie.title} thumbnail`} className="h-full w-full" fallback={<Film className="h-8 w-8 opacity-40" />} />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent" />
                    <span className="absolute bottom-2 right-2 rounded-md bg-black/65 px-1.5 py-0.5 font-mono text-[10.5px] text-[#ffffff] backdrop-blur">{durationWords(movie.duration_sec)}</span>
                    {activeHere ? (
                      <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-full border border-success/30 bg-success/[0.08] px-2 py-1 text-[10px] font-semibold text-success backdrop-blur">
                        <Star className="h-3 w-3 fill-current" /> On air
                      </span>
                    ) : null}
                  </div>

                  {/* Body */}
                  <div className="flex min-w-0 flex-1 flex-col gap-3.5">
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="font-display text-[18px] font-semibold leading-tight tracking-[-0.015em] text-ink">{movie.title}</h2>
                          <Badge tone={compat.tone}>{compat.label}</Badge>
                          {movie.active_halls.length > 0 ? (
                            <Badge tone={activeHere ? "success" : "neutral"} dot>
                              {activeHere ? `Active in ${hall?.name}` : `Active in ${active_halls_names(movie)}`}
                            </Badge>
                          ) : null}
                        </div>
                        <p className="mt-1.5 truncate text-xs text-muted" title={movie.path}>
                          {movie.filename} <span className="text-muted/50">·</span> <span className="font-mono text-[11px] text-muted/75">{movie.path}</span>
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        <Select
                          aria-label={`Output quality for ${movie.title}`}
                          value={qualityFor(movie)}
                          onChange={(event) => setQualityByMovie((previous) => ({ ...previous, [movie.id]: event.target.value }))}
                          disabled={running}
                          className="h-9 w-[186px] text-xs"
                        >
                          {QUALITY_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </Select>
                        <Button variant="subtle" size="sm" icon={ready ? RefreshCw : Wand2} loading={prepareBusyId === movie.id} disabled={running} onClick={() => void prepare(movie)} className="h-9 px-3.5">
                          {ready ? "Prepare again" : "Prepare HLS"}
                        </Button>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-ink/80">
                      <span className="inline-flex items-center gap-1.5"><MonitorPlay className="h-3.5 w-3.5 text-accent/75" /> {movie.resolution}</span>
                      <span className="inline-flex items-center gap-1.5"><Clock3 className="h-3.5 w-3.5 text-accent/75" /> {durationWords(movie.duration_sec)}</span>
                      <span className="inline-flex items-center gap-1.5"><HardDrive className="h-3.5 w-3.5 text-accent/75" /> {bytes(movie.size_bytes)}</span>
                      <span className="font-mono text-[11px] text-muted">video {movie.video_codec.toUpperCase()}</span>
                      <span className="font-mono text-[11px] text-muted">audio {movie.audio_codec === "none" ? "none" : movie.audio_codec.toUpperCase()}</span>
                      <span className="font-mono text-[11px] text-muted">{movie.fps ? `${movie.fps} fps` : "fps n/a"}</span>
                      <span className="font-mono text-[11px] text-muted">{movie.container.toUpperCase()}</span>
                    </div>

                    <p className="text-xs leading-relaxed text-muted">{movie.compatibility_notes}</p>

                    {/* HLS pipeline status */}
                    <div
                      className={cn(
                        "rounded-xl border px-4 py-3",
                        running
                          ? "border-accent/20 bg-accent/[0.045]"
                          : ready
                            ? "border-success/20 bg-success/[0.04]"
                            : movie.hls_status === "error"
                              ? "border-danger/25 bg-danger/[0.055]"
                              : "border-white/[0.06] bg-card-2/55",
                      )}
                    >
                      {running ? (
                        <div>
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="inline-flex items-center gap-2 font-medium text-accent">
                              <Spinner className="h-3.5 w-3.5" />
                              {modeLabel(movie.job?.mode)} {movie.job?.quality ? `· target ${movie.job.quality}` : ""}
                            </span>
                            <span className="font-mono text-[11.5px] text-ink/80">{progress}%</span>
                          </div>
                          <ProgressBar value={progress} tone="accent" className="mt-2.5" />
                          <p className="mt-2 text-[11.5px] leading-relaxed text-muted">
                            FFmpeg is writing segments for this movie. Keep CinemaCast open. You can leave this page; preparation continues in the background.
                          </p>
                        </div>
                      ) : ready ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="inline-flex items-center gap-2 font-medium text-success">
                            <CheckCircle2 className="h-4 w-4" /> Stream ready · {movie.hls_quality}
                          </span>
                          <span className="font-mono text-[11px] text-muted">
                            {movie.hls_width}×{movie.hls_height} · {movie.hls_bitrate_kbps} kbps · HLS VOD
                          </span>
                        </div>
                      ) : movie.hls_status === "error" ? (
                        <div>
                          <div className="flex items-center gap-2 text-xs font-medium text-danger">
                            <AlertTriangle className="h-4 w-4" /> HLS preparation failed
                          </div>
                          <p className="mt-1.5 break-words text-[11.5px] leading-relaxed text-danger">{movie.hls_error || "FFmpeg could not prepare this file."}</p>
                          <p className="mt-1 text-[11px] text-muted">Adjust the file or quality, then use “Prepare HLS” to try again.</p>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2 text-xs text-muted">
                          <Info className="h-3.5 w-3.5 shrink-0 text-accent/75" />
                          Stream not prepared yet. Choose an output quality and select “Prepare HLS”.
                        </div>
                      )}
                    </div>

                    {/* Authorization + remove */}
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2">
                        {activeHere ? (
                          <>
                            <Button variant="ghost" size="sm" loading={authorizeBusyId === movie.id} onClick={() => void deauthorize(movie)} className="h-9">
                              Deauthorize in {hall?.name}
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant={ready ? "success" : "secondary"}
                            size="sm"
                            icon={ShieldCheck}
                            loading={authorizeBusyId === movie.id}
                            disabled={!ready || running || !hallId}
                            title={!ready ? "Prepare the HLS stream first" : !hallId ? "Select a hall first" : undefined}
                            onClick={() => void authorize(movie)}
                            className="h-9"
                          >
                            Authorize in {hall?.name ?? "hall"}
                          </Button>
                        )}
                        {activeElsewhere.length > 0 ? <span className="text-[11.5px] text-muted">Also active in {active_halls_names(movie, selectedHallId)}</span> : null}
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={Trash2}
                        disabled={running}
                        onClick={() => setRemoveTarget(movie)}
                        className="h-9 text-muted hover:bg-danger/[0.08] hover:text-danger"
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      <InlineNote tone="accent" icon={Info}>
        Files stay where they are. CinemaCast reads them with FFprobe, extracts a thumbnail and writes HLS output to its own storage directory. Removing a movie only removes it from the CinemaCast library and deletes generated HLS files.
      </InlineNote>

      {/* Add movie modal */}
      <Modal
        open={addOpen}
        onClose={() => (!adding ? setAddOpen(false) : undefined)}
        title="Add a movie"
        description="Choose an authorized movie file from this computer. CinemaCast inspects it with FFprobe before adding it."
        icon={Plus}
        size="lg"
        footer={
          <Button variant="ghost" onClick={() => setAddOpen(false)} disabled={adding}>
            Close
          </Button>
        }
      >
        <div className="space-y-4">
          {addError ? <ErrorBanner message={addError} /> : null}
          <div className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.07] bg-white/[0.02] p-1">
            <button type="button" onClick={() => setAddTab("browse")} className={cn("flex h-9 items-center justify-center gap-2 rounded-lg text-xs font-medium transition-colors", addTab === "browse" ? "bg-accent/[0.13] text-accent shadow-[inset_0_0_0_1px_rgba(148,163,184,0.18)]" : "text-muted hover:text-ink")}>
              <FolderOpen className="h-3.5 w-3.5" /> Browse folders
            </button>
            <button type="button" onClick={() => setAddTab("path")} className={cn("flex h-9 items-center justify-center gap-2 rounded-lg text-xs font-medium transition-colors", addTab === "path" ? "bg-accent/[0.13] text-accent shadow-[inset_0_0_0_1px_rgba(148,163,184,0.18)]" : "text-muted hover:text-ink")}>
              <FileVideo className="h-3.5 w-3.5" /> Enter file path
            </button>
          </div>

          {addTab === "browse" ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="secondary" size="sm" icon={HardDrive} onClick={() => void chooseFromComputer()} disabled={adding}>
                  Choose file…
                </Button>
                <Button variant="ghost" size="sm" icon={ChevronUp} disabled={!browse.data?.parent} onClick={() => browse.data?.parent && setBrowsePath(browse.data.parent)}>
                  Up
                </Button>
                {browse.data?.roots.map((root) => (
                  <button key={root.path} type="button" onClick={() => setBrowsePath(root.path)} className="rounded-lg border border-white/[0.07] bg-white/[0.03] px-2.5 py-1.5 font-mono text-[11px] text-ink/80 transition-colors hover:border-accent/30 hover:text-accent">
                    {root.name}
                  </button>
                ))}
              </div>
              <div className="truncate rounded-lg border border-white/[0.06] bg-card-2 px-3 py-2 font-mono text-[11px] text-muted" title={browse.data?.current ?? browsePath}>
                {browse.data?.current ?? browsePath ?? "Home folder"}
              </div>
              {browse.loading && !browse.data ? (
                <div className="flex items-center justify-center py-10 text-xs text-muted">
                  <Spinner className="mr-2 h-4 w-4 text-accent" /> Reading folder…
                </div>
              ) : browse.error ? (
                <ErrorBanner message={errorMessage(browse.error)} onRetry={browse.refresh} />
              ) : (
                <div className="max-h-[44vh] space-y-4 overflow-y-auto rounded-xl border border-white/[0.06] bg-card-2/70 p-3">
                  <div>
                    <p className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted/70">Folders</p>
                    {browse.data && browse.data.directories.length > 0 ? (
                      <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                        {browse.data.directories.map((directory) => (
                          <button key={directory.path} type="button" onClick={() => setBrowsePath(directory.path)} className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs text-ink/80 transition-colors hover:bg-white/[0.045] hover:text-ink">
                            <Folder className="h-4 w-4 shrink-0 text-accent/70" />
                            <span className="truncate">{directory.name}</span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <p className="px-2 py-1.5 text-xs text-muted/70">No subfolders here.</p>
                    )}
                  </div>
                  <div>
                    <p className="mb-2 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted/70">Video files</p>
                    {browse.data && browse.data.videos.length > 0 ? (
                      <div className="space-y-1">
                        {browse.data.videos.map((video) => (
                          <div key={video.path} className="flex items-center justify-between gap-3 rounded-lg px-2.5 py-2 transition-colors hover:bg-white/[0.035]">
                            <div className="flex min-w-0 items-center gap-2.5">
                              <FileVideo className="h-4 w-4 shrink-0 text-accent-2" />
                              <div className="min-w-0">
                                <div className="truncate text-xs text-ink/80" title={video.name}>{video.name}</div>
                                <div className="text-[10.5px] text-muted/70">{bytes(video.size_bytes)}</div>
                              </div>
                            </div>
                            <Button variant="subtle" size="sm" icon={Plus} loading={adding} onClick={() => void addMovie(video.path)}>
                              Add
                            </Button>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="px-2 py-1.5 text-xs text-muted/70">No supported video files in this folder. Supported: MP4, MKV, MOV, AVI, WebM, M4V, TS, MPG, MPEG.</p>
                    )}
                  </div>
                  {browse.data?.truncated ? <p className="text-[11px] text-warning">This folder has many items. Only the first 500 folders and 500 videos are shown. Enter the full path instead.</p> : null}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <label className="block text-xs font-medium text-ink/80" htmlFor="movie-path-input">
                Full path to the movie file
              </label>
              <Input id="movie-path-input" value={pathInput} onChange={(event) => setPathInput(event.target.value)} placeholder="D:\Movies\Authorized Film.mp4" onKeyDown={(event) => { if (event.key === "Enter") void addMovie(pathInput); }} />
              <div className="flex flex-wrap items-center gap-2.5">
                <Button variant="primary" icon={Plus} loading={adding} onClick={() => void addMovie(pathInput)}>
                  Add movie
                </Button>
                <Button variant="secondary" icon={FolderOpen} onClick={() => void chooseFromComputer()} disabled={adding}>
                  Choose file…
                </Button>
              </div>
              <p className="text-[11.5px] leading-relaxed text-muted">
                Supported containers: MP4, MKV, MOV, AVI, WebM, M4V, TS, MPG and MPEG. Unsupported, encrypted or DRM-protected files are rejected. CinemaCast never bypasses DRM.
              </p>
            </div>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        open={removeTarget !== null}
        onClose={() => (!removeBusy ? setRemoveTarget(null) : undefined)}
        onConfirm={() => void removeMovie()}
        title="Remove movie from library?"
        message={
          <>
            <span className="font-medium text-ink">{removeTarget?.title}</span> will be removed from CinemaCast. Generated HLS files and its thumbnail are deleted. The original file at{" "}
            <span className="break-all font-mono text-[11.5px] text-ink/80">{removeTarget?.path}</span> is not changed.
            {removeTarget?.active_halls.length ? " This movie is currently authorized in a hall. Removing it clears that selection, revokes its QR access and ends any active viewers." : ""}
          </>
        }
        confirmLabel="Remove movie"
        tone="danger"
        icon={Trash2}
        loading={removeBusy}
      />
    </div>
  );
}

function active_halls_names(movie: Movie, excludeHallId?: number | null): string {
  const names = movie.active_halls.filter((item) => item.hall_id !== excludeHallId).map((item) => item.hall_name);
  return names.join(", ");
}
