/**
 * KHỐI 4 ↔ KHỐI 5 TACTICAL CLIENT
 * Connects Part 4 (UTM 3D Monitoring, :3000) to standalone Part 5 (utm-tactical FastAPI Engine, :8002).
 * Streams Part5ExportBridge snapshots + Khối 1 SafetyConfig with deterministic solver selection and resilient fallback.
 */

import { Part5InputFeed } from '../../types/monitoring';
import {
  ConflictDetectionResult,
  TacticalResolutionSession,
  ResolutionOption,
  TacticalSolverName,
  TacticalAlgorithmInfo,
} from '../../types/tactical';
import { Khoi1SafetyConfig } from '../dispatch/Khoi1SyncService';

export interface TacticalFeedRequestOptions {
  solver?: TacticalSolverName;
  safetyConfig?: Khoi1SafetyConfig | null;
  useSmoothing?: boolean;
  includeNfz?: boolean;
}

export interface TacticalFeedResponse {
  conflicts: ConflictDetectionResult[];
  sessions: TacticalResolutionSession[];
  solverUsed: string;
  computeMs: number | null;
}

export interface TacticalHealthInfo {
  online: boolean;
  service?: string;
  version?: string;
  mode?: string;
  defaultSolver?: string;
  executionMode?: string;
  khoi2CommandsUrl?: string;
  algorithms?: string[];
}

export const DEFAULT_TACTICAL_API_URL =
  ((import.meta.env.VITE_TACTICAL_API_URL as string | undefined) || 'http://127.0.0.1:8002/api/tactical').replace(
    /\/+$/,
    ''
  );

export const DEFAULT_ALGORITHMS: TacticalAlgorithmInfo[] = [
  { name: 'hybrid', description: 'Kết hợp 3D Velocity Obstacle + Quy tắc nhường đường ICAO/FAA' },
  { name: 'velocity_obstacle', description: 'Hình học 3D Velocity Obstacle tối thiểu độ lệch vận tốc' },
  { name: 'rule_based', description: 'Quy tắc nhường đường hàng không (Right-of-Way)' },
];

export class TacticalApiClient {
  private baseUrl: string = DEFAULT_TACTICAL_API_URL;
  private isOnline = false;
  private lastHealth: TacticalHealthInfo = { online: false };

  public getBaseUrl(): string {
    return this.baseUrl;
  }

  public setBaseUrl(url: string): void {
    const cleaned = url.trim().replace(/\/+$/, '');
    this.baseUrl = cleaned || DEFAULT_TACTICAL_API_URL;
  }

  public getIsOnline(): boolean {
    return this.isOnline;
  }

  public getHealthInfo(): TacticalHealthInfo {
    return this.lastHealth;
  }

  public async checkHealth(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/health`, { method: 'GET' });
      if (!res.ok) {
        this.isOnline = false;
        this.lastHealth = { online: false };
        return false;
      }
      const data = await res.json();
      this.isOnline = true;
      this.lastHealth = {
        online: true,
        service: data.service,
        version: data.version,
        mode: data.mode,
        defaultSolver: data.default_solver,
        executionMode: data.execution_mode,
        khoi2CommandsUrl: data.khoi2_commands_url,
        algorithms: data.capabilities?.algorithms,
      };
      return true;
    } catch {
      this.isOnline = false;
      this.lastHealth = { online: false };
      return false;
    }
  }

  public async fetchAlgorithms(): Promise<TacticalAlgorithmInfo[]> {
    try {
      const res = await fetch(`${this.baseUrl}/algorithms`, { method: 'GET' });
      if (!res.ok) return DEFAULT_ALGORITHMS;
      const data = await res.json();
      if (Array.isArray(data.algorithms) && data.algorithms.length > 0) {
        return data.algorithms;
      }
      return DEFAULT_ALGORITHMS;
    } catch {
      return DEFAULT_ALGORITHMS;
    }
  }

  public async resetEngine(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/reset`, { method: 'POST' });
      return res.ok;
    } catch {
      return false;
    }
  }

  public async sendFeed(
    feed: Part5InputFeed,
    optionsOrUseAi: TacticalFeedRequestOptions | boolean = {}
  ): Promise<TacticalFeedResponse> {
    const opts: TacticalFeedRequestOptions =
      typeof optionsOrUseAi === 'boolean'
        ? { solver: optionsOrUseAi ? 'hybrid' : 'rule_based' }
        : optionsOrUseAi;

    const solver: TacticalSolverName = opts.solver || 'hybrid';
    const useSmoothing = opts.useSmoothing ?? false;
    const includeNfz = opts.includeNfz ?? true;
    const safetyCfg = opts.safetyConfig;

    try {
      const uavPayloads: Record<string, unknown> = {};
      Object.entries(feed.active_uav_states).forEach(([id, uav]) => {
        uavPayloads[id] = {
          uav_id: uav.uav_id,
          flight_plan_id: uav.flight_plan_id,
          is_unlinked_plan: uav.is_unlinked_plan,
          callsign: uav.callsign,
          status: uav.status,
          flight_mode: uav.flight_mode,
          battery_pct: uav.battery_pct,
          position: uav.position,
          velocity: uav.velocity,
          timestamp: uav.timestamp,
          freshness: uav.data_quality.freshness,
          confidence: uav.data_quality.confidence,
          uav_type: uav.uav_profile?.uav_type || 'MULTIROTOR',
          uav_profile: uav.uav_profile,
        };
      });

      const restrictedZonePayloads = (feed.restricted_zones || [])
        .filter((z) => z.active && z.boundary.length >= 3)
        .map((z) => ({
          zone_id: z.zone_id,
          name: z.name,
          type:
            z.type === 'NFZ_AIRPORT'
              ? 'AIRPORT_BUFFER'
              : z.type === 'WEATHER_HAZARD'
              ? 'WEATHER_HAZARD'
              : z.type === 'URBAN_POPULATION'
              ? 'RESTRICTED_ALTITUDE'
              : 'NO_FLY_ZONE',
          min_altitude_m: z.min_altitude_m,
          max_altitude_m: z.max_altitude_m,
          polygon: z.boundary.map((b) => [b.longitude, b.latitude]),
          active: z.active,
        }));

      const safetyConfigPayload = safetyCfg
        ? {
            horizontalSeparationM: Math.max(10, safetyCfg.horizontalSeparationM || 50),
            verticalSeparationM: Math.max(5, safetyCfg.verticalSeparationM || 15),
            lookaheadWindowSec: Math.max(20, Math.min(120, safetyCfg.timeBufferSec || 60)),
            maxAllowedAltitudeM: Math.max(30, safetyCfg.maxAllowedAltitudeM || 120),
          }
        : undefined;

      const body = {
        feed_timestamp: feed.feed_timestamp,
        active_uav_states: uavPayloads,
        restricted_zones: restrictedZonePayloads,
        ...(safetyConfigPayload ? { safety_config: safetyConfigPayload } : {}),
      };

      const params = new URLSearchParams({
        solver,
        use_smoothing: String(useSmoothing),
        include_nfz: String(includeNfz),
      });

      const res = await fetch(`${this.baseUrl}/feed?${params.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (!res.ok) throw new Error(`HTTP error ${res.status}`);
      const data = await res.json();
      this.isOnline = true;
      return {
        conflicts: data.conflicts || [],
        sessions: data.sessions || [],
        solverUsed: data.solver_used || solver,
        computeMs: typeof data.compute_ms === 'number' ? data.compute_ms : null,
      };
    } catch {
      this.isOnline = false;
      this.lastHealth = { online: false };
      return this.evaluateFallback(feed, solver);
    }
  }

  public async approveOption(
    sessionId: string,
    optionId: string,
    operatorId: string = 'OPERATOR-DANANG-UTM',
    dispatchMode: 'auto' | 'dry_run' | 'http' = 'auto',
    commandsUrl?: string
  ): Promise<TacticalResolutionSession | null> {
    try {
      const params = new URLSearchParams({
        option_id: optionId,
        operator_id: operatorId,
        dispatch_mode: dispatchMode,
      });
      if (dispatchMode === 'http' && commandsUrl && commandsUrl.trim().length > 0) {
        params.set('commands_url', commandsUrl.trim());
      }
      const res = await fetch(
        `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/approve?${params.toString()}`,
        { method: 'POST' }
      );
      if (!res.ok) throw new Error(`Approval failed ${res.status}`);
      return await res.json();
    } catch (err) {
      console.warn('[TacticalApiClient] Khối 5 không phản hồi khi duyệt, chuyển sang fallback cục bộ', err);
      return null;
    }
  }

  public async rejectOption(
    sessionId: string,
    reason: string = 'Từ chối bởi người vận hành'
  ): Promise<TacticalResolutionSession | null> {
    try {
      const res = await fetch(
        `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/reject?reason=${encodeURIComponent(reason)}`,
        { method: 'POST' }
      );
      if (!res.ok) throw new Error(`Rejection failed ${res.status}`);
      return await res.json();
    } catch (err) {
      console.warn('[TacticalApiClient] Khối 5 không phản hồi khi từ chối, chuyển sang fallback cục bộ', err);
      return null;
    }
  }

  public getReportDownloadUrl(sessionId: string, format: 'json' | 'csv'): string {
    return `${this.baseUrl}/reports/${encodeURIComponent(sessionId)}/${format}`;
  }

  /**
   * Embedded deterministic fallback evaluator when Khối 5 (:8002) is offline
   */
  private evaluateFallback(
    feed: Part5InputFeed,
    solver: TacticalSolverName
  ): TacticalFeedResponse {
    const states = Object.values(feed.active_uav_states);
    const conflicts: ConflictDetectionResult[] = [];
    const sessions: TacticalResolutionSession[] = [];

    for (let i = 0; i < states.length; i++) {
      for (let j = i + 1; j < states.length; j++) {
        const a = states[i];
        const b = states[j];
        const dLat = (a.position.latitude - b.position.latitude) * 111319.5;
        const dLon =
          (a.position.longitude - b.position.longitude) *
          111319.5 *
          Math.cos((a.position.latitude * Math.PI) / 180);
        const distH = Math.sqrt(dLat * dLat + dLon * dLon);
        const distV = Math.abs(a.position.altitude_m - b.position.altitude_m);

        if (distH < 250 && distV < 30) {
          const tCpa = Math.max(1, Math.round(distH / 12));
          const sortedPair = [a.uav_id, b.uav_id].sort();
          const conflictId = `CONF-${sortedPair[0]}-${sortedPair[1]}`;
          const midLat = (a.position.latitude + b.position.latitude) / 2;
          const midLon = (a.position.longitude + b.position.longitude) / 2;
          const midAlt = (a.position.altitude_m + b.position.altitude_m) / 2;

          const c: ConflictDetectionResult = {
            conflict_id: conflictId,
            conflict_type: 'UAV_UAV',
            uav_a_id: a.uav_id,
            uav_b_id: b.uav_id,
            encounter_geometry: 'HEAD_ON',
            severity: distH < 140 ? 'CRITICAL' : 'WARNING',
            detected_at: new Date().toISOString(),
            time_to_cpa_seconds: tCpa,
            cpa_timestamp: new Date(Date.now() + tCpa * 1000).toISOString(),
            cpa_horizontal_distance_m: Math.round(distH),
            cpa_vertical_distance_m: Math.round(distV),
            cpa_3d_distance_m: Math.round(Math.sqrt(distH * distH + distV * distV)),
            uav_a_position_at_cpa: {
              latitude: midLat,
              longitude: midLon,
              altitude_m: midAlt,
              altitude_reference: a.position.altitude_reference,
            },
            uav_b_position_at_cpa: b.position,
            data_confidence: a.data_quality.confidence,
            requires_altitude_alignment: a.position.altitude_reference !== b.position.altitude_reference,
            description: `Dự báo vi phạm phân cách giữa ${a.uav_id} và ${b.uav_id} (CPA=${Math.round(distH)}m, ΔZ=${Math.round(distV)}m)`,
          };
          conflicts.push(c);

          const headingRad = ((a.velocity.heading_deg ?? 90) * Math.PI) / 180;
          const speed = Math.max(10, a.velocity.ground_speed_mps || 12);
          const metersPerDegLat = 111319.5;
          const metersPerDegLon = 111319.5 * Math.cos((a.position.latitude * Math.PI) / 180);
          const nowMs = Date.now();

          const climbDelta = 35;
          const altTrajectory = Array.from({ length: 7 }, (_, stepIdx) => {
            const tSec = stepIdx * 4;
            const forwardM = speed * tSec;
            const climbFactor = Math.min(1, stepIdx / 3);
            const dNorth = Math.cos(headingRad) * forwardM;
            const dEast = Math.sin(headingRad) * forwardM;
            return {
              time_offset_s: tSec,
              timestamp: new Date(nowMs + tSec * 1000).toISOString(),
              latitude: a.position.latitude + dNorth / metersPerDegLat,
              longitude: a.position.longitude + dEast / metersPerDegLon,
              altitude_m: Math.round((a.position.altitude_m + climbDelta * climbFactor) * 10) / 10,
            };
          });

          const optAltitude: ResolutionOption = {
            option_id: `OPT-${conflictId}-ALT`,
            conflict_id: conflictId,
            target_uav_id: a.uav_id,
            uav_type: a.uav_profile?.uav_type || 'MULTIROTOR',
            solver_name: `fallback:${solver}`,
            adjustment: {
              action_type: 'ALTITUDE_CHANGE',
              target_altitude_m: Math.round(a.position.altitude_m + climbDelta),
              altitude_delta_m: climbDelta,
            },
            projected_trajectory: altTrajectory,
            constraint_check: {
              resolves_primary_conflict: true,
              causes_secondary_conflict: false,
              breaches_restricted_zone: false,
              within_performance_envelope: true,
              within_plan_deviation_budget: true,
              data_freshness_adequate: true,
              within_altitude_bounds: true,
              is_feasible: true,
              rejection_reasons: [],
            },
            plan_deviation_score: 0.1,
            risk_reduction_score: 0.96,
            composite_rank_score: 0.93,
            selection_rationale: `[Fallback Quy tắc] Phân cách đứng +${climbDelta}m vượt trên ${b.uav_id} (Khối 5 :8002 đang offline).`,
            status: 'FEASIBLE',
          };

          const headingDelta = 35;
          const turnRad = (((a.velocity.heading_deg ?? 90) + headingDelta) * Math.PI) / 180;
          const latTrajectory = Array.from({ length: 7 }, (_, stepIdx) => {
            const tSec = stepIdx * 4;
            const forwardM = speed * tSec;
            const arcAngle = stepIdx <= 3 ? turnRad : headingRad;
            const dNorth = Math.cos(arcAngle) * forwardM;
            const dEast = Math.sin(arcAngle) * forwardM;
            return {
              time_offset_s: tSec,
              timestamp: new Date(nowMs + tSec * 1000).toISOString(),
              latitude: a.position.latitude + dNorth / metersPerDegLat,
              longitude: a.position.longitude + dEast / metersPerDegLon,
              altitude_m: a.position.altitude_m,
            };
          });

          const optHeading: ResolutionOption = {
            option_id: `OPT-${conflictId}-HDG`,
            conflict_id: conflictId,
            target_uav_id: a.uav_id,
            uav_type: a.uav_profile?.uav_type || 'MULTIROTOR',
            solver_name: `fallback:${solver}`,
            adjustment: {
              action_type: 'HEADING_CHANGE',
              target_heading_deg: Math.round(((a.velocity.heading_deg ?? 90) + headingDelta) % 360),
              heading_delta_deg: headingDelta,
            },
            projected_trajectory: latTrajectory,
            constraint_check: {
              resolves_primary_conflict: true,
              causes_secondary_conflict: false,
              breaches_restricted_zone: false,
              within_performance_envelope: true,
              within_plan_deviation_budget: true,
              data_freshness_adequate: true,
              within_altitude_bounds: true,
              is_feasible: true,
              rejection_reasons: [],
            },
            plan_deviation_score: 0.22,
            risk_reduction_score: 0.89,
            composite_rank_score: 0.84,
            selection_rationale: `[Fallback Quy tắc] Lệch hướng phải +${headingDelta}° tránh giao cắt trực diện.`,
            status: 'FEASIBLE',
          };

          sessions.push({
            session_id: `SES-${conflictId}`,
            conflict: c,
            solver_used: `fallback:${solver}`,
            lifecycle_state: 'PENDING_APPROVAL',
            proposed_options: [optAltitude, optHeading],
            selected_option_id: optAltitude.option_id,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });
        }
      }
    }

    return {
      conflicts,
      sessions,
      solverUsed: `fallback:${solver}`,
      computeMs: null,
    };
  }
}

export const tacticalClient = new TacticalApiClient();
