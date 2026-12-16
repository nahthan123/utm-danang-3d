import React from 'react';
import { useMonitoringStore } from '../../stores/useMonitoringStore';
import { Cpu, History, Pause, Play, RotateCcw } from 'lucide-react';
import { formatUtcTime } from '../../utils/time';
import { computeFlightPlanSummary } from '../../services/trajectory/FlightPlanTimeline';

export const BottomBar: React.FC = () => {
  const {
    mode,
    wallClockIso,
    simClockIso,
    uavStates,
    flightPlans,
    restrictedZones,
    khoi1SafetyConfig,
    selectedUavId,
    selectedPlanId,
    totalReceivedPackets,
    droppedPacketsCount,
    outOfOrderCount,
    vuongOutboundEnabled,
    setVuongOutboundEnabled,
    inspectTimeUtc,
    inspectPlaying,
    sampleIntervalSec,
    setInspectTimeUtc,
    setInspectPlaying,
    stepInspectTimeMinutes,
  } = useMonitoringStore();

  const states = Object.values(uavStates);
  const freshCount = states.filter((u) => u.data_quality.freshness === 'FRESH').length;
  const degradedCount = states.filter((u) => u.data_quality.freshness === 'DEGRADED').length;
  const staleCount = states.filter(
    (u) => u.data_quality.freshness === 'STALE' || u.data_quality.freshness === 'LOST'
  ).length;
  const stepLabel = Math.max(1, Math.round(sampleIntervalSec / 60));

  const selectedUav = selectedUavId ? uavStates[selectedUavId] : undefined;
  const activePlan =
    (selectedPlanId ? flightPlans[selectedPlanId] : undefined) ||
    (selectedUav?.flight_plan_id ? flightPlans[selectedUav.flight_plan_id] : undefined) ||
    Object.values(flightPlans).find((p) => p.status !== 'CANCELLED' && p.status !== 'COMPLETED') ||
    Object.values(flightPlans)[0];
  const summary = activePlan ? computeFlightPlanSummary(activePlan) : null;
  const effectiveMs = Date.parse(inspectTimeUtc || (mode === 'DEMO' ? simClockIso : wallClockIso));
  const sliderPercent =
    summary && summary.arrival_ms > summary.departure_ms && Number.isFinite(effectiveMs)
      ? Math.min(
          100,
          Math.max(0, Math.round(((effectiveMs - summary.departure_ms) / (summary.arrival_ms - summary.departure_ms)) * 100))
        )
      : 0;

  return (
    <footer className="h-9 bg-slate-950/95 border-t border-slate-800 px-4 flex items-center justify-between text-[11px] font-mono text-slate-400 z-20 backdrop-blur-md select-none">
      {/* Left: UAV Link Health & Packet Counters */}
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-emerald-400" />
            <span>Tươi: {freshCount}</span>
          </div>
          <div className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-amber-400" />
            <span>Trễ: {degradedCount}</span>
          </div>
          <div className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-rose-400" />
            <span>Mất: {staleCount}</span>
          </div>
        </div>

        <div className="h-3 w-[1px] bg-slate-800 hidden 2xl:block" />

        <div className="hidden 2xl:flex items-center gap-2 text-slate-500">
          <span>Gói: {totalReceivedPackets}</span>
          <span>•</span>
          <span>Mất: {droppedPacketsCount}</span>
          <span>•</span>
          <span>Lệch: {outOfOrderCount}</span>
        </div>
      </div>

      {/* Center: Interactive 4D Timeline Slider & Scrubber */}
      <div className="flex items-center gap-1.5 bg-slate-900/90 border border-slate-700/80 rounded px-2 py-0.5">
        <History className="w-3 h-3 text-fuchsia-400" />
        <span className="text-[10px] text-slate-400 hidden xl:inline">TRA CỨU P(t):</span>
        {summary && (
          <>
            <button
              type="button"
              onClick={() => {
                if (!inspectPlaying && !inspectTimeUtc) {
                  setInspectTimeUtc(new Date(summary.departure_ms).toISOString());
                }
                setInspectPlaying(!inspectPlaying);
              }}
              className={`px-1.5 py-0.5 rounded text-[10px] flex items-center ${
                inspectPlaying
                  ? 'bg-fuchsia-600 text-white'
                  : 'bg-slate-800 hover:bg-slate-700 text-fuchsia-300'
              }`}
              title={inspectPlaying ? 'Tạm dừng tua 4D' : 'Phát tua nhanh lộ trình P(t)'}
            >
              {inspectPlaying ? <Pause className="w-2.5 h-2.5" /> : <Play className="w-2.5 h-2.5" />}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              value={sliderPercent}
              onChange={(e) => {
                const pct = Number(e.target.value);
                const tMs = summary.departure_ms + (pct / 100) * (summary.arrival_ms - summary.departure_ms);
                setInspectPlaying(false);
                setInspectTimeUtc(new Date(tMs).toISOString());
              }}
              className="w-20 sm:w-28 accent-fuchsia-500 cursor-pointer h-1.5"
              title={`Tua vị trí kế hoạch A→B (${sliderPercent}%)`}
            />
          </>
        )}
        <button
          type="button"
          onClick={() => stepInspectTimeMinutes(-5)}
          className="px-1.5 py-0.2 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px]"
          title="Lùi 5 phút"
        >
          -5p
        </button>
        <span
          className={`px-1.5 py-0.2 rounded text-[10px] font-semibold ${
            inspectTimeUtc
              ? 'bg-fuchsia-950/80 text-fuchsia-300 border border-fuchsia-700/70'
              : 'bg-emerald-950/60 text-emerald-300 border border-emerald-800/60'
          }`}
          title={`Mốc thời gian đang chiếu (${stepLabel}p/mẫu)`}
        >
          {inspectTimeUtc
            ? `MỐC ${formatUtcTime(inspectTimeUtc)}`
            : `LIVE (${formatUtcTime(mode === 'DEMO' ? simClockIso : wallClockIso)})`}
        </span>
        <button
          type="button"
          onClick={() => stepInspectTimeMinutes(5)}
          className="px-1.5 py-0.2 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px]"
          title="Tăng 5 phút"
        >
          +5p
        </button>
        {inspectTimeUtc && (
          <button
            type="button"
            onClick={() => setInspectTimeUtc(null)}
            className="ml-0.5 px-1.5 py-0.2 rounded bg-cyan-900/70 hover:bg-cyan-800 text-cyan-200 text-[10px] flex items-center gap-1"
            title="Quay về thời gian thực LIVE"
          >
            <RotateCcw className="w-2.5 h-2.5" />
            Live
          </button>
        )}
      </div>

      {/* Right: Khối 1 Sync Pills + UTM Ops Outbound Status Toggle */}
      <div className="flex items-center gap-2">
        {khoi1SafetyConfig && (
          <span
            title={`${khoi1SafetyConfig.name} (${khoi1SafetyConfig.code}) · Đệm ${khoi1SafetyConfig.timeBufferSec}s`}
            className="hidden xl:inline-flex items-center gap-1 px-2 py-0.5 rounded border border-cyan-800/70 bg-cyan-950/50 text-cyan-300"
          >
            Ngưỡng: {khoi1SafetyConfig.horizontalSeparationM}m/{khoi1SafetyConfig.verticalSeparationM}m · ≤{khoi1SafetyConfig.maxAllowedAltitudeM}m
          </span>
        )}
        <span
          title="Tổng số vùng cấm/hạn chế bay đang hiển thị trên bản đồ 3D (bao gồm Geozone từ Khối 1)"
          className="hidden lg:inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-700 bg-slate-900 text-slate-300"
        >
          Vùng cấm: {restrictedZones.filter((z) => z.active).length}
        </span>
        <button
          type="button"
          onClick={() => setVuongOutboundEnabled(!vuongOutboundEnabled)}
          title="Bật/tắt tự động gửi tiến độ về Khối 1 (:8080)"
          className={`flex items-center gap-1 px-2 py-0.5 rounded border transition-colors ${
            vuongOutboundEnabled
              ? 'text-emerald-400 bg-emerald-950/60 border-emerald-800/80 hover:bg-emerald-950'
              : 'text-slate-400 bg-slate-900 border-slate-700 hover:text-slate-200'
          }`}
        >
          <Cpu className="w-3 h-3" />
          UTM OPS: {vuongOutboundEnabled ? '2s/lần' : 'TẠM DỪNG'}
        </button>
      </div>
    </footer>
  );
};
