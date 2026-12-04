import { describe, it, expect } from 'vitest';
import {
  computeFlightPlanSummary,
  formatDurationVietnamese,
  interpolatePlannedPositionAt,
  sampleFlightPlanTrajectory,
} from '../src/services/trajectory/FlightPlanTimeline';
import { FlightPlan } from '../src/types/telemetry';

const samplePlan: FlightPlan = {
  plan_id: 'PLAN-AB-20M',
  uav_id: 'uav-1',
  callsign: 'UAV-AB-01',
  source: 'UTM_OPS',
  altitude_reference: 'AGL',
  departure_name: 'Vertiport Cầu Rồng (A)',
  destination_name: 'Công viên Bạch Đằng (B)',
  departure_time_utc: '2026-12-01T08:00:00Z',
  estimated_arrival_time_utc: '2026-12-01T08:20:00Z',
  corridor_width_m: 50,
  altitude_corridor_m: 15,
  time_tolerance_s: 10,
  status: 'SCHEDULED',
  waypoints: [
    {
      id: 'WP-A',
      name: 'Điểm A',
      latitude: 16.06,
      longitude: 108.22,
      altitude_m: 60,
      planned_speed_mps: 10,
      planned_time_utc: '2026-12-01T08:00:00Z',
    },
    {
      id: 'WP-B',
      name: 'Điểm B',
      latitude: 16.07,
      longitude: 108.23,
      altitude_m: 100,
      planned_speed_mps: 10,
      planned_time_utc: '2026-12-01T08:20:00Z',
    },
  ],
};

describe('FlightPlanTimeline (A->B Duration, 4D Position-at-Time, Periodic Sampling)', () => {
  it('tính chính xác tổng thời lượng A->B, quãng đường và tốc độ trung bình', () => {
    const summary = computeFlightPlanSummary(samplePlan);
    expect(summary).not.toBeNull();
    expect(summary!.duration_seconds).toBe(1200);
    expect(summary!.total_distance_m).toBeGreaterThan(1400);
    expect(summary!.avg_speed_mps).toBeGreaterThan(1.0);
    expect(summary!.departure_name).toBe('Vertiport Cầu Rồng (A)');
    expect(summary!.destination_name).toBe('Công viên Bạch Đằng (B)');
  });

  it('nội suy chính xác vị trí tại t+5p, trước giờ bay, và sau khi hạ cánh', () => {
    const before = interpolatePlannedPositionAt(samplePlan, Date.parse('2026-12-01T07:55:00Z'));
    expect(before!.status_at_time).toBe('BEFORE_DEPARTURE');
    expect(before!.progress_percent).toBe(0);
    expect(before!.latitude).toBeCloseTo(16.06, 6);

    const plus5m = interpolatePlannedPositionAt(samplePlan, Date.parse('2026-12-01T08:05:00Z'));
    expect(plus5m!.status_at_time).toBe('IN_FLIGHT');
    expect(plus5m!.progress_percent).toBeCloseTo(25, 1);
    expect(plus5m!.latitude).toBeCloseTo(16.0625, 5);
    expect(plus5m!.longitude).toBeCloseTo(108.2225, 5);
    expect(plus5m!.altitude_m).toBeCloseTo(70, 1);
    expect(plus5m!.elapsed_seconds).toBe(300);
    expect(plus5m!.remaining_seconds).toBe(900);

    const after = interpolatePlannedPositionAt(samplePlan, Date.parse('2026-12-01T08:25:00Z'));
    expect(after!.status_at_time).toBe('AFTER_ARRIVAL');
    expect(after!.progress_percent).toBe(100);
    expect(after!.latitude).toBeCloseTo(16.07, 6);
  });

  it('lấy mẫu lộ trình định kỳ 5 phút (300s) và 1 phút (60s) đầy đủ mốc đầu/cuối', () => {
    const samples5m = sampleFlightPlanTrajectory(samplePlan, 300);
    expect(samples5m).toHaveLength(5); // 0m, 5m, 10m, 15m, 20m
    expect(samples5m[0].offset_seconds).toBe(0);
    expect(samples5m[1].offset_seconds).toBe(300);
    expect(samples5m[1].progress_percent).toBeCloseTo(25, 1);
    expect(samples5m[4].offset_seconds).toBe(1200);
    expect(samples5m[4].progress_percent).toBe(100);

    const samples1m = sampleFlightPlanTrajectory(samplePlan, 60);
    expect(samples1m).toHaveLength(21); // 0m..20m
  });

  it('định dạng thời lượng tiếng Việt rõ ràng', () => {
    expect(formatDurationVietnamese(45)).toBe('45 giây');
    expect(formatDurationVietnamese(1200)).toBe('20 phút 00 giây');
    expect(formatDurationVietnamese(3900)).toBe('1 giờ 05 phút');
  });
});
