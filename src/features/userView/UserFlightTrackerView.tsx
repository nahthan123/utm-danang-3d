import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  ArrowDownRight,
  Compass,
  CornerUpLeft,
  CornerUpRight,
  MapPin,
  Navigation,
  Pause,
  Play,
  Radio,
  RotateCcw,
} from 'lucide-react';
import { useMonitoringStore } from '../../stores/useMonitoringStore';
import { FlightPlan } from '../../types/telemetry';
import { ObservedUAVState } from '../../types/monitoring';
import {
  computeFlightPlanSummary,
  formatDurationVietnamese,
  interpolatePlannedPositionAt,
} from '../../services/trajectory/FlightPlanTimeline';
import {
  DANANG_3D_BRIDGES,
  DANANG_PARKS_ENU,
  DANANG_RIVER_CENTERLINE_ENU,
  DANANG_ROADS_ENU,
} from '../../data/danang3DEnvironment';
import {
  buildRouteMilestones,
  computeLiveRouteSplit,
  createTopDownProjector,
  formatTimeShortLocal,
} from './userRouteGeometry';

interface UserFlightTrackerViewProps {
  initialPlanId?: string | null;
  initialUavId?: string | null;
  operatorId?: string | null;
  isEmbedded?: boolean;
  onExitUserView?: () => void;
}

const SVG_W = 920;
const SVG_H = 440;
const ALT_SVG_W = 540;
const ALT_SVG_H = 156;

function normalizePlanStatusLabel(status: string): { text: string; badgeClass: string } {
  switch (status) {
    case 'ACTIVE':
      return {
        text: 'Đang bay',
        badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      };
    case 'SCHEDULED':
    case 'APPROVED':
      return {
        text: 'Đã duyệt',
        badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
      };
    case 'COMPLETED':
      return {
        text: 'Đã dừng · Hoàn thành',
        badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
      };
    case 'CANCELLED':
      return {
        text: 'Đã dừng · Đã hủy',
        badgeClass: 'bg-rose-50 text-rose-700 border-rose-200',
      };
    default:
      return {
        text: status,
        badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
      };
  }
}

export const UserFlightTrackerView: React.FC<UserFlightTrackerViewProps> = ({
  initialPlanId,
  initialUavId,
  operatorId,
  isEmbedded = false,
  onExitUserView,
}) => {
  const {
    flightPlans,
    uavStates,
    restrictedZones,
    selectedPlanId,
    selectedUavId,
    connectionStatus,
    selectPlan,
  } = useMonitoringStore();

  const isLockedSinglePlan = Boolean(initialPlanId);

  const planList = useMemo(() => {
    const allSorted = Object.values(flightPlans).sort((a, b) => {
      const ta = Date.parse(b.departure_time_utc || '') || 0;
      const tb = Date.parse(a.departure_time_utc || '') || 0;
      return ta - tb;
    });
    if (operatorId && !initialPlanId) {
      return allSorted.filter((p) => p.operator_id === operatorId);
    }
    return allSorted;
  }, [flightPlans, operatorId, initialPlanId]);

  const [activePlanId, setActivePlanId] = useState<string | null>(initialPlanId || null);

  useEffect(() => {
    if (planList.length === 0) return;

    const findMatchingPlan = (needle?: string | null): FlightPlan | undefined => {
      if (!needle) return undefined;
      return planList.find(
        (p) => p.plan_id === needle || p.callsign === needle || p.uav_id === needle
      );
    };

    if (initialPlanId) {
      const locked = findMatchingPlan(initialPlanId);
      if (locked && locked.plan_id !== activePlanId) {
        setActivePlanId(locked.plan_id);
      }
      return;
    }

    const current = findMatchingPlan(activePlanId);
    if (current) {
      if (current.plan_id !== activePlanId) setActivePlanId(current.plan_id);
      return;
    }

    const fromQuery =
      findMatchingPlan(initialUavId) ||
      findMatchingPlan(selectedPlanId) ||
      findMatchingPlan(selectedUavId);

    if (fromQuery) {
      setActivePlanId(fromQuery.plan_id);
    } else {
      const preferred =
        planList.find((p) => p.status === 'ACTIVE' || p.status === 'SCHEDULED') || planList[0];
      setActivePlanId(preferred.plan_id);
    }
  }, [planList, activePlanId, initialPlanId, initialUavId, selectedPlanId, selectedUavId]);

  const activePlan = useMemo(
    () => planList.find((p) => p.plan_id === activePlanId) || (isLockedSinglePlan ? null : planList[0]) || null,
    [planList, activePlanId, isLockedSinglePlan]
  );

  const isStopped = Boolean(
    activePlan && (activePlan.status === 'COMPLETED' || activePlan.status === 'CANCELLED')
  );

  // Match live UAV strictly by flight_plan_id first; never bind live telemetry to stopped plans
  const liveUav: ObservedUAVState | null = useMemo(() => {
    if (!activePlan || isStopped) return null;
    const allLive = Object.values(uavStates);
    const exactPlanMatch = allLive.find((u) => u.flight_plan_id === activePlan.plan_id);
    if (exactPlanMatch) return exactPlanMatch;

    return (
      allLive.find(
        (u) =>
          (!u.flight_plan_id || u.flight_plan_id.startsWith('REG-') || activePlan.status === 'ACTIVE') &&
          (u.uav_id === activePlan.uav_id ||
            u.uav_id === activePlan.callsign ||
            (Boolean(activePlan.uvin) && (u.uav_id === activePlan.uvin || u.callsign === activePlan.uvin)))
      ) || null
    );
  }, [activePlan, isStopped, uavStates]);

  const [previewMode, setPreviewMode] = useState<boolean>(false);
  const [previewPlaying, setPreviewPlaying] = useState<boolean>(false);
  const [previewFraction, setPreviewFraction] = useState<number>(0);

  // Reset preview progress when switching plans or when plan status becomes stopped
  useEffect(() => {
    if (!activePlan) return;
    if (isStopped) {
      setPreviewMode(true);
      setPreviewPlaying(false);
      setPreviewFraction(activePlan.status === 'COMPLETED' ? 1 : 0);
      return;
    }
    if (!liveUav) {
      setPreviewMode(true);
      setPreviewPlaying(true);
      setPreviewFraction(0);
    } else {
      setPreviewMode(false);
      setPreviewPlaying(false);
    }
  }, [activePlan?.plan_id, activePlan?.status, isStopped, Boolean(liveUav)]);

  // Smooth preview animation loop (0% -> 100% over ~14 seconds)
  useEffect(() => {
    if (!previewMode || !previewPlaying) return;
    const timer = window.setInterval(() => {
      setPreviewFraction((prev) => (prev >= 1 ? 0 : Math.min(1, prev + 0.004)));
    }, 50);
    return () => window.clearInterval(timer);
  }, [previewMode, previewPlaying]);

  const summary = useMemo(
    () => (activePlan ? computeFlightPlanSummary(activePlan) : null),
    [activePlan]
  );

  const milestones = useMemo(
    () => (activePlan ? buildRouteMilestones(activePlan) : []),
    [activePlan]
  );

  // Determine current UAV position (Live telemetry vs 4D Planned Replay)
  const useLiveFeed = Boolean(liveUav) && !previewMode;
  const cursorTimeMs = useMemo(() => {
    if (!summary) return Date.now();
    return summary.departure_ms + previewFraction * Math.max(1000, summary.arrival_ms - summary.departure_ms);
  }, [summary, previewFraction]);

  const plannedSample = useMemo(() => {
    if (!activePlan) return null;
    return interpolatePlannedPositionAt(activePlan, cursorTimeMs);
  }, [activePlan, cursorTimeMs]);

  const currentLat = useLiveFeed
    ? liveUav!.position.latitude
    : plannedSample?.latitude ?? activePlan?.waypoints[0]?.latitude ?? 16.0612;
  const currentLon = useLiveFeed
    ? liveUav!.position.longitude
    : plannedSample?.longitude ?? activePlan?.waypoints[0]?.longitude ?? 108.2245;
  const currentAlt = useLiveFeed
    ? liveUav!.position.altitude_m
    : plannedSample?.altitude_m ?? activePlan?.waypoints[0]?.altitude_m ?? 60;
  const currentSpeed = useLiveFeed
    ? liveUav!.velocity.ground_speed_mps
    : summary?.avg_speed_mps ?? 14;
  const targetHeadingDeg = useLiveFeed
    ? liveUav!.velocity.heading_deg
    : plannedSample?.heading_deg ?? 90;

  // Smooth shortest-angle rotation for GrabFood-like left/right UAV turning
  const [visualHeadingDeg, setVisualHeadingDeg] = useState<number>(targetHeadingDeg);
  const visualHeadingRef = useRef<number>(targetHeadingDeg);

  useEffect(() => {
    const cur = visualHeadingRef.current;
    const diff = ((targetHeadingDeg - cur + 540) % 360) - 180;
    const next = Math.abs(diff) < 0.3 ? targetHeadingDeg : (cur + diff * 0.35 + 360) % 360;
    visualHeadingRef.current = next;
    setVisualHeadingDeg(next);
  }, [targetHeadingDeg, currentLat, currentLon]);

  const routeSplit = useMemo(() => {
    if (!activePlan) return null;
    return computeLiveRouteSplit(activePlan, currentLat, currentLon);
  }, [activePlan, currentLat, currentLon]);

  const progressPct = useLiveFeed
    ? routeSplit?.progressPercent ?? 0
    : Math.round(previewFraction * 1000) / 10;

  // Build top-down projector scoped tightly around the active route
  const projector = useMemo(() => {
    const pts = activePlan
      ? [
          ...activePlan.waypoints.map((w) => ({ latitude: w.latitude, longitude: w.longitude })),
          { latitude: currentLat, longitude: currentLon },
        ]
      : [{ latitude: 16.0612, longitude: 108.2245 }];
    return createTopDownProjector(pts, SVG_W, SVG_H, 74);
  }, [activePlan, currentLat, currentLon]);

  const uavPt = projector.projectLatLon(currentLat, currentLon);
  const completedPolyline = (routeSplit?.completedCoords || [])
    .map((p) => {
      const pt = projector.projectLatLon(p.latitude, p.longitude);
      return `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`;
    })
    .join(' ');
  const remainingPolyline = (routeSplit?.remainingCoords || [])
    .map((p) => {
      const pt = projector.projectLatLon(p.latitude, p.longitude);
      return `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`;
    })
    .join(' ');

  // Altitude profile SVG coordinates
  const altMax = useMemo(() => {
    const maxWpAlt = milestones.reduce((m, item) => Math.max(m, item.altitudeM), 100);
    return Math.max(130, Math.ceil((maxWpAlt + 15) / 10) * 10);
  }, [milestones]);

  const altStartMs = milestones[0]?.timeMs ?? 0;
  const altEndMs = milestones[milestones.length - 1]?.timeMs ?? altStartMs + 60_000;
  const altSpanMs = Math.max(1000, altEndMs - altStartMs);

  const altPadL = 40;
  const altPadR = 20;
  const altPadT = 18;
  const altPadB = 26;
  const altPlotW = ALT_SVG_W - altPadL - altPadR;
  const altPlotH = ALT_SVG_H - altPadT - altPadB;

  const altToY = (alt: number) => altPadT + altPlotH * (1 - Math.min(altMax, Math.max(0, alt)) / altMax);
  const msToX = (ms: number) => altPadL + altPlotW * Math.min(1, Math.max(0, (ms - altStartMs) / altSpanMs));
  const pctToX = (pct: number) => altPadL + altPlotW * Math.min(1, Math.max(0, pct / 100));

  const altPolyline = milestones
    .map((m) => `${msToX(m.timeMs).toFixed(1)},${altToY(m.altitudeM).toFixed(1)}`)
    .join(' ');

  const altAreaPath = useMemo(() => {
    if (milestones.length < 2) return '';
    const pts = milestones.map((m) => `${msToX(m.timeMs).toFixed(1)},${altToY(m.altitudeM).toFixed(1)}`);
    const lastX = msToX(milestones[milestones.length - 1].timeMs).toFixed(1);
    const firstX = msToX(milestones[0].timeMs).toFixed(1);
    const baseY = (altPadT + altPlotH).toFixed(1);
    return `M ${firstX},${baseY} L ${pts.join(' L ')} L ${lastX},${baseY} Z`;
  }, [milestones, altMax]);

  const activeAltCursorX = useLiveFeed
    ? pctToX(progressPct)
    : msToX(cursorTimeMs);
  const activeAltCursorY = altToY(currentAlt);

  const handleJumpToMilestone = (ms: number, fracFallback: number) => {
    setPreviewMode(true);
    setPreviewPlaying(false);
    const frac = altSpanMs > 0 ? Math.min(1, Math.max(0, (ms - altStartMs) / altSpanMs)) : fracFallback;
    setPreviewFraction(frac);
  };

  if (!activePlan) {
    return (
      <div className="w-screen h-screen bg-slate-50 text-slate-800 flex flex-col items-center justify-center p-6 gap-4">
        <Navigation className="w-10 h-10 text-sky-600 animate-pulse" />
        <h2 className="text-lg font-bold text-slate-900">Chưa có lộ trình bay nào để hiển thị</h2>
        <p className="text-sm text-slate-600 text-center max-w-md">
          Hãy duyệt một kế hoạch bay bên SkyPermit hoặc chuyển sang chế độ Điều phối 3D để kiểm tra kết nối.
        </p>
        {!isEmbedded && onExitUserView && (
          <button
            type="button"
            onClick={onExitUserView}
            className="px-4 py-2 rounded-lg bg-sky-600 text-white font-semibold text-sm hover:bg-sky-700 transition-colors"
          >
            Quay lại Điều phối 3D
          </button>
        )}
      </div>
    );
  }

  const statusMeta = normalizePlanStatusLabel(activePlan.status);
  const routeTitle = `${activePlan.departure_name || 'Điểm đi A'} → ${activePlan.destination_name || 'Điểm đến B'}`;

  return (
    <div className="w-screen h-screen flex flex-col bg-slate-50 text-slate-900 overflow-hidden select-none">
      {/* 1. Bright SkyPermit + GrabFood Top Status & Route Header */}
      <header className="bg-white border-b border-slate-200 px-3 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-3 z-20 shadow-sm">
        <div className="flex items-center gap-3 min-w-0">
          {!isEmbedded && onExitUserView && (
            <button
              type="button"
              onClick={onExitUserView}
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-xs font-semibold text-slate-700 transition-colors shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Điều phối 3D</span>
            </button>
          )}

          <div className="w-9 h-9 rounded-xl bg-sky-50 border border-sky-200 flex items-center justify-center shrink-0">
            <Navigation className="w-4 h-4 text-sky-600" />
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-mono font-bold text-sm sm:text-base text-slate-900 truncate">
                {activePlan.callsign}
              </span>
              <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full border ${statusMeta.badgeClass}`}>
                {statusMeta.text}
              </span>
              {useLiveFeed ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-ping" />
                  Trực tiếp
                </span>
              ) : isStopped && !previewPlaying ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
                  Đã dừng
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                  {isStopped ? 'Đang xem lại' : 'Xem thử lộ trình'}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-600 truncate mt-0.5">{routeTitle}</p>
          </div>
        </div>

        {/* Plan Switcher (hidden when locked to one user's specific plan) + Mode Toggle */}
        <div className="flex items-center gap-2 flex-wrap">
          {!isLockedSinglePlan && planList.length > 1 && (
            <select
              aria-label="Chọn lộ trình UAV"
              value={activePlan.plan_id}
              onChange={(e) => {
                const id = e.target.value;
                setActivePlanId(id);
                selectPlan(id);
              }}
              className="bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:border-sky-500 max-w-[270px]"
            >
              {planList.map((p) => (
                <option key={p.plan_id} value={p.plan_id}>
                  {p.callsign} · {p.departure_name || 'A'} → {p.destination_name || 'B'} ({normalizePlanStatusLabel(p.status).text})
                </option>
              ))}
            </select>
          )}

          {liveUav && !isStopped && (
            <button
              type="button"
              onClick={() => {
                setPreviewMode(false);
                setPreviewPlaying(false);
              }}
              className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
                useLiveFeed
                  ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm'
                  : 'bg-white text-slate-700 border-slate-300 hover:border-emerald-500'
              }`}
            >
              <span className="inline-flex items-center gap-1">
                <Radio className="w-3.5 h-3.5" />
                Live
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              if (!previewMode || (isStopped && !previewPlaying && previewFraction >= 0.99)) {
                setPreviewMode(true);
                setPreviewPlaying(true);
                setPreviewFraction(0);
              } else {
                setPreviewPlaying((v) => !v);
              }
            }}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors inline-flex items-center gap-1.5 ${
              previewMode && (!isStopped || previewPlaying)
                ? 'bg-sky-600 text-white border-sky-600 shadow-sm'
                : 'bg-sky-50 text-sky-700 border-sky-200 hover:bg-sky-100'
            }`}
          >
            {previewMode && previewPlaying ? (
              <>
                <Pause className="w-3.5 h-3.5" />
                <span>Tạm dừng</span>
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5" />
                <span>{isStopped ? 'Xem lại lộ trình' : previewMode ? 'Tiếp tục' : 'Xem thử lộ trình'}</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* GrabFood Progress Strip */}
      <div className="bg-white/90 border-b border-slate-200 px-4 py-2 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-3 flex-1 min-w-[240px]">
          <span className="font-semibold text-emerald-700 font-mono whitespace-nowrap">
            {progressPct.toFixed(0)}% hoàn thành
          </span>
          <div className="flex-1 h-2 bg-slate-200 rounded-full overflow-hidden max-w-md">
            <div
              className="h-full bg-gradient-to-r from-emerald-500 to-sky-500 rounded-full transition-all duration-150"
              style={{ width: `${Math.min(100, Math.max(0, progressPct))}%` }}
            />
          </div>
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 text-slate-800 font-medium whitespace-nowrap">
            {isStopped && !previewPlaying ? (
              <>
                <MapPin className="w-3.5 h-3.5 text-slate-500" />
                <span>Chuyến bay đã dừng</span>
              </>
            ) : (
              <>
                {routeSplit?.upcomingTurn?.direction === 'LEFT' ? (
                  <CornerUpLeft className="w-3.5 h-3.5 text-amber-600" />
                ) : routeSplit?.upcomingTurn?.direction === 'RIGHT' ? (
                  <CornerUpRight className="w-3.5 h-3.5 text-amber-600" />
                ) : (
                  <MapPin className="w-3.5 h-3.5 text-emerald-600" />
                )}
                <span>{routeSplit?.upcomingActionLabel}</span>
              </>
            )}
          </span>
        </div>

        <div className="flex items-center gap-4 text-slate-600 font-mono text-[11px] flex-wrap">
          <span>
            Độ cao: <strong className="text-sky-700">{currentAlt.toFixed(1)}m</strong>
          </span>
          <span>
            Tốc độ: <strong className="text-slate-900">{currentSpeed.toFixed(1)} m/s</strong>
          </span>
          <span>
            Hướng: <strong className="text-slate-900">{Math.round(targetHeadingDeg)}°</strong>
          </span>
          {summary && (
            <span>
              Tổng: <strong className="text-slate-900">{summary.total_distance_m}m</strong> ·{' '}
              <strong className="text-slate-900">{formatDurationVietnamese(summary.duration_seconds)}</strong>
            </span>
          )}
          <span className={connectionStatus === 'CONNECTED' ? 'text-emerald-700 font-semibold' : 'text-amber-700 font-semibold'}>
            ● {connectionStatus === 'CONNECTED' ? 'WS Live' : 'Offline'}
          </span>
        </div>
      </div>

      {/* 2. Center Bright GrabFood-style Top-Down Map */}
      <main className="flex-1 min-h-0 relative bg-[#f1f5f9] overflow-hidden">
        <svg
          viewBox={`0 0 ${SVG_W} ${SVG_H}`}
          preserveAspectRatio="xMidYMid meet"
          className="w-full h-full block"
          aria-label="Bản đồ lộ trình nhìn từ trên xuống"
        >
          <defs>
            <pattern id="userGridLight" width="40" height="40" patternUnits="userSpaceOnUse">
              <path d="M 40 0 L 0 0 0 40" fill="none" stroke="rgba(148,163,184,0.22)" strokeWidth="1" />
            </pattern>
            <filter id="emeraldShadowLight" x="-30%" y="-30%" width="160%" height="160%">
              <feDropShadow dx="0" dy="1" stdDeviation="2" floodColor="#059669" floodOpacity="0.35" />
            </filter>
          </defs>

          {/* Clean light map ground & subtle city grid */}
          <rect x="0" y="0" width={SVG_W} height={SVG_H} fill="#f1f5f9" />
          <rect x="0" y="0" width={SVG_W} height={SVG_H} fill="url(#userGridLight)" />

          {/* Urban parks */}
          {DANANG_PARKS_ENU.map((pk) => {
            const c = projector.projectEnu(pk.x, pk.y);
            const wPx = projector.metersToPx(pk.widthM);
            const hPx = projector.metersToPx(pk.depthM);
            return (
              <rect
                key={pk.id}
                x={c.x - wPx / 2}
                y={c.y - hPx / 2}
                width={wPx}
                height={hPx}
                rx={6}
                fill="#dcfce7"
                stroke="#86efac"
                strokeWidth="1"
              />
            );
          })}

          {/* Han River */}
          <polyline
            fill="none"
            stroke="#bae6fd"
            strokeWidth={Math.max(18, projector.metersToPx(185))}
            strokeLinecap="round"
            strokeLinejoin="round"
            points={DANANG_RIVER_CENTERLINE_ENU.map((pt) => {
              const p = projector.projectEnu(pt.x, pt.y);
              return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
            }).join(' ')}
          />

          {/* Major city roads */}
          {DANANG_ROADS_ENU.map((road) => (
            <polyline
              key={road.id}
              fill="none"
              stroke="#ffffff"
              strokeWidth={Math.max(3, projector.metersToPx(road.widthM))}
              strokeLinecap="round"
              strokeLinejoin="round"
              points={road.points
                .map((pt) => {
                  const p = projector.projectEnu(pt.x, pt.y);
                  return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
                })
                .join(' ')}
            />
          ))}

          {/* Han River bridges */}
          {DANANG_3D_BRIDGES.map((br) => {
            const p1 = projector.projectLatLon(br.startLat, br.startLon);
            const p2 = projector.projectLatLon(br.endLat, br.endLon);
            const midX = (p1.x + p2.x) / 2;
            const midY = (p1.y + p2.y) / 2;
            return (
              <g key={br.id}>
                <line
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  stroke="#94a3b8"
                  strokeWidth={Math.max(4, projector.metersToPx(br.widthM))}
                  strokeLinecap="round"
                />
                <text
                  x={midX}
                  y={midY - 8}
                  textAnchor="middle"
                  fill="#475569"
                  fontSize="10"
                  fontWeight="600"
                  fontFamily="sans-serif"
                >
                  {br.name}
                </text>
              </g>
            );
          })}

          {/* Restricted NFZ zones */}
          {restrictedZones
            .filter((z) => z.active)
            .map((zone) => {
              const pts = zone.boundary
                .map((b) => {
                  const p = projector.projectLatLon(b.latitude, b.longitude);
                  return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
                })
                .join(' ');
              return (
                <polygon
                  key={zone.zone_id}
                  points={pts}
                  fill="rgba(239, 68, 68, 0.12)"
                  stroke="rgba(220, 38, 38, 0.55)"
                  strokeWidth="1.5"
                  strokeDasharray="6 4"
                />
              );
            })}

          {/* Remaining planned path (dashed SkyPermit blue) */}
          {remainingPolyline && (
            <polyline
              fill="none"
              stroke="#0284c7"
              strokeWidth="4"
              strokeDasharray="9 7"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={remainingPolyline}
            />
          )}

          {/* Completed path (solid GrabFood emerald) */}
          {completedPolyline && (
            <polyline
              fill="none"
              stroke="#059669"
              strokeWidth="5"
              strokeLinecap="round"
              strokeLinejoin="round"
              filter="url(#emeraldShadowLight)"
              points={completedPolyline}
            />
          )}

          {/* Mid-segment altitude change badges */}
          {milestones.slice(1).map((m, idx) => {
            const prev = milestones[idx];
            const p1 = projector.projectLatLon(prev.latitude, prev.longitude);
            const p2 = projector.projectLatLon(m.latitude, m.longitude);
            const distPx = Math.hypot(p2.x - p1.x, p2.y - p1.y);
            if (distPx < 55) return null;
            const mx = (p1.x + p2.x) / 2;
            const my = (p1.y + p2.y) / 2;
            const label =
              m.altitudeAction === 'CLIMB'
                ? `↗ +${Math.abs(m.altitudeDeltaM)}m`
                : m.altitudeAction === 'DESCEND'
                  ? `↘ -${Math.abs(m.altitudeDeltaM)}m`
                  : `→ ${m.altitudeM}m`;
            const badgeColor =
              m.altitudeAction === 'CLIMB'
                ? '#d97706'
                : m.altitudeAction === 'DESCEND'
                  ? '#0284c7'
                  : '#475569';
            return (
              <g key={`seg-${m.index}`} transform={`translate(${mx}, ${my})`}>
                <rect
                  x="-34"
                  y="-10"
                  width="68"
                  height="20"
                  rx="10"
                  fill="rgba(255, 255, 255, 0.96)"
                  stroke={badgeColor}
                  strokeWidth="1.2"
                />
                <text
                  x="0"
                  y="3.5"
                  textAnchor="middle"
                  fill={badgeColor}
                  fontSize="10"
                  fontWeight="700"
                  fontFamily="monospace"
                >
                  {label}
                </text>
              </g>
            );
          })}

          {/* Waypoint nodes (A, 2, 3..., B) with timestamp & altitude */}
          {milestones.map((m) => {
            const pt = projector.projectLatLon(m.latitude, m.longitude);
            const isStart = m.index === 0;
            const isEnd = m.index === milestones.length - 1;
            const pinColor = isStart ? '#059669' : isEnd ? '#e11d48' : '#0284c7';
            const turnTag =
              m.turnDirection === 'LEFT'
                ? ' ↰'
                : m.turnDirection === 'RIGHT'
                  ? ' ↱'
                  : '';
            const pillText = `${m.timeLabel} · ${m.altitudeM}m${turnTag}`;
            const pillW = Math.max(94, pillText.length * 6.4 + 14);
            const labelYOffset = m.index % 2 === 0 ? -24 : 28;

            return (
              <g
                key={`wp-${m.index}`}
                className="cursor-pointer"
                onClick={() =>
                  handleJumpToMilestone(m.timeMs, m.index / Math.max(1, milestones.length - 1))
                }
              >
                <circle cx={pt.x} cy={pt.y} r="14" fill={pinColor} opacity="0.18" />
                <circle cx={pt.x} cy={pt.y} r="10" fill={pinColor} stroke="#ffffff" strokeWidth="2.2" />
                <text
                  x={pt.x}
                  y={pt.y + 3.5}
                  textAnchor="middle"
                  fill="#ffffff"
                  fontSize="10"
                  fontWeight="800"
                  fontFamily="monospace"
                >
                  {m.code}
                </text>

                <g transform={`translate(${pt.x}, ${pt.y + labelYOffset})`}>
                  <rect
                    x={-pillW / 2}
                    y="-10"
                    width={pillW}
                    height="20"
                    rx="6"
                    fill="rgba(255, 255, 255, 0.96)"
                    stroke="#cbd5e1"
                    strokeWidth="1"
                  />
                  <text
                    x="0"
                    y="3.5"
                    textAnchor="middle"
                    fill="#0f172a"
                    fontSize="10"
                    fontWeight="600"
                    fontFamily="monospace"
                  >
                    {pillText}
                  </text>
                </g>
              </g>
            );
          })}

          {/* Rotating GrabFood-style UAV Marker */}
          <g transform={`translate(${uavPt.x}, ${uavPt.y})`}>
            {!(isStopped && !previewPlaying) && (
              <circle r="24" fill="rgba(5, 150, 105, 0.16)" stroke="rgba(5, 150, 105, 0.45)" strokeWidth="1.3">
                <animate attributeName="r" values="16;28;16" dur="2s" repeatCount="indefinite" />
                <animate attributeName="opacity" values="0.7;0.15;0.7" dur="2s" repeatCount="indefinite" />
              </circle>
            )}

            {/* Rotated directional drone body (0° = North/-Y) */}
            <g transform={`rotate(${visualHeadingDeg})`}>
              <line x1="-10" y1="-10" x2="10" y2="10" stroke="#475569" strokeWidth="2.2" />
              <line x1="10" y1="-10" x2="-10" y2="10" stroke="#475569" strokeWidth="2.2" />
              <circle cx="-10" cy="-10" r="3.8" fill="rgba(2,132,199,0.22)" stroke="#0284c7" strokeWidth="1.3" />
              <circle cx="10" cy="-10" r="3.8" fill="rgba(2,132,199,0.22)" stroke="#0284c7" strokeWidth="1.3" />
              <circle cx="-10" cy="10" r="3.8" fill="rgba(5,150,105,0.22)" stroke={isStopped && !previewPlaying ? '#64748b' : '#059669'} strokeWidth="1.3" />
              <circle cx="10" cy="10" r="3.8" fill="rgba(5,150,105,0.22)" stroke={isStopped && !previewPlaying ? '#64748b' : '#059669'} strokeWidth="1.3" />
              {/* Forward chevron nose */}
              <polygon points="0,-14 6.5,5 0,1.5 -6.5,5" fill={isStopped && !previewPlaying ? '#475569' : '#059669'} stroke="#ffffff" strokeWidth="1.5" />
            </g>

            {/* Floating tag */}
            <g transform="translate(0, -30)">
              <rect
                x="-56"
                y="-11"
                width="112"
                height="20"
                rx="10"
                fill={isStopped && !previewPlaying ? '#475569' : '#059669'}
                stroke="#ffffff"
                strokeWidth="1.4"
              />
              <text
                x="0"
                y="2.5"
                textAnchor="middle"
                fill="#ffffff"
                fontSize="10"
                fontWeight="700"
                fontFamily="monospace"
              >
                {isStopped && !previewPlaying ? `${activePlan.callsign} · Đã dừng` : `${activePlan.callsign} · ${Math.round(currentAlt)}m`}
              </text>
            </g>
          </g>
        </svg>

        {/* Top-left mini compass / legend pill */}
        <div className="absolute top-3 left-3 bg-white/95 border border-slate-200 rounded-lg px-2.5 py-1.5 shadow-sm backdrop-blur-md text-[11px] text-slate-700 flex items-center gap-3 pointer-events-none">
          <span className="inline-flex items-center gap-1 text-sky-700 font-semibold">
            <Compass className="w-3.5 h-3.5" />
            Nhìn từ trên xuống (Bắc ↑)
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-3 h-1 rounded bg-emerald-600 inline-block" /> Đã bay
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="w-3 h-0.5 border-t-2 border-dashed border-sky-600 inline-block" /> Sắp bay
          </span>
        </div>
      </main>

      {/* 3. Synchronized Altitude-vs-Time Profile + Change Milestones */}
      <footer className="bg-white border-t border-slate-200 px-3 sm:px-5 py-2.5 grid grid-cols-1 lg:grid-cols-12 gap-3 z-20">
        {/* Left: Altitude vs Time Chart + Scrubber */}
        <div className="lg:col-span-7 bg-slate-50 border border-slate-200 rounded-xl p-2.5 flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-slate-800">
              Biểu đồ thay đổi độ cao theo thời điểm (m AGL)
            </span>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-mono font-semibold text-sky-700">
                {formatTimeShortLocal(cursorTimeMs)} · {currentAlt.toFixed(1)}m
              </span>
              {previewMode && (
                <button
                  type="button"
                  onClick={() => {
                    setPreviewFraction(0);
                    setPreviewPlaying(true);
                  }}
                  title="Chạy lại từ đầu"
                  className="p-1 rounded bg-white border border-slate-300 hover:bg-slate-100 text-slate-700"
                >
                  <RotateCcw className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <svg
            viewBox={`0 0 ${ALT_SVG_W} ${ALT_SVG_H}`}
            className="w-full h-[126px] block"
            aria-label="Biểu đồ thay đổi độ cao theo thời gian"
          >
            {/* Horizontal altitude guides */}
            {[0, 60, 120].map((level) => {
              const y = altToY(level);
              const isCeil = level === 120;
              return (
                <g key={level}>
                  <line
                    x1={altPadL}
                    y1={y}
                    x2={ALT_SVG_W - altPadR}
                    y2={y}
                    stroke={isCeil ? 'rgba(217, 119, 6, 0.65)' : '#cbd5e1'}
                    strokeWidth="1"
                    strokeDasharray={isCeil ? '4 4' : undefined}
                  />
                  <text
                    x={altPadL - 6}
                    y={y + 3}
                    textAnchor="end"
                    fill={isCeil ? '#b45309' : '#64748b'}
                    fontSize="9.5"
                    fontWeight="600"
                    fontFamily="monospace"
                  >
                    {level}m
                  </text>
                </g>
              );
            })}

            {/* Area fill & polyline */}
            {altAreaPath && <path d={altAreaPath} fill="rgba(2, 132, 199, 0.12)" />}
            {altPolyline && (
              <polyline
                fill="none"
                stroke="#0284c7"
                strokeWidth="2.5"
                strokeLinejoin="round"
                points={altPolyline}
              />
            )}

            {/* Vertical synced cursor */}
            <line
              x1={activeAltCursorX}
              y1={altPadT}
              x2={activeAltCursorX}
              y2={altPadT + altPlotH}
              stroke="#059669"
              strokeWidth="1.5"
              strokeDasharray="3 3"
            />
            <circle cx={activeAltCursorX} cy={activeAltCursorY} r="5.5" fill="#059669" stroke="#ffffff" strokeWidth="1.8" />

            {/* Waypoint altitude/time nodes */}
            {milestones.map((m) => {
              const x = msToX(m.timeMs);
              const y = altToY(m.altitudeM);
              return (
                <g
                  key={`alt-node-${m.index}`}
                  className="cursor-pointer"
                  onClick={() =>
                    handleJumpToMilestone(m.timeMs, m.index / Math.max(1, milestones.length - 1))
                  }
                >
                  <circle cx={x} cy={y} r="4.5" fill="#ffffff" stroke="#0284c7" strokeWidth="2.2" />
                  <text
                    x={x}
                    y={Math.max(11, y - 8)}
                    textAnchor="middle"
                    fill="#0f172a"
                    fontSize="9.5"
                    fontWeight="700"
                    fontFamily="monospace"
                  >
                    {m.code}:{m.altitudeM}m
                  </text>
                  <text
                    x={x}
                    y={ALT_SVG_H - 6}
                    textAnchor="middle"
                    fill="#64748b"
                    fontSize="9"
                    fontFamily="monospace"
                  >
                    {m.timeLabel.slice(0, 5)}
                  </text>
                </g>
              );
            })}
          </svg>

          {/* Interactive timeline scrubber */}
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                if (!previewMode) {
                  setPreviewMode(true);
                  setPreviewPlaying(true);
                } else {
                  setPreviewPlaying((p) => !p);
                }
              }}
              className="w-6 h-6 rounded-md bg-emerald-50 border border-emerald-300 text-emerald-700 flex items-center justify-center hover:bg-emerald-100 shrink-0"
              aria-label="Phát hoặc tạm dừng mô phỏng lộ trình"
            >
              {previewMode && previewPlaying ? (
                <Pause className="w-3.5 h-3.5" />
              ) : (
                <Play className="w-3.5 h-3.5" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={1000}
              value={Math.round(progressPct * 10)}
              onChange={(e) => {
                setPreviewMode(true);
                setPreviewPlaying(false);
                setPreviewFraction(Number(e.target.value) / 1000);
              }}
              aria-label="Thanh thời gian lộ trình bay"
              className="w-full accent-emerald-600 cursor-pointer h-1.5"
            />
          </div>
        </div>

        {/* Right: Timestamped Altitude & Turn Change Milestones */}
        <div className="lg:col-span-5 bg-slate-50 border border-slate-200 rounded-xl p-2.5 flex flex-col gap-1.5 max-h-[195px] overflow-y-auto">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-800">Các mốc thay đổi độ cao & hướng rẽ</span>
            <span className="text-[11px] text-slate-500">{milestones.length} điểm nút</span>
          </div>

          <div className="space-y-1.5">
            {milestones.map((m) => {
              const isPassed = progressPct >= m.progressPercent;
              return (
                <button
                  key={`ms-${m.index}`}
                  type="button"
                  onClick={() =>
                    handleJumpToMilestone(m.timeMs, m.index / Math.max(1, milestones.length - 1))
                  }
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg border text-xs transition-colors flex items-center justify-between gap-2 ${
                    isPassed
                      ? 'bg-emerald-50/80 border-emerald-200 text-slate-900'
                      : 'bg-white border-slate-200 text-slate-700 hover:border-sky-300'
                  }`}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`w-5 h-5 rounded-full text-[10px] font-bold font-mono flex items-center justify-center shrink-0 ${
                        m.index === 0
                          ? 'bg-emerald-600 text-white'
                          : m.index === milestones.length - 1
                            ? 'bg-rose-600 text-white'
                            : 'bg-sky-600 text-white'
                      }`}
                    >
                      {m.code}
                    </span>
                    <div className="min-w-0">
                      <div className="font-medium truncate text-slate-900">
                        {m.name} · <span className="font-mono text-sky-700">{m.timeLabel}</span>
                      </div>
                      <div className="text-[11px] text-slate-500 flex items-center gap-2">
                        <span>Độ cao: {m.altitudeM}m</span>
                        {m.turnDirection !== 'START' && m.turnDirection !== 'END' && (
                          <span className="text-amber-700 font-medium">• {m.turnLabel}</span>
                        )}
                      </div>
                    </div>
                  </div>

                  <span
                    className={`text-[11px] font-mono font-semibold px-2 py-0.5 rounded shrink-0 inline-flex items-center gap-0.5 ${
                      m.altitudeAction === 'CLIMB'
                        ? 'bg-amber-100 text-amber-800'
                        : m.altitudeAction === 'DESCEND'
                          ? 'bg-sky-100 text-sky-800'
                          : 'bg-slate-200/80 text-slate-700'
                    }`}
                  >
                    {m.altitudeAction === 'CLIMB' && <ArrowUpRight className="w-3 h-3" />}
                    {m.altitudeAction === 'DESCEND' && <ArrowDownRight className="w-3 h-3" />}
                    {m.altitudeAction === 'START'
                      ? 'Xuất phát'
                      : m.altitudeAction === 'CLIMB'
                        ? `+${m.altitudeDeltaM}m`
                        : m.altitudeAction === 'DESCEND'
                          ? `${m.altitudeDeltaM}m`
                          : 'Giữ độ cao'}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </footer>
    </div>
  );
};
