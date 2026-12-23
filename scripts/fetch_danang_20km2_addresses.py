#!/usr/bin/env python3
"""
Fetch real-world OpenStreetMap landmarks, street names, and house addresses
covering the exact 20 km2 Da Nang 3D LOD map footprint (public/models/danang_map).

Endpoint: https://api.openstreetmap.org/api/0.6/map?bbox=minLon,minLat,maxLon,maxLat
Grid: 4x4 tiles with automatic recursive 2x2 subdivision if a tile exceeds 50k nodes.
Output: public/models/danang_map/addresses.json
"""

from __future__ import annotations

import json
import math
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

LAT_MIN = 16.0125
LAT_MAX = 16.0955
LON_MIN = 108.2063
LON_MAX = 108.2548

ORIGIN_LAT = 16.054000
ORIGIN_LON = 108.230500

GRID_ROWS = 6
GRID_COLS = 4
MAX_SUBDIV_DEPTH = 3

API_URL = "https://api.openstreetmap.org/api/0.6/map"
USER_AGENT = "UTM-DaNang-3D-AddressBuilder/1.0 (Academic Research Project)"

REPO_ROOT = Path(__file__).resolve().parent.parent
OUT_PATH = REPO_ROOT / "public" / "models" / "danang_map" / "addresses.json"


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371008.8
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def in_bounds(lat: float, lon: float) -> bool:
    return LAT_MIN <= lat <= LAT_MAX and LON_MIN <= lon <= LON_MAX


def norm_text(s: str) -> str:
    return " ".join(s.strip().lower().split())


def fetch_bbox_xml(
    min_lon: float, min_lat: float, max_lon: float, max_lat: float, depth: int = 0
) -> List[bytes]:
    url = f"{API_URL}?bbox={min_lon:.6f},{min_lat:.6f},{max_lon:.6f},{max_lat:.6f}"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})

    last_err: Optional[Exception] = None
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=35) as resp:
                data = resp.read()
                return [data]
        except urllib.error.HTTPError as e:
            if e.code == 400 and depth < MAX_SUBDIV_DEPTH:
                mid_lon = (min_lon + max_lon) / 2.0
                mid_lat = (min_lat + max_lat) / 2.0
                print(
                    f"  [subdiv d={depth+1}] bbox too dense ({min_lat:.4f},{min_lon:.4f})-({max_lat:.4f},{max_lon:.4f})"
                )
                chunks: List[bytes] = []
                for x0, x1 in ((min_lon, mid_lon), (mid_lon, max_lon)):
                    for y0, y1 in ((min_lat, mid_lat), (mid_lat, max_lat)):
                        chunks.extend(fetch_bbox_xml(x0, y0, x1, y1, depth + 1))
                return chunks
            last_err = e
            wait = 2.0 ** (attempt + 1)
            if e.code == 429:
                wait = max(wait, 5.0 * (attempt + 1))
            print(f"  [retry {attempt+1}] HTTP {e.code} on {url}; sleeping {wait:.1f}s")
            time.sleep(wait)
        except Exception as e:
            last_err = e
            wait = 2.0 ** (attempt + 1)
            print(f"  [retry {attempt+1}] error {e}; sleeping {wait:.1f}s")
            time.sleep(wait)

    raise RuntimeError(f"Failed to fetch OSM bbox {url}: {last_err}")


def classify_poi(tags: Dict[str, str]) -> Optional[Tuple[str, int, int]]:
    """
    Returns (category, tier, priority_score) or None if not a landmark/POI.
    Lower tier number = higher visual prominence on 3D map.
    Higher priority_score = wins when enforcing tier-1 spacing.
    """
    name = tags.get("name", "").strip()
    if not name:
        return None

    # Ignore pure street ways handled separately
    if "highway" in tags and tags.get("bridge") != "yes":
        return None

    amenity = tags.get("amenity", "")
    leisure = tags.get("leisure", "")
    natural = tags.get("natural", "")
    office = tags.get("office", "")
    shop = tags.get("shop", "")
    tourism = tags.get("tourism", "")
    aeroway = tags.get("aeroway", "")
    railway = tags.get("railway", "")
    bridge = tags.get("bridge", "")
    building = tags.get("building", "")

    name_l = name.lower()

    if bridge == "yes" or (name_l.startswith("cầu ") and "highway" in tags):
        if len(name) <= 45:
            return ("bridge", 1, 100)

    if amenity == "hospital":
        return ("hospital", 1, 95)
    if amenity == "clinic":
        return ("hospital", 2, 55)

    if natural == "beach":
        return ("park", 1, 90)
    if leisure in ("park", "stadium"):
        if "công viên" in name_l or "apec" in name_l or "biển đông" in name_l or leisure == "stadium":
            return ("park", 1, 88)
        return ("park", 2, 58)

    if amenity in ("townhall", "courthouse") or office == "government":
        is_key = any(
            kw in name_l
            for kw in ("trung tâm hành chính", "ủy ban", "ubnd", "hành chính", "bưu điện", "thành phố")
        )
        return ("government", 1 if is_key else 2, 86 if is_key else 52)
    if amenity in ("police", "fire_station", "post_office"):
        return ("government", 2, 50)

    if amenity in ("university", "college"):
        return ("education", 1, 82)
    if amenity == "school":
        return ("education", 2, 48)

    if shop in ("mall", "department_store") or amenity == "marketplace":
        return ("commercial", 1, 80)
    if shop == "supermarket":
        return ("commercial", 2, 46)

    if tourism in ("museum", "attraction"):
        is_iconic = tourism == "museum" or any(
            kw in name_l for kw in ("bảo tàng", "tượng", "cá chép", "chùa", "nhà thờ", "sun wheel", "vòng quay")
        )
        return ("hotel", 1 if is_iconic else 2, 84 if is_iconic else 60)
    if tourism in ("hotel", "resort"):
        return ("hotel", 2, 42)

    if railway == "station" or aeroway in ("aerodrome", "terminal"):
        return ("landmark", 1, 92)

    if building and len(name) >= 3 and len(name) <= 60:
        return ("landmark", 2, 35)

    if amenity in ("place_of_worship", "theatre", "cinema", "library", "arts_centre", "community_centre"):
        return ("landmark", 2, 44)

    return None


def sample_polyline_anchors(
    coords: List[Tuple[float, float]], spacing_m: float
) -> List[Tuple[float, float]]:
    if not coords:
        return []
    if len(coords) == 1:
        return [coords[0]]

    # Cumulative length
    cum = [0.0]
    for i in range(1, len(coords)):
        cum.append(cum[-1] + haversine_m(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]))
    total = cum[-1]

    if total < spacing_m * 1.1:
        mid = total / 2.0
        for i in range(1, len(cum)):
            if cum[i] >= mid:
                seg = cum[i] - cum[i - 1]
                t = 0.5 if seg <= 0 else (mid - cum[i - 1]) / seg
                lat = coords[i - 1][0] + t * (coords[i][0] - coords[i - 1][0])
                lon = coords[i - 1][1] + t * (coords[i][1] - coords[i - 1][1])
                return [(lat, lon)]
        return [coords[len(coords) // 2]]

    targets = []
    pos = spacing_m * 0.5
    while pos < total:
        targets.append(pos)
        pos += spacing_m
    if not targets:
        targets = [total / 2.0]

    anchors: List[Tuple[float, float]] = []
    idx = 1
    for target in targets:
        while idx < len(cum) - 1 and cum[idx] < target:
            idx += 1
        seg = cum[idx] - cum[idx - 1]
        t = 0.0 if seg <= 0 else (target - cum[idx - 1]) / seg
        lat = coords[idx - 1][0] + t * (coords[idx][0] - coords[idx - 1][0])
        lon = coords[idx - 1][1] + t * (coords[idx][1] - coords[idx - 1][1])
        anchors.append((lat, lon))
    return anchors


def way_centroid(coords: List[Tuple[float, float]]) -> Optional[Tuple[float, float]]:
    if not coords:
        return None
    lat = sum(c[0] for c in coords) / len(coords)
    lon = sum(c[1] for c in coords) / len(coords)
    return (lat, lon)


def extract_ward(tags: Dict[str, str]) -> str:
    parts = []
    for k in ("addr:suburb", "addr:quarter", "addr:neighbourhood"):
        v = tags.get(k, "").strip()
        if v and v not in parts:
            parts.append(v)
            break
    dist = tags.get("addr:district", "").strip()
    if dist and dist not in parts:
        parts.append(dist)
    return ", ".join(parts)


def build_places(
    nodes: Dict[str, Tuple[float, float, Dict[str, str]]],
    ways: Dict[str, Tuple[List[str], Dict[str, str]]],
    street_spacing_m: float = 300.0,
) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
    raw_pois: List[Dict[str, Any]] = []
    street_segments: Dict[str, Tuple[int, List[List[Tuple[float, float]]]]] = {}
    addresses: List[Dict[str, Any]] = []
    seen_addr_keys = set()

    major_highways = {"motorway", "trunk", "primary", "secondary", "motorway_link", "trunk_link", "primary_link"}

    def get_way_coords(nd_refs: List[str]) -> List[Tuple[float, float]]:
        pts: List[Tuple[float, float]] = []
        for ref in nd_refs:
            n = nodes.get(ref)
            if n is not None:
                pts.append((n[0], n[1]))
        return pts

    # 1. Process nodes for POIs and house addresses
    for nid, (lat, lon, tags) in nodes.items():
        if not tags or not in_bounds(lat, lon):
            continue

        hn = tags.get("addr:housenumber", "").strip()
        st = tags.get("addr:street", "").strip()
        if hn and st:
            ward = extract_ward(tags)
            label = f"{hn} {st}"
            place_name = tags.get("name", "").strip()
            display = f"{place_name} ({label})" if place_name and norm_text(place_name) != norm_text(label) else label
            dedup_key = (norm_text(hn), norm_text(st))
            if dedup_key not in seen_addr_keys:
                seen_addr_keys.add(dedup_key)
                entry: Dict[str, Any] = {
                    "id": f"addr-n{nid}",
                    "name": display,
                    "category": "address",
                    "tier": 3,
                    "lat": round(lat, 6),
                    "lon": round(lon, 6),
                    "street": st,
                    "housenumber": hn,
                }
                if ward:
                    entry["ward"] = ward
                addresses.append(entry)

        cls = classify_poi(tags)
        if cls is not None:
            cat, tier, prio = cls
            poi: Dict[str, Any] = {
                "id": f"poi-n{nid}",
                "name": tags["name"].strip(),
                "category": cat,
                "tier": tier,
                "prio": prio,
                "lat": round(lat, 6),
                "lon": round(lon, 6),
            }
            if st:
                poi["street"] = st
            if hn:
                poi["housenumber"] = hn
            ward = extract_ward(tags)
            if ward:
                poi["ward"] = ward
            raw_pois.append(poi)

    # 2. Process ways for streets, POIs (buildings/parks/bridges), and building addresses
    for wid, (nd_refs, tags) in ways.items():
        if not tags:
            continue
        coords = get_way_coords(nd_refs)
        if not coords:
            continue

        hw = tags.get("highway", "")
        name = tags.get("name", "").strip()
        if hw and name:
            # Keep only coords inside or very close to the box
            filtered = [c for c in coords if in_bounds(c[0], c[1])]
            if filtered:
                is_bridge = tags.get("bridge") == "yes"
                st_tier = 2 if (hw in major_highways or is_bridge) else 3
                key = norm_text(name)
                if key not in street_segments:
                    street_segments[key] = (st_tier, [coords])
                else:
                    prev_tier, segs = street_segments[key]
                    street_segments[key] = (min(prev_tier, st_tier), segs + [coords])

        center = way_centroid(coords)
        if center is None or not in_bounds(center[0], center[1]):
            continue
        lat, lon = center

        hn = tags.get("addr:housenumber", "").strip()
        st = tags.get("addr:street", "").strip()
        if hn and st:
            ward = extract_ward(tags)
            label = f"{hn} {st}"
            display = f"{name} ({label})" if name and norm_text(name) != norm_text(label) else label
            dedup_key = (norm_text(hn), norm_text(st))
            if dedup_key not in seen_addr_keys:
                seen_addr_keys.add(dedup_key)
                entry = {
                    "id": f"addr-w{wid}",
                    "name": display,
                    "category": "address",
                    "tier": 3,
                    "lat": round(lat, 6),
                    "lon": round(lon, 6),
                    "street": st,
                    "housenumber": hn,
                }
                if ward:
                    entry["ward"] = ward
                addresses.append(entry)

        cls = classify_poi(tags)
        if cls is not None:
            cat, tier, prio = cls
            poi = {
                "id": f"poi-w{wid}",
                "name": name,
                "category": cat,
                "tier": tier,
                "prio": prio,
                "lat": round(lat, 6),
                "lon": round(lon, 6),
            }
            if st:
                poi["street"] = st
            if hn:
                poi["housenumber"] = hn
            ward = extract_ward(tags)
            if ward:
                poi["ward"] = ward
            raw_pois.append(poi)

    # 3. Deduplicate POIs with same normalized name within ~120m (keep highest prio / lowest tier)
    raw_pois.sort(key=lambda p: (p["tier"], -p["prio"], len(p["name"])))
    dedup_pois: List[Dict[str, Any]] = []
    by_name: Dict[str, List[Dict[str, Any]]] = defaultdict(list)

    for poi in raw_pois:
        k = norm_text(poi["name"])
        duplicate = False
        for existing in by_name[k]:
            if haversine_m(poi["lat"], poi["lon"], existing["lat"], existing["lon"]) < 120.0:
                duplicate = True
                break
        if not duplicate:
            dedup_pois.append(poi)
            by_name[k].append(poi)

    # 4. Enforce spatial spacing (~280m) among tier-1 landmarks so 3D view stays clean
    tier1_selected: List[Dict[str, Any]] = []
    for poi in dedup_pois:
        if poi["tier"] != 1:
            continue
        too_close = False
        for kept in tier1_selected:
            min_dist = 180.0 if (poi["category"] == "bridge" and kept["category"] == "bridge") else 320.0
            if haversine_m(poi["lat"], poi["lon"], kept["lat"], kept["lon"]) < min_dist:
                too_close = True
                break
        if not too_close and len(tier1_selected) < 75:
            tier1_selected.append(poi)
        else:
            poi["tier"] = 2

    # Clean internal priority field
    landmarks: List[Dict[str, Any]] = []
    for poi in dedup_pois:
        cleaned = {k: v for k, v in poi.items() if k != "prio"}
        landmarks.append(cleaned)

    # 5. Build street anchor entries (deduplicate close anchors per street)
    street_entries: List[Dict[str, Any]] = []
    # Recover original display casing from first way seen per normalized street
    street_display_names: Dict[str, str] = {}
    for _, (_, tags) in ways.items():
        if tags.get("highway") and tags.get("name"):
            nm = tags["name"].strip()
            k = norm_text(nm)
            if k not in street_display_names:
                street_display_names[k] = nm

    for key, (st_tier, segs) in sorted(street_segments.items()):
        disp_name = street_display_names.get(key, key)
        kept_anchors: List[Tuple[float, float]] = []
        # Sort segments longest first so anchor distribution is representative
        segs_sorted = sorted(segs, key=len, reverse=True)
        for seg in segs_sorted:
            for lat, lon in sample_polyline_anchors(seg, street_spacing_m):
                if not in_bounds(lat, lon):
                    continue
                if any(haversine_m(lat, lon, a[0], a[1]) < street_spacing_m * 0.72 for a in kept_anchors):
                    continue
                kept_anchors.append((lat, lon))
        if not kept_anchors:
            # Fallback to first in-bounds vertex
            for seg in segs_sorted:
                for lat, lon in seg:
                    if in_bounds(lat, lon):
                        kept_anchors.append((lat, lon))
                        break
                if kept_anchors:
                    break
        for idx, (lat, lon) in enumerate(kept_anchors):
            street_entries.append(
                {
                    "id": f"st-{abs(hash((key, idx))) % 10000000}",
                    "name": disp_name,
                    "category": "street",
                    "tier": st_tier,
                    "lat": round(lat, 6),
                    "lon": round(lon, 6),
                    "street": disp_name,
                }
            )

    places = landmarks + street_entries + addresses
    counts = {
        "total": len(places),
        "tier1": sum(1 for p in places if p["tier"] == 1),
        "tier2": sum(1 for p in places if p["tier"] == 2),
        "streets": len(street_entries),
        "uniqueStreetNames": len(street_segments),
        "addresses": len(addresses),
        "landmarks": len(landmarks),
    }
    return places, counts


def main() -> int:
    print(
        f"Fetching real OSM data for 20 km2 Da Nang ({LAT_MIN}..{LAT_MAX}, {LON_MIN}..{LON_MAX}) "
        f"in {GRID_ROWS}x{GRID_COLS} grid..."
    )

    dlat = (LAT_MAX - LAT_MIN) / GRID_ROWS
    dlon = (LON_MAX - LON_MIN) / GRID_COLS

    nodes: Dict[str, Tuple[float, float, Dict[str, str]]] = {}
    ways: Dict[str, Tuple[List[str], Dict[str, str]]] = {}

    tile_num = 0
    total_tiles = GRID_ROWS * GRID_COLS
    for r in range(GRID_ROWS):
        for c in range(GRID_COLS):
            tile_num += 1
            y0 = LAT_MIN + r * dlat
            y1 = LAT_MIN + (r + 1) * dlat
            x0 = LON_MIN + c * dlon
            x1 = LON_MIN + (c + 1) * dlon
            print(f"[{tile_num}/{total_tiles}] tile r={r} c={c} ({y0:.4f},{x0:.4f})-({y1:.4f},{x1:.4f})")
            xml_chunks = fetch_bbox_xml(x0, y0, x1, y1, depth=0)
            for raw_xml in xml_chunks:
                root = ET.fromstring(raw_xml)
                for elem in root:
                    if elem.tag == "node":
                        nid = elem.attrib["id"]
                        if nid not in nodes:
                            lat = float(elem.attrib["lat"])
                            lon = float(elem.attrib["lon"])
                            tags = {ch.attrib["k"]: ch.attrib["v"] for ch in elem if ch.tag == "tag"}
                            nodes[nid] = (lat, lon, tags)
                    elif elem.tag == "way":
                        wid = elem.attrib["id"]
                        if wid not in ways:
                            nds = [ch.attrib["ref"] for ch in elem if ch.tag == "nd"]
                            tags = {ch.attrib["k"]: ch.attrib["v"] for ch in elem if ch.tag == "tag"}
                            ways[wid] = (nds, tags)
            time.sleep(0.15)

    print(f"Parsed unique OSM elements: {len(nodes)} nodes, {len(ways)} ways.")

    places, counts = build_places(nodes, ways, street_spacing_m=300.0)
    payload = {
        "name": "DaNang_20km2_Real_OSM_Addresses",
        "source": "OpenStreetMap",
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "bounds": {
            "latMin": LAT_MIN,
            "latMax": LAT_MAX,
            "lonMin": LON_MIN,
            "lonMax": LON_MAX,
        },
        "originWgs84": {
            "latitude": ORIGIN_LAT,
            "longitude": ORIGIN_LON,
        },
        "counts": counts,
        "places": places,
    }

    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    size_mb = len(text.encode("utf-8")) / (1024 * 1024)
    if size_mb > 2.0:
        print(f"Initial JSON {size_mb:.2f} MB > 2.0 MB; widening street anchor spacing to 400m...")
        places, counts = build_places(nodes, ways, street_spacing_m=400.0)
        payload["counts"] = counts
        payload["places"] = places
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        size_mb = len(text.encode("utf-8")) / (1024 * 1024)

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(text, encoding="utf-8")

    print(f"Wrote {OUT_PATH} ({size_mb:.2f} MB)")
    print("Counts:", json.dumps(counts, ensure_ascii=False))

    # Sanity check iconic Da Nang names
    for target in ("cầu rồng", "bạch đằng", "nguyễn văn linh", "võ nguyên giáp", "apec", "tiên sơn", "mm mega"):
        matches = [p for p in places if target in p["name"].lower()]
        print(f"  Check '{target}': {len(matches)} matches" + (f" -> sample: {matches[0]['name']} ({matches[0]['lat']}, {matches[0]['lon']})" if matches else ""))

    return 0


if __name__ == "__main__":
    sys.exit(main())
