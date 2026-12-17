/**
 * KHỐI 5 TACTICAL DECONFLICTION ZUSTAND STORE
 * Connects Khối 4 live/demo telemetry feed to standalone Khối 5 (`utm-tactical`, port 8002),
 * manages deterministic solver selection (hybrid | velocity_obstacle | rule_based),
 * synchronizes Khối 1 safety_config, and prevents duplicate Khối 2 command dispatch.
 */

import { create } from 'zustand';
import {
  ConflictDetectionResult,
  TacticalResolutionSession,
  ResolutionOption,
  TacticalSolverName,
  TacticalAlgorithmInfo,
} from '../types/tactical';
import { Part5InputFeed } from '../types/monitoring';
import {
  tacticalClient,
  DEFAULT_ALGORITHMS,
  DEFAULT_TACTICAL_API_URL,
} from '../services/tactical/tacticalClient';
import { part5Bridge } from '../services/part5Bridge/Part5ExportBridge';
import { useMonitoringStore } from './useMonitoringStore';
import { resolveCommandsUrl } from '../utils/tunnelUrl';

interface TacticalStoreState {
  conflicts: ConflictDetectionResult[];
  sessions: Record<string, TacticalResolutionSession>;
  selectedSessionId: string | null;
  previewedOption: ResolutionOption | null;

  // Deterministic Khối 5 configuration
  tacticalApiUrl: string;
  solver: TacticalSolverName;
  algorithms: TacticalAlgorithmInfo[];
  liveTacticalEnabled: boolean;
  useSmoothing: boolean;
  includeNfz: boolean;

  // Legacy compatibility flag (false -> rule_based, true -> hybrid)
  aiEnabled: boolean;

  // UI & runtime telemetry
  tacticalPanelOpen: boolean;
  reportModalSessionId: string | null;
  backendConnected: boolean;
  backendExecutionMode: string | null;
  lastSolverUsed: string;
  lastComputeMs: number | null;
  lastEvaluationTime: string;

  // Actions
  setTacticalApiUrl: (url: string) => void;
  setSolver: (solver: TacticalSolverName) => void;
  setLiveTacticalEnabled: (enabled: boolean) => void;
  setUseSmoothing: (enabled: boolean) => void;
  setIncludeNfz: (enabled: boolean) => void;
  setAiEnabled: (enabled: boolean) => void;
  setTacticalPanelOpen: (open: boolean) => void;
  toggleTacticalPanel: () => void;
  selectSession: (sessionId: string | null) => void;
  setPreviewedOption: (option: ResolutionOption | null) => void;
  openReportModal: (sessionId: string) => void;
  closeReportModal: () => void;
  checkBackendHealth: () => Promise<boolean>;

  // Operator Actions
  approveResolution: (sessionId: string, optionId: string) => Promise<void>;
  rejectResolution: (sessionId: string, reason?: string) => Promise<void>;

  // Bridge Integration
  processFeedSnapshot: (feed: Part5InputFeed) => Promise<void>;
  initializeTacticalBridge: () => () => void;
}

export const useTacticalStore = create<TacticalStoreState>((set, get) => ({
  conflicts: [],
  sessions: {},
  selectedSessionId: null,
  previewedOption: null,

  tacticalApiUrl: DEFAULT_TACTICAL_API_URL,
  solver: 'hybrid',
  algorithms: DEFAULT_ALGORITHMS,
  liveTacticalEnabled: true,
  useSmoothing: false,
  includeNfz: true,
  aiEnabled: true,

  tacticalPanelOpen: false,
  reportModalSessionId: null,
  backendConnected: false,
  backendExecutionMode: null,
  lastSolverUsed: 'hybrid',
  lastComputeMs: null,
  lastEvaluationTime: new Date().toISOString(),

  setTacticalApiUrl: (url: string) => {
    const normalized = url.trim().replace(/\/+$/, '') || DEFAULT_TACTICAL_API_URL;
    tacticalClient.setBaseUrl(normalized);
    set({ tacticalApiUrl: normalized });
    void get().checkBackendHealth();
  },

  setSolver: (solver: TacticalSolverName) =>
    set({
      solver,
      aiEnabled: solver !== 'rule_based',
    }),

  setLiveTacticalEnabled: (enabled: boolean) => {
    set({ liveTacticalEnabled: enabled });
    if (!enabled && useMonitoringStore.getState().mode === 'LIVE') {
      set({ conflicts: [], previewedOption: null });
    }
  },

  setUseSmoothing: (enabled: boolean) => set({ useSmoothing: enabled }),
  setIncludeNfz: (enabled: boolean) => set({ includeNfz: enabled }),

  setAiEnabled: (enabled: boolean) =>
    set({
      aiEnabled: enabled,
      solver: enabled ? 'hybrid' : 'rule_based',
    }),

  setTacticalPanelOpen: (open: boolean) => set({ tacticalPanelOpen: open }),
  toggleTacticalPanel: () => set((s) => ({ tacticalPanelOpen: !s.tacticalPanelOpen })),
  selectSession: (id: string | null) => set({ selectedSessionId: id }),
  setPreviewedOption: (opt: ResolutionOption | null) => set({ previewedOption: opt }),
  openReportModal: (sessionId: string) => set({ reportModalSessionId: sessionId }),
  closeReportModal: () => set({ reportModalSessionId: null }),

  checkBackendHealth: async () => {
    const online = await tacticalClient.checkHealth();
    const health = tacticalClient.getHealthInfo();
    set({
      backendConnected: online,
      backendExecutionMode: health.executionMode || null,
    });
    if (online) {
      const algorithms = await tacticalClient.fetchAlgorithms();
      set({ algorithms });
    }
    return online;
  },

  approveResolution: async (sessionId: string, optionId: string) => {
    const currentSession = get().sessions[sessionId];
    const chosenOption = currentSession?.proposed_options.find((o) => o.option_id === optionId);
    const monitoringState = useMonitoringStore.getState();

    // In LIVE mode, let Khối 5 dispatch directly to Khối 2 (:8001/api/commands) using standardized schema.
    // In DEMO mode, keep Khối 5 in dry_run so DemoDataSource executes the maneuver locally without hitting PX4.
    const isLiveMode = monitoringState.mode === 'LIVE';
    const dispatchMode = isLiveMode ? 'http' : 'dry_run';
    const commandsUrl = isLiveMode ? resolveCommandsUrl(monitoringState.wsUrl) : undefined;

    const updated = await tacticalClient.approveOption(
      sessionId,
      optionId,
      'OPERATOR-DANANG-UTM',
      dispatchMode,
      commandsUrl
    );

    if (updated) {
      set((state) => ({
        previewedOption:
          updated.lifecycle_state === 'FAILED' || updated.lifecycle_state === 'TIMEOUT'
            ? null
            : chosenOption || state.previewedOption,
        sessions: {
          ...state.sessions,
          [sessionId]: updated,
        },
      }));

      if (!chosenOption) return;

      // Prevent double dispatch: if Khối 5 already executed HTTP dispatch to Khối 2,
      // only log alert + sync decision to Khối 1 (:8080) without POSTing again to :8001.
      if (updated.command_execution_mode === 'http') {
        if (updated.lifecycle_state === 'EXECUTING' || updated.lifecycle_state === 'ACCEPTED') {
          useMonitoringStore
            .getState()
            .executeTacticalManeuver(chosenOption.target_uav_id, chosenOption.adjustment, {
              skipKhoi2Dispatch: true,
              commandDetails: updated.command_details,
            });
        } else {
          useMonitoringStore.setState((state) => ({
            alerts: [
              {
                alert_id: `ALT-MANEUVER-ERR-${Date.now()}`,
                severity: 'CRITICAL' as const,
                source: 'TACTICAL_CONFLICT_PART5' as const,
                uav_id: chosenOption.target_uav_id,
                title: `Lỗi truyền lệnh né tránh (${chosenOption.target_uav_id})`,
                description:
                  updated.command_details ||
                  `Khối 5 báo trạng thái ${updated.lifecycle_state} khi gửi lệnh sang Khối 2.`,
                timestamp: new Date().toISOString(),
                acknowledged: false,
              },
              ...state.alerts,
            ].slice(0, 50),
          }));
        }
      } else {
        // dry_run (DEMO mode or Khối 5 dry-run config): apply via Khối 4 data source
        useMonitoringStore
          .getState()
          .executeTacticalManeuver(chosenOption.target_uav_id, chosenOption.adjustment);
      }
      return;
    }

    // Offline fallback optimistic update
    set((state) => {
      const s = state.sessions[sessionId];
      if (!s) return state;
      const nowIso = new Date().toISOString();
      return {
        previewedOption: chosenOption || state.previewedOption,
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...s,
            lifecycle_state: 'EXECUTING',
            selected_option_id: optionId,
            approved_by: 'OPERATOR-DANANG-UTM',
            approval_timestamp: nowIso,
            updated_at: nowIso,
          },
        },
      };
    });

    if (chosenOption) {
      useMonitoringStore
        .getState()
        .executeTacticalManeuver(chosenOption.target_uav_id, chosenOption.adjustment);
    }
  },

  rejectResolution: async (sessionId: string, reason?: string) => {
    const updated = await tacticalClient.rejectOption(sessionId, reason);
    if (updated) {
      set((state) => ({
        sessions: {
          ...state.sessions,
          [sessionId]: updated,
        },
      }));
    } else {
      set((state) => {
        const s = state.sessions[sessionId];
        if (!s) return state;
        const nowIso = new Date().toISOString();
        return {
          sessions: {
            ...state.sessions,
            [sessionId]: {
              ...s,
              lifecycle_state: 'REJECTED',
              updated_at: nowIso,
            },
          },
        };
      });
    }
  },

  processFeedSnapshot: async (feed: Part5InputFeed) => {
    const { solver, useSmoothing, includeNfz } = get();
    const safetyConfig = useMonitoringStore.getState().khoi1SafetyConfig;

    const { conflicts, sessions, solverUsed, computeMs } = await tacticalClient.sendFeed(feed, {
      solver,
      safetyConfig,
      useSmoothing,
      includeNfz,
    });

    const prevSessions = get().sessions;
    const sessionsMap: Record<string, TacticalResolutionSession> = { ...prevSessions };
    const incomingIds = new Set(sessions.map((s) => s.session_id));
    let clearedExecuting = false;

    sessions.forEach((s) => {
      const existing = sessionsMap[s.session_id];
      // If Khối 5 backend upgraded the session to VERIFIED/FAILED/TIMEOUT/REJECTED, trust backend state.
      if (
        s.lifecycle_state === 'VERIFIED' ||
        s.lifecycle_state === 'FAILED' ||
        s.lifecycle_state === 'TIMEOUT' ||
        s.lifecycle_state === 'REJECTED'
      ) {
        if (existing?.lifecycle_state === 'EXECUTING' && s.lifecycle_state === 'VERIFIED') {
          clearedExecuting = true;
        }
        sessionsMap[s.session_id] = s;
      } else if (
        existing &&
        (existing.lifecycle_state === 'EXECUTING' || existing.lifecycle_state === 'VERIFIED') &&
        s.lifecycle_state === 'PENDING_APPROVAL'
      ) {
        // Offline fallback preservation when backend was unreachable during approve
        sessionsMap[s.session_id] = {
          ...s,
          lifecycle_state: existing.lifecycle_state,
          selected_option_id: existing.selected_option_id,
          approved_by: existing.approved_by,
          approval_timestamp: existing.approval_timestamp,
          verification_details: existing.verification_details,
        };
      } else {
        sessionsMap[s.session_id] = s;
      }
    });

    // If an EXECUTING session's conflict has cleared in live telemetry -> mark VERIFIED
    Object.values(sessionsMap).forEach((s) => {
      if (s.lifecycle_state === 'EXECUTING' && !incomingIds.has(s.session_id)) {
        clearedExecuting = true;
        sessionsMap[s.session_id] = {
          ...s,
          lifecycle_state: 'VERIFIED',
          verification_status: 'SAFE_SEPARATION_RESTORED',
          verification_details: 'Đã xác nhận tách phân cách an toàn thực tế qua telemetry Khối 4.',
          updated_at: new Date().toISOString(),
        };
      }
    });

    const nextSelectedId =
      get().selectedSessionId || (sessions.length > 0 ? sessions[0].session_id : null);

    set({
      conflicts,
      sessions: sessionsMap,
      selectedSessionId: nextSelectedId,
      previewedOption: clearedExecuting ? null : get().previewedOption,
      backendConnected: tacticalClient.getIsOnline(),
      lastSolverUsed: solverUsed,
      lastComputeMs: computeMs,
      lastEvaluationTime: new Date().toISOString(),
      tacticalPanelOpen: get().tacticalPanelOpen || conflicts.some((c) => c.severity === 'CRITICAL'),
    });
  },

  initializeTacticalBridge: () => {
    let lastDispatchedMs = 0;
    let inFlight = false;

    const unsubscribeFeed = part5Bridge.subscribe((feed) => {
      const monState = useMonitoringStore.getState();
      const shouldAnalyze =
        monState.conflictDemoActive ||
        (monState.mode === 'LIVE' &&
          get().liveTacticalEnabled &&
          Object.keys(feed.active_uav_states).length > 0);

      if (!shouldAnalyze) {
        if (get().conflicts.length > 0) {
          set({ conflicts: [], previewedOption: null });
        }
        return;
      }

      const nowMs = Date.now();
      if (inFlight || nowMs - lastDispatchedMs < 1000) {
        return;
      }
      lastDispatchedMs = nowMs;
      inFlight = true;
      void get()
        .processFeedSnapshot(feed)
        .finally(() => {
          inFlight = false;
        });
    });

    const unsubscribeMonitoring = useMonitoringStore.subscribe((state, prev) => {
      if ((!state.conflictDemoActive && prev.conflictDemoActive) || state.mode !== prev.mode) {
        set({ conflicts: [], sessions: {}, selectedSessionId: null, previewedOption: null });
        if (state.mode !== prev.mode) {
          void tacticalClient.resetEngine();
        }
      }
    });

    void get().checkBackendHealth();

    return () => {
      unsubscribeFeed();
      unsubscribeMonitoring();
    };
  },
}));
