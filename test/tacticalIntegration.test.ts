import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useTacticalStore } from '../src/stores/useTacticalStore';
import { useMonitoringStore } from '../src/stores/useMonitoringStore';
import { Part5InputFeed } from '../src/types/monitoring';

describe('Task 11 & 13: Tactical Frontend Integration', () => {
  beforeEach(async () => {
    useMonitoringStore.setState({ mode: 'DEMO' });
    useTacticalStore.setState({
      conflicts: [],
      sessions: {},
      selectedSessionId: null,
      previewedOption: null,
      solver: 'hybrid',
      aiEnabled: true,
      tacticalPanelOpen: false,
    });
    try {
      await fetch('http://127.0.0.1:8002/api/tactical/reset', { method: 'POST' });
    } catch {
      // ignore if backend not reachable
    }
  });

  const mockFeedNormal: Part5InputFeed = {
    feed_timestamp: new Date().toISOString(),
    active_uav_states: {
      'UAV-01': {
        uav_id: 'UAV-01',
        position: { latitude: 16.0500, longitude: 108.2000, altitude_m: 100, altitude_reference: 'AGL' },
        velocity: { ground_speed_mps: 15, vertical_speed_mps: 0, heading_deg: 90 },
        timestamp: new Date().toISOString(),
        status: 'FLYING',
        data_quality: {
          freshness: 'FRESH',
          confidence: 'HIGH',
          sim_time_utc: new Date().toISOString(),
          message_created_at_utc: new Date().toISOString(),
          received_at_wall_clock_utc: new Date().toISOString(),
          freshness_age_ms: 10,
          latency_ms: 10,
          last_sequence: 1,
          sequence_gap_count: 0,
          out_of_order_count: 0,
          is_stale: false,
          is_lost: false,
          is_invalid: false,
        },
        trail: [],
      },
      'UAV-02': {
        uav_id: 'UAV-02',
        position: { latitude: 16.0700, longitude: 108.2000, altitude_m: 100, altitude_reference: 'AGL' }, // ~2.2km away
        velocity: { ground_speed_mps: 15, vertical_speed_mps: 0, heading_deg: 90 },
        timestamp: new Date().toISOString(),
        status: 'FLYING',
        data_quality: {
          freshness: 'FRESH',
          confidence: 'HIGH',
          sim_time_utc: new Date().toISOString(),
          message_created_at_utc: new Date().toISOString(),
          received_at_wall_clock_utc: new Date().toISOString(),
          freshness_age_ms: 10,
          latency_ms: 10,
          last_sequence: 1,
          sequence_gap_count: 0,
          out_of_order_count: 0,
          is_stale: false,
          is_lost: false,
          is_invalid: false,
        },
        trail: [],
      },
    },
    airspace_alerts: [],
    system_integrity: {
      total_uavs: 2,
      high_confidence_count: 2,
      degraded_count: 0,
      stale_count: 0,
      invalid_count: 0,
    },
  };

  const mockFeedConflict: Part5InputFeed = {
    feed_timestamp: new Date().toISOString(),
    active_uav_states: {
      'UAV-01': {
        uav_id: 'UAV-01',
        position: { latitude: 16.0500, longitude: 108.2000, altitude_m: 100, altitude_reference: 'AGL' },
        velocity: { ground_speed_mps: 10, vertical_speed_mps: 0, heading_deg: 90 },
        timestamp: new Date().toISOString(),
        status: 'FLYING',
        data_quality: {
          freshness: 'FRESH',
          confidence: 'HIGH',
          sim_time_utc: new Date().toISOString(),
          message_created_at_utc: new Date().toISOString(),
          received_at_wall_clock_utc: new Date().toISOString(),
          freshness_age_ms: 10,
          latency_ms: 10,
          last_sequence: 1,
          sequence_gap_count: 0,
          out_of_order_count: 0,
          is_stale: false,
          is_lost: false,
          is_invalid: false,
        },
        trail: [],
      },
      'UAV-02': {
        uav_id: 'UAV-02',
        position: { latitude: 16.0500, longitude: 108.2018, altitude_m: 100, altitude_reference: 'AGL' }, // Converging ~190m (< 250m threshold)
        velocity: { ground_speed_mps: 10, vertical_speed_mps: 0, heading_deg: 270 },
        timestamp: new Date().toISOString(),
        status: 'FLYING',
        data_quality: {
          freshness: 'FRESH',
          confidence: 'HIGH',
          sim_time_utc: new Date().toISOString(),
          message_created_at_utc: new Date().toISOString(),
          received_at_wall_clock_utc: new Date().toISOString(),
          freshness_age_ms: 10,
          latency_ms: 10,
          last_sequence: 1,
          sequence_gap_count: 0,
          out_of_order_count: 0,
          is_stale: false,
          is_lost: false,
          is_invalid: false,
        },
        trail: [],
      },
    },
    airspace_alerts: [],
    system_integrity: {
      total_uavs: 2,
      high_confidence_count: 2,
      degraded_count: 0,
      stale_count: 0,
      invalid_count: 0,
    },
  };

  it('Kịch bản 1: Bay bình thường không phát cảnh báo xung đột giả', async () => {
    await useTacticalStore.getState().processFeedSnapshot(mockFeedNormal);
    const conflicts = useTacticalStore.getState().conflicts;
    expect(conflicts.length).toBe(0);
  });

  it('Kịch bản 3: Phát hiện xung đột thời gian thực, mở phiên xử lý và đề xuất phương án', async () => {
    await useTacticalStore.getState().processFeedSnapshot(mockFeedConflict);
    const conflicts = useTacticalStore.getState().conflicts;
    expect(conflicts.length).toBeGreaterThanOrEqual(1);

    const c = conflicts[0];
    expect(c.uav_a_id).toBe('UAV-01');
    expect(c.uav_b_id).toBe('UAV-02');

    const sessions = Object.values(useTacticalStore.getState().sessions);
    expect(sessions.length).toBeGreaterThanOrEqual(1);

    const session = sessions[0];
    expect(session.lifecycle_state).toBe('PENDING_APPROVAL');
    expect(session.proposed_options.length).toBeGreaterThanOrEqual(1);
    expect(session.proposed_options[0].constraint_check.is_feasible).toBe(true);
  });

  it('Người vận hành phê duyệt phương án -> chuyển sang EXECUTING', async () => {
    await useTacticalStore.getState().processFeedSnapshot(mockFeedConflict);
    const sessions = Object.values(useTacticalStore.getState().sessions);
    const session = sessions[0];
    const opt = session.proposed_options[0];

    await useTacticalStore.getState().approveResolution(session.session_id, opt.option_id);

    const updatedSession = useTacticalStore.getState().sessions[session.session_id];
    expect(updatedSession.lifecycle_state).toBe('EXECUTING');
    expect(updatedSession.selected_option_id).toBe(opt.option_id);
    expect(updatedSession.approved_by).toBe('OPERATOR-DANANG-UTM');
  });

  it('Người vận hành từ chối phương án -> chuyển sang REJECTED', async () => {
    await useTacticalStore.getState().processFeedSnapshot(mockFeedConflict);
    const sessions = Object.values(useTacticalStore.getState().sessions);
    const session = sessions[0];

    await useTacticalStore.getState().rejectResolution(session.session_id, 'Kiểm soát bằng tay');

    const updatedSession = useTacticalStore.getState().sessions[session.session_id];
    expect(updatedSession.lifecycle_state).toBe('REJECTED');
  });

  it('Hỗ trợ chuyển đổi thuật toán thuần (hybrid / velocity_obstacle / rule_based)', () => {
    useTacticalStore.getState().setSolver('velocity_obstacle');
    expect(useTacticalStore.getState().solver).toBe('velocity_obstacle');

    useTacticalStore.getState().setSolver('rule_based');
    expect(useTacticalStore.getState().solver).toBe('rule_based');
    expect(useTacticalStore.getState().aiEnabled).toBe(false);

    useTacticalStore.getState().setAiEnabled(true);
    expect(useTacticalStore.getState().solver).toBe('hybrid');
    expect(useTacticalStore.getState().aiEnabled).toBe(true);
  });

  it('Đề xuất phương án kèm quỹ đạo 3D tránh va chạm và chuyển sang VERIFIED khi tách an toàn', async () => {
    await useTacticalStore.getState().processFeedSnapshot(mockFeedConflict);
    const sessions = Object.values(useTacticalStore.getState().sessions);
    const session = sessions[0];
    expect(session.proposed_options.length).toBeGreaterThanOrEqual(2);
    expect(session.proposed_options[0].projected_trajectory.length).toBeGreaterThanOrEqual(5);

    await useTacticalStore
      .getState()
      .approveResolution(session.session_id, session.proposed_options[0].option_id);
    expect(useTacticalStore.getState().sessions[session.session_id].lifecycle_state).toBe('EXECUTING');

    // Once UAVs separate cleanly (mockFeedNormal), EXECUTING session transitions to VERIFIED
    await useTacticalStore.getState().processFeedSnapshot(mockFeedNormal);
    expect(useTacticalStore.getState().sessions[session.session_id].lifecycle_state).toBe('VERIFIED');
  });

  it('Chế độ LIVE: Khối 5 dispatch qua HTTP sang Khối 2 thì Khối 4 không gửi trùng lệnh :8001', async () => {
    useMonitoringStore.setState({
      mode: 'LIVE',
      wsUrl: 'ws://127.0.0.1:8001/ws/telemetry',
      vuongOutboundEnabled: false,
    });

    const fetchCalls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchCalls.push(url);
      if (url.includes('/sessions/SES-LIVE-1/approve')) {
        return new Response(
          JSON.stringify({
            session_id: 'SES-LIVE-1',
            conflict: {
              conflict_id: 'LIVE-1',
              uav_a_id: 'uav-1',
              uav_b_id: 'uav-2',
              severity: 'CRITICAL',
              detected_at: new Date().toISOString(),
              time_to_cpa_seconds: 10,
              cpa_timestamp: new Date().toISOString(),
              cpa_horizontal_distance_m: 12,
              cpa_vertical_distance_m: 0,
              cpa_3d_distance_m: 12,
              uav_a_position_at_cpa: { latitude: 16.06, longitude: 108.22, altitude_m: 85, altitude_reference: 'AGL' },
              uav_b_position_at_cpa: { latitude: 16.06, longitude: 108.22, altitude_m: 85, altitude_reference: 'AGL' },
              data_confidence: 'HIGH',
              requires_altitude_alignment: false,
              description: 'Test',
            },
            lifecycle_state: 'EXECUTING',
            proposed_options: [],
            selected_option_id: 'OPT-1',
            approved_by: 'OPERATOR-DANANG-UTM',
            command_execution_mode: 'http',
            command_ack_status: 'ACCEPTED',
            command_details: 'PX4 MAV_CMD_DO_CHANGE_ALTITUDE: OK',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200 });
    });

    try {
      useTacticalStore.setState({
        sessions: {
          'SES-LIVE-1': {
            session_id: 'SES-LIVE-1',
            conflict: {
              conflict_id: 'LIVE-1',
              uav_a_id: 'uav-1',
              uav_b_id: 'uav-2',
              severity: 'CRITICAL',
              detected_at: new Date().toISOString(),
              time_to_cpa_seconds: 10,
              cpa_timestamp: new Date().toISOString(),
              cpa_horizontal_distance_m: 12,
              cpa_vertical_distance_m: 0,
              cpa_3d_distance_m: 12,
              uav_a_position_at_cpa: { latitude: 16.06, longitude: 108.22, altitude_m: 85, altitude_reference: 'AGL' },
              uav_b_position_at_cpa: { latitude: 16.06, longitude: 108.22, altitude_m: 85, altitude_reference: 'AGL' },
              data_confidence: 'HIGH',
              requires_altitude_alignment: false,
              description: 'Test',
            },
            lifecycle_state: 'PENDING_APPROVAL',
            proposed_options: [
              {
                option_id: 'OPT-1',
                conflict_id: 'LIVE-1',
                target_uav_id: 'uav-1',
                uav_type: 'MULTIROTOR',
                adjustment: { action_type: 'ALTITUDE_CHANGE', target_altitude_m: 115, altitude_delta_m: 30 },
                projected_trajectory: [],
                constraint_check: {
                  resolves_primary_conflict: true,
                  causes_secondary_conflict: false,
                  breaches_restricted_zone: false,
                  within_performance_envelope: true,
                  within_plan_deviation_budget: true,
                  data_freshness_adequate: true,
                  is_feasible: true,
                  rejection_reasons: [],
                },
                plan_deviation_score: 0.1,
                risk_reduction_score: 0.95,
                composite_rank_score: 0.92,
                selection_rationale: 'Test',
                status: 'FEASIBLE',
              },
            ],
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        },
      });

      await useTacticalStore.getState().approveResolution('SES-LIVE-1', 'OPT-1');

      const approveCall = fetchCalls.find((u) => u.includes('/approve'));
      expect(approveCall).toContain('127.0.0.1:8002/api/tactical');
      expect(approveCall).toContain('dispatch_mode=http');
      expect(approveCall).toContain('commands_url=http%3A%2F%2F127.0.0.1%3A8001%2Fapi%2Fcommands');
      // Must NOT send a duplicate direct POST to :8001/api/commands from Khối 4!
      expect(fetchCalls.filter((u) => u.startsWith('http://127.0.0.1:8001/api/commands')).length).toBe(0);
    } finally {
      fetchSpy.mockRestore();
      useMonitoringStore.setState({ mode: 'DEMO' });
    }
  });
});
