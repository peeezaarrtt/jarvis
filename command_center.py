"""
command_center.py — the readings behind the Command Center page that no other
endpoint already serves: this Mac's CPU / memory / disk, and the weather.

Model-free and dependency-free: `ps`, `sysctl`, `vm_stat` and one
open-meteo request. Everything here is safe to call from a worker thread and
returns None for a reading it could not take, rather than raising.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time
import urllib.request
from typing import Callable, Optional

_WEATHER_TTL = 600.0
_weather_cache: dict = {"at": 0.0, "value": None}

# WMO weather interpretation codes, as open-meteo reports them
_WMO = {
    0: "Clear", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast",
    45: "Fog", 48: "Fog", 51: "Drizzle", 53: "Drizzle", 55: "Drizzle",
    56: "Freezing drizzle", 57: "Freezing drizzle", 61: "Light rain",
    63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain",
    71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains",
    80: "Showers", 81: "Showers", 82: "Heavy showers", 85: "Snow showers",
    86: "Snow showers", 95: "Thunderstorm", 96: "Thunderstorm", 99: "Thunderstorm",
}


def _run(args: list[str]) -> str:
    return subprocess.run(args, capture_output=True, text=True, timeout=3).stdout


def cpu_percent() -> Optional[float]:
    """Sum of every process's %CPU, over the core count — what Activity
    Monitor's total would say, without a second-long `top` sample."""
    try:
        total = sum(float(x) for x in _run(["ps", "-A", "-o", "%cpu="]).split())
        return round(min(100.0, total / (os.cpu_count() or 1)), 1)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def ram_percent() -> Optional[float]:
    """Active + wired + compressed pages over physical memory: the "Memory
    Used" figure Activity Monitor shows (cached files do not count)."""
    try:
        total = int(_run(["sysctl", "-n", "hw.memsize"]).strip())
        vm = _run(["vm_stat"])
        page = int(re.search(r"page size of (\d+) bytes", vm).group(1))

        def pages(label: str) -> int:
            m = re.search(rf"{label}:\s+(\d+)", vm)
            return int(m.group(1)) if m else 0

        used = (pages("Pages active") + pages("Pages wired down")
                + pages("Pages occupied by compressor")) * page
        return round(100.0 * used / total, 1)
    except (OSError, ValueError, AttributeError, subprocess.SubprocessError):
        return None


def disk_percent() -> Optional[float]:
    # On APFS "/" is the sealed system snapshot; the user's data is here.
    for path in ("/System/Volumes/Data", "/"):
        try:
            u = shutil.disk_usage(path)
            return round(100.0 * u.used / u.total, 1)
        except OSError:
            continue
    return None


def system() -> dict:
    return {"cpu": cpu_percent(), "ram": ram_percent(), "disk": disk_percent(),
            "cores": os.cpu_count()}


def weather(get_location: Callable[[], Optional[dict]]) -> Optional[dict]:
    """Current conditions for the location server.py already resolves (env
    override, else public IP). Cached for ten minutes."""
    now = time.time()
    if _weather_cache["value"] is not None and now - _weather_cache["at"] < _WEATHER_TTL:
        return _weather_cache["value"]
    loc = get_location()
    if not loc:
        return None
    unit = os.getenv("WEATHER_UNIT", "fahrenheit").strip().lower()
    if unit not in ("fahrenheit", "celsius"):
        unit = "fahrenheit"
    try:
        url = ("https://api.open-meteo.com/v1/forecast"
               f"?latitude={loc['latitude']}&longitude={loc['longitude']}"
               f"&current=temperature_2m,weathercode&temperature_unit={unit}")
        with urllib.request.urlopen(url, timeout=3) as resp:
            cur = json.loads(resp.read()).get("current", {})
    except Exception:
        return _weather_cache["value"]
    if cur.get("temperature_2m") is None:
        return None
    value = {
        "location": loc.get("label") or "your area",
        "temp": cur["temperature_2m"],
        "unit": "°F" if unit == "fahrenheit" else "°C",
        "summary": _WMO.get(int(cur.get("weathercode", -1)), ""),
    }
    _weather_cache.update(at=now, value=value)
    return value
