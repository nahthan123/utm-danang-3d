/**
 * KHỐI 5 — TACTICAL CONFLICT & DECONFLICTION PANEL
 * Connects Khối 4 (3D Monitoring) to standalone Khối 5 (`utm-tactical`, port 8002).
 * Supports deterministic algorithms (Hybrid / 3D-VO / Rule-Based), UAV-UAV & UAV-NFZ conflicts,
 * 7-point Safety Shield audit, 3D preview, and Khối 2 execution feedback.
 */

import React, { useState } from 'react';
import { useTacticalStore } from '../../stores/useTacticalStore';
import { useMonitoringStore } from '../../stores/useMonitoringStore';
import { TacticalSolverName } from '../../types/tactical';
import {
  ShieldAlert,
  CheckCircle2,
  Eye,
  Check,
  X,
  Cpu,
  FileText,
  Server,
  Shield,
  Radio,
  ChevronUp,
  ChevronDown,
  ExternalLink,
} from 'lucide-react';

const SOLVER_OPTIONS: Array<{ id: TacticalSolverName; label: string; title: string }> = [
  { id: 'hybrid', label: 'Hybrid', title: 'Kết hợp 3D Velocity Obstacle + Quy tắc ICAO/FAA' },
  { id: 'velocity_obstacle', label: '3D-VO', title: 'Hình học 3D Velocity Obstacle tối thiểu độ lệch' },
  { id: 'rule_based', label: 'Quy tắc', title: 'Quy tắc nhường đường hàng không ICAO/FAA' },
];

const GEOMETRY_LABELS: Record<string, string> = {
  HEAD_ON: 'Đối đầu',
  CROSSING_RIGHT: 'Giao cắt phải',
  CROSSING_LEFT: 'Giao cắt trái',
  OVERTAKING: 'Vượt cùng chiều',
  VERTICAL_CONVERGENCE: 'Hội tụ đứng',
  NFZ_INTRUSION: 'Xâm nhập NFZ',
};

const LIFECYCLE_LABELS: Record<string, string> = {
  PENDING_APPROVAL: 'Chờ duyệt',
  APPROVED: 'Đã duyệt',
  EXECUTING: 'Đang né',
  VERIFIED: 'Đã tách an toàn',
  REJECTED: 'Đã từ chối',
  FAILED: 'Lỗi gửi lệnh',
  TIMEOUT: 'Hết thời gian',
  NO_FEASIBLE_SOLUTION: 'Không có đường né',
};

const ACTION_LABELS: Record<string, string> = {
  ALTITUDE_CHANGE: 'Đổi độ cao',
  HEADING_CHANGE: 'Đổi hướng',
  SPEED_CHANGE: 'Đổi tốc độ',
  HOVER_HOLD: 'Giữ vị trí',
  COMBINED: 'Đổi hướng + cao',
};

function formatPortLabel(apiUrl: string): string {
  try {
    const parsed = new URL(apiUrl);
    return `${parsed.hostname}:${parsed.port || (parsed.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return '127.0.0.1:8002';
  }
}

function getMonitorUrl(apiUrl: string): string {
  try {
    return `${new URL(apiUrl).origin}/monitor`;
  } catch {
    return 'http://127.0.0.1:8002/monitor';
  }
}

export const TacticalConflictPanel: React.FC = () => {
  const {
    sessions,
    selectedSessionId,
    previewedOption,
    tacticalApiUrl,
    solver,
    liveTacticalEnabled,
    includeNfz,
    tacticalPanelOpen,
    backendConnected,
    lastComputeMs,
    setSolver,
    setLiveTacticalEnabled,
    setIncludeNfz,
    setTacticalPanelOpen,
    selectSession,
    setPreviewedOption,
    openReportModal,
    approveResolution,
    rejectResolution,
  } = useTacticalStore();

  const { mode, khoi1SafetyConfig, focusUav } = useMonitoringStore();
  const [collapsed, setCollapsed] = useState(false);
  const [showInfeasible, setShowInfeasible] = useState(false);
  const [rejectModalSessionId, setRejectModalSessionId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState<string>('Phi công báo kiểm soát thủ công');

  if (!tacticalPanelOpen) return null;

  const sessionList = Object.values(sessions);
  const activeSession = selectedSessionId ? sessions[selectedSessionId] : sessionList[0] || null;
  const hostPort = formatPortLabel(tacticalApiUrl);
  const monitorUrl = getMonitorUrl(tacticalApiUrl);

  const handleApprove = async (sessionId: string, optionId: string) => {
    await approveResolution(sessionId, optionId);
  };

  const handleReject = async (sessionId: string) => {
    await rejectResolution(sessionId, rejectReason);
    setRejectModalSessionId(null);
  };

  if (collapsed) {
    return (
      <div className="absolute top-16 left-4 z-30 flex items-center gap-2 bg-slate-950/95 backdrop-blur-xl border border-slate-700/80 rounded-xl shadow-xl px-3 py-2 font-sans select-none">
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="flex items-center gap-2 text-left hover:text-white transition-colors"
          title="Mở rộng bảng Xử lý Xung đột Chiến thuật (Khối 5)"
        >
          <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
          <span className="text-xs font-bold text-white tracking-wide uppercase">
            Khối 5
          </span>
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              backendConnected ? 'bg-emerald-400' : 'bg-amber-400'
            }`}
            title={backendConnected ? `Online (${hostPort})` : `Offline (${hostPort})`}
          />
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
              sessionList.length > 0
                ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
            }`}
          >
            {sessionList.length > 0 ? `${sessionList.length} xung đột` : 'An toàn'}
          </span>
          <ChevronDown className="w-4 h-4 text-slate-300 shrink-0" />
        </button>
        <a
          href={monitorUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="p-1 text-cyan-400 hover:text-cyan-200 rounded hover:bg-slate-800"
          title="Mở trang Khối 5 toàn màn hình (:8002/monitor)"
        >
          <ExternalLink className="w-3.5 h-3.5" />
        </a>
        <button
          type="button"
          onClick={() => setTacticalPanelOpen(false)}
          className="p-1 text-slate-400 hover:text-white rounded hover:bg-slate-800"
          title="Đóng bảng"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div className="absolute top-16 left-4 z-30 w-96 max-h-[calc(100vh-8rem)] flex flex-col bg-slate-950/95 backdrop-blur-xl border border-slate-700/80 rounded-xl shadow-2xl overflow-hidden font-sans select-none animate-in fade-in slide-in-from-left duration-200">
      {/* Header */}
      <div className="p-3 bg-gradient-to-r from-slate-900 to-slate-950 border-b border-slate-800 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setCollapsed(true)}
          className="flex items-center gap-2 text-left flex-1 min-w-0 hover:opacity-90 transition-opacity"
          title="Thu gọn thành tab"
        >
          <ShieldAlert className="w-5 h-5 text-rose-400 shrink-0" />
          <div className="min-w-0">
            <h2 className="text-xs font-bold text-white tracking-wide uppercase flex items-center gap-1.5">
              <span className="truncate">Xử lý Xung đột Chiến thuật</span>
              <span className="text-[10px] font-mono text-cyan-400 shrink-0">(Khối 5)</span>
            </h2>
            <div className="flex items-center gap-2 text-[10px] text-slate-400">
              <span className="flex items-center gap-1">
                <Server
                  className={`w-3 h-3 ${backendConnected ? 'text-emerald-400' : 'text-amber-400'}`}
                />
                {backendConnected
                  ? `utm-tactical (${hostPort}): Online`
                  : `Fallback Cục bộ (${hostPort} offline)`}
              </span>
              {backendConnected && lastComputeMs !== null && (
                <span className="font-mono text-cyan-400">{lastComputeMs.toFixed(1)}ms</span>
              )}
            </div>
          </div>
        </button>

        <div className="flex items-center gap-1 shrink-0">
          <a
            href={monitorUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="p-1 text-cyan-400 hover:text-cyan-200 rounded hover:bg-slate-800"
            title="Mở trang Khối 5 toàn màn hình (:8002/monitor)"
          >
            <ExternalLink className="w-4 h-4" />
          </a>
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            className="p-1 text-slate-400 hover:text-white rounded hover:bg-slate-800"
            title="Thu gọn thành tab"
          >
            <ChevronUp className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setTacticalPanelOpen(false)}
            className="p-1 text-slate-400 hover:text-white rounded hover:bg-slate-800"
            title="Đóng bảng"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Deterministic Solver Selector */}
      <div className="px-3 py-2 bg-slate-900/60 border-b border-slate-800/80 space-y-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-slate-300">
            <Cpu className="w-3.5 h-3.5 text-cyan-400" />
            <span className="font-semibold text-[11px]">Thuật toán:</span>
          </div>
          <div className="flex items-center bg-slate-950 rounded-lg p-0.5 border border-slate-800">
            {SOLVER_OPTIONS.map((item) => (
              <button
                key={item.id}
                onClick={() => setSolver(item.id)}
                title={item.title}
                className={`px-2 py-0.5 text-[10px] rounded font-medium transition-all ${
                  solver === item.id
                    ? 'bg-cyan-600 text-white font-bold shadow'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between text-[10px] text-slate-400">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={liveTacticalEnabled}
              onChange={(e) => setLiveTacticalEnabled(e.target.checked)}
              className="rounded bg-slate-900 border-slate-700 text-emerald-500 focus:ring-0"
            />
            <Radio className="w-3 h-3 text-emerald-400" />
            <span>Quét LIVE ({mode})</span>
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={includeNfz}
              onChange={(e) => setIncludeNfz(e.target.checked)}
              className="rounded bg-slate-900 border-slate-700 text-amber-500 focus:ring-0"
            />
            <Shield className="w-3 h-3 text-amber-400" />
            <span>Chặn NFZ 3D</span>
          </label>
        </div>

        {khoi1SafetyConfig && (
          <div className="text-[10px] font-mono text-cyan-300/90 bg-cyan-950/40 border border-cyan-800/60 rounded px-2 py-1">
            Ngưỡng Khối 1: ngang {khoi1SafetyConfig.horizontalSeparationM}m · đứng{' '}
            {khoi1SafetyConfig.verticalSeparationM}m · trần ≤{khoi1SafetyConfig.maxAllowedAltitudeM}m
          </div>
        )}
      </div>

      {/* Content Area */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3 custom-scrollbar text-xs">
        {sessionList.length === 0 ? (
          <div className="py-6 text-center text-slate-500 space-y-2.5">
            <CheckCircle2 className="w-8 h-8 text-emerald-500/60 mx-auto" />
            <p className="text-xs font-medium text-slate-300">Không phận An toàn</p>
            <p className="text-[11px] text-slate-500 max-w-[260px] mx-auto">
              Không phát hiện nguy cơ vi phạm phân cách 3D hoặc vùng hạn chế trong cửa sổ dự báo 60s.
            </p>
            <button
              onClick={() => useMonitoringStore.getState().startConflictDemo()}
              className="mt-1 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-950/80 hover:bg-rose-900 text-rose-200 border border-rose-700/80 text-[11px] font-semibold transition-all"
            >
              <ShieldAlert className="w-3.5 h-3.5 text-rose-400" />
              <span>Kích hoạt Kịch bản Xung đột 3D</span>
            </button>
          </div>
        ) : (
          sessionList.map((session) => {
            const c = session.conflict;
            const isSelected = activeSession?.session_id === session.session_id;
            const isNfzConflict = c.conflict_type === 'UAV_NFZ';
            const geometryLabel =
              !isNfzConflict && c.encounter_geometry
                ? GEOMETRY_LABELS[c.encounter_geometry] || c.encounter_geometry
                : null;
            const feasibleOptions = session.proposed_options.filter(
              (opt) => opt.constraint_check.is_feasible,
            );
            const infeasibleOptions = session.proposed_options.filter(
              (opt) => !opt.constraint_check.is_feasible,
            );
            const visibleOptions = showInfeasible
              ? [...feasibleOptions, ...infeasibleOptions]
              : feasibleOptions;
            const lifecycleLabel =
              LIFECYCLE_LABELS[session.lifecycle_state] || session.lifecycle_state;
            const timeLabel =
              c.time_to_cpa_seconds <= 0 ? 'Đang chạm (0s)' : `Sau ${c.time_to_cpa_seconds}s`;

            return (
              <div
                key={session.session_id}
                className={`p-2.5 rounded-lg border transition-all ${
                  isSelected
                    ? 'bg-slate-900 border-rose-500/80 shadow-lg shadow-rose-950/20'
                    : 'bg-slate-900/40 border-slate-800 hover:border-slate-700'
                }`}
              >
                {/* Conflict Card Header */}
                <div className="cursor-pointer" onClick={() => selectSession(session.session_id)}>
                  <div className="flex items-center justify-between mb-1.5 gap-1">
                    <div className="flex items-center gap-1 flex-wrap">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                          c.severity === 'CRITICAL'
                            ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                            : 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        }`}
                      >
                        {c.severity === 'CRITICAL'
                          ? isNfzConflict
                            ? 'Vào vùng cấm'
                            : 'Nguy hiểm'
                          : 'Cảnh báo'}
                      </span>
                      {geometryLabel && (
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-slate-800 text-slate-300 border border-slate-700">
                          {geometryLabel}
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-[10px] text-cyan-400 font-semibold shrink-0">
                      {timeLabel}
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-xs font-bold text-white mb-1 gap-1">
                    <span
                      onClick={(e) => {
                        e.stopPropagation();
                        focusUav(c.uav_a_id);
                      }}
                      className="hover:text-cyan-400 underline decoration-dotted cursor-pointer truncate"
                    >
                      {c.uav_a_id}
                    </span>
                    <span className="text-rose-400 font-mono text-[11px] shrink-0">
                      {isNfzConflict ? '⛔' : '⚔️'}
                    </span>
                    {isNfzConflict ? (
                      <span className="text-amber-300 truncate" title={c.zone_name || c.uav_b_id}>
                        {c.zone_name || c.uav_b_id}
                      </span>
                    ) : (
                      <span
                        onClick={(e) => {
                          e.stopPropagation();
                          focusUav(c.uav_b_id);
                        }}
                        className="hover:text-cyan-400 underline decoration-dotted cursor-pointer truncate"
                      >
                        {c.uav_b_id}
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-2 gap-1.5 text-[10px] font-mono text-slate-400 bg-slate-950/60 p-1.5 rounded border border-slate-800/80">
                    <div>
                      Cách ngang:{' '}
                      <span className="text-white font-bold">{c.cpa_horizontal_distance_m}m</span>
                    </div>
                    <div>
                      Cách đứng:{' '}
                      <span className="text-white font-bold">{c.cpa_vertical_distance_m}m</span>
                    </div>
                    <div>
                      Thuật toán:{' '}
                      <span className="text-cyan-400">{session.solver_used || solver}</span>
                    </div>
                    <div>
                      Kết quả:{' '}
                      <span className="text-amber-400 font-bold">{lifecycleLabel}</span>
                    </div>
                  </div>

                  {c.requires_altitude_alignment && (
                    <div className="mt-1.5 text-[10px] text-amber-400 bg-amber-950/40 px-2 py-1 rounded border border-amber-800/60">
                      ⚠️ Mốc độ cao khác biệt (AGL vs MSL), không trừ trực tiếp.
                    </div>
                  )}
                </div>

                {/* Candidate Resolution Options */}
                {isSelected && (
                  <div className="mt-3 pt-2.5 border-t border-slate-800 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold text-slate-300">
                        Phương án né ({feasibleOptions.length} khả thi
                        {infeasibleOptions.length > 0 ? ` · ${infeasibleOptions.length} vi phạm` : ''})
                      </span>
                      <button
                        onClick={() => openReportModal(session.session_id)}
                        className="flex items-center gap-1 text-[10px] text-cyan-400 hover:text-cyan-300"
                        title="Xem & Xuất báo cáo"
                      >
                        <FileText className="w-3 h-3" />
                        <span>Báo cáo</span>
                      </button>
                    </div>

                    {feasibleOptions.length === 0 && (
                      <div className="p-2 rounded border border-amber-800/60 bg-amber-950/30 text-[10px] text-amber-200 space-y-1">
                        <div className="font-semibold text-amber-300">
                          Chưa có đường né an toàn tự động
                        </div>
                        <div className="text-slate-300">
                          {infeasibleOptions[0]?.constraint_check.rejection_reasons[0] ||
                            'UAV hiện đã ở quá sát hoặc nằm sẵn bên trong vùng hạn chế.'}
                        </div>
                      </div>
                    )}

                    {visibleOptions.map((opt) => {
                      const isPreviewing = previewedOption?.option_id === opt.option_id;
                      const check = opt.constraint_check;
                      const actionLabel =
                        ACTION_LABELS[opt.adjustment.action_type] || opt.adjustment.action_type;

                      return (
                        <div
                          key={opt.option_id}
                          className={`p-2 rounded border text-[11px] ${
                            check.is_feasible
                              ? 'bg-slate-950 border-slate-700/80'
                              : 'bg-rose-950/20 border-rose-900/60 opacity-80'
                          }`}
                        >
                          <div className="flex items-center justify-between mb-1">
                            <span className="font-bold text-cyan-300">
                              {opt.target_uav_id}: {actionLabel}
                            </span>
                            <div className="flex items-center gap-1">
                              {opt.solver_name && (
                                <span className="px-1 rounded text-[9px] font-mono bg-slate-800 text-slate-300">
                                  {opt.solver_name}
                                </span>
                              )}
                              <span
                                className={`px-1 rounded text-[9px] font-bold ${
                                  check.is_feasible
                                    ? 'bg-emerald-500/20 text-emerald-300'
                                    : 'bg-rose-500/20 text-rose-300'
                                }`}
                              >
                                {check.is_feasible ? 'KHẢ THI' : 'VI PHẠM'}
                              </span>
                            </div>
                          </div>

                          <div className="text-[10px] text-slate-400 space-y-0.5 mb-1.5">
                            {opt.adjustment.altitude_delta_m !== undefined &&
                              opt.adjustment.altitude_delta_m !== null && (
                                <div>
                                  Độ cao:{' '}
                                  <b className="text-white">
                                    {(opt.adjustment.altitude_delta_m > 0 ? '+' : '') +
                                      opt.adjustment.altitude_delta_m}
                                    m
                                  </b>{' '}
                                  (Đích: {opt.adjustment.target_altitude_m}m)
                                </div>
                              )}
                            {opt.adjustment.speed_delta_mps !== undefined &&
                              opt.adjustment.speed_delta_mps !== null && (
                                <div>
                                  Tốc độ:{' '}
                                  <b className="text-white">
                                    {(opt.adjustment.speed_delta_mps > 0 ? '+' : '') +
                                      opt.adjustment.speed_delta_mps}{' '}
                                    m/s
                                  </b>{' '}
                                  (Đích: {opt.adjustment.target_ground_speed_mps} m/s)
                                </div>
                              )}
                            {opt.adjustment.heading_delta_deg !== undefined &&
                              opt.adjustment.heading_delta_deg !== null && (
                                <div>
                                  Hướng bay:{' '}
                                  <b className="text-white">
                                    {(opt.adjustment.heading_delta_deg > 0 ? '+' : '') +
                                      opt.adjustment.heading_delta_deg}
                                    °
                                  </b>{' '}
                                  (Đích: {opt.adjustment.target_heading_deg}°)
                                </div>
                              )}
                          </div>

                          {/* Show single non-duplicated explanation */}
                          {check.is_feasible ? (
                            opt.selection_rationale && (
                              <div className="text-[10px] text-slate-300 bg-slate-900 p-1.5 rounded mb-2">
                                {opt.selection_rationale}
                              </div>
                            )
                          ) : (
                            <div className="text-[10px] text-rose-300 mb-2 space-y-0.5">
                              {(check.rejection_reasons.length > 0
                                ? check.rejection_reasons
                                : [opt.selection_rationale]
                              ).map((r, i) => (
                                <div key={i}>• {r}</div>
                              ))}
                            </div>
                          )}

                          {/* Action Buttons */}
                          <div className="flex items-center gap-1.5 pt-1">
                            <button
                              onClick={() => setPreviewedOption(isPreviewing ? null : opt)}
                              className={`flex-1 py-1 px-2 rounded text-[10px] font-medium flex items-center justify-center gap-1 transition-all ${
                                isPreviewing
                                  ? 'bg-cyan-500 text-slate-950 font-bold'
                                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300'
                              }`}
                            >
                              <Eye className="w-3 h-3" />
                              <span>{isPreviewing ? 'Đang xem 3D' : 'Xem trước 3D'}</span>
                            </button>

                            {check.is_feasible && session.lifecycle_state === 'PENDING_APPROVAL' && (
                              <>
                                <button
                                  onClick={() => handleApprove(session.session_id, opt.option_id)}
                                  className="py-1 px-2 bg-emerald-600 hover:bg-emerald-500 text-white rounded text-[10px] font-bold flex items-center gap-1 transition-all"
                                  title="Xác nhận phê duyệt và gửi lệnh thực thi"
                                >
                                  <Check className="w-3 h-3" />
                                  <span>Duyệt</span>
                                </button>
                                <button
                                  onClick={() => setRejectModalSessionId(session.session_id)}
                                  className="py-1 px-2 bg-rose-600 hover:bg-rose-500 text-white rounded text-[10px] font-bold flex items-center gap-1 transition-all"
                                  title="Từ chối phương án"
                                >
                                  <X className="w-3 h-3" />
                                  <span>Từ chối</span>
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {infeasibleOptions.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowInfeasible((v) => !v)}
                        className="w-full py-1.5 px-2 rounded border border-slate-800 bg-slate-900/70 hover:bg-slate-800 text-[10px] text-slate-400 hover:text-slate-200 flex items-center justify-center gap-1 transition-colors"
                      >
                        {showInfeasible ? (
                          <>
                            <ChevronUp className="w-3 h-3" />
                            <span>Ẩn {infeasibleOptions.length} phương án vi phạm</span>
                          </>
                        ) : (
                          <>
                            <ChevronDown className="w-3 h-3" />
                            <span>Xem thêm {infeasibleOptions.length} phương án bị loại</span>
                          </>
                        )}
                      </button>
                    )}

                    {/* Operational Lifecycle Status Bar */}
                    {session.lifecycle_state !== 'PENDING_APPROVAL' && (
                      <div className="mt-2 p-2 rounded bg-slate-900 border border-slate-700 text-[10px] space-y-1">
                        <div className="flex items-center justify-between text-slate-300">
                          <span>Quy trình xử lý:</span>
                          <span className="font-bold text-cyan-400">{lifecycleLabel}</span>
                        </div>
                        {session.approved_by && (
                          <div className="text-slate-400">
                            Phê duyệt bởi: {session.approved_by}
                            {session.command_execution_mode
                              ? ` · Kênh lệnh: ${session.command_execution_mode.toUpperCase()}`
                              : ''}
                          </div>
                        )}
                        {session.command_details && (
                          <div
                            className={`font-mono ${
                              session.lifecycle_state === 'FAILED' ||
                              session.lifecycle_state === 'TIMEOUT'
                                ? 'text-rose-400'
                                : 'text-cyan-300'
                            }`}
                          >
                            {session.command_details}
                          </div>
                        )}
                        {session.verification_details && (
                          <div className="text-emerald-400 font-mono">
                            ✓ {session.verification_details}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Reject Modal */}
      {rejectModalSessionId && (
        <div className="p-3 bg-rose-950/90 border-t border-rose-800 space-y-2 text-xs">
          <div className="font-bold text-rose-200">Xác nhận Từ chối Phương án:</div>
          <input
            type="text"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            className="w-full bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-white"
            placeholder="Lý do từ chối..."
          />
          <div className="flex justify-end gap-2">
            <button
              onClick={() => setRejectModalSessionId(null)}
              className="px-2 py-1 bg-slate-800 text-slate-300 rounded text-[10px]"
            >
              Hủy
            </button>
            <button
              onClick={() => handleReject(rejectModalSessionId)}
              className="px-2 py-1 bg-rose-600 text-white font-bold rounded text-[10px]"
            >
              Xác nhận từ chối
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
