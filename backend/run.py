"""CinemaCast backend launcher.

Run in development with:  python backend/run.py
In production this is the entry point bundled by PyInstaller.
"""
from __future__ import annotations

import json
import multiprocessing
import os
import socket
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path and not getattr(sys, "frozen", False):
    sys.path.insert(0, str(ROOT))


def _write_startup_error(code: str, message: str, extra: dict | None = None) -> None:
    try:
        from backend.core.config import get_data_dir

        data = {"code": code, "message": message, "time": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(timespec="seconds")}
        if extra:
            data.update(extra)
        (get_data_dir() / "startup_error.json").write_text(json.dumps(data), encoding="utf-8")
    except Exception:
        pass


def _port_available(host: str, port: int) -> bool:
    check_host = "0.0.0.0" if host in ("", "0.0.0.0") else host
    family = socket.AF_INET6 if ":" in check_host else socket.AF_INET
    sock = socket.socket(family, socket.SOCK_STREAM)
    try:
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind((check_host, port))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def main() -> None:
    multiprocessing.freeze_support()
    from backend.core import config
    from backend.core.config import get_bind_host, get_data_dir, get_runtime_port

    try:
        (get_data_dir() / "startup_error.json").unlink(missing_ok=True)
    except OSError:
        pass
    port = get_runtime_port()
    host = get_bind_host()
    if not _port_available(host, port):
        message = f"Port {port} is already in use. Change the server port in Settings or close the program using it."
        _write_startup_error("port_in_use", message, {"port": port, "host": host})
        print(f"CINEMACAST_PORT_CONFLICT: {message}", file=sys.stderr, flush=True)
        sys.exit(2)
    if not _port_available(host, port):
        sys.exit(3)

    config.set_active_port(port)
    import uvicorn

    from backend.main import app

    uvicorn_config = uvicorn.Config(
        app,
        host=host,
        port=port,
        log_level=os.environ.get("CINEMACAST_LOG_LEVEL", "info"),
        access_log=False,  # paths contain temporary access/session tokens; never log them
        timeout_graceful_shutdown=8,
        use_colors=False,
    )
    server = uvicorn.Server(uvicorn_config)
    app.state.uvicorn_server = server
    try:
        server.run()
    except SystemExit as exc:
        if not getattr(server, "started", False):
            _write_startup_error("backend_start_failed", "The CinemaCast backend could not start. Check whether another program uses the port.", {"port": port})
            raise exc
    except Exception as exc:
        _write_startup_error("backend_start_failed", f"The CinemaCast backend could not start: {exc}", {"port": port})
        print(f"CINEMACAST_BACKEND_ERROR: {exc}", file=sys.stderr, flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
