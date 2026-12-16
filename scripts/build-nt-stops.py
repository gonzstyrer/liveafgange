#!/usr/bin/env python3
"""
Bygger en kompakt JSON-liste over alle busstoppesteder i NT-området
(Region Nordjylland).

Kilder (i prioriteret rækkefølge):
  1. Rejseplanens officielle åbne GTFS-feed (stops.txt) — 100% officielle NT-stoppesteder
  2. Geofabrik Postpass (PostGIS over OpenStreetMap) — hurtig SQL/GiST-forespørgsel (~1 sek.)
  3. Overpass API (private.coffee / overpass-api.de) — sidste fallback
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import math
import sys
import tempfile
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

# NT / Region Nordjylland bounding box (south, west, north, east)
MIN_LAT = 56.55
MIN_LON = 8.15
MAX_LAT = 57.76
MAX_LON = 11.20

REJSEPLANEN_GTFS_URL = "https://www.rejseplanen.info/labs/GTFS.zip"
POSTPASS_URL = "https://postpass.geofabrik.de/api/interpreter"
OVERPASS_ENDPOINTS = [
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass-api.de/api/interpreter",
]
USER_AGENT = "liveafgange-nt-stops-builder/1.0 (+https://github.com/gonzstyrer/liveafgange)"


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6_371_000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def is_in_nt_bounds(lat: float, lon: float) -> bool:
    return MIN_LAT <= lat <= MAX_LAT and MIN_LON <= lon <= MAX_LON


def clean_name(raw: str | None) -> str:
    text = " ".join(str(raw or "").split())
    return text or "Busstoppested"


def clean_routes(raw: str | None) -> str:
    return ", ".join(part.strip() for part in str(raw or "").replace(";", ",").split(",") if part.strip())


def deduplicate_stops(raw_stops: list[dict]) -> list[list]:
    """
    Beholder alle stoppesteder (inkl. modsatte sider af vejen) og fjerner kun
    identiske punkter inden for få meter.
    """
    grid: dict[tuple[int, int], list[dict]] = {}

    def cell(lat: float, lon: float) -> tuple[int, int]:
        return (int(lat * 1000), int(lon * 1000))

    def neighbors(lat: float, lon: float) -> list[dict]:
        cx, cy = cell(lat, lon)
        out = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                out.extend(grid.get((cx + dx, cy + dy), ()))
        return out

    kept: list[dict] = []
    for stop in raw_stops:
        near = neighbors(stop["lat"], stop["lon"])
        dup = False
        for other in near:
            dist = haversine_m(stop["lat"], stop["lon"], other["lat"], other["lon"])
            if dist < 4.0 or (dist < 10.0 and other["name"].lower() == stop["name"].lower()):
                if not other["routes"] and stop["routes"]:
                    other["routes"] = stop["routes"]
                if other["name"] == "Busstoppested" and stop["name"] != "Busstoppested":
                    other["name"] = stop["name"]
                dup = True
                break
        if not dup:
            kept.append(stop)
            grid.setdefault(cell(stop["lat"], stop["lon"]), []).append(stop)

    kept.sort(key=lambda s: (round(s["lat"], 5), round(s["lon"], 5), s["name"]))

    compact: list[list] = []
    for idx, stop in enumerate(kept, start=1):
        lat_r = round(stop["lat"], 5)
        lon_r = round(stop["lon"], 5)
        stop_id = stop.get("id") or f"nt-{idx}"
        if stop["routes"]:
            compact.append([stop_id, lat_r, lon_r, stop["name"], stop["routes"]])
        else:
            compact.append([stop_id, lat_r, lon_r, stop["name"]])
    return compact


def parse_gtfs_stops_text(text: str) -> list[dict]:
    reader = csv.DictReader(io.StringIO(text))
    stops: list[dict] = []
    for row in reader:
        loc_type = (row.get("location_type") or "").strip()
        if loc_type not in ("", "0"):
            continue
        try:
            lat = float(row.get("stop_lat") or "")
            lon = float(row.get("stop_lon") or "")
        except ValueError:
            continue
        if not is_in_nt_bounds(lat, lon):
            continue
        stop_id = (row.get("stop_id") or "").strip()
        name = clean_name(row.get("stop_name"))
        stops.append(
            {
                "id": f"rp-{stop_id}" if stop_id else "",
                "lat": lat,
                "lon": lon,
                "name": name,
                "routes": "",
            }
        )
    return stops


def fetch_via_rejseplanen_gtfs(timeout: int = 40) -> tuple[list[dict], str]:
    print(f"Henter Rejseplanen GTFS fra {REJSEPLANEN_GTFS_URL} ...", flush=True)
    req = urllib.request.Request(REJSEPLANEN_GTFS_URL, headers={"User-Agent": USER_AGENT})
    with tempfile.NamedTemporaryFile(suffix=".zip") as tmp:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                tmp.write(chunk)
        tmp.flush()

        with zipfile.ZipFile(tmp.name, "r") as zf:
            stops_member = next(
                (name for name in zf.namelist() if name.lower().endswith("stops.txt")),
                None,
            )
            if not stops_member:
                raise RuntimeError("GTFS.zip indeholder ikke stops.txt")
            raw_bytes = zf.read(stops_member)

    stops = parse_gtfs_stops_text(raw_bytes.decode("utf-8-sig", errors="replace"))
    if not stops:
        raise RuntimeError("Fandt 0 NT-stoppesteder i GTFS stops.txt")
    return stops, "Rejseplanen GTFS"


def parse_postpass_json(data: dict) -> list[dict]:
    stops: list[dict] = []

    if isinstance(data.get("result"), list):
        for row in data["result"]:
            if not isinstance(row, dict):
                continue
            try:
                lat = float(row.get("lat"))
                lon = float(row.get("lon"))
            except (TypeError, ValueError):
                continue
            if not is_in_nt_bounds(lat, lon):
                continue
            osm_id = row.get("osm_id")
            stops.append(
                {
                    "id": f"osm-{osm_id}" if osm_id is not None else "",
                    "lat": lat,
                    "lon": lon,
                    "name": clean_name(row.get("name")),
                    "routes": clean_routes(row.get("route_ref")),
                }
            )
        return stops

    if isinstance(data.get("features"), list):
        for feat in data["features"]:
            geom = (feat or {}).get("geometry") or {}
            coords = geom.get("coordinates") or []
            if geom.get("type") != "Point" or len(coords) < 2:
                continue
            lon, lat = float(coords[0]), float(coords[1])
            if not is_in_nt_bounds(lat, lon):
                continue
            props = (feat or {}).get("properties") or {}
            tags = props.get("tags") if isinstance(props.get("tags"), dict) else props
            osm_id = props.get("osm_id") or feat.get("id")
            stops.append(
                {
                    "id": f"osm-{osm_id}" if osm_id is not None else "",
                    "lat": lat,
                    "lon": lon,
                    "name": clean_name(tags.get("name") or props.get("name")),
                    "routes": clean_routes(tags.get("route_ref") or props.get("route_ref")),
                }
            )
    return stops


def fetch_via_postpass(timeout: int = 30) -> tuple[list[dict], str]:
    sql = (
        "SELECT osm_id, "
        "COALESCE(tags->>'name', tags->>'official_name', tags->>'alt_name', tags->>'description', 'Busstoppested') AS name, "
        "COALESCE(tags->>'route_ref', tags->>'bus_lines', '') AS route_ref, "
        "ST_Y(geom) AS lat, ST_X(geom) AS lon "
        "FROM postpass_point "
        f"WHERE geom && ST_MakeEnvelope({MIN_LON}, {MIN_LAT}, {MAX_LON}, {MAX_LAT}, 4326) "
        "AND (tags @> '{\"highway\":\"bus_stop\"}'::jsonb "
        "OR tags @> '{\"public_transport\":\"platform\",\"bus\":\"yes\"}'::jsonb) "
        "AND NOT (tags ? 'disused:highway' OR tags ? 'abandoned:highway')"
    )
    encoded = urllib.parse.urlencode({"options[geojson]": "false", "data": sql}).encode("utf-8")
    print(f"Henter NT-stoppesteder fra Geofabrik Postpass ({POSTPASS_URL}) ...", flush=True)
    req = urllib.request.Request(
        POSTPASS_URL,
        data=encoded,
        headers={
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    stops = parse_postpass_json(data)
    if not stops:
        raise RuntimeError("Postpass returnerede 0 stoppesteder")
    return stops, "OpenStreetMap (Geofabrik Postpass)"


def fetch_via_overpass(timeout: int = 20) -> tuple[list[dict], str]:
    bbox = f"{MIN_LAT},{MIN_LON},{MAX_LAT},{MAX_LON}"
    query = (
        f"[out:json][timeout:15];("
        f'node["highway"="bus_stop"]({bbox});'
        f'node["public_transport"="platform"]["bus"="yes"]({bbox});'
        f");out body;"
    )
    encoded = urllib.parse.urlencode({"data": query}).encode("utf-8")

    last_err = None
    for endpoint in OVERPASS_ENDPOINTS:
        try:
            print(f"Forsøger Overpass fallback: {endpoint} ...", flush=True)
            req = urllib.request.Request(
                endpoint,
                data=encoded,
                headers={
                    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                    "User-Agent": USER_AGENT,
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            stops: list[dict] = []
            for el in data.get("elements") or []:
                lat, lon = el.get("lat"), el.get("lon")
                if lat is None or lon is None or not is_in_nt_bounds(lat, lon):
                    continue
                tags = el.get("tags") or {}
                stops.append(
                    {
                        "id": f"osm-{el.get('id')}",
                        "lat": float(lat),
                        "lon": float(lon),
                        "name": clean_name(tags.get("name") or tags.get("description")),
                        "routes": clean_routes(tags.get("route_ref") or tags.get("bus_lines")),
                    }
                )
            if stops:
                return stops, f"OpenStreetMap ({urllib.parse.urlparse(endpoint).netloc})"
        except Exception as err:
            last_err = err
            print(f"Overpass-fejl fra {endpoint}: {err}", file=sys.stderr, flush=True)

    raise RuntimeError(f"Alle Overpass-servere fejlede: {last_err}")


def fetch_nt_stops() -> tuple[list[dict], str]:
    errors: list[str] = []
    for label, fn in (
        ("Rejseplanen GTFS", fetch_via_rejseplanen_gtfs),
        ("Geofabrik Postpass", fetch_via_postpass),
        ("Overpass", fetch_via_overpass),
    ):
        try:
            return fn()
        except Exception as err:
            errors.append(f"{label}: {err}")
            print(f"{label} fejlede: {err}", file=sys.stderr, flush=True)
    raise RuntimeError("Kunne ikke hente NT-stoppesteder fra nogen kilde: " + " | ".join(errors))


def main() -> int:
    parser = argparse.ArgumentParser(description="Byg nt-stops.json for hele NT-området")
    parser.add_argument("--output", required=True, help="Sti til output JSON-fil")
    parser.add_argument("--from-gtfs-csv", help="Valgfri lokal stops.txt-fil (til test)")
    args = parser.parse_args()

    if args.from_gtfs_csv:
        raw_stops = parse_gtfs_stops_text(Path(args.from_gtfs_csv).read_text(encoding="utf-8-sig"))
        source = "Rejseplanen GTFS (lokal test)"
    else:
        raw_stops, source = fetch_nt_stops()

    compact_stops = deduplicate_stops(raw_stops)
    if len(compact_stops) < 1 and not args.from_gtfs_csv:
        raise RuntimeError("Fandt 0 stoppesteder — afbryder")

    payload = {
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": source,
        "bounds": [[MIN_LAT, MIN_LON], [MAX_LAT, MAX_LON]],
        "count": len(compact_stops),
        "stops": compact_stops,
    }

    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    size_kb = out_path.stat().st_size / 1024.0
    print(f"Skrev {len(compact_stops)} NT-stoppesteder til {out_path} ({size_kb:.1f} KB) [{source}]")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
