"""MVP Da Nang airspace coordinate normalization for out-of-bounds test flight plans."""

import hashlib
import math

DANANG_LAT_MIN = 16.0125
DANANG_LAT_MAX = 16.0955
DANANG_LON_MIN = 108.2063
DANANG_LON_MAX = 108.2548

_MVP_LAT_MIN = 16.0560
_MVP_LAT_MAX = 16.0760
_MVP_LON_MIN = 108.2170
_MVP_LON_MAX = 108.2340


def is_inside_danang(lat: float, lon: float) -> bool:
    """Return True when (lat, lon) falls inside the Da Nang airspace bounding box."""
    return DANANG_LAT_MIN <= lat <= DANANG_LAT_MAX and DANANG_LON_MIN <= lon <= DANANG_LON_MAX


def _clamp(value: float, low: float, high: float) -> float:
    return min(high, max(low, value))


def _normalize_alt(alt: float) -> float:
    if 10.0 <= alt <= 180.0:
        return round(alt, 1)
    return round(_clamp(alt, 35.0, 120.0), 1)


def normalize_coords_to_danang_mvp(
    coords: list[tuple[float, float, float]],
    seed_key: str,
) -> list[tuple[float, float, float]]:
    """Map out-of-Da-Nang test coordinates deterministically into the Da Nang 3D city zone.

    Real Da Nang coordinates inside [15.95..16.20, 108.10..108.35] are returned unchanged.
    """
    if not coords or all(is_inside_danang(lat, lon) for lat, lon, _ in coords):
        return list(coords)

    digest = hashlib.sha256(seed_key.encode("utf-8")).digest()
    lat0 = 16.0600 + (digest[0] / 255.0) * 0.0080
    lon0 = 108.2210 + (digest[1] / 255.0) * 0.0080

    base_lat, base_lon, _ = coords[0]
    d_lats = [lat - base_lat for lat, _, _ in coords]
    d_lons = [lon - base_lon for _, lon, _ in coords]
    max_span = max(max(abs(v) for v in d_lats), max(abs(v) for v in d_lons))

    mapped: list[tuple[float, float, float]] = []
    if max_span < 1e-6:
        angle = (digest[2] / 255.0) * 2.0 * math.pi
        count = len(coords)
        for idx, (_, _, alt) in enumerate(coords):
            t = (idx / (count - 1)) if count > 1 else 0.0
            lat = _clamp(lat0 + math.sin(angle) * 0.0055 * t, _MVP_LAT_MIN, _MVP_LAT_MAX)
            lon = _clamp(lon0 + math.cos(angle) * 0.0055 * t, _MVP_LON_MIN, _MVP_LON_MAX)
            mapped.append((round(lat, 6), round(lon, 6), _normalize_alt(alt)))
        return mapped

    scale = 0.0065 / max_span
    for d_lat, d_lon, (_, _, alt) in zip(d_lats, d_lons, coords):
        lat = _clamp(lat0 + d_lat * scale, _MVP_LAT_MIN, _MVP_LAT_MAX)
        lon = _clamp(lon0 + d_lon * scale, _MVP_LON_MIN, _MVP_LON_MAX)
        mapped.append((round(lat, 6), round(lon, 6), _normalize_alt(alt)))
    return mapped
