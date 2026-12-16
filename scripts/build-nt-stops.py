#!/usr/bin/env python3
"""
Bygger en kompakt JSON-liste over alle busstoppesteder i NT-området
(Region Nordjylland) ud fra OpenStreetMap-data.

Primær kilde: Geofabrik Denmark OSM PBF (via osmium-tool) — hurtig og stabil i CI.
Fallback-kilde: Overpass API (private.coffee / overpass-api.de).
"""

from __future__ import annotations

import argparse
import json
import math
import shutil
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

# NT / Region Nordjylland bounding box (south, west, north, east)
MIN_LAT = 56.55
MIN_LON = 8.15
MAX_LAT = 57.76
MAX_LON = 11.20

GEOFABRIK_DK_PBF = "https://download.geofabrik.de/europe/denmark-latest.osm.pbf"
OVERPASS_ENDPOINTS = [
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass-api.de/api/interpreter",
]


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6_371_000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def is_in_nt_bounds(lat: float, lon: float) -> bool:
    return MIN_LAT <= lat <= MAX_LAT and MIN_LON <= lon <= MAX_LON


def classify_bus_stop(tags: dict) -> int:
    """
    Returnerer prioritet:
      2 = primært busstoppested (highway=bus_stop eller bus-platform)
      1 = stop_position med bus=yes (kun brugt hvis intet primært stop inden for 35 m)
      0 = ikke et busstoppested
    """
    if not tags:
        return 0
    if tags.get("disused:highway") == "bus_stop" or tags.get("abandoned:highway") == "bus_stop":
        return 0

    highway = tags.get("highway")
    pt = tags.get("public_transport")
    bus = tags.get("bus")

    if highway == "bus_stop":
        return 2

    if pt == "platform":
        if bus == "yes":
            return 2
        # Udeluk rene tog-/letbane-/færgeperroner
        non_bus = any(
            tags.get(k) in ("yes", "rail", "light_rail", "tram", "subway", "ferry", "platform")
            for k in ("train", "railway", "light_rail", "tram", "subway", "ferry")
        )
        if not non_bus and tags.get("name"):
            return 2
        return 0

    if pt == "stop_position" and bus == "yes":
        return 1

    return 0


def extract_stop_fields(tags: dict) -> tuple[str, str]:
    name = (
        tags.get("name")
        or tags.get("official_name")
        or tags.get("alt_name")
        or tags.get("description")
        or "Busstoppested"
    )
    name = " ".join(str(name).split())
    routes = tags.get("route_ref") or tags.get("bus_lines") or ""
    routes = ", ".join(part.strip() for part in str(routes).replace(";", ",").split(",") if part.strip())
    return name, routes


def deduplicate_stops(raw_stops: list[dict]) -> list[list]:
    """
    Beholder alle primære stoppesteder (også modsatte sider af vejen) og fjerner
    kun dublerede stop_position-punkter eller identiske punkter inden for få meter.
    """
    primary = [s for s in raw_stops if s["prio"] == 2]
    secondary = [s for s in raw_stops if s["prio"] == 1]

    # Spatial grid (~0.001 deg ~ 110m) for hurtig nabo-opslag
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

    for stop in primary:
        near = neighbors(stop["lat"], stop["lon"])
        dup = False
        for other in near:
            dist = haversine_m(stop["lat"], stop["lon"], other["lat"], other["lon"])
            # Kun dublet hvis samme punkt (< 4 m) eller identisk navn meget tæt på (< 10 m)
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

    for stop in secondary:
        near = neighbors(stop["lat"], stop["lon"])
        if any(haversine_m(stop["lat"], stop["lon"], o["lat"], o["lon"]) < 35.0 for o in near):
            continue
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


def parse_geojsonseq(path: Path) -> list[dict]:
    stops: list[dict] = []
    with path.open("r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip().lstrip("\x1e")
            if not line:
                continue
            try:
                feat = json.loads(line)
            except json.JSONDecodeError:
                continue
            geom = feat.get("geometry") or {}
            if geom.get("type") != "Point":
                continue
            coords = geom.get("coordinates") or []
            if len(coords) < 2:
                continue
            lon, lat = float(coords[0]), float(coords[1])
            if not is_in_nt_bounds(lat, lon):
                continue
            props = feat.get("properties") or {}
            prio = classify_bus_stop(props)
            if prio == 0:
                continue
            name, routes = extract_stop_fields(props)
            osm_id = feat.get("id") or props.get("@id")
            stop_id = f"osm-{osm_id}" if osm_id else ""
            stops.append(
                {
                    "id": stop_id,
                    "lat": lat,
                    "lon": lon,
                    "name": name,
                    "routes": routes,
                    "prio": prio,
                }
            )
    return stops


def fetch_via_geofabrik() -> tuple[list[dict], str]:
    if not shutil.which("osmium"):
        raise RuntimeError("osmium-tool er ikke installeret")

    with tempfile.TemporaryDirectory(prefix="nt-stops-") as tmp:
        tmp_dir = Path(tmp)
        dk_pbf = tmp_dir / "denmark-latest.osm.pbf"
        nt_pbf = tmp_dir / "nt.osm.pbf"
        stops_pbf = tmp_dir / "nt-stops.osm.pbf"
        geojsonseq = tmp_dir / "nt-stops.geojsonseq"

        print(f"Henter {GEOFABRIK_DK_PBF} ...", flush=True)
        subprocess.run(
            ["curl", "-fsSL", "--retry", "3", "--max-time", "240", "-o", str(dk_pbf), GEOFABRIK_DK_PBF],
            check=True,
        )

        bbox = f"{MIN_LON},{MIN_LAT},{MAX_LON},{MAX_LAT}"
        print(f"Udtrækker NT-område ({bbox}) ...", flush=True)
        subprocess.run(
            ["osmium", "extract", "-b", bbox, "--strategy=simple", str(dk_pbf), "-o", str(nt_pbf)],
            check=True,
        )

        print("Filtrerer busstoppesteder ...", flush=True)
        subprocess.run(
            [
                "osmium",
                "tags-filter",
                str(nt_pbf),
                "n/highway=bus_stop",
                "n/public_transport=platform",
                "n/public_transport=stop_position",
                "-o",
                str(stops_pbf),
            ],
            check=True,
        )

        print("Eksporterer til GeoJSONSeq ...", flush=True)
        subprocess.run(
            ["osmium", "export", "-f", "geojsonseq", "-a", "id", str(stops_pbf), "-o", str(geojsonseq)],
            check=True,
        )

        stops = parse_geojsonseq(geojsonseq)
        return stops, "OpenStreetMap (Geofabrik)"


def fetch_via_overpass() -> tuple[list[dict], str]:
    bbox = f"{MIN_LAT},{MIN_LON},{MAX_LAT},{MAX_LON}"
    query = (
        f"[out:json][timeout:60];("
        f'node["highway"="bus_stop"]({bbox});'
        f'node["public_transport"="platform"]["bus"="yes"]({bbox});'
        f'node["public_transport"="stop_position"]["bus"="yes"]({bbox});'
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
                    "User-Agent": "liveafgange-nt-stops-builder/1.0 (+https://github.com/gonzstyrer/liveafgange)",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=75) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            elements = data.get("elements") or []
            stops: list[dict] = []
            for el in elements:
                lat = el.get("lat")
                lon = el.get("lon")
                if lat is None or lon is None or not is_in_nt_bounds(lat, lon):
                    continue
                tags = el.get("tags") or {}
                prio = classify_bus_stop(tags)
                if prio == 0:
                    continue
                name, routes = extract_stop_fields(tags)
                stops.append(
                    {
                        "id": f"osm-{el.get('id')}",
                        "lat": float(lat),
                        "lon": float(lon),
                        "name": name,
                        "routes": routes,
                        "prio": prio,
                    }
                )
            if stops:
                return stops, "OpenStreetMap (Overpass)"
        except Exception as err:
            last_err = err
            print(f"Overpass-fejl fra {endpoint}: {err}", file=sys.stderr)

    raise RuntimeError(f"Alle Overpass-servere fejlede: {last_err}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Byg nt-stops.json for hele NT-området")
    parser.add_argument("--output", required=True, help="Sti til output JSON-fil")
    parser.add_argument("--from-geojsonseq", help="Valgfri lokal GeoJSONSeq-fil (til test)")
    args = parser.parse_args()

    if args.from_geojsonseq:
        raw_stops = parse_geojsonseq(Path(args.from_geojsonseq))
        source = "OpenStreetMap (lokal test)"
    else:
        try:
            raw_stops, source = fetch_via_geofabrik()
        except Exception as err:
            print(f"Geofabrik-udtræk fejlede ({err}); prøver Overpass-fallback...", file=sys.stderr)
            raw_stops, source = fetch_via_overpass()

    compact_stops = deduplicate_stops(raw_stops)
    if len(compact_stops) < 1 and not args.from_geojsonseq:
        raise RuntimeError("Fandt 0 stoppesteder — afbryder for ikke at skrive en tom fil")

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
    print(f"Skrev {len(compact_stops)} NT-busstoppesteder til {out_path} ({size_kb:.1f} KB) [{source}]")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
