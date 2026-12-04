import { describe, expect, it } from 'vitest';
import { FlightPlan } from '../src/types/telemetry';
import {
  buildRouteMilestones,
  computeLiveRouteSplit,
  computeTurnInstruction,
  createTopDownProjector,
} from '../src/features/userView/userRouteGeometry';

const multiTurnPlan: FlightPlan = {
  plan_id: 'plan-turn-001',
  uav_id: 'uav-turn-001',
  callsign: 'UAV-GRAB-01',
  departure_time_utc: '2026-11-30T10:00:00Z',
  estimated_arrival_time_utc: '2026-11-30T10:12:00Z',
  altitude_reference: 'AGL',
  corridor_width_m: 50,
  altitude_corridor_m: 15,
  time_tolerance_s: 10,
  status: 'ACTIVE',
  source: 'UTM_OPS',
  departure_name: 'Cầu Rồng',
  destination_name: 'Công viên Bạch Đằng',
  waypoints: [
    {
      id: 'wp-1',
      name: 'Điểm A',
      latitude: 16.0612,
      longitude: 108.2245,
      altitude_m: 50,
      planned_time_utc: '2026-11-30T10:00:00Z',
    },
    {
      id: 'wp-2',
      name: 'Cầu Rồng Đông',
      latitude: 16.0612,
      longitude: 108.2295, // heading ~90 deg (East)
      altitude_m: 90, // climb +40m
      planned_time_utc: '2026-11-30T10:04:00Z',
    },
    {
      id: 'wp-3',
      name: 'Bờ Đông Bắc',
      latitude: 16.0662,
      longitude: 108.2295, // heading ~0 deg (North) -> LEFT 90 deg
      altitude_m: 90, // level
      planned_time_utc: '2026-11-30T10:08:00Z',
    },
    {
      id: 'wp-4',
      name: 'Điểm B',
      latitude: 16.0662,
      longitude: 108.2345, // heading ~90 deg (East) -> RIGHT 90 deg
      altitude_m: 65, // descend -25m
      planned_time_utc: '2026-11-30T10:12:00Z',
    },
  ],
};

describe('userRouteGeometry', () => {
  it('detects LEFT, RIGHT, and STRAIGHT turns accurately including 0/360 wrap-around', () => {
    expect(computeTurnInstruction(90, 0).direction).toBe('LEFT');
    expect(computeTurnInstruction(90, 0).angleDeg).toBe(90);

    expect(computeTurnInstruction(0, 90).direction).toBe('RIGHT');
    expect(computeTurnInstruction(0, 90).angleDeg).toBe(90);

    expect(computeTurnInstruction(350, 10).direction).toBe('RIGHT');
    expect(computeTurnInstruction(350, 10).angleDeg).toBe(20);

    expect(computeTurnInstruction(10, 350).direction).toBe('LEFT');
    expect(computeTurnInstruction(10, 350).angleDeg).toBe(20);

    expect(computeTurnInstruction(90, 96).direction).toBe('STRAIGHT');
  });

  it('builds timestamped altitude-change and turn milestones along the route', () => {
    const milestones = buildRouteMilestones(multiTurnPlan);
    expect(milestones).toHaveLength(4);

    expect(milestones[0].code).toBe('A');
    expect(milestones[0].altitudeAction).toBe('START');
    expect(milestones[0].turnDirection).toBe('START');

    expect(milestones[1].altitudeAction).toBe('CLIMB');
    expect(milestones[1].altitudeDeltaM).toBe(40);
    expect(milestones[1].turnDirection).toBe('LEFT');

    expect(milestones[2].altitudeAction).toBe('LEVEL');
    expect(milestones[2].turnDirection).toBe('RIGHT');

    expect(milestones[3].code).toBe('B');
    expect(milestones[3].altitudeAction).toBe('DESCEND');
    expect(milestones[3].altitudeDeltaM).toBe(-25);
    expect(milestones[3].turnDirection).toBe('END');
    expect(milestones[3].progressPercent).toBe(100);
  });

  it('projects waypoints cleanly inside the SVG viewport bounds', () => {
    const projector = createTopDownProjector(multiTurnPlan.waypoints, 920, 440, 70);
    for (const wp of multiTurnPlan.waypoints) {
      const pt = projector.projectLatLon(wp.latitude, wp.longitude);
      expect(pt.x).toBeGreaterThanOrEqual(40);
      expect(pt.x).toBeLessThanOrEqual(880);
      expect(pt.y).toBeGreaterThanOrEqual(40);
      expect(pt.y).toBeLessThanOrEqual(400);
    }
  });

  it('splits live route into completed vs remaining and reports upcoming turn', () => {
    // Halfway along segment 0 (wp-1 -> wp-2)
    const midLat = 16.0612;
    const midLon = (108.2245 + 108.2295) / 2;
    const split = computeLiveRouteSplit(multiTurnPlan, midLat, midLon);

    expect(split.segmentIndex).toBe(0);
    expect(split.progressPercent).toBeGreaterThan(10);
    expect(split.progressPercent).toBeLessThan(30);
    expect(split.completedCoords.length).toBe(2);
    expect(split.remainingCoords.length).toBe(4);
    expect(split.upcomingTurn?.direction).toBe('LEFT');
    expect(split.upcomingActionLabel).toContain('Rẽ trái');
  });
});
