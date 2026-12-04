import { FlightPlan, Waypoint4D } from '../../types/telemetry';
import { calculateBearingDeg, haversineDistanceMeters } from '../../utils/coordinates';

export interface FlightPlanSummary {
  plan_id: string;
  departure_name: string;
  destination_name: string;
  departure_ms: number;
  arrival_ms: number;
  duration_seconds: number;
  total_distance_m: number;
  avg_speed_mps: number;
}

export interface PlannedPositionAtTime {
  plan_id: string;
  uav_id: string;
  callsign: string;
  at_utc: string;
  status_at_time: 'BEFORE_DEPARTURE' | 'IN_FLIGHT' | 'AFTER_ARRIVAL';
  latitude: number;
  longitude: number;
  altitude_m: number;
  heading_deg: number;
  progress_percent: number;
  elapsed_seconds: number;
  remaining_seconds: number;
  duration_seconds: number;
  total_distance_m: number;
  active_segment_index: number;
  from_waypoint_name: string;
  to_waypoint_name: string;
}

export interface FlightPlanSamplePoint {
  sample_time_utc: string;
  offset_seconds: number;
  latitude: number;
  longitude: number;
  altitude_m: number;
  progress_percent: number;
  distance_from_start_m: number;
}

interface ResolvedWaypoint {
  wp: Waypoint4D;
  timeMs: number;
  cumulativeDistM: number;
}

function resolvePlanWaypoints(plan: FlightPlan): {
  summary: FlightPlanSummary;
  points: ResolvedWaypoint[];
} | null {
  if (!plan.waypoints || plan.waypoints.length < 2) return null;

  const departureMs = Date.parse(plan.departure_time_utc || plan.waypoints[0].planned_time_utc);
  const arrivalMs = Date.parse(
    plan.estimated_arrival_time_utc || plan.waypoints[plan.waypoints.length - 1].planned_time_utc
  );
  if (!Number.isFinite(departureMs) || !Number.isFinite(arrivalMs) || arrivalMs <= departureMs) {
    return null;
  }

  let totalDistanceM = 0;
  const cumulativeDists: number[] = [0];
  for (let i = 1; i < plan.waypoints.length; i++) {
    const prev = plan.waypoints[i - 1];
    const curr = plan.waypoints[i];
    totalDistanceM += haversineDistanceMeters(prev.latitude, prev.longitude, curr.latitude, curr.longitude);
    cumulativeDists.push(totalDistanceM);
  }

  const durationSeconds = Math.max(0, (arrivalMs - departureMs) / 1000);
  const avgSpeedMps = durationSeconds > 0 ? totalDistanceM / durationSeconds : 0;

  const rawTimes = plan.waypoints.map((wp) => Date.parse(wp.planned_time_utc));
  const hasAllValidTimes =
    rawTimes.every((t) => Number.isFinite(t)) &&
    rawTimes.every((t, idx) => idx === 0 || t >= rawTimes[idx - 1]);

  const points: ResolvedWaypoint[] = plan.waypoints.map((wp, idx) => {
    let timeMs: number;
    if (hasAllValidTimes) {
      timeMs = rawTimes[idx];
    } else if (totalDistanceM > 0) {
      timeMs = departureMs + (cumulativeDists[idx] / totalDistanceM) * (arrivalMs - departureMs);
    } else {
      timeMs = departureMs + (idx / (plan.waypoints.length - 1)) * (arrivalMs - departureMs);
    }
    return {
      wp,
      timeMs,
      cumulativeDistM: cumulativeDists[idx],
    };
  });

  const firstWp = plan.waypoints[0];
  const lastWp = plan.waypoints[plan.waypoints.length - 1];

  return {
    summary: {
      plan_id: plan.plan_id,
      departure_name: plan.departure_name || firstWp.name || 'Điểm A',
      destination_name: plan.destination_name || lastWp.name || 'Điểm B',
      departure_ms: departureMs,
      arrival_ms: arrivalMs,
      duration_seconds: Math.round(durationSeconds),
      total_distance_m: Math.round(totalDistanceM * 10) / 10,
      avg_speed_mps: Math.round(avgSpeedMps * 10) / 10,
    },
    points,
  };
}

/**
 * Computes total A -> B duration, route distance, and average speed for a 4D flight plan.
 */
export function computeFlightPlanSummary(plan: FlightPlan): FlightPlanSummary | null {
  const resolved = resolvePlanWaypoints(plan);
  return resolved ? resolved.summary : null;
}

/**
 * Linearly interpolates the expected 4D position of a UAV along its planned trajectory at targetTimeMs.
 */
export function interpolatePlannedPositionAt(
  plan: FlightPlan,
  targetTimeMs: number
): PlannedPositionAtTime | null {
  if (!Number.isFinite(targetTimeMs)) return null;
  const resolved = resolvePlanWaypoints(plan);
  if (!resolved) return null;

  const { summary, points } = resolved;
  const startPt = points[0];
  const endPt = points[points.length - 1];
  const atUtc = new Date(targetTimeMs).toISOString();

  if (targetTimeMs <= summary.departure_ms) {
    const heading = calculateBearingDeg(
      startPt.wp.latitude,
      startPt.wp.longitude,
      points[1].wp.latitude,
      points[1].wp.longitude
    );
    return {
      plan_id: plan.plan_id,
      uav_id: plan.uav_id,
      callsign: plan.callsign,
      at_utc: atUtc,
      status_at_time: 'BEFORE_DEPARTURE',
      latitude: startPt.wp.latitude,
      longitude: startPt.wp.longitude,
      altitude_m: startPt.wp.altitude_m,
      heading_deg: Math.round(heading * 10) / 10,
      progress_percent: 0,
      elapsed_seconds: 0,
      remaining_seconds: summary.duration_seconds,
      duration_seconds: summary.duration_seconds,
      total_distance_m: summary.total_distance_m,
      active_segment_index: 0,
      from_waypoint_name: startPt.wp.name,
      to_waypoint_name: points[1].wp.name,
    };
  }

  if (targetTimeMs >= summary.arrival_ms) {
    const prevPt = points[points.length - 2];
    const heading = calculateBearingDeg(
      prevPt.wp.latitude,
      prevPt.wp.longitude,
      endPt.wp.latitude,
      endPt.wp.longitude
    );
    return {
      plan_id: plan.plan_id,
      uav_id: plan.uav_id,
      callsign: plan.callsign,
      at_utc: atUtc,
      status_at_time: 'AFTER_ARRIVAL',
      latitude: endPt.wp.latitude,
      longitude: endPt.wp.longitude,
      altitude_m: endPt.wp.altitude_m,
      heading_deg: Math.round(heading * 10) / 10,
      progress_percent: 100,
      elapsed_seconds: summary.duration_seconds,
      remaining_seconds: 0,
      duration_seconds: summary.duration_seconds,
      total_distance_m: summary.total_distance_m,
      active_segment_index: points.length - 2,
      from_waypoint_name: prevPt.wp.name,
      to_waypoint_name: endPt.wp.name,
    };
  }

  let segIdx = points.length - 2;
  for (let i = 0; i < points.length - 1; i++) {
    if (targetTimeMs >= points[i].timeMs && targetTimeMs <= points[i + 1].timeMs) {
      segIdx = i;
      break;
    }
  }

  const a = points[segIdx];
  const b = points[segIdx + 1];
  const spanMs = b.timeMs - a.timeMs;
  const ratio = spanMs > 0 ? Math.min(1, Math.max(0, (targetTimeMs - a.timeMs) / spanMs)) : 0;

  const latitude = a.wp.latitude + ratio * (b.wp.latitude - a.wp.latitude);
  const longitude = a.wp.longitude + ratio * (b.wp.longitude - a.wp.longitude);
  const altitudeM = a.wp.altitude_m + ratio * (b.wp.altitude_m - a.wp.altitude_m);
  const heading = calculateBearingDeg(a.wp.latitude, a.wp.longitude, b.wp.latitude, b.wp.longitude);

  const elapsedSeconds = Math.round((targetTimeMs - summary.departure_ms) / 1000);
  const remainingSeconds = Math.max(0, summary.duration_seconds - elapsedSeconds);
  const distFromStart = a.cumulativeDistM + ratio * (b.cumulativeDistM - a.cumulativeDistM);
  const progressPercent =
    summary.total_distance_m > 0
      ? Math.round((distFromStart / summary.total_distance_m) * 1000) / 10
      : Math.round(((targetTimeMs - summary.departure_ms) / (summary.arrival_ms - summary.departure_ms)) * 1000) / 10;

  return {
    plan_id: plan.plan_id,
    uav_id: plan.uav_id,
    callsign: plan.callsign,
    at_utc: atUtc,
    status_at_time: 'IN_FLIGHT',
    latitude,
    longitude,
    altitude_m: Math.round(altitudeM * 10) / 10,
    heading_deg: Math.round(heading * 10) / 10,
    progress_percent: Math.min(100, Math.max(0, progressPercent)),
    elapsed_seconds: elapsedSeconds,
    remaining_seconds: remainingSeconds,
    duration_seconds: summary.duration_seconds,
    total_distance_m: summary.total_distance_m,
    active_segment_index: segIdx,
    from_waypoint_name: a.wp.name,
    to_waypoint_name: b.wp.name,
  };
}

/**
 * Generates uniform time-step samples along a 4D flight plan (default 300s = 5 minutes).
 * Always includes departure and exact arrival timestamps.
 */
export function sampleFlightPlanTrajectory(
  plan: FlightPlan,
  intervalSeconds = 300
): FlightPlanSamplePoint[] {
  const resolved = resolvePlanWaypoints(plan);
  if (!resolved) return [];

  const stepSec = Math.min(3600, Math.max(5, Math.round(intervalSeconds)));
  const stepMs = stepSec * 1000;
  const { departure_ms: startMs, arrival_ms: endMs, total_distance_m: totalDist } = resolved.summary;

  const sampleTimes: number[] = [];
  for (let t = startMs; t < endMs; t += stepMs) {
    sampleTimes.push(t);
  }
  sampleTimes.push(endMs);

  return sampleTimes
    .map((tMs) => {
      const pos = interpolatePlannedPositionAt(plan, tMs);
      if (!pos) return null;
      return {
        sample_time_utc: pos.at_utc,
        offset_seconds: pos.elapsed_seconds,
        latitude: pos.latitude,
        longitude: pos.longitude,
        altitude_m: pos.altitude_m,
        progress_percent: pos.progress_percent,
        distance_from_start_m: Math.round((totalDist * pos.progress_percent) / 100),
      };
    })
    .filter((pt): pt is FlightPlanSamplePoint => pt !== null);
}

/**
 * Formats seconds into readable Vietnamese duration text (e.g. "20 phút 00 giây", "1 giờ 05 phút").
 */
export function formatDurationVietnamese(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;

  if (hours > 0) {
    return `${hours} giờ ${String(mins).padStart(2, '0')} phút`;
  }
  if (mins > 0) {
    return `${mins} phút ${String(secs).padStart(2, '0')} giây`;
  }
  return `${secs} giây`;
}
