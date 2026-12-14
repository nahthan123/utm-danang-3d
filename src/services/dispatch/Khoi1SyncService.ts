import { AltitudeReference, FlightPlan, UAVType, Waypoint4D } from '../../types/telemetry';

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
export function resolveKhoi1PlansUrl(vuongOutboundUrl?: string): string {
  const envUrl = import.meta.env.VITE_KHOI1_PLANS_URL as string | undefined;
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.trim();
  }
  const fallbackOrigin = 'http://localhost:8080';
  if (!vuongOutboundUrl || vuongOutboundUrl.trim().length === 0) {
    return `${fallbackOrigin}/api/integration/flight-plans`;
  }
  try {
    const parsed = new URL(vuongOutboundUrl);
    return `${parsed.origin}/api/integration/flight-plans`;
  } catch {
    return `${fallbackOrigin}/api/integration/flight-plans`;
  }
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

  const droneType = normalizeDroneType(raw.drone_type ?? raw.droneType);
  const uvin = pickString(raw, 'uvin') ?? null;
  const regRaw = pickString(raw, 'registration_status', 'registrationStatus');
  const registrationStatus =
    regRaw === 'PENDING' || regRaw === 'APPROVED' || regRaw === 'REJECTED' || regRaw === 'REVOKED'
      ? regRaw
      : null;

  const callsign = pickString(raw, 'callsign', 'serialNumber') || uavId;
  const maxFlightTimeMin = Number(rawProfile?.max_flight_time_min ?? rawProfile?.maxFlightTimeMinutes ?? 25);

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
    crew_member_id: pickString(raw, 'crew_member_id', 'crewMemberId') ?? null,
    crew_member_name: pickString(raw, 'crew_member_name', 'crewMemberName') ?? null,
    assigned_certificate_code:
      pickString(raw, 'assigned_certificate_code', 'assignedCertificateCode') ?? null,
    assigned_certificate_type:
      pickString(raw, 'assigned_certificate_type', 'assignedCertificateType') ?? null,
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
    waypoints,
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
