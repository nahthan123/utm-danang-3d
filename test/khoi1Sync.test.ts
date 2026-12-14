import { describe, expect, it } from 'vitest';
import { normalizeKhoi1FlightPlan } from '../src/services/dispatch/Khoi1SyncService';
import { TelemetrySynchronizer } from '../src/services/synchronizer/TelemetrySynchronizer';
import { UAVTelemetryMessage } from '../src/types/telemetry';

describe('Khối 1 Sync Normalization & UVIN Matching', () => {
  it('normalizes Khối 1 APPROVED -> SCHEDULED, AMSL -> MSL, HYBRID drone_type, UVIN & crew metadata', () => {
    const normalized = normalizeKhoi1FlightPlan({
      plan_id: 'plan-k1-001',
      uav_id: '11111111-2222-3333-4444-555555555555',
      callsign: 'UAV-DN-HYBRID-01',
      uvin: 'VN-UAV-DN-009',
      registration_status: 'APPROVED',
      drone_type: 'HYBRID',
      crew_member_id: '99999999-8888-7777-6666-555555555555',
      crew_member_name: 'Nguyen Van An',
      assigned_certificate_code: 'CAAV-RPAS-2026-01',
      assigned_certificate_type: 'BVLOS',
      status: 'APPROVED',
      altitude_reference: 'AMSL',
      departure_name: 'Cầu Rồng',
      destination_name: 'Bãi biển Mỹ Khê',
      departure_time_utc: '2027-01-01T02:00:00Z',
      estimated_arrival_time_utc: '2027-01-01T02:10:00Z',
      uav_profile: { max_speed_mps: 18, max_flight_time_min: 35 },
      waypoints: [
        { latitude: 16.0608, longitude: 108.2271, altitude: 65, time: '2027-01-01T02:00:00Z' },
        { lat: 16.0612, lng: 108.2395, altitude_m: 65, planned_time_utc: '2027-01-01T02:10:00Z' },
      ],
    });

    expect(normalized).not.toBeNull();
    expect(normalized?.status).toBe('SCHEDULED');
    expect(normalized?.altitude_reference).toBe('MSL');
    expect(normalized?.drone_type).toBe('HYBRID');
    expect(normalized?.uav_profile?.uav_type).toBe('HYBRID');
    expect(normalized?.uvin).toBe('VN-UAV-DN-009');
    expect(normalized?.crew_member_name).toBe('Nguyen Van An');
    expect(normalized?.assigned_certificate_code).toBe('CAAV-RPAS-2026-01');
    expect(normalized?.waypoints).toHaveLength(2);
    expect(normalized?.waypoints[1].longitude).toBe(108.2395);
  });

  it('ignores PENDING/REJECTED plans and routes with fewer than 2 valid waypoints', () => {
    const base = {
      plan_id: 'plan-k1-ignore',
      uav_id: 'UAV-X',
      waypoints: [
        { latitude: 16.06, longitude: 108.22, altitude_m: 60 },
        { latitude: 16.07, longitude: 108.23, altitude_m: 60 },
      ],
    };

    expect(normalizeKhoi1FlightPlan({ ...base, status: 'PENDING' })).toBeNull();
    expect(normalizeKhoi1FlightPlan({ ...base, status: 'REJECTED' })).toBeNull();
    expect(
      normalizeKhoi1FlightPlan({
        ...base,
        status: 'APPROVED',
        waypoints: [{ latitude: 16.06, longitude: 108.22, altitude_m: 60 }],
      })
    ).toBeNull();
  });

  it('links live telemetry transmitted using FlightPlan.uvin and computes 4D corridor deviation', () => {
    const plan = normalizeKhoi1FlightPlan({
      plan_id: 'plan-k1-uvin',
      uav_id: 'uuid-drone-001',
      callsign: 'SERIAL-001',
      uvin: 'VN-UAV-DN-777',
      status: 'ACTIVE',
      altitude_reference: 'AGL',
      departure_time_utc: '2027-01-01T02:00:00Z',
      estimated_arrival_time_utc: '2027-01-01T02:10:00Z',
      waypoints: [
        { latitude: 16.06, longitude: 108.22, altitude_m: 60, time: '2027-01-01T02:00:00Z' },
        { latitude: 16.06, longitude: 108.23, altitude_m: 60, time: '2027-01-01T02:10:00Z' },
      ],
    });
    expect(plan).not.toBeNull();

    const sync = new TelemetrySynchronizer();
    const telemetry: UAVTelemetryMessage = {
      schema_version: '1.0',
      type: 'uav.telemetry',
      sequence: 1,
      timestamp: '2027-01-01T02:00:00Z',
      uav_id: 'VN-UAV-DN-777',
      flight_plan_id: 'plan-k1-uvin',
      status: 'FLYING',
      position: { latitude: 16.06, longitude: 108.22, altitude_m: 60, altitude_reference: 'AGL' },
      velocity: { ground_speed_mps: 10, heading_deg: 90 },
    };

    const { state } = sync.processTelemetry(telemetry, undefined, plan!);
    expect(state.plan_deviation).toBeDefined();
    expect(state.plan_deviation?.within_corridor).toBe(true);
    expect(state.plan_deviation?.cross_track_error_m).toBe(0);
  });
});
