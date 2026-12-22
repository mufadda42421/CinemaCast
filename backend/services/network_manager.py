"""Network discovery, measurements, hall estimates and Smart Cinema Calibration."""
from __future__ import annotations

import http.client
import json
import math
import re
import socket
import subprocess
import sys
import time
from datetime import datetime
from typing import Any

import psutil

from backend.core.config import is_windows, now_iso, to_iso, get_active_port
from backend.core.database import get_db, transaction
from backend.core.netinfo import (
    default_route_local_ip,
    list_ipv4_interfaces,
    parse_allowed_subnets,
    pick_preferred_interface,
    resolve_allowed_networks,
)
from backend.services.logs import log_event
from backend.services.settings import get_setting, get_settings

QUALITY_BITRATES_MBPS = {
    "360p": 1.0,
    "480p": 1.8,
    "720p": 3.2,
    "1080p": 5.5,
}
AP_RADIUS_M = {
    "2.4 GHz": 22.0,
    "5 GHz": 13.0,
    "6 GHz": 9.0,
    "Mixed / Dual-band": 15.0,
}
FREQUENCY_CHOICES = list(AP_RADIUS_M.keys())
CALIBRATION_PAYLOAD_BYTES = 8 * 1024 * 1024

_IO_LOCK = None
_LAST_IO: dict[str, Any] | None = None


def _io_lock():
    global _IO_LOCK
    if _IO_LOCK is None:
        import threading

        _IO_LOCK = threading.Lock()
    return _IO_LOCK


def refresh_interfaces() -> list[dict[str, Any]]:
    items = list_ipv4_interfaces()
    timestamp = now_iso()
    with transaction() as conn:
        for item in items:
            conn.execute(
                """
                INSERT INTO network_interfaces(name, address, netmask, cidr, mac, is_up, is_loopback, speed_mbps, is_wifi, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET
                    address = excluded.address, netmask = excluded.netmask, cidr = excluded.cidr,
                    mac = excluded.mac, is_up = excluded.is_up, is_loopback = excluded.is_loopback,
                    speed_mbps = excluded.speed_mbps, is_wifi = excluded.is_wifi, updated_at = excluded.updated_at
                """,
                (
                    item["name"],
                    item["address"],
                    item["netmask"],
                    item["cidr"],
                    item["mac"],
                    1 if item["is_up"] else 0,
                    1 if item["is_loopback"] else 0,
                    item["speed_mbps"],
                    1 if item["is_wifi"] else 0,
                    timestamp,
                ),
            )
    return items


def selected_interface_name() -> str:
    return str(get_setting("network_interface") or "")


def preferred_interface(selected: str | None = None) -> dict[str, Any] | None:
    name = selected_interface_name() if selected is None else selected
    return pick_preferred_interface(name, list_ipv4_interfaces())


def base_url_for(address: str) -> str:
    return f"http://{address}:{get_active_port()}"


def get_base_url() -> tuple[str, bool]:
    """Return (base URL, is_lan). Loopback is returned with False when no LAN exists."""
    iface = preferred_interface()
    if iface and iface["is_up"] and not iface["is_loopback"]:
        return base_url_for(iface["address"]), True
    return base_url_for("127.0.0.1"), False


def _effective_network_strings() -> tuple[list[str], str]:
    explicit = str(get_setting("allowed_subnets") or "")
    selected = selected_interface_name()
    try:
        networks = resolve_allowed_networks(explicit, selected)
    except ValueError:
        networks = resolve_allowed_networks("", selected)
    mode = "manual" if explicit.strip() else "automatic (detected local subnets)"
    return [str(n) for n in networks], mode


def io_rates() -> dict[str, float]:
    """Return aggregate non-loopback throughput in bytes per second."""
    global _LAST_IO
    counters = psutil.net_io_counters(pernic=True)
    loopback_names = {item["name"] for item in list_ipv4_interfaces() if item["is_loopback"]}
    sent = sum(c.bytes_sent for name, c in counters.items() if name not in loopback_names)
    recv = sum(c.bytes_recv for name, c in counters.items() if name not in loopback_names)
    now = time.monotonic()
    with _io_lock():
        previous = _LAST_IO
        _LAST_IO = {"t": now, "sent": sent, "recv": recv}
    if not previous or now - previous["t"] <= 0:
        return {"sent_bps": 0.0, "recv_bps": 0.0, "total_sent_bytes": float(sent), "total_recv_bytes": float(recv)}
    dt = now - previous["t"]
    return {
        "sent_bps": max(0.0, (sent - previous["sent"]) / dt),
        "recv_bps": max(0.0, (recv - previous["recv"]) / dt),
        "total_sent_bytes": float(sent),
        "total_recv_bytes": float(recv),
    }


def get_network_status() -> dict[str, Any]:
    interfaces = refresh_interfaces()
    selected_name = selected_interface_name()
    preferred = preferred_interface(selected_name)
    route_ip = default_route_local_ip()
    usable = [i for i in interfaces if i["is_up"] and not i["is_loopback"]]
    networks, mode = _effective_network_strings()
    rates = io_rates()
    return {
        "interfaces": interfaces,
        "preferred": preferred,
        "selected_interface": selected_name,
        "default_route_address": route_ip,
        "has_lan": bool(usable),
        "has_lan_address": bool(preferred and preferred["is_up"] and not preferred["is_loopback"]),
        "link_up": bool(preferred and preferred["is_up"]),
        "allowed_networks": networks,
        "allowed_networks_mode": mode,
        "port": get_active_port(),
        "throughput": rates,
        "checked_at": now_iso(),
    }


def _run_command(args: list[str], timeout: float = 5.0) -> subprocess.CompletedProcess[str]:
    kwargs: dict[str, Any] = {"capture_output": True, "text": True, "errors": "ignore", "timeout": timeout}
    if is_windows():
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run(args, **kwargs)


def detect_gateway() -> str | None:
    if is_windows():
        script = (
            "(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | "
            "Sort-Object RouteMetric, ifMetric | Select-Object -First 1).NextHop"
        )
        try:
            result = _run_command(["powershell.exe", "-NoProfile", "-Command", script], 6.0)
            candidate = (result.stdout or "").strip().splitlines()
            if candidate:
                value = candidate[-1].strip()
                try:
                    socket.inet_aton(value)
                    return value
                except OSError:
                    pass
        except (OSError, subprocess.SubprocessError):
            pass
        return None
    for command in (["ip", "route", "show", "default"], ["route", "-n", "get", "default"]):
        try:
            result = _run_command(command, 3.0)
            match = re.search(r"via\s+(\d+\.\d+\.\d+\.\d+)", result.stdout or "")
            if match:
                return match.group(1)
            match = re.search(r"default\s+(\d+\.\d+\.\d+\.\d+)", result.stdout or "")
            if match:
                return match.group(1)
        except (OSError, subprocess.SubprocessError):
            continue
    return None


def _ping(host: str) -> dict[str, Any]:
    if is_windows():
        command = ["ping", "-n", "1", "-w", "1200", host]
    else:
        command = ["ping", "-c", "1", "-W", "1", host]
    started = time.perf_counter()
    try:
        result = _run_command(command, 3.0)
    except (OSError, subprocess.SubprocessError) as exc:
        return {"host": host, "reachable": False, "latency_ms": None, "error": str(exc)}
    elapsed = round((time.perf_counter() - started) * 1000, 1)
    match = re.search(r"(?:time|temps|Zeit|tiempo)[=<]\s*(\d+(?:[.,]\d+)?)\s*ms", result.stdout or "", re.IGNORECASE)
    latency = float(match.group(1).replace(",", ".")) if match else (elapsed if result.returncode == 0 else None)
    reachable = result.returncode == 0
    return {"host": host, "reachable": reachable, "latency_ms": latency if reachable else None}


def _tcp_probe(host: str, port: int, timeout: float = 1.2) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def test_connectivity() -> dict[str, Any]:
    gateway = detect_gateway()
    gateway_result = _ping(gateway) if gateway else None
    internet = _tcp_probe("1.1.1.1", 53) or _tcp_probe("8.8.8.8", 53)
    iface = preferred_interface()
    return {
        "interface": iface,
        "gateway": gateway,
        "gateway_reachable": bool(gateway_result and gateway_result["reachable"]),
        "gateway_latency_ms": gateway_result["latency_ms"] if gateway_result else None,
        "internet_reachable": bool(internet),
        "lan_link_up": bool(iface and iface["is_up"]),
        "note": "Internet access is not required for local streaming. The gateway test checks local network routing.",
        "checked_at": now_iso(),
    }


def test_server_reachability() -> dict[str, Any]:
    iface = preferred_interface()
    if not iface or not iface["is_up"] or iface["is_loopback"]:
        return {"reachable": False, "error": "No active LAN interface is available.", "latency_ms": None}
    port = get_active_port()
    started = time.perf_counter()
    connection = None
    try:
        connection = http.client.HTTPConnection(iface["address"], port, timeout=3.0)
        connection.request("GET", "/api/health")
        response = connection.getresponse()
        response.read()
        elapsed = round((time.perf_counter() - started) * 1000, 1)
        return {
            "reachable": response.status == 200,
            "status_code": response.status,
            "latency_ms": elapsed,
            "address": iface["address"],
            "port": port,
            "url": base_url_for(iface["address"]),
        }
    except (OSError, http.client.HTTPException) as exc:
        return {
            "reachable": False,
            "error": str(exc),
            "latency_ms": round((time.perf_counter() - started) * 1000, 1),
            "address": iface["address"],
            "port": port,
        }
    finally:
        if connection:
            connection.close()


def measure_bandwidth(size_bytes: int = CALIBRATION_PAYLOAD_BYTES) -> dict[str, Any]:
    """Measure HTTP throughput from this server to its own LAN address.

    This is a real transfer over the network stack using the selected LAN
    interface. It is not a phone-to-access-point radio measurement.
    """
    size_bytes = max(256 * 1024, min(int(size_bytes), 16 * 1024 * 1024))
    iface = preferred_interface()
    if not iface or not iface["is_up"] or iface["is_loopback"]:
        return {"ok": False, "error": "No active LAN interface is available for the bandwidth test.", "mbps": None}
    port = get_active_port()
    connection = None
    try:
        connection = http.client.HTTPConnection(iface["address"], port, timeout=20.0)
        started = time.perf_counter()
        connection.request("GET", f"/api/calibration/payload?bytes={size_bytes}")
        response = connection.getresponse()
        if response.status != 200:
            response.read()
            return {"ok": False, "error": f"The diagnostic endpoint returned HTTP {response.status}.", "mbps": None}
        received = 0
        while True:
            chunk = response.read(65536)
            if not chunk:
                break
            received += len(chunk)
        elapsed = max(0.0001, time.perf_counter() - started)
        mbps = round((received * 8) / elapsed / 1_000_000, 2)
        return {
            "ok": True,
            "mbps": mbps,
            "megabytes_per_second": round(received / elapsed / 1_000_000, 2),
            "bytes": received,
            "seconds": round(elapsed, 3),
            "target": f"{iface['name']} ({iface['address']}:{port})",
            "method": "Server HTTP download to its own LAN address. This measures the server network path, not Wi-Fi radio capacity at a viewer's seat.",
        }
    except (OSError, http.client.HTTPException) as exc:
        return {"ok": False, "error": str(exc), "mbps": None}
    finally:
        if connection:
            connection.close()


def measure_signal_strength() -> dict[str, Any]:
    """Read the PC Wi-Fi adapter signal with netsh when available."""
    if not is_windows():
        return {
            "supported": False,
            "reason": "Automatic Wi-Fi signal reading is currently implemented for Windows (netsh). Use a site survey tool on other systems.",
        }
    try:
        result = _run_command(["netsh", "wlan", "show", "interfaces"], 5.0)
    except (OSError, subprocess.SubprocessError) as exc:
        return {"supported": False, "reason": f"Could not query the Wi-Fi adapter: {exc}"}
    text = result.stdout or ""
    signal_match = re.search(r"(?im)^\s*Signal\s*:\s*(\d+)\s*%", text)
    if not signal_match:
        return {
            "supported": False,
            "reason": "No active Wi-Fi adapter was found on the cinema computer. This is normal when the server uses Ethernet.",
        }
    ssid_match = re.search(r"(?im)^\s*SSID\s*:\s*(.+?)\s*$", text)
    name_match = re.search(r"(?im)^\s*Name\s*:\s*(.+?)\s*$", text)
    return {
        "supported": True,
        "signal_percent": int(signal_match.group(1)),
        "ssid": ssid_match.group(1) if ssid_match else None,
        "interface": name_match.group(1) if name_match else None,
        "method": "Windows netsh reading of the cinema computer's Wi-Fi adapter. This is not a hall-wide coverage map.",
        "measured_at": now_iso(),
    }


def estimate_hall_requirements(hall: dict[str, Any], quality: str | None = None) -> dict[str, Any]:
    """Planning estimate from hall dimensions. Never presented as measured coverage."""
    width = float(hall.get("width_m") or 0)
    length = float(hall.get("length_m") or 0)
    height = float(hall.get("height_m") or 0)
    floor_area = width * length
    volume = floor_area * height
    max_viewers = max(1, int(hall.get("max_viewers") or 1))
    frequency = str(hall.get("wifi_frequency") or "5 GHz")
    if frequency not in AP_RADIUS_M:
        frequency = "Mixed / Dual-band"
    q = quality or str(get_setting("streaming_max_quality") or "1080p")
    per_viewer = QUALITY_BITRATES_MBPS.get(q, QUALITY_BITRATES_MBPS["1080p"])
    required_bandwidth = round(max_viewers * per_viewer, 2)
    recommended_capacity = round(required_bandwidth * 1.35, 2)
    radius = AP_RADIUS_M[frequency]
    planning_coverage_area = round(math.pi * radius * radius * 0.55, 1)  # 0.55 accounts for seating, absorption and overlap
    aps_by_area = max(1, math.ceil(floor_area / planning_coverage_area)) if floor_area > 0 else 1
    aps_by_viewers = max(1, math.ceil(max_viewers / 20))  # planning allowance of 20 active video clients per AP
    estimated_aps = max(aps_by_area, aps_by_viewers)
    installed_aps = max(0, int(hall.get("wifi_ap_count") or 0))
    coverage_per_ap_area = round(floor_area / installed_aps, 1) if installed_aps else None
    return {
        "estimated": True,
        "hall_id": hall.get("id"),
        "hall_name": hall.get("name"),
        "floor_area_m2": round(floor_area, 1),
        "volume_m3": round(volume, 1),
        "capacity_people": int(hall.get("capacity") or 0),
        "max_viewers": max_viewers,
        "assumed_quality": q,
        "assumed_bitrate_per_viewer_mbps": per_viewer,
        "estimated_streaming_bandwidth_mbps": required_bandwidth,
        "recommended_network_capacity_mbps": recommended_capacity,
        "wifi_frequency": frequency,
        "planning_ap_radius_m": radius,
        "planning_coverage_area_per_ap_m2": planning_coverage_area,
        "estimated_access_points": estimated_aps,
        "installed_access_points": installed_aps,
        "access_point_gap": max(0, estimated_aps - installed_aps),
        "installed_area_per_ap_m2": coverage_per_ap_area,
        "ap_models": str(hall.get("ap_models") or ""),
        "placement_considerations": [
            "Plan for overlapping coverage so a viewer does not drop the stream while walking between seats and corridors.",
            "Mount access points above seat height with clear line of sight to the audience area.",
            "Use wired Ethernet backhaul for every access point when possible.",
            "Prefer 5 GHz for streaming capacity and keep 2.4 GHz for older phones and coverage fallback.",
            "Keep access points away from metal structures, projector booths and dense speaker clusters.",
            "Perform a walk test with a phone at multiple seats and confirm signal and throughput before opening night.",
        ],
        "assumptions": [
            f"Each active viewer uses about {per_viewer} Mbps at {q}.",
            "Network capacity includes 35% headroom for overhead, retries and control traffic.",
            f"Coverage planning uses a {radius} m effective radius with a 0.55 overlap/absorption factor for {frequency}.",
            "A planning allowance of 20 active video clients per access point is included.",
        ],
        "disclaimer": "These values are planning estimates from hall dimensions and settings. They are not measured radio coverage. Walls, materials, seating and access point models change real coverage.",
        "measured": False,
    }


def suggest_access_points(hall_id: int) -> dict[str, Any]:
    with get_db() as conn:
        row = conn.execute("SELECT * FROM halls WHERE id = ?", (hall_id,)).fetchone()
    if not row:
        raise ValueError("Hall not found.")
    return estimate_hall_requirements(dict(row))


def _save_report(hall_id: int, report: dict[str, Any]) -> dict[str, Any]:
    created = now_iso()
    with transaction() as conn:
        cursor = conn.execute(
            "INSERT INTO calibration_reports(hall_id, created_at, report_json) VALUES (?, ?, ?)",
            (hall_id, created, json.dumps(report)),
        )
        report_id = int(cursor.lastrowid)
    report["id"] = report_id
    report["created_at"] = created
    with transaction() as conn:
        conn.execute("UPDATE calibration_reports SET report_json = ? WHERE id = ?", (json.dumps(report), report_id))
    return report


def get_latest_calibration(hall_id: int | None = None) -> dict[str, Any] | None:
    with get_db() as conn:
        if hall_id is not None:
            row = conn.execute(
                "SELECT * FROM calibration_reports WHERE hall_id = ? ORDER BY id DESC LIMIT 1", (hall_id,)
            ).fetchone()
        else:
            row = conn.execute("SELECT * FROM calibration_reports ORDER BY id DESC LIMIT 1").fetchone()
    if not row:
        return None
    try:
        report = json.loads(row["report_json"])
    except (TypeError, ValueError):
        return None
    report.setdefault("id", row["id"])
    report.setdefault("created_at", row["created_at"])
    return report


def run_calibration(hall_id: int) -> dict[str, Any]:
    """Run the real, server-side part of Smart Cinema Calibration and build a report."""
    with get_db() as conn:
        hall_row = conn.execute("SELECT * FROM halls WHERE id = ?", (hall_id,)).fetchone()
        cinema_row = conn.execute(
            "SELECT c.name FROM cinemas c JOIN halls h ON h.cinema_id = c.id WHERE h.id = ?", (hall_id,)
        ).fetchone()
    if not hall_row:
        raise ValueError("Hall not found.")
    hall = dict(hall_row)
    estimate = estimate_hall_requirements(hall)
    per_viewer = float(estimate["assumed_bitrate_per_viewer_mbps"])
    required = float(estimate["estimated_streaming_bandwidth_mbps"])
    steps: list[dict[str, Any]] = []

    # 1. Detect network
    interfaces = refresh_interfaces()
    iface = preferred_interface()
    detected_ok = bool(iface and iface["is_up"] and not iface["is_loopback"])
    steps.append(
        {
            "id": "detect",
            "label": "Detect network",
            "status": "ok" if detected_ok else "error",
            "summary": (
                f"Using {iface['name']} at {iface['address']} ({iface['cidr']})"
                if detected_ok and iface
                else "No active LAN interface was found."
            ),
            "details": {"interface": iface, "interface_count": len(interfaces)},
        }
    )

    # 2. Check connectivity
    connectivity = test_connectivity()
    if detected_ok:
        conn_status = "ok" if connectivity["gateway_reachable"] else "warning"
        conn_summary = (
            f"Gateway {connectivity['gateway']} responded"
            if connectivity["gateway_reachable"]
            else "The local link is up, but the gateway did not answer the ping test."
        )
    else:
        conn_status = "error"
        conn_summary = "Connectivity could not be tested without an active LAN interface."
    steps.append(
        {
            "id": "connectivity",
            "label": "Check connectivity",
            "status": conn_status,
            "summary": conn_summary,
            "details": connectivity,
        }
    )

    # 3. Test server reachability
    reach = test_server_reachability()
    steps.append(
        {
            "id": "server",
            "label": "Test server reachability",
            "status": "ok" if reach.get("reachable") else "error",
            "summary": (
                f"Server answered in {reach['latency_ms']} ms at {reach.get('url')}"
                if reach.get("reachable")
                else f"Server was not reachable: {reach.get('error') or 'HTTP ' + str(reach.get('status_code'))}"
            ),
            "details": reach,
        }
    )

    # 4. Measure available bandwidth (server network path)
    bandwidth = measure_bandwidth() if reach.get("reachable") else {"ok": False, "error": "Skipped because the server was not reachable.", "mbps": None}
    measured_mbps = float(bandwidth.get("mbps") or 0) if bandwidth.get("ok") else 0.0
    steps.append(
        {
            "id": "bandwidth",
            "label": "Measure available bandwidth",
            "status": "ok" if bandwidth.get("ok") and measured_mbps >= required else ("warning" if bandwidth.get("ok") else "error"),
            "summary": (
                f"Measured {measured_mbps} Mbps on the server LAN path"
                if bandwidth.get("ok")
                else f"Bandwidth test failed: {bandwidth.get('error')}"
            ),
            "details": bandwidth,
        }
    )

    # 5. Signal strength where supported
    signal = measure_signal_strength()
    if signal.get("supported"):
        percent = int(signal["signal_percent"])
        signal_status = "ok" if percent >= 65 else ("warning" if percent >= 45 else "error")
        signal_summary = f"Wi-Fi adapter signal is {percent}% (server adapter only)"
    else:
        signal_status = "skipped"
        signal_summary = "Signal strength reading is not supported on this adapter or system."
    steps.append(
        {
            "id": "signal",
            "label": "Read signal strength (where supported)",
            "status": signal_status,
            "summary": signal_summary,
            "details": signal,
        }
    )

    # 6. Build report
    estimated_ap = int(estimate["estimated_access_points"])
    installed_ap = int(estimate["installed_access_points"])
    measured_capacity = int(math.floor((measured_mbps * 0.70) / per_viewer)) if measured_mbps > 0 else 0
    capacity_ok = bandwidth.get("ok") and measured_mbps >= required
    aps_ok = installed_ap >= estimated_ap

    earned = 0.0
    possible = 0.0
    if detected_ok:
        possible += 20
        earned += 20
    else:
        possible += 20
    if detected_ok:
        possible += 15
        earned += 15 if connectivity["gateway_reachable"] else (7 if connectivity["lan_link_up"] else 0)
    else:
        possible += 15
    possible += 25
    earned += 25 if reach.get("reachable") else 0
    possible += 25
    if capacity_ok:
        earned += 25
    elif bandwidth.get("ok") and measured_mbps > 0:
        earned += 25 * min(1.0, measured_mbps / max(required, 0.1)) * 0.6
    possible += 15
    earned += 15 if aps_ok else (8 if installed_ap >= math.ceil(estimated_ap / 2) else 0)
    if signal.get("supported"):
        possible += 10
        pct = int(signal["signal_percent"])
        earned += 10 if pct >= 65 else (6 if pct >= 45 else 2)
    score = int(round((earned / possible) * 100)) if possible else 0

    limitations: list[str] = [
        "Bandwidth was measured between the server and its own LAN address. It does not measure Wi-Fi signal or airtime at a viewer's seat.",
        "Hall dimensions produce planning estimates only. They do not determine real radio coverage through walls, people and seating.",
        "CinemaCast does not change router, VLAN, DHCP or access point settings. Enforce network boundaries in your Wi-Fi equipment.",
        "A phone recording the screen with another device cannot be prevented by this software.",
    ]
    if not signal.get("supported"):
        limitations.append("Wi-Fi adapter signal was unavailable: " + str(signal.get("reason")))
    improvements: list[str] = []
    if not detected_ok:
        improvements.append("Connect the cinema computer to the cinema LAN or select the correct network interface.")
    if not aps_ok:
        improvements.append(
            f"Installed access points ({installed_ap}) are below the planning estimate ({estimated_ap}). Add access points or reduce maximum viewers."
        )
    if not capacity_ok:
        if bandwidth.get("ok"):
            improvements.append(
                f"The measured LAN path ({measured_mbps} Mbps) is below the {required} Mbps required for {estimate['max_viewers']} viewers. Upgrade the wired path or lower the maximum quality."
            )
        else:
            improvements.append("Repeat the bandwidth test after the server diagnostic endpoint is reachable.")
    if signal.get("supported") and int(signal["signal_percent"]) < 65:
        improvements.append("The server Wi-Fi adapter signal is weak. Move the server closer to the access point or use wired Ethernet.")
    if not aps_ok or not capacity_ok:
        improvements.append("Run a walk test with a phone at several seats and record real signal strength and playback quality.")
    improvements.append("Use 5 GHz for viewers, wired backhaul for access points and client isolation policies that still allow access to the server port.")
    if not improvements:
        improvements.append("Repeat calibration after any change to access points, cabling or hall layout.")

    if score >= 80 and reach.get("reachable") and capacity_ok:
        readiness = "ready"
        readiness_label = "Ready for streaming"
    elif score >= 55:
        readiness = "needs_attention"
        readiness_label = "Needs attention"
    else:
        readiness = "not_ready"
        readiness_label = "Not ready"

    report: dict[str, Any] = {
        "hall_id": hall_id,
        "hall_name": hall["name"],
        "cinema_name": cinema_row["name"] if cinema_row else "",
        "score": score,
        "readiness": readiness,
        "readiness_label": readiness_label,
        "summary": (
            f"{readiness_label}: measured LAN path {measured_mbps} Mbps, required {required} Mbps for {estimate['max_viewers']} viewers."
            if bandwidth.get("ok")
            else f"{readiness_label}: bandwidth could not be measured."
        ),
        "estimate": estimate,
        "measurements": {
            "measured": True,
            "interface": iface,
            "connectivity": connectivity,
            "server_reachability": reach,
            "bandwidth": bandwidth,
            "measured_bandwidth_mbps": measured_mbps,
            "signal": signal,
            "estimated_viewer_capacity_from_measurement": measured_capacity,
            "required_bandwidth_mbps": required,
            "planning_viewer_capacity": estimate["max_viewers"],
        },
        "limitations": limitations,
        "recommended_improvements": improvements,
        "steps": steps,
        "generated_at": to_iso(),
    }
    saved = _save_report(hall_id, report)
    log_event(
        "INFO",
        "calibration",
        "Smart Cinema Calibration completed",
        {"hall_id": hall_id, "score": score, "readiness": readiness, "measured_mbps": measured_mbps},
    )
    return saved
