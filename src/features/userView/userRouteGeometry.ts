import { FlightPlan } from '../../types/telemetry';
import {
  calculateBearingDeg,
  DANANG_ENU_ORIGIN,
  haversineDistanceMeters,
  wgs84ToEnu,
} from '../../utils/coordinates';

export type TurnDirection = 'STRAIGHT' | 'LEFT' | 'RIGHT';
export type AltitudeAction = 'START' | 'CLIMB' | 'DESCEND' | 'LEVEL';

export interface TurnInstruction {
  direction: TurnDirection;
  angleDeg: number;
  label: string;
}

export interface RouteMilestone {
  index: number;
  code: string;
  name: string;
  latitude: number;
  longitude: number;
  altitudeM: number;
  timeMs: number;
  timeUtc: string;
  timeLabel: string;
  altitudeDeltaM: number;
  altitudeAction: AltitudeAction;
  turnDirection: TurnDirection | 'START' | 'END';
  turnAngleDeg: number;
  turnLabel: string;
  segmentDistanceM: number;
  cumDistanceM: number;
  progressPercent: number;
}

export interface TopDownPoint {
  x: number;
  y: number;
}

export interface TopDownProjector {
  width: number;
  height: number;
  scalePxPerMeter: number;
  projectLatLon: (lat: number, lon: number) => TopDownPoint;
  projectEnu: (xEast: number, yNorth: number) => TopDownPoint;
  metersToPx: (meters: number) => number;
}

export interface LiveRouteSplit {
  progressPercent: number;
  segmentIndex: number;
  projLat: number;
  projLon: number;
  completedCoords: Array<{ latitude: number; longitude: number }>;
  remainingCoords: Array<{ latitude: number; longitude: number }>;
  upcomingActionLabel: string;
  upcomingTurn: TurnInstruction | null;
}

export function formatTimeShortLocal(ms: number): string {
  if (!Number.isFinite(ms)) return '--:--:--';
  return new Date(ms).toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/**
 * Classifies turn direction and angle between incoming and outgoing segment bearings.
 */
export function computeTurnInstruction(prevBearingDeg: number, nextBearingDeg: number): TurnInstruction {
  const signedDelta = ((nextBearingDeg - prevBearingDeg + 540) % 360) - 180;
  const absAngle = Math.round(Math.abs(signedDelta));
  if (absAngle < 15) {
    return { direction: 'STRAIGHT', angleDeg: absAngle, label: 'Bay thẳng' };
  }
  if (signedDelta < 0) {
    return { direction: 'LEFT', angleDeg: absAngle, label: `Rẽ trái ${absAngle}°` };
  }
  return { direction: 'RIGHT', angleDeg: absAngle, label: `Rẽ phải ${absAngle}°` };
}

/**
 * Extracts timestamped altitude-change and turn milestones along a 4D flight plan.
 */
export function buildRouteMilestones(plan: FlightPlan): RouteMilestone[] {
  const wps = plan.waypoints || [];
  if (wps.length === 0) return [];

  const depMs = Date.parse(plan.departure_time_utc || wps[0].planned_time_utc || '');
  const arrMs = Date.parse(plan.estimated_arrival_time_utc || wps[wps.length - 1].planned_time_utc || '');
  const hasWindow = Number.isFinite(depMs) && Number.isFinite(arrMs) && arrMs > depMs;

  const segDists: number[] = [];
  const cumDists: number[] = [0];
  let totalDist = 0;
  for (let i = 1; i < wps.length; i++) {
    const d = haversineDistanceMeters(
      wps[i - 1].latitude,
      wps[i - 1].longitude,
      wps[i].latitude,
      wps[i].longitude
    );
    segDists.push(d);
    totalDist += d;
    cumDists.push(totalDist);
  }

  return wps.map((wp, i) => {
    const parsedTime = Date.parse(wp.planned_time_utc || '');
    let timeMs = parsedTime;
    if (!Number.isFinite(timeMs)) {
      if (hasWindow) {
        const frac = totalDist > 0 ? cumDists[i] / totalDist : i / Math.max(1, wps.length - 1);
        timeMs = depMs + frac * (arrMs - depMs);
      } else {
        timeMs = Date.now() + i * 60_000;
      }
    }

    const altDelta =
      i === 0 ? 0 : Math.round((wp.altitude_m - wps[i - 1].altitude_m) * 10) / 10;
    const altitudeAction: AltitudeAction =
      i === 0
        ? 'START'
        : altDelta >= 1.5
          ? 'CLIMB'
          : altDelta <= -1.5
            ? 'DESCEND'
            : 'LEVEL';

    let turnDirection: TurnDirection | 'START' | 'END' = 'STRAIGHT';
    let turnAngleDeg = 0;
    let turnLabel = 'Bay thẳng';

    if (i === 0) {
      turnDirection = 'START';
      turnLabel = 'Xuất phát';
    } else if (i === wps.length - 1) {
      turnDirection = 'END';
      turnLabel = 'Về đích';
    } else {
      const inBearing = calculateBearingDeg(
        wps[i - 1].latitude,
        wps[i - 1].longitude,
        wp.latitude,
        wp.longitude
      );
      const outBearing = calculateBearingDeg(
        wp.latitude,
        wp.longitude,
        wps[i + 1].latitude,
        wps[i + 1].longitude
      );
      const turn = computeTurnInstruction(inBearing, outBearing);
      turnDirection = turn.direction;
      turnAngleDeg = turn.angleDeg;
      turnLabel = turn.label;
    }

    const code = i === 0 ? 'A' : i === wps.length - 1 ? 'B' : String(i + 1);
    const defaultName = i === 0 ? (plan.departure_name || 'Điểm A') : i === wps.length - 1 ? (plan.destination_name || 'Điểm B') : `Nút ${i + 1}`;
    const progressPercent =
      totalDist > 0
        ? Math.round((cumDists[i] / totalDist) * 1000) / 10
        : Math.round((i / Math.max(1, wps.length - 1)) * 1000) / 10;

    return {
      index: i,
      code,
      name: wp.name && !/^WP \d+$/i.test(wp.name) ? wp.name : defaultName,
      latitude: wp.latitude,
      longitude: wp.longitude,
      altitudeM: Math.round(wp.altitude_m * 10) / 10,
      timeMs,
      timeUtc: new Date(timeMs).toISOString(),
      timeLabel: formatTimeShortLocal(timeMs),
      altitudeDeltaM: altDelta,
      altitudeAction,
      turnDirection,
      turnAngleDeg,
      turnLabel,
      segmentDistanceM: i === 0 ? 0 : Math.round(segDists[i - 1]),
      cumDistanceM: Math.round(cumDists[i]),
      progressPercent,
    };
  });
}

/**
 * Creates a metric top-down ENU -> SVG viewport projector around the route bounding box.
 */
export function createTopDownProjector(
  points: Array<{ latitude: number; longitude: number }>,
  width: number,
  height: number,
  padding = 64
): TopDownProjector {
  const enuPts = points.map((p) => wgs84ToEnu(p.latitude, p.longitude, 0, DANANG_ENU_ORIGIN));

  let minX = -350;
  let maxX = 450;
  let minY = -200;
  let maxY = 650;

  if (enuPts.length > 0) {
    minX = Math.min(...enuPts.map((p) => p.x));
    maxX = Math.max(...enuPts.map((p) => p.x));
    minY = Math.min(...enuPts.map((p) => p.y));
    maxY = Math.max(...enuPts.map((p) => p.y));
  }

  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const spanX = Math.max(620, (maxX - minX) * 1.28);
  const spanY = Math.max(460, (maxY - minY) * 1.28);

  const availW = Math.max(100, width - padding * 2);
  const availH = Math.max(100, height - padding * 2);
  const scalePxPerMeter = Math.min(availW / spanX, availH / spanY);

  const projectEnu = (xEast: number, yNorth: number): TopDownPoint => ({
    x: width / 2 + (xEast - centerX) * scalePxPerMeter,
    y: height / 2 - (yNorth - centerY) * scalePxPerMeter,
  });

  const projectLatLon = (lat: number, lon: number): TopDownPoint => {
    const enu = wgs84ToEnu(lat, lon, 0, DANANG_ENU_ORIGIN);
    return projectEnu(enu.x, enu.y);
  };

  return {
    width,
    height,
    scalePxPerMeter,
    projectLatLon,
    projectEnu,
    metersToPx: (meters: number) => meters * scalePxPerMeter,
  };
}

/**
 * Splits the planned route into completed vs remaining polylines from an observed/replayed UAV position.
 */
export function computeLiveRouteSplit(
  plan: FlightPlan,
  lat: number,
  lon: number
): LiveRouteSplit {
  const wps = plan.waypoints || [];
  if (wps.length < 2) {
    return {
      progressPercent: 0,
      segmentIndex: 0,
      projLat: lat,
      projLon: lon,
      completedCoords: wps.map((w) => ({ latitude: w.latitude, longitude: w.longitude })),
      remainingCoords: [],
      upcomingActionLabel: 'Đích B',
      upcomingTurn: null,
    };
  }

  const enuWps = wps.map((w) => wgs84ToEnu(w.latitude, w.longitude, 0, DANANG_ENU_ORIGIN));
  const enuP = wgs84ToEnu(lat, lon, 0, DANANG_ENU_ORIGIN);

  const segLengths: number[] = [];
  let totalDist = 0;
  for (let i = 0; i < enuWps.length - 1; i++) {
    const len = Math.hypot(enuWps[i + 1].x - enuWps[i].x, enuWps[i + 1].y - enuWps[i].y);
    segLengths.push(len);
    totalDist += len;
  }

  let bestSeg = 0;
  let bestT = 0;
  let bestDistSq = Infinity;

  for (let i = 0; i < enuWps.length - 1; i++) {
    const ax = enuWps[i].x;
    const ay = enuWps[i].y;
    const dx = enuWps[i + 1].x - ax;
    const dy = enuWps[i + 1].y - ay;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq > 1e-4 ? Math.min(1, Math.max(0, ((enuP.x - ax) * dx + (enuP.y - ay) * dy) / lenSq)) : 0;
    const px = ax + t * dx;
    const py = ay + t * dy;
    const distSq = (enuP.x - px) ** 2 + (enuP.y - py) ** 2;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestSeg = i;
      bestT = t;
    }
  }

  let coveredDist = 0;
  for (let i = 0; i < bestSeg; i++) {
    coveredDist += segLengths[i];
  }
  coveredDist += bestT * segLengths[bestSeg];

  const projLat = wps[bestSeg].latitude + bestT * (wps[bestSeg + 1].latitude - wps[bestSeg].latitude);
  const projLon = wps[bestSeg].longitude + bestT * (wps[bestSeg + 1].longitude - wps[bestSeg].longitude);
  const progressPercent =
    totalDist > 0 ? Math.min(100, Math.max(0, Math.round((coveredDist / totalDist) * 1000) / 10)) : 0;

  const completedCoords = [
    ...wps.slice(0, bestSeg + 1).map((w) => ({ latitude: w.latitude, longitude: w.longitude })),
    { latitude: projLat, longitude: projLon },
  ];
  const remainingCoords = [
    { latitude: projLat, longitude: projLon },
    ...wps.slice(bestSeg + 1).map((w) => ({ latitude: w.latitude, longitude: w.longitude })),
  ];

  let upcomingTurn: TurnInstruction | null = null;
  let upcomingActionLabel = `Tới ${plan.destination_name || 'Điểm B'}`;

  if (bestSeg + 1 < wps.length - 1) {
    const b1 = calculateBearingDeg(
      wps[bestSeg].latitude,
      wps[bestSeg].longitude,
      wps[bestSeg + 1].latitude,
      wps[bestSeg + 1].longitude
    );
    const b2 = calculateBearingDeg(
      wps[bestSeg + 1].latitude,
      wps[bestSeg + 1].longitude,
      wps[bestSeg + 2].latitude,
      wps[bestSeg + 2].longitude
    );
    upcomingTurn = computeTurnInstruction(b1, b2);
    const distToCorner = Math.round((1 - bestT) * segLengths[bestSeg]);
    upcomingActionLabel = `${upcomingTurn.label} sau ${distToCorner}m`;
  } else {
    const distToDest = Math.round((1 - bestT) * segLengths[bestSeg]);
    upcomingActionLabel = `Còn ${distToDest}m tới đích B`;
  }

  return {
    progressPercent,
    segmentIndex: bestSeg,
    projLat,
    projLon,
    completedCoords,
    remainingCoords,
    upcomingActionLabel,
    upcomingTurn,
  };
}
