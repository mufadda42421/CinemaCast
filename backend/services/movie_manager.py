"""Movie library, FFprobe inspection and the FFmpeg HLS preparation pipeline."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from backend.core.config import (
    find_ffmpeg_tool,
    get_active_port,
    get_temp_dir,
    get_thumbnails_dir,
    now_iso,
)
from backend.core.database import get_db, transaction
from backend.services.logs import log_event
from backend.services.settings import get_hls_dir, get_setting

SUPPORTED_EXTENSIONS = {".mp4", ".mkv", ".mov", ".avi", ".webm", ".m4v", ".ts", ".mpg", ".mpeg"}
QUALITY_HEIGHTS = {"360p": 360, "480p": 480, "720p": 720, "1080p": 1080}
QUALITY_CHOICES = ["auto", "360p", "480p", "720p", "1080p"]
TRANSCODE_MAXRATE_KBPS = {"360p": 1000, "480p": 2000, "720p": 3500, "1080p": 6000}
HLS_FILENAME_RE = re.compile(r"^(master\.m3u8|stream\.m3u8|seg_\d{5}\.ts)$")
HLS_KEY_RE = re.compile(r"^movie_\d+$")

_JOBS_LOCK = threading.RLock()
_JOBS: dict[int, dict[str, Any]] = {}
_PROCS_LOCK = threading.RLock()
_PROCS: dict[int, subprocess.Popen[Any]] = {}
_SHUTTING_DOWN = threading.Event()


class MovieError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def reset_runtime_state() -> None:
    """Used by tests to clear in-memory job and process state."""
    _SHUTTING_DOWN.clear()
    with _JOBS_LOCK:
        _JOBS.clear()
    with _PROCS_LOCK:
        _PROCS.clear()


def _run_ffprobe(args: list[str], timeout: float = 30.0) -> str:
    try:
        exe = find_ffmpeg_tool("ffprobe")
    except FileNotFoundError as exc:
        raise MovieError("ffprobe_missing", str(exc), 500) from exc
    kwargs: dict[str, Any] = {"capture_output": True, "text": True, "errors": "replace", "timeout": timeout}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        result = subprocess.run([exe, *args], **kwargs)
    except subprocess.TimeoutExpired as exc:
        raise MovieError("probe_timeout", "FFprobe timed out while reading this file.", 422) from exc
    except OSError as exc:
        raise MovieError("ffprobe_error", f"Could not start FFprobe: {exc}", 500) from exc
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip().splitlines()
        raise MovieError("invalid_media", "FFprobe could not read this file: " + (detail[-1] if detail else "unknown error"), 422)
    return result.stdout or ""


def _parse_rate(value: str | None) -> float:
    if not value:
        return 0.0
    try:
        if "/" in value:
            num, den = value.split("/", 1)
            denominator = float(den)
            return round(float(num) / denominator, 2) if denominator else 0.0
        return round(float(value), 2)
    except (ValueError, ZeroDivisionError):
        return 0.0


def _to_float(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _to_int(value: Any) -> int:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return 0


def probe_media(path: str | Path) -> dict[str, Any]:
    """Inspect a media file with FFprobe and classify its HLS compatibility."""
    file_path = Path(path).expanduser()
    if not file_path.exists() or not file_path.is_file():
        raise MovieError("file_not_found", "The selected file does not exist.", 404)
    if file_path.suffix.lower() not in SUPPORTED_EXTENSIONS:
        raise MovieError(
            "unsupported_format",
            f"Unsupported file type '{file_path.suffix or 'none'}'. Supported: MP4, MKV, MOV, AVI, WebM, M4V, TS, MPG, MPEG.",
            422,
        )
    if file_path.stat().st_size <= 0:
        raise MovieError("empty_file", "The selected file is empty.", 422)
    raw = _run_ffprobe(["-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(file_path)])
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise MovieError("invalid_media", "FFprobe returned unreadable media information.", 422) from exc
    streams = data.get("streams") or []
    fmt = data.get("format") or {}
    video = next((s for s in streams if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic")), None)
    if not video:
        raise MovieError("no_video", "This file has no playable video track.", 422)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    width = _to_int(video.get("width"))
    height = _to_int(video.get("height"))
    if width <= 0 or height <= 0:
        raise MovieError("no_video", "This file has no usable video dimensions.", 422)
    video_codec = str(video.get("codec_name") or "unknown").lower()
    audio_codec = str(audio.get("codec_name") or "none").lower() if audio else "none"
    channels = _to_int(audio.get("channels")) if audio else 0
    duration = _to_float(fmt.get("duration")) or _to_float(video.get("duration")) or _to_float(audio.get("duration") if audio else 0)
    fps = _parse_rate(video.get("avg_frame_rate")) or _parse_rate(video.get("r_frame_rate"))
    bitrate = _to_int(fmt.get("bit_rate"))
    container = str(fmt.get("format_name") or "").split(",")[0]

    if video_codec == "h264":
        if audio_codec in ("aac", "none") and (audio is None or channels <= 2):
            compatibility = "remux"
            notes = "H.264 with stereo AAC or no audio. CinemaCast can package this file to HLS without re-encoding."
        elif audio_codec == "aac":
            compatibility = "remux_video"
            notes = "H.264 video with multichannel AAC. Video is copied and audio is converted to stereo AAC."
        else:
            compatibility = "remux_video"
            notes = f"H.264 video with {audio_codec.upper()} audio. Video is copied and audio is converted to stereo AAC."
    else:
        compatibility = "transcode"
        notes = f"{video_codec.upper()} video is converted to H.264 with stereo AAC for mobile browser support."

    return {
        "width": width,
        "height": height,
        "resolution": f"{width}x{height}",
        "video_codec": video_codec,
        "audio_codec": audio_codec,
        "channels": channels,
        "duration_sec": round(max(0.0, duration), 3),
        "fps": fps,
        "bitrate_kbps": int(round(bitrate / 1000)) if bitrate else 0,
        "container": container,
        "compatibility": compatibility,
        "compatibility_notes": notes,
        "has_audio": audio is not None,
    }


def _title_from_filename(filename: str) -> str:
    stem = Path(filename).stem
    text = re.sub(r"[._]+", " ", stem)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:160] or filename


def _make_thumbnail(movie_id: int, source: Path, duration: float) -> str | None:
    """Extract one real frame with FFmpeg. Returns a key or None."""
    key = f"thumb_{movie_id}.jpg"
    target = get_thumbnails_dir() / key
    try:
        ffmpeg = find_ffmpeg_tool("ffmpeg")
    except FileNotFoundError:
        return None
    seek = min(max(duration * 0.1, 2.0), 30.0) if duration > 4 else 0.0
    command = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error"]
    if seek > 0:
        command += ["-ss", f"{seek:.2f}"]
    command += ["-i", str(source), "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4", str(target)]
    kwargs: dict[str, Any] = {"capture_output": True, "text": True, "errors": "replace", "timeout": 45}
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        result = subprocess.run(command, **kwargs)
        if result.returncode != 0 or not target.exists() or target.stat().st_size == 0:
            if seek > 0:
                command = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", str(source), "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4", str(target)]
                result = subprocess.run(command, **kwargs)
        if result.returncode == 0 and target.exists() and target.stat().st_size > 0:
            return key
    except (OSError, subprocess.SubprocessError):
        return None
    return None


def add_movie(path: str | Path) -> dict[str, Any]:
    source = Path(str(path)).expanduser()
    try:
        resolved = source.resolve(strict=True)
    except OSError as exc:
        raise MovieError("file_not_found", "The selected file does not exist.", 404) from exc
    if not resolved.is_file():
        raise MovieError("file_not_found", "The selected path is not a file.", 422)
    stat = resolved.stat()
    info = probe_media(resolved)
    timestamp = now_iso()
    with transaction() as conn:
        existing = conn.execute("SELECT id FROM movies WHERE path = ?", (str(resolved),)).fetchone()
        if existing:
            raise MovieError("duplicate_movie", "This movie is already in the library.", 409)
        cursor = conn.execute(
            """
            INSERT INTO movies(
                title, filename, path, size_bytes, duration_sec, width, height, resolution,
                video_codec, audio_codec, fps, channels, container, compatibility, compatibility_notes,
                source_mtime_ns, added_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                _title_from_filename(resolved.name),
                resolved.name,
                str(resolved),
                stat.st_size,
                info["duration_sec"],
                info["width"],
                info["height"],
                info["resolution"],
                info["video_codec"],
                info["audio_codec"],
                info["fps"],
                info["channels"],
                info["container"],
                info["compatibility"],
                info["compatibility_notes"],
                stat.st_mtime_ns,
                timestamp,
            ),
        )
        movie_id = int(cursor.lastrowid)
    thumb = _make_thumbnail(movie_id, resolved, info["duration_sec"])
    if thumb:
        with transaction() as conn:
            conn.execute("UPDATE movies SET thumbnail_key = ? WHERE id = ?", (thumb, movie_id))
    log_event(
        "INFO",
        "movies",
        "Movie added to library",
        {"movie_id": movie_id, "filename": resolved.name, "size_bytes": stat.st_size, "compatibility": info["compatibility"]},
    )
    movie = get_movie(movie_id)
    assert movie is not None
    return movie


def get_movie(movie_id: int) -> dict[str, Any] | None:
    with get_db() as conn:
        row = conn.execute("SELECT * FROM movies WHERE id = ?", (movie_id,)).fetchone()
    return dict(row) if row else None


def list_movies() -> list[dict[str, Any]]:
    with get_db() as conn:
        rows = conn.execute("SELECT * FROM movies ORDER BY added_at DESC, id DESC").fetchall()
        active_rows = conn.execute(
            "SELECT h.active_movie_id AS movie_id, h.id AS hall_id, h.name AS hall_name FROM halls h WHERE h.active_movie_id IS NOT NULL"
        ).fetchall()
    halls_by_movie: dict[int, list[dict[str, Any]]] = {}
    for row in active_rows:
        halls_by_movie.setdefault(int(row["movie_id"]), []).append({"hall_id": row["hall_id"], "hall_name": row["hall_name"]})
    result: list[dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        item["active_halls"] = halls_by_movie.get(int(item["id"]), [])
        result.append(item)
    return result


def _get_job(movie_id: int) -> dict[str, Any] | None:
    with _JOBS_LOCK:
        job = _JOBS.get(movie_id)
        return dict(job) if job else None


def get_job_status(movie_id: int) -> dict[str, Any] | None:
    return _get_job(movie_id)


def has_active_jobs() -> bool:
    with _JOBS_LOCK:
        return any(not job.get("finished") for job in _JOBS.values())


def _set_job_progress(movie_id: int, progress: float, message: str = "") -> None:
    with _JOBS_LOCK:
        if movie_id in _JOBS:
            _JOBS[movie_id]["progress"] = round(max(0.0, min(1.0, progress)), 4)
            if message:
                _JOBS[movie_id]["message"] = message


def _mark_stale_jobs() -> None:
    with transaction() as conn:
        conn.execute(
            "UPDATE movies SET hls_status = 'error', hls_error = ?, hls_progress = 0 WHERE hls_status IN ('queued', 'running')",
            ("HLS preparation was interrupted. Select the movie again to retry.",),
        )
    root = get_hls_dir()
    for item in root.glob(".tmp_movie_*"):
        shutil.rmtree(item, ignore_errors=True)


def _target_for_quality(source_height: int, quality: str, max_quality: str) -> tuple[int, int, str]:
    max_h = QUALITY_HEIGHTS.get(max_quality, 1080)
    if quality == "auto":
        requested = min(source_height, max_h)
    else:
        requested = min(source_height, QUALITY_HEIGHTS[quality], max_h)
    target = max(144, int(requested) - int(requested) % 2)
    label = f"{target}p"
    return target, max_h, label


def _mode_for_movie(movie: dict[str, Any], target_h: int) -> str:
    if movie["video_codec"] != "h264" or target_h != int(movie["height"]):
        return "transcode"
    audio = movie["audio_codec"]
    channels = int(movie["channels"] or 0)
    if audio == "none" or (audio == "aac" and channels <= 2):
        # AVI/WebM containers can carry H.264 in unusual ways. Full transcode is safer for WebM.
        if movie["container"] in ("webm", "matroska") and Path(movie["filename"]).suffix.lower() == ".webm":
            return "transcode"
        return "remux"
    return "remux_video"


def _build_ffmpeg_command(mode: str, source: str, output_dir: Path, target_h: int, maxrate_kbps: int, segment: int) -> list[str]:
    ffmpeg = find_ffmpeg_tool("ffmpeg")
    command = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", source, "-map", "0:v:0", "-map", "0:a:0?"]
    if mode == "transcode":
        command += [
            "-vf", f"scale=-2:{target_h}",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
            "-maxrate", f"{maxrate_kbps}k", "-bufsize", f"{maxrate_kbps * 2}k",
            "-profile:v", "high", "-level", "4.2", "-pix_fmt", "yuv420p",
            "-force_key_frames", f"expr:gte(t,n_forced*{segment})", "-sc_threshold", "0",
            "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "48000",
        ]
    elif mode == "remux_video":
        command += ["-c:v", "copy", "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "48000"]
    else:  # remux
        command += ["-c:v", "copy", "-c:a", "copy"]
    command += [
        "-sn", "-dn",
        "-progress", "pipe:1", "-nostats",
        "-f", "hls", "-hls_time", str(segment), "-hls_playlist_type", "vod",
        "-hls_flags", "independent_segments",
        "-hls_segment_filename", str(output_dir / "seg_%05d.ts"),
        str(output_dir / "stream.m3u8"),
    ]
    return command


def _probe_hls_dimensions(first_segment: Path, fallback_w: int, fallback_h: int) -> tuple[int, int]:
    try:
        raw = _run_ffprobe(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", str(first_segment)], 15)
        data = json.loads(raw)
        stream = (data.get("streams") or [{}])[0]
        width, height = _to_int(stream.get("width")), _to_int(stream.get("height"))
        if width > 0 and height > 0:
            return width, height
    except (MovieError, json.JSONDecodeError, IndexError):
        pass
    return fallback_w, fallback_h


def _write_master_playlist(output_dir: Path, width: int, height: int, bitrate_kbps: int, label: str) -> None:
    bandwidth = max(300, int(bitrate_kbps)) * 1000
    content = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:3\n"
        f'#EXT-X-STREAM-INF:BANDWIDTH={bandwidth},AVERAGE-BANDWIDTH={bandwidth},RESOLUTION={width}x{height},NAME="{label}"\n'
        "stream.m3u8\n"
    )
    (output_dir / "master.m3u8").write_text(content, encoding="utf-8")


def _fail_job(movie_id: int, message: str) -> None:
    with transaction() as conn:
        conn.execute(
            "UPDATE movies SET hls_status = 'error', hls_error = ?, hls_progress = 0, hls_updated_at = ? WHERE id = ?",
            (message[:600], now_iso(), movie_id),
        )
    with _JOBS_LOCK:
        if movie_id in _JOBS:
            _JOBS[movie_id].update({"status": "error", "error": message, "message": message, "finished": True})
    log_event("ERROR", "transcode", "HLS preparation failed", {"movie_id": movie_id, "error": message[:400]})


def _run_ffmpeg_attempt(movie_id: int, mode: str, source: str, tmp_dir: Path, duration: float, target_h: int, segment: int, progress_floor: float = 0.0) -> tuple[int, str]:
    maxrate = TRANSCODE_MAXRATE_KBPS.get(f"{target_h}p")
    if maxrate is None:
        maxrate = max(700, int(target_h * 6.0))
    command = _build_ffmpeg_command(mode, source, tmp_dir, target_h, maxrate, segment)
    kwargs: dict[str, Any] = {
        "stdout": subprocess.PIPE,
        "stderr": subprocess.STDOUT,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "bufsize": 1,
    }
    if os.name == "nt":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.Popen(command, **kwargs)
    with _PROCS_LOCK:
        _PROCS[id(proc)] = proc
    tail: list[str] = []
    last_update = 0.0
    last_progress = progress_floor
    try:
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            match = re.match(r"out_time_us=(\d+)", line) or re.match(r"out_time_ms=(\d+)", line)
            if match and duration > 0:
                seconds = int(match.group(1)) / 1_000_000.0
                fraction = max(0.0, min(0.995, seconds / duration))
                if mode != "remux" or fraction >= last_progress:
                    progress = progress_floor + (1.0 - progress_floor) * fraction if progress_floor else fraction
                    last_progress = max(last_progress, progress)
                now = time.monotonic()
                if now - last_update > 0.6:
                    _set_job_progress(movie_id, last_progress, "Packaging HLS stream" if mode == "remux" else "Transcoding for mobile playback")
                    try:
                        with transaction() as conn:
                            conn.execute("UPDATE movies SET hls_progress = ?, hls_status = 'running' WHERE id = ?", (round(last_progress, 4), movie_id))
                    except Exception:
                        pass
                    last_update = now
            elif "=" not in line:
                tail.append(line[:300])
                tail = tail[-12:]
        returncode = proc.wait()
        return returncode, "\n".join(tail[-6:]) if tail else ""
    except Exception as exc:
        try:
            proc.kill()
        except OSError:
            pass
        return -1, str(exc)
    finally:
        with _PROCS_LOCK:
            _PROCS.pop(id(proc), None)


def _finalize_success(movie_id: int, mode: str, tmp_dir: Path, final_dir: Path, duration: float, label: str) -> None:
    segments = sorted(tmp_dir.glob("seg_*.ts"))
    if not segments or not (tmp_dir / "stream.m3u8").exists():
        raise RuntimeError("FFmpeg finished without producing an HLS playlist and segments.")
    total_size = sum(p.stat().st_size for p in tmp_dir.iterdir() if p.is_file())
    bitrate_kbps = max(300, int(round((total_size * 8 / max(duration, 0.1)) / 1000))) if duration > 0 else 1500
    with get_db() as conn:
        row = conn.execute("SELECT width, height, hls_key FROM movies WHERE id = ?", (movie_id,)).fetchone()
    source_width, source_height = (int(row["width"]), int(row["height"])) if row else (1280, 720)
    width, height = _probe_hls_dimensions(segments[0], source_width, source_height)
    _write_master_playlist(tmp_dir, width, height, bitrate_kbps, label)
    if final_dir.exists():
        shutil.rmtree(final_dir)
    os.replace(tmp_dir, final_dir)
    hls_key = f"movie_{movie_id}"
    with transaction() as conn:
        conn.execute(
            """
            UPDATE movies SET hls_status = 'ready', hls_quality = ?, hls_width = ?, hls_height = ?,
                hls_bitrate_kbps = ?, hls_key = ?, hls_error = NULL, hls_progress = 1, hls_updated_at = ?
            WHERE id = ?
            """,
            (label, width, height, bitrate_kbps, hls_key, now_iso(), movie_id),
        )
    with _JOBS_LOCK:
        if movie_id in _JOBS:
            _JOBS[movie_id].update({"status": "ready", "progress": 1.0, "message": "HLS stream is ready", "finished": True, "error": None, "mode": mode})
    log_event(
        "INFO",
        "transcode",
        "HLS preparation completed",
        {"movie_id": movie_id, "mode": mode, "quality": label, "resolution": f"{width}x{height}", "bitrate_kbps": bitrate_kbps},
    )


def _job_worker(movie_id: int, source: str, quality: str, mode: str, tmp_dir: Path, final_dir: Path, duration: float, target_h: int, label: str, segment: int) -> None:
    try:
        if _SHUTTING_DOWN.is_set():
            raise RuntimeError("HLS preparation was cancelled because the server is shutting down.")
        try:
            returncode, error_tail = _run_ffmpeg_attempt(movie_id, mode, source, tmp_dir, duration, target_h, segment)
            used_mode = mode
            if returncode != 0 and mode != "transcode" and not _SHUTTING_DOWN.is_set():
                log_event("WARNING", "transcode", "Direct HLS packaging failed; retrying with full transcode", {"movie_id": movie_id, "mode": mode, "error": error_tail[:300]})
                for child in tmp_dir.glob("*"):
                    try:
                        if child.is_dir():
                            shutil.rmtree(child, ignore_errors=True)
                        else:
                            child.unlink()
                    except OSError:
                        pass
                _set_job_progress(movie_id, 0.02, "Retrying with full transcode")
                used_mode = "transcode"
                returncode, error_tail = _run_ffmpeg_attempt(movie_id, "transcode", source, tmp_dir, duration, target_h, segment)
            if _SHUTTING_DOWN.is_set():
                raise RuntimeError("HLS preparation was cancelled because the server is shutting down.")
            if returncode != 0:
                raise RuntimeError(error_tail or f"FFmpeg exited with code {returncode}.")
            _set_job_progress(movie_id, 0.99, "Finalizing HLS playlist")
            _finalize_success(movie_id, used_mode, tmp_dir, final_dir, duration, label)
        except Exception as exc:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            _fail_job(movie_id, str(exc) or "Unknown FFmpeg error.")
    finally:
        with _JOBS_LOCK:
            _JOBS.pop(movie_id, None)


def prepare_movie(movie_id: int, quality: str | None = None) -> dict[str, Any]:
    """Start a background HLS preparation job. Returns immediately."""
    if quality is None:
        quality = str(get_setting("streaming_default_quality") or "auto")
    if quality not in QUALITY_CHOICES:
        raise MovieError("invalid_quality", "Quality must be auto, 360p, 480p, 720p or 1080p.", 422)
    movie = get_movie(movie_id)
    if not movie:
        raise MovieError("movie_not_found", "Movie not found.", 404)
    with _JOBS_LOCK:
        existing = _JOBS.get(movie_id)
        if existing and not existing.get("finished"):
            raise MovieError("transcode_in_progress", "This movie is already being prepared.", 409)
    source = Path(movie["path"])
    if not source.exists() or not source.is_file():
        _fail_job(movie_id, "Source file is missing. Reconnect the drive or add the movie again.")
        raise MovieError("source_missing", "The source file is missing.", 409)
    stat = source.stat()
    if int(stat.st_size) != int(movie["size_bytes"]) or int(stat.st_mtime_ns) != int(movie["source_mtime_ns"]):
        info = probe_media(source)
        with transaction() as conn:
            conn.execute(
                """
                UPDATE movies SET size_bytes = ?, duration_sec = ?, width = ?, height = ?, resolution = ?,
                    video_codec = ?, audio_codec = ?, fps = ?, channels = ?, container = ?, compatibility = ?,
                    compatibility_notes = ?, source_mtime_ns = ? WHERE id = ?
                """,
                (stat.st_size, info["duration_sec"], info["width"], info["height"], info["resolution"], info["video_codec"], info["audio_codec"], info["fps"], info["channels"], info["container"], info["compatibility"], info["compatibility_notes"], stat.st_mtime_ns, movie_id),
            )
        movie = get_movie(movie_id)
        assert movie is not None

    target_h, _, label = _target_for_quality(int(movie["height"]), quality, str(get_setting("streaming_max_quality") or "1080p"))
    mode = _mode_for_movie(movie, target_h)
    segment = int(get_setting("streaming_hls_segment_seconds") or 6)
    hls_root = get_hls_dir()
    final_dir = hls_root / f"movie_{movie_id}"
    tmp_dir = hls_root / f".tmp_movie_{movie_id}_{uuid.uuid4().hex[:8]}"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    # Invalidate any healthy stream now: the quality may change and the playlist must match the library record.
    with transaction() as conn:
        conn.execute(
            "UPDATE movies SET hls_status = 'running', hls_progress = 0, hls_error = NULL, hls_quality = NULL, hls_updated_at = ? WHERE id = ?",
            (now_iso(), movie_id),
        )
    with _JOBS_LOCK:
        _JOBS[movie_id] = {
            "movie_id": movie_id,
            "status": "running",
            "mode": mode,
            "quality": label,
            "progress": 0.0,
            "message": "Starting HLS preparation",
            "error": None,
            "finished": False,
            "started_at": now_iso(),
        }
    log_event("INFO", "transcode", "HLS preparation started", {"movie_id": movie_id, "quality": label, "mode": mode, "requested_quality": quality})
    thread = threading.Thread(
        target=_job_worker,
        args=(movie_id, str(source), quality, mode, tmp_dir, final_dir, float(movie["duration_sec"] or 0), target_h, label, segment),
        name=f"cinemacast-transcode-{movie_id}",
        daemon=True,
    )
    thread.start()
    return {"movie_id": movie_id, "status": "running", "quality": label, "mode": mode, "job": get_job_status(movie_id)}


def remove_movie(movie_id: int) -> dict[str, Any]:
    movie = get_movie(movie_id)
    if not movie:
        raise MovieError("movie_not_found", "Movie not found.", 404)
    with _JOBS_LOCK:
        job = _JOBS.get(movie_id)
        if job and not job.get("finished"):
            raise MovieError("transcode_in_progress", "Wait for HLS preparation to finish before removing this movie.", 409)
    with get_db() as conn:
        live = conn.execute(
            "SELECT COUNT(*) AS c FROM streaming_sessions WHERE movie_id = ? AND status IN ('active', 'paused')", (movie_id,)
        ).fetchone()["c"]
    if live:
        raise MovieError("movie_in_use", "This movie has active viewers. Terminate the sessions before removing it.", 409)
    thumb = movie.get("thumbnail_key")
    hls_dir = get_hls_dir() / f"movie_{movie_id}"
    with transaction() as conn:
        conn.execute("DELETE FROM movies WHERE id = ?", (movie_id,))
    if thumb:
        try:
            (get_thumbnails_dir() / thumb).unlink(missing_ok=True)
        except OSError:
            pass
    shutil.rmtree(hls_dir, ignore_errors=True)
    log_event("INFO", "movies", "Movie removed from library", {"movie_id": movie_id, "filename": movie["filename"]})
    return {"removed": True, "movie_id": movie_id}


def thumbnail_path(movie: dict[str, Any]) -> Path | None:
    key = movie.get("thumbnail_key")
    if not key:
        return None
    path = (get_thumbnails_dir() / Path(key).name).resolve()
    if path.parent != get_thumbnails_dir().resolve() or not path.exists():
        return None
    return path


def hls_file_path(movie: dict[str, Any], filename: str) -> Path:
    """Resolve an HLS asset strictly inside the movie's generated HLS directory."""
    if not HLS_FILENAME_RE.match(filename or ""):
        raise MovieError("invalid_asset", "Invalid stream asset.", 404)
    key = movie.get("hls_key") or ""
    if not HLS_KEY_RE.match(key):
        raise MovieError("stream_unavailable", "The stream is not prepared.", 409)
    root = (get_hls_dir() / key).resolve()
    target = (root / filename).resolve()
    try:
        target.relative_to(root)
    except ValueError as exc:
        raise MovieError("invalid_asset", "Invalid stream asset.", 404) from exc
    if not target.is_file():
        raise MovieError("stream_unavailable", "The stream asset is missing.", 404)
    return target


def hls_ready(movie: dict[str, Any] | None) -> bool:
    if not movie or movie.get("hls_status") != "ready":
        return False
    try:
        return hls_file_path(movie, "master.m3u8").is_file()
    except MovieError:
        return False


def terminate_all_ffmpeg() -> None:
    """Stop every FFmpeg child process started by this backend."""
    _SHUTTING_DOWN.set()
    with _PROCS_LOCK:
        procs = list(_PROCS.values())
    for proc in procs:
        try:
            proc.terminate()
        except OSError:
            pass
    deadline = time.monotonic() + 4.0
    for proc in procs:
        remaining = max(0.1, deadline - time.monotonic())
        try:
            proc.wait(timeout=remaining)
        except Exception:
            try:
                proc.kill()
            except OSError:
                pass


def startup_recovery() -> None:
    """Clean interrupted transcode work after a crash or forced exit."""
    _SHUTTING_DOWN.clear()
    _mark_stale_jobs()
