import { AltitudeReference, FlightPlan, RestrictedZone, UAVType, Waypoint4D } from '../../types/telemetry';

export const DANANG_3D_MAP_BOUNDS = {
  latMin: 16.0125,
  latMax: 16.0955,
  lonMin: 108.2063,
  lonMax: 108.2548,
};

const INNER_LAT_MIN = 16.056;
const INNER_LAT_MAX = 16.076;
const INNER_LON_MIN = 108.217;
const INNER_LON_MAX = 108.234;

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * Synchronous SHA-256 first-3-bytes helper matching Python `hashlib.sha256(seed.encode('utf-8')).digest()[:3]`
 * so Khối 4 and Khối 2 map out-of-bounds test routes to identical Da Nang coordinates.
 */
function sha256First3Bytes(input: string): [number, number, number] {
  const bytes = Array.from(new TextEncoder().encode(input));
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while ((bytes.length % 64) !== 56) {
    bytes.push(0);
  }
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  bytes.push(
    (hiBits >>> 24) & 0xff,
    (hiBits >>> 16) & 0xff,
    (hiBits >>> 8) & 0xff,
    hiBits & 0xff,
    (loBits >>> 24) & 0xff,
    (loBits >>> 16) & 0xff,
    (loBits >>> 8) & 0xff,
    loBits & 0xff
  );

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [(h0 >>> 24) & 0xff, (h0 >>> 16) & 0xff, (h0 >>> 8) & 0xff];
}

function clampVal(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function normalizeAltToMapRange(alt: number): number {
  if (alt >= 10 && alt <= 180) return Math.round(alt * 10) / 10;
  return Math.round(clampVal(alt, 35, 120) * 10) / 10;
}

export function isInsideDaNang3DMap(lat: number, lon: number): boolean {
  return (
    lat >= DANANG_3D_MAP_BOUNDS.latMin &&
    lat <= DANANG_3D_MAP_BOUNDS.latMax &&
    lon >= DANANG_3D_MAP_BOUNDS.lonMin &&
    lon <= DANANG_3D_MAP_BOUNDS.lonMax
  );
}

/**
 * Keeps real routes inside the 20 km² Da Nang 3D LOD map unchanged, and deterministically projects
 * any out-of-bounds test waypoints into the safe inner urban corridor around Dragon Bridge / Han River.
 */
export function normalizeWaypointsToDaNang3DMap(waypoints: Waypoint4D[], seedKey: string): Waypoint4D[] {
  if (
    waypoints.length === 0 ||
    waypoints.every((wp) => isInsideDaNang3DMap(wp.latitude, wp.longitude))
  ) {
    return waypoints;
  }

  const [b0, b1, b2] = sha256First3Bytes(seedKey);
  const lat0 = 16.06 + (b0 / 255) * 0.008;
  const lon0 = 108.221 + (b1 / 255) * 0.008;

  const baseLat = waypoints[0].latitude;
  const baseLon = waypoints[0].longitude;
  const dLats = waypoints.map((wp) => wp.latitude - baseLat);
  const dLons = waypoints.map((wp) => wp.longitude - baseLon);
  const maxSpan = Math.max(
    ...dLats.map((v) => Math.abs(v)),
    ...dLons.map((v) => Math.abs(v))
  );

  if (maxSpan < 1e-6) {
    const angle = (b2 / 255) * Math.PI * 2;
    const count = waypoints.length;
    return waypoints.map((wp, idx) => {
      const t = count > 1 ? idx / (count - 1) : 0;
      const lat = clampVal(lat0 + Math.sin(angle) * 0.0055 * t, INNER_LAT_MIN, INNER_LAT_MAX);
      const lon = clampVal(lon0 + Math.cos(angle) * 0.0055 * t, INNER_LON_MIN, INNER_LON_MAX);
      return {
        ...wp,
        latitude: Number(lat.toFixed(6)),
        longitude: Number(lon.toFixed(6)),
        altitude_m: normalizeAltToMapRange(wp.altitude_m),
      };
    });
  }

  const scale = 0.0065 / maxSpan;
  return waypoints.map((wp, idx) => {
    const lat = clampVal(lat0 + dLats[idx] * scale, INNER_LAT_MIN, INNER_LAT_MAX);
    const lon = clampVal(lon0 + dLons[idx] * scale, INNER_LON_MIN, INNER_LON_MAX);
    return {
      ...wp,
      latitude: Number(lat.toFixed(6)),
      longitude: Number(lon.toFixed(6)),
      altitude_m: normalizeAltToMapRange(wp.altitude_m),
    };
  });
}

export interface Khoi1SafetyConfig {
  id: string;
  code: string;
  name: string;
  horizontalSeparationM: number;
  verticalSeparationM: number;
  timeBufferSec: number;
  maxAllowedAltitudeM: number;
  autoApproveMaxAltitudeM: number;
  allowAutoApproveGreenZone: boolean;
  requireCertForRestricted: boolean;
  description?: string | null;
}

export interface Khoi1DroneInfo {
  droneId: string;
  serialNumber: string;
  uvin?: string | null;
  registrationStatus?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'REVOKED' | null;
  model?: string | null;
  droneType?: string | null;
  ownerName?: string | null;
}

export interface Khoi1CrewInfo {
  id: string;
  operatorId?: string | null;
  operatorName?: string | null;
  fullName: string;
  certificateCode?: string | null;
  certificateType?: string | null;
  certificateExpiry?: string | null;
  verificationStatus?: string | null;
}

function pickString(raw: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function normalizeDroneType(rawVal: unknown): UAVType | undefined {
  if (typeof rawVal !== 'string') return undefined;
  const upper = rawVal.trim().toUpperCase();
  if (upper === 'MULTIROTOR' || upper === 'FIXED_WING' || upper === 'VTOL' || upper === 'HYBRID') {
    return upper;
  }
  return undefined;
}

function normalizeAltitudeRef(rawVal: unknown): AltitudeReference {
  if (rawVal === 'AMSL' || rawVal === 'MSL') return 'MSL';
  if (rawVal === 'WGS84') return 'WGS84';
  return 'AGL';
}

/**
 * Resolves the Khối 1 (SkyPermit UTM Ops) flight plans endpoint URL.
 * Prefers VITE_KHOI1_PLANS_URL when set, otherwise derives `<origin>/api/integration/flight-plans`
 * from the configured Khối 1 outbound URL.
 */
export function resolveKhoi1Endpoint(subPath: string, vuongOutboundUrl?: string): string {
  const fallbackOrigin = 'http://localhost:8080';
  if (!vuongOutboundUrl || vuongOutboundUrl.trim().length === 0) {
    return `${fallbackOrigin}${subPath}`;
  }
  try {
    const parsed = new URL(vuongOutboundUrl);
    return `${parsed.origin}${subPath}`;
  } catch {
    return `${fallbackOrigin}${subPath}`;
  }
}

export function resolveKhoi1PlansUrl(vuongOutboundUrl?: string): string {
  const envUrl = import.meta.env.VITE_KHOI1_PLANS_URL as string | undefined;
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.trim();
  }
  return resolveKhoi1Endpoint('/api/integration/flight-plans', vuongOutboundUrl);
}

/**
 * Normalizes a Khối 1 `/api/integration/flight-plans` JSON entry into Khối 4's `FlightPlan` contract.
 * Maps Khối 1 `APPROVED` status to `SCHEDULED`, drops `PENDING`/`REJECTED` plans, and rejects routes
 * with fewer than 2 valid WGS84 waypoints.
 */
export function normalizeKhoi1FlightPlan(raw: Record<string, unknown>): FlightPlan | null {
  if (!raw || typeof raw !== 'object') return null;

  const planId = pickString(raw, 'plan_id', 'planId', 'flightId', 'id');
  const uavId = pickString(raw, 'uav_id', 'uavId', 'droneId', 'serialNumber', 'callsign');
  if (!planId || !uavId) return null;

  const rawStatus = (pickString(raw, 'status') || 'APPROVED').toUpperCase();
  let status: FlightPlan['status'];
  if (rawStatus === 'APPROVED' || rawStatus === 'SCHEDULED') {
    status = 'SCHEDULED';
  } else if (rawStatus === 'ACTIVE' || rawStatus === 'COMPLETED' || rawStatus === 'CANCELLED') {
    status = rawStatus;
  } else {
    // PENDING, REJECTED, or unknown non-approved plans must not enter airspace monitoring.
    return null;
  }

  const rawWps = Array.isArray(raw.waypoints) ? raw.waypoints : [];
  const rawProfile =
    raw.uav_profile && typeof raw.uav_profile === 'object'
      ? (raw.uav_profile as Record<string, unknown>)
      : raw.performanceProfile && typeof raw.performanceProfile === 'object'
      ? (raw.performanceProfile as Record<string, unknown>)
      : undefined;

  const maxSpeed = Number(rawProfile?.max_speed_mps ?? rawProfile?.maxSpeedMps ?? 14);
  const defaultSpeed = Number.isFinite(maxSpeed) && maxSpeed > 0 ? maxSpeed : 14;

  const depUtc =
    pickString(raw, 'departure_time_utc', 'departureTimeUtc', 'startTime') || new Date().toISOString();
  const arrUtc =
    pickString(raw, 'estimated_arrival_time_utc', 'estimatedArrivalTimeUtc', 'endTime') ||
    new Date(Date.now() + 300_000).toISOString();

  const waypoints: Waypoint4D[] = [];
  rawWps.forEach((wpItem, idx) => {
    if (!wpItem || typeof wpItem !== 'object') return;
    const wp = wpItem as Record<string, unknown>;
    const lat = Number(wp.latitude ?? wp.lat);
    const lon = Number(wp.longitude ?? wp.lng ?? wp.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return;
    }
    const alt = Number(wp.altitude_m ?? wp.altitude ?? 60);
    const plannedSpeed = Number(wp.planned_speed_mps ?? wp.plannedSpeedMps ?? defaultSpeed);
    const plannedTime =
      pickString(wp, 'planned_time_utc', 'plannedTimeUtc', 'time') ||
      (idx === rawWps.length - 1 ? arrUtc : depUtc);

    waypoints.push({
      id: pickString(wp, 'id') || `${planId}-WP-${idx + 1}`,
      name:
        pickString(wp, 'name') ||
        (idx === 0 ? 'Điểm đi' : idx === rawWps.length - 1 ? 'Điểm đến' : `WP-${idx + 1}`),
      latitude: lat,
      longitude: lon,
      altitude_m: Number.isFinite(alt) ? alt : 60,
      planned_speed_mps: Number.isFinite(plannedSpeed) && plannedSpeed > 0 ? plannedSpeed : defaultSpeed,
      planned_time_utc: plannedTime,
    });
  });

  if (waypoints.length < 2) return null;

  const mappedWaypoints = normalizeWaypointsToDaNang3DMap(waypoints, planId);

  const droneType = normalizeDroneType(raw.drone_type ?? raw.droneType);
  const uvin = pickString(raw, 'uvin') ?? null;
  const regRaw = pickString(raw, 'registration_status', 'registrationStatus');
  const registrationStatus =
    regRaw === 'PENDING' || regRaw === 'APPROVED' || regRaw === 'REJECTED' || regRaw === 'REVOKED'
      ? regRaw
      : null;

  const callsign = pickString(raw, 'callsign', 'serialNumber') || uavId;
  const maxFlightTimeMin = Number(rawProfile?.max_flight_time_min ?? rawProfile?.maxFlightTimeMinutes ?? 25);

  const rawCrew =
    raw.crew && typeof raw.crew === 'object' ? (raw.crew as Record<string, unknown>) : undefined;

  return {
    plan_id: planId,
    source: 'UTM_OPS',
    altitude_reference: normalizeAltitudeRef(raw.altitude_reference ?? raw.altitudeReference),
    departure_name: pickString(raw, 'departure_name', 'departureName') ?? null,
    destination_name: pickString(raw, 'destination_name', 'destinationName') ?? null,
    uav_id: uavId,
    callsign,
    operator_id: pickString(raw, 'operator_id', 'operatorId'),
    uvin,
    registration_status: registrationStatus,
    drone_type: droneType ?? null,
    crew_member_id:
      pickString(raw, 'crew_member_id', 'crewMemberId') ??
      (rawCrew ? pickString(rawCrew, 'crew_member_id', 'crewMemberId') : undefined) ??
      null,
    crew_member_name:
      pickString(raw, 'crew_member_name', 'crewMemberName') ??
      (rawCrew ? pickString(rawCrew, 'full_name', 'fullName') : undefined) ??
      null,
    assigned_certificate_code:
      pickString(raw, 'assigned_certificate_code', 'assignedCertificateCode') ??
      (rawCrew ? pickString(rawCrew, 'assigned_certificate_code', 'assignedCertificateCode') : undefined) ??
      null,
    assigned_certificate_type:
      pickString(raw, 'assigned_certificate_type', 'assignedCertificateType') ??
      (rawCrew ? pickString(rawCrew, 'assigned_certificate_type', 'assignedCertificateType') : undefined) ??
      null,
    ...(rawProfile
      ? {
          uav_profile: {
            uav_type: droneType ?? 'MULTIROTOR',
            model_name: callsign,
            dimensions_m: { length: 1.2, wingspan_or_diameter: 1.4, height: 0.45 },
            mtow_kg: 12,
            max_ground_speed_mps: defaultSpeed,
            cruise_speed_mps: Math.max(4, Math.round(defaultSpeed * 0.75)),
            max_climb_rate_mps: 5,
            max_descent_rate_mps: 4,
            max_turn_rate_deg_s: 45,
            max_flight_time_min: Number.isFinite(maxFlightTimeMin) && maxFlightTimeMin > 0 ? maxFlightTimeMin : 25,
          },
        }
      : {}),
    departure_time_utc: depUtc,
    estimated_arrival_time_utc: arrUtc,
    corridor_width_m: 50,
    altitude_corridor_m: 15,
    time_tolerance_s: 10,
    waypoints: mappedWaypoints,
    status,
  };
}

/**
 * Fetches approved/active/completed flight plans directly from Khối 1 (`GET /api/integration/flight-plans`)
 * as a resilient pull fallback alongside the `:8000/ws/flight-plans` push stream.
 */
export async function fetchKhoi1FlightPlans(url?: string): Promise<FlightPlan[]> {
  const targetUrl = url && url.trim().length > 0 ? url : resolveKhoi1PlansUrl();
  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), 3000);

  try {
    const res = await fetch(targetUrl, { signal: controller.signal });
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data)) return [];
    const plans: FlightPlan[] = [];
    for (const item of data) {
      if (item && typeof item === 'object') {
        const normalized = normalizeKhoi1FlightPlan(item as Record<string, unknown>);
        if (normalized) plans.push(normalized);
      }
    }
    return plans;
  } catch {
    return [];
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

function circleToPolygon(
  centerLat: number,
  centerLng: number,
  radiusMeters: number,
  segments = 24
): Array<{ latitude: number; longitude: number }> {
  const earthRadiusM = 6_371_000;
  const latRad = (centerLat * Math.PI) / 180;
  const dLat = (radiusMeters / earthRadiusM) * (180 / Math.PI);
  const dLng = (radiusMeters / (earthRadiusM * Math.max(0.1, Math.cos(latRad)))) * (180 / Math.PI);
  const points: Array<{ latitude: number; longitude: number }> = [];
  for (let i = 0; i < segments; i++) {
    const theta = (2 * Math.PI * i) / segments;
    points.push({
      latitude: Number((centerLat + dLat * Math.sin(theta)).toFixed(6)),
      longitude: Number((centerLng + dLng * Math.cos(theta)).toFixed(6)),
    });
  }
  return points;
}

export function normalizeKhoi1Geozone(raw: Record<string, unknown>): RestrictedZone | null {
  const code = pickString(raw, 'code', 'id');
  const name = pickString(raw, 'name');
  const lat = Number(raw.centerLat);
  const lng = Number(raw.centerLng);
  const radius = Number(raw.radiusMeters);
  if (!code || !name || !Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(radius) || radius <= 0) {
    return null;
  }
  const inBroadDaNang = lat >= 15.95 && lat <= 16.2 && lng >= 108.1 && lng <= 108.35;
  let mappedLat = lat;
  let mappedLng = lng;
  if (!inBroadDaNang) {
    const [b0, b1] = sha256First3Bytes(code);
    mappedLat = Number((16.048 + (b0 / 255) * 0.02).toFixed(6));
    mappedLng = Number((108.216 + (b1 / 255) * 0.02).toFixed(6));
  }
  const zoneType = (pickString(raw, 'zoneType') || 'NFZ').toUpperCase();
  const category = (pickString(raw, 'category') || 'STATIC').toUpperCase();
  const minAlt = Number(raw.minAltitudeM ?? 0);
  const maxAlt = Number(raw.maxAltitudeM ?? 120);
  const mappedType: RestrictedZone['type'] =
    zoneType === 'NFZ'
      ? 'NFZ_AIRPORT'
      : zoneType === 'TFR_UVR'
      ? 'WEATHER_HAZARD'
      : 'CRITICAL_INFRASTRUCTURE';
  const color =
    zoneType === 'NFZ' ? '#ef4444' : zoneType === 'TFR_UVR' ? '#f97316' : '#eab308';

  return {
    zone_id: `K1-${code}`,
    name: `${name} (${zoneType} · ${category})`,
    type: mappedType,
    min_altitude_m: Number.isFinite(minAlt) ? minAlt : 0,
    max_altitude_m: Number.isFinite(maxAlt) ? maxAlt : 120,
    boundary: circleToPolygon(mappedLat, mappedLng, radius),
    color,
    active: raw.active !== false,
    notes: pickString(raw, 'description') || `Đồng bộ từ Khối 1 (${code})`,
  };
}

async function fetchJsonArray(url: string): Promise<Array<Record<string, unknown>>> {
  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return [];
    const data = (await res.json()) as unknown;
    return Array.isArray(data)
      ? data.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      : [];
  } catch {
    return [];
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

export async function fetchKhoi1Geozones(vuongOutboundUrl?: string): Promise<RestrictedZone[]> {
  const items = await fetchJsonArray(resolveKhoi1Endpoint('/api/integration/geozones', vuongOutboundUrl));
  return items.map(normalizeKhoi1Geozone).filter((z): z is RestrictedZone => z !== null);
}

export async function fetchKhoi1SafetyConfigs(vuongOutboundUrl?: string): Promise<Khoi1SafetyConfig[]> {
  const items = await fetchJsonArray(resolveKhoi1Endpoint('/api/integration/safety-configs', vuongOutboundUrl));
  return items.map((r) => ({
    id: String(r.id ?? ''),
    code: String(r.code ?? ''),
    name: String(r.name ?? ''),
    horizontalSeparationM: Number(r.horizontalSeparationM ?? 50),
    verticalSeparationM: Number(r.verticalSeparationM ?? 20),
    timeBufferSec: Number(r.timeBufferSec ?? 60),
    maxAllowedAltitudeM: Number(r.maxAllowedAltitudeM ?? 120),
    autoApproveMaxAltitudeM: Number(r.autoApproveMaxAltitudeM ?? 50),
    allowAutoApproveGreenZone: Boolean(r.allowAutoApproveGreenZone ?? true),
    requireCertForRestricted: Boolean(r.requireCertForRestricted ?? true),
    description: typeof r.description === 'string' ? r.description : null,
  }));
}

export async function fetchKhoi1Drones(vuongOutboundUrl?: string): Promise<Khoi1DroneInfo[]> {
  const items = await fetchJsonArray(resolveKhoi1Endpoint('/api/integration/drones', vuongOutboundUrl));
  return items
    .map((r) => ({
      droneId: String(r.droneId ?? ''),
      serialNumber: String(r.serialNumber ?? ''),
      uvin: typeof r.uvin === 'string' ? r.uvin : null,
      registrationStatus: (typeof r.registrationStatus === 'string'
        ? r.registrationStatus
        : null) as Khoi1DroneInfo['registrationStatus'],
      model: typeof r.model === 'string' ? r.model : null,
      droneType: typeof r.droneType === 'string' ? r.droneType : null,
      ownerName: typeof r.ownerName === 'string' ? r.ownerName : null,
    }))
    .filter((d) => d.serialNumber.length > 0);
}

export async function fetchKhoi1Crew(vuongOutboundUrl?: string): Promise<Khoi1CrewInfo[]> {
  const items = await fetchJsonArray(resolveKhoi1Endpoint('/api/integration/crew', vuongOutboundUrl));
  return items
    .map((r) => ({
      id: String(r.id ?? ''),
      operatorId: typeof r.operatorId === 'string' ? r.operatorId : null,
      operatorName: typeof r.operatorName === 'string' ? r.operatorName : null,
      fullName: String(r.fullName ?? ''),
      certificateCode: typeof r.certificateCode === 'string' ? r.certificateCode : null,
      certificateType: typeof r.certificateType === 'string' ? r.certificateType : null,
      certificateExpiry: typeof r.certificateExpiry === 'string' ? r.certificateExpiry : null,
      verificationStatus: typeof r.verificationStatus === 'string' ? r.verificationStatus : null,
    }))
    .filter((m) => m.id.length > 0 && m.fullName.length > 0);
}
