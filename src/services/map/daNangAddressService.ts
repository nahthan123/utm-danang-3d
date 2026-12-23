/**
 * Real-world OpenStreetMap address, street, and landmark service
 * for the 20 km² Da Nang 3D LOD map (public/models/danang_map/addresses.json).
 */

import { haversineDistanceMeters } from '../../utils/coordinates';

export type DaNangPlaceCategory =
  | 'bridge'
  | 'hospital'
  | 'park'
  | 'government'
  | 'education'
  | 'commercial'
  | 'hotel'
  | 'landmark'
  | 'street'
  | 'address';

export interface DaNangPlaceEntry {
  id: string;
  name: string;
  category: DaNangPlaceCategory;
  tier: 1 | 2 | 3;
  lat: number;
  lon: number;
  street?: string;
  ward?: string;
  housenumber?: string;
}

export interface DaNangAddressDataset {
  name: string;
  source: string;
  generatedAt: string;
  bounds: {
    latMin: number;
    latMax: number;
    lonMin: number;
    lonMax: number;
  };
  originWgs84: {
    latitude: number;
    longitude: number;
  };
  counts: {
    total: number;
    tier1: number;
    tier2: number;
    streets: number;
    uniqueStreetNames?: number;
    addresses: number;
    landmarks: number;
  };
  places: DaNangPlaceEntry[];
}

export interface ResolvedAddressResult {
  title: string;
  subtitle: string;
  lat: number;
  lon: number;
  source: 'OSM_LOCAL' | 'OSM_LIVE';
  category?: DaNangPlaceCategory;
  street?: string;
  ward?: string;
  housenumber?: string;
  distanceM?: number;
}

export const DANANG_20KM2_BOUNDS = {
  latMin: 16.0125,
  latMax: 16.0955,
  lonMin: 108.2063,
  lonMax: 108.2548,
};

export const DANANG_REAL_MAP_BOUNDS = DANANG_20KM2_BOUNDS;

export const CATEGORY_META: Record<
  DaNangPlaceCategory,
  { label: string; color: string; pillBg: string }
> = {
  bridge: { label: 'Cầu', color: '#f59e0b', pillBg: 'rgba(245, 158, 11, 0.18)' },
  hospital: { label: 'Bệnh viện', color: '#ef4444', pillBg: 'rgba(239, 68, 68, 0.18)' },
  park: { label: 'Công viên / Bãi biển', color: '#22c55e', pillBg: 'rgba(34, 197, 94, 0.18)' },
  government: { label: 'Cơ quan', color: '#38bdf8', pillBg: 'rgba(56, 189, 248, 0.18)' },
  education: { label: 'Giáo dục', color: '#a855f7', pillBg: 'rgba(168, 85, 247, 0.18)' },
  commercial: { label: 'Trung tâm / Chợ', color: '#fb923c', pillBg: 'rgba(251, 146, 60, 0.18)' },
  hotel: { label: 'Khách sạn / Du lịch', color: '#ec4899', pillBg: 'rgba(236, 72, 153, 0.18)' },
  landmark: { label: 'Địa danh', color: '#2dd4bf', pillBg: 'rgba(45, 212, 191, 0.18)' },
  street: { label: 'Đường', color: '#94a3b8', pillBg: 'rgba(148, 163, 184, 0.2)' },
  address: { label: 'Địa chỉ', color: '#60a5fa', pillBg: 'rgba(96, 165, 250, 0.18)' },
};

export function isWithinDaNang20km2(lat: number, lon: number): boolean {
  return (
    lat >= DANANG_20KM2_BOUNDS.latMin &&
    lat <= DANANG_20KM2_BOUNDS.latMax &&
    lon >= DANANG_20KM2_BOUNDS.lonMin &&
    lon <= DANANG_20KM2_BOUNDS.lonMax
  );
}

/**
 * Lowercase Vietnamese string without diacritics, converting đ/Đ -> d for instant fuzzy search.
 */
export function normalizeVietnamese(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

interface IndexedPlace {
  entry: DaNangPlaceEntry;
  normName: string;
  normStreet: string;
  normWard: string;
}

const datasetIndexCache = new WeakMap<DaNangAddressDataset, IndexedPlace[]>();
let cachedDatasetPromise: Promise<DaNangAddressDataset> | null = null;
const onlineReverseCache = new Map<string, ResolvedAddressResult | null>();

function getIndex(dataset: DaNangAddressDataset): IndexedPlace[] {
  let idx = datasetIndexCache.get(dataset);
  if (!idx) {
    idx = dataset.places.map((entry) => ({
      entry,
      normName: normalizeVietnamese(entry.name),
      normStreet: entry.street ? normalizeVietnamese(entry.street) : '',
      normWard: entry.ward ? normalizeVietnamese(entry.ward) : '',
    }));
    datasetIndexCache.set(dataset, idx);
  }
  return idx;
}

export function loadDaNangAddressDataset(
  url = '/models/danang_map/addresses.json'
): Promise<DaNangAddressDataset> {
  if (!cachedDatasetPromise) {
    cachedDatasetPromise = fetch(url)
      .then((res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} loading ${url}`);
        }
        return res.json() as Promise<DaNangAddressDataset>;
      })
      .then((dataset) => {
        getIndex(dataset);
        return dataset;
      })
      .catch((err) => {
        cachedDatasetPromise = null;
        throw err;
      });
  }
  return cachedDatasetPromise;
}

/**
 * Instant offline accent-insensitive search across all real OSM streets, landmarks, and addresses.
 */
export function searchDaNangPlaces(
  dataset: DaNangAddressDataset,
  query: string,
  limit = 12
): DaNangPlaceEntry[] {
  const normQ = normalizeVietnamese(query);
  if (!normQ) {
    // Return top iconic tier-1 landmarks when query is empty
    return dataset.places.filter((p) => p.tier === 1).slice(0, limit);
  }

  const tokens = normQ.split(' ').filter(Boolean);
  const index = getIndex(dataset);
  const scored: Array<{ entry: DaNangPlaceEntry; score: number; normName: string }> = [];

  for (let i = 0; i < index.length; i++) {
    const item = index[i];
    const haystack = `${item.normName} ${item.normStreet} ${item.normWard}`;

    let allMatch = true;
    for (let t = 0; t < tokens.length; t++) {
      if (!haystack.includes(tokens[t])) {
        allMatch = false;
        break;
      }
    }
    if (!allMatch) continue;

    let score = 0;
    if (item.normName === normQ) score += 1000;
    else if (item.normName.startsWith(normQ)) score += 650;
    else if (item.normName.includes(normQ)) score += 400;
    else if (item.normStreet.startsWith(normQ)) score += 320;
    else score += 180;

    // Tier priority boost (bridges/hospitals/parks/major streets rise naturally)
    score += item.entry.tier === 1 ? 140 : item.entry.tier === 2 ? 70 : 15;
    if (item.entry.category === 'bridge') score += 45;
    if (item.entry.category === 'address') score += 20;
    if (item.entry.category === 'street') score += 10;

    // Slight preference for shorter, cleaner names on ties
    score -= Math.min(40, item.entry.name.length * 0.4);

    scored.push({ entry: item.entry, score, normName: item.normName });
  }

  scored.sort((a, b) => b.score - a.score);

  const results: DaNangPlaceEntry[] = [];
  const seenKeys = new Set<string>();
  for (const s of scored) {
    const dedupKey =
      s.entry.category === 'address'
        ? `${s.normName}|${s.entry.housenumber ?? ''}|${s.entry.category}`
        : `${s.normName}|${s.entry.category}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    results.push(s.entry);
    if (results.length >= limit) break;
  }

  return results;
}

/**
 * Optional online enrichment via Photon (Komoot OpenStreetMap geocoder),
 * strictly restricted to the 20 km² Da Nang bounding box.
 */
export async function searchDaNangPlacesOnline(
  query: string,
  limit = 6
): Promise<DaNangPlaceEntry[]> {
  const trimmed = query.trim();
  if (trimmed.length < 3) return [];

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 4500);
  try {
    const { lonMin, latMin, lonMax, latMax } = DANANG_20KM2_BOUNDS;
    const url =
      `https://photon.komoot.io/api/?q=${encodeURIComponent(trimmed)}` +
      `&lat=16.054000&lon=108.230500` +
      `&bbox=${lonMin},${latMin},${lonMax},${latMax}&limit=${limit}`;
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      features?: Array<{
        geometry?: { coordinates?: [number, number] };
        properties?: Record<string, string | number | undefined>;
      }>;
    };

    const out: DaNangPlaceEntry[] = [];
    for (const f of data.features ?? []) {
      const coords = f.geometry?.coordinates;
      const props = f.properties;
      if (!coords || !props) continue;
      const [lon, lat] = coords;
      if (!isWithinDaNang20km2(lat, lon)) continue;

      const street = typeof props.street === 'string' ? props.street : undefined;
      const housenumber = typeof props.housenumber === 'string' ? props.housenumber : undefined;
      const rawName = typeof props.name === 'string' ? props.name.trim() : '';
      const addrLabel = housenumber && street ? `${housenumber} ${street}` : street ?? '';
      const name = rawName || addrLabel;
      if (!name) continue;

      const wardParts = [props.district, props.city].filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0
      );

      let category: DaNangPlaceCategory = 'landmark';
      const osmKey = String(props.osm_key ?? '');
      const osmVal = String(props.osm_value ?? '');
      if (osmKey === 'highway') category = 'street';
      else if (housenumber && street && !rawName) category = 'address';
      else if (osmVal === 'hospital' || osmVal === 'clinic') category = 'hospital';
      else if (osmVal === 'park' || osmVal === 'beach') category = 'park';
      else if (osmVal === 'hotel' || osmVal === 'resort') category = 'hotel';
      else if (osmVal === 'school' || osmVal === 'university') category = 'education';

      out.push({
        id: `photon-${String(props.osm_id ?? `${lat.toFixed(5)}-${lon.toFixed(5)}`)}`,
        name: rawName && housenumber && street ? `${rawName} (${housenumber} ${street})` : name,
        category,
        tier: 2,
        lat: Number(lat.toFixed(6)),
        lon: Number(lon.toFixed(6)),
        street,
        housenumber,
        ward: wardParts.length > 0 ? wardParts.join(', ') : undefined,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Instant offline reverse-geocoding inside the 20 km² Da Nang footprint.
 */
export function reverseGeocodeLocal(
  dataset: DaNangAddressDataset,
  lat: number,
  lon: number
): ResolvedAddressResult {
  let nearestAddr: { entry: DaNangPlaceEntry; dist: number } | null = null;
  let nearestLandmark: { entry: DaNangPlaceEntry; dist: number } | null = null;
  let nearestStreet: { entry: DaNangPlaceEntry; dist: number } | null = null;
  let nearestAny: { entry: DaNangPlaceEntry; dist: number } | null = null;

  for (let i = 0; i < dataset.places.length; i++) {
    const p = dataset.places[i];
    const dist = haversineDistanceMeters(lat, lon, p.lat, p.lon);

    if (!nearestAny || dist < nearestAny.dist) {
      nearestAny = { entry: p, dist };
    }
    if (p.category === 'address') {
      if (dist <= 65 && (!nearestAddr || dist < nearestAddr.dist)) {
        nearestAddr = { entry: p, dist };
      }
    } else if (p.category === 'street') {
      if (dist <= 220 && (!nearestStreet || dist < nearestStreet.dist)) {
        nearestStreet = { entry: p, dist };
      }
    } else {
      if (dist <= 140 && (!nearestLandmark || dist < nearestLandmark.dist)) {
        nearestLandmark = { entry: p, dist };
      }
    }
  }

  if (nearestAddr) {
    const subParts: string[] = [];
    if (nearestAddr.entry.ward) subParts.push(nearestAddr.entry.ward);
    if (nearestLandmark) {
      subParts.push(`gần ${nearestLandmark.entry.name} (${Math.round(nearestLandmark.dist)}m)`);
    } else {
      subParts.push(`cách ${Math.round(nearestAddr.dist)}m`);
    }
    return {
      title: nearestAddr.entry.name,
      subtitle: subParts.join(' • '),
      lat,
      lon,
      source: 'OSM_LOCAL',
      category: 'address',
      street: nearestAddr.entry.street,
      ward: nearestAddr.entry.ward,
      housenumber: nearestAddr.entry.housenumber,
      distanceM: Math.round(nearestAddr.dist),
    };
  }

  if (nearestLandmark) {
    const subParts: string[] = [];
    if (nearestStreet && nearestStreet.dist <= 160) {
      subParts.push(`Đường ${nearestStreet.entry.name}`);
    } else if (nearestLandmark.entry.street) {
      subParts.push(`Đường ${nearestLandmark.entry.street}`);
    }
    if (nearestLandmark.entry.ward) {
      subParts.push(nearestLandmark.entry.ward);
    }
    subParts.push(`cách ${Math.round(nearestLandmark.dist)}m`);
    return {
      title: nearestLandmark.entry.name,
      subtitle: subParts.join(' • '),
      lat,
      lon,
      source: 'OSM_LOCAL',
      category: nearestLandmark.entry.category,
      street: nearestLandmark.entry.street ?? nearestStreet?.entry.name,
      ward: nearestLandmark.entry.ward,
      distanceM: Math.round(nearestLandmark.dist),
    };
  }

  if (nearestStreet) {
    return {
      title: nearestStreet.entry.name,
      subtitle: `Đường phố Đà Nẵng • cách tim tuyến ${Math.round(nearestStreet.dist)}m`,
      lat,
      lon,
      source: 'OSM_LOCAL',
      category: 'street',
      street: nearestStreet.entry.name,
      distanceM: Math.round(nearestStreet.dist),
    };
  }

  return {
    title: 'Khu vực 40 km² Đà Nẵng',
    subtitle: nearestAny
      ? `Gần ${nearestAny.entry.name} (${Math.round(nearestAny.dist)}m)`
      : 'Bên trong vùng bản đồ 3D thực',
    lat,
    lon,
    source: 'OSM_LOCAL',
    distanceM: nearestAny ? Math.round(nearestAny.dist) : undefined,
  };
}

/**
 * Online enrichment via Nominatim (OpenStreetMap) with caching and 5s timeout.
 * Returns exact house number / road / ward when internet is available, else null.
 */
export async function reverseGeocodeOnline(
  lat: number,
  lon: number
): Promise<ResolvedAddressResult | null> {
  const cacheKey = `${lat.toFixed(5)},${lon.toFixed(5)}`;
  if (onlineReverseCache.has(cacheKey)) {
    return onlineReverseCache.get(cacheKey) ?? null;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);
  try {
    const url =
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2` +
      `&lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}&zoom=18&accept-language=vi`;
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      return null;
    }
    const data = (await resp.json()) as {
      name?: string;
      display_name?: string;
      address?: Record<string, string | undefined>;
    };

    const addr = data.address ?? {};
    const houseNumber = addr.house_number?.trim();
    const road = addr.road?.trim() || addr.pedestrian?.trim() || addr.footway?.trim();
    const ward =
      addr.suburb?.trim() || addr.quarter?.trim() || addr.neighbourhood?.trim() || addr.village?.trim();
    const district = addr.city_district?.trim() || addr.county?.trim();

    const streetLine = [houseNumber, road].filter(Boolean).join(' ');
    const title = data.name?.trim() || streetLine || ward || 'Đà Nẵng';
    const subParts = [
      data.name?.trim() && streetLine && data.name.trim() !== streetLine ? streetLine : undefined,
      ward,
      district && district !== ward ? district : undefined,
    ].filter((v): v is string => Boolean(v));

    const resolved: ResolvedAddressResult = {
      title,
      subtitle: subParts.join(', ') || 'Thành phố Đà Nẵng',
      lat,
      lon,
      source: 'OSM_LIVE',
      category: houseNumber && road ? 'address' : road ? 'street' : 'landmark',
      street: road,
      ward: [ward, district].filter(Boolean).join(', ') || undefined,
      housenumber: houseNumber,
    };

    onlineReverseCache.set(cacheKey, resolved);
    return resolved;
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}
