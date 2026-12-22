"""Low-level IPv4 network discovery shared by security and network services."""
from __future__ import annotations

import ipaddress
import socket
from typing import Any

import psutil

RFC1918_NETWORKS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
)
LOOPBACK_NETWORKS = (ipaddress.ip_network("127.0.0.0/8"), ipaddress.ip_network("::1/128"))


def is_private_ipv4(network: ipaddress.IPv4Network | ipaddress.IPv4Address) -> bool:
    return any(network.subnet_of(rfc) if isinstance(network, ipaddress.IPv4Network) else network in rfc for rfc in RFC1918_NETWORKS)


def _is_wifi_name(name: str) -> bool:
    lowered = name.lower()
    return any(token in lowered for token in ("wi-fi", "wifi", "wireless", "wlan", "wlp"))


def list_ipv4_interfaces() -> list[dict[str, Any]]:
    """Return one record per IPv4 interface address, with link state."""
    stats = psutil.net_if_stats()
    addrs = psutil.net_if_addrs()
    result: list[dict[str, Any]] = []
    for name, entries in addrs.items():
        stat = stats.get(name)
        for entry in entries:
            if entry.family != socket.AF_INET:
                continue
            address = entry.address
            netmask = entry.netmask or "255.255.255.255"
            try:
                iface = ipaddress.IPv4Interface(f"{address}/{netmask}")
                cidr = str(iface.network)
            except ValueError:
                cidr = f"{address}/32"
            is_loopback = address.startswith("127.") or address == "0.0.0.0"
            try:
                network = ipaddress.ip_network(cidr, strict=False)
                private = bool(network.is_private and not is_loopback)
            except ValueError:
                private = False
            result.append(
                {
                    "name": name,
                    "address": address,
                    "netmask": netmask,
                    "cidr": cidr,
                    "mac": (entry.mac or "").upper() if hasattr(entry, "mac") else "",
                    "is_up": bool(stat.isup) if stat else False,
                    "is_loopback": is_loopback,
                    "speed_mbps": int(stat.speed) if stat and stat.speed and stat.speed > 0 else 0,
                    "is_wifi": _is_wifi_name(name),
                    "is_private": private,
                }
            )
    result.sort(key=lambda item: (item["is_loopback"], not item["is_up"], item["name"]))
    return result


def default_route_local_ip() -> str | None:
    """Return the source address the OS would use for a default route.

    A UDP socket connect sends no packet.  It only asks the routing table which
    local address applies.  If there is no default route this returns None.
    """
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.settimeout(0.5)
        sock.connect(("1.1.1.1", 80))
        address = sock.getsockname()[0]
        if address and not address.startswith("127.") and address != "0.0.0.0":
            return address
    except OSError:
        pass
    finally:
        sock.close()
    return None


def pick_preferred_interface(selected_name: str = "", interfaces: list[dict[str, Any]] | None = None) -> dict[str, Any] | None:
    """Pick the interface used for QR links and calibration."""
    items = interfaces if interfaces is not None else list_ipv4_interfaces()
    usable = [i for i in items if i["is_up"] and not i["is_loopback"]]
    if selected_name:
        for item in usable:
            if item["name"] == selected_name:
                return item
        # A selected adapter may have been unplugged; do not silently use another LAN adapter
        # for address selection when the operator explicitly bound one.
        for item in items:
            if item["name"] == selected_name:
                return item
        return None
    route_ip = default_route_local_ip()
    if route_ip:
        for item in usable:
            if item["address"] == route_ip:
                return item
    for item in usable:
        if item["is_private"]:
            return item
    for item in usable:
        return item
    for item in items:
        if item["is_loopback"]:
            return item
    return items[0] if items else None


def parse_allowed_subnets(value: str) -> list[ipaddress.IPv4Network]:
    """Parse operator supplied local subnets. Only RFC1918 IPv4 is accepted."""
    networks: list[ipaddress.IPv4Network] = []
    for raw in value.replace("\n", ",").replace(";", ",").split(","):
        part = raw.strip()
        if not part:
            continue
        try:
            network = ipaddress.ip_network(part, strict=False)
        except ValueError as exc:
            raise ValueError(f"Invalid subnet '{part}'.") from exc
        if not isinstance(network, ipaddress.IPv4Network):
            raise ValueError(f"Subnet '{part}' must be IPv4.")
        if not is_private_ipv4(network):
            raise ValueError(f"Subnet '{part}' is not a private cinema LAN range (RFC1918).")
        if network.prefixlen < 8:
            raise ValueError(f"Subnet '{part}' is too broad. Use a narrower LAN range.")
        if network not in networks:
            networks.append(network)
    return networks


def auto_allowed_networks(selected_interface: str = "", interfaces: list[dict[str, Any]] | None = None) -> list[ipaddress.IPv4Network]:
    items = interfaces if interfaces is not None else list_ipv4_interfaces()
    networks: list[ipaddress.IPv4Network] = []
    candidates = [i for i in items if i["name"] == selected_interface] if selected_interface else items
    if selected_interface and not candidates:
        candidates = []
    for item in candidates:
        if not item["is_up"] or item["is_loopback"]:
            continue
        try:
            network = ipaddress.ip_network(item["cidr"], strict=False)
        except ValueError:
            continue
        if is_private_ipv4(network) and network not in networks:
            networks.append(network)
    return networks


def resolve_allowed_networks(setting_value: str = "", selected_interface: str = "") -> list[ipaddress.IPv4Network | ipaddress.IPv6Network]:
    """Return the effective allow-list, always including loopback for local testing."""
    if setting_value.strip():
        networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = list(parse_allowed_subnets(setting_value))
    else:
        networks = list(auto_allowed_networks(selected_interface))
    networks.extend(LOOPBACK_NETWORKS)
    return networks


def normalize_ip(value: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    text = (value or "").strip()
    if not text:
        return None
    # Strip IPv6 zone id and IPv4-mapped prefix if present.
    text = text.split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(text)
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        return ip.ipv4_mapped
    return ip


def ip_in_networks(value: str, networks: list[ipaddress.IPv4Network | ipaddress.IPv6Network]) -> bool:
    ip = normalize_ip(value)
    if ip is None:
        return False
    if ip.is_loopback:
        return True
    for network in networks:
        if ip.version == network.version and ip in network:
            return True
    return False
