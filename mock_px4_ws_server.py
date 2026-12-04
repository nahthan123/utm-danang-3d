"""
Mock PX4 / FastAPI WebSocket Telemetry Server (10Hz Multi-UAV + Direct MAVLink Commands)
Matches the exact JSON payload schema and endpoints (ws://localhost:<PORT>/ws/telemetry
and POST http://localhost:<PORT>/api/commands) of Khối 2 for offline testing of Khối 4 (Web 3D).

Run:
    $env:PORT=8001; python mock_px4_ws_server.py
"""

import asyncio
from contextlib import asynccontextmanager, closing
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import sqlite3
import time
from typing import Any, Dict, List, Set

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
import uvicorn

from backend.app.services.mvp_airspace import normalize_coords_to_danang_mvp

HOME_LAT = 16.0608
HOME_LON = 108.2225
GROUND_MSL = 10.0

UAV_ROUTES = [
    {
        "uav_id": "uav-1",
        "flight_plan_id": "11111111-1111-4111-8111-111111111111",
        "system_id": 1,
        "speed_cruise": 14.0,
        "waypoints": [
            (16.0612, 108.2245, 78.0),   # Vertiport Cầu Rồng (Mặt đất)
            (16.0612, 108.2253, 82.0),   # Trên vòm Cầu Rồng
            (16.0646, 108.2278, 84.0),   # Công viên Bờ Đông
            (16.0664, 108.2227, 80.0),   # Công viên Bạch Đằng
        ],
    },
    {
        "uav_id": "uav-2",
        "flight_plan_id": "22222222-2222-4222-8222-222222222222",
        "system_id": 2,
        "speed_cruise": 15.0,
        "waypoints": [
            (16.0646, 108.2278, 96.0),   # Bãi đáp Công viên Bờ Đông
            (16.0723, 108.2256, 100.0),  # Trên Cầu Sông Hàn
            (16.0770, 108.2254, 102.0),  # Sông Hàn Bắc
            (16.0695, 108.2258, 98.0),   # Sông Hàn Giữa
        ],
    },
]


class CommandRequest(BaseModel):
    uav_id: str
    command_type: str
    parameters: Dict[str, Any] = Field(default_factory=dict)


def calc_bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    d_lat = (lat2 - lat1) * 111319.5
    d_lon = (lon2 - lon1) * 111319.5 * math.cos(math.radians(lat1))
    if math.hypot(d_lat, d_lon) < 0.05:
        return 90.0
    ang = math.degrees(math.atan2(d_lon, d_lat))
    return (ang + 360.0) % 360.0


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    d_lat = (lat2 - lat1) * 111319.5
    d_lon = (lon2 - lon1) * 111319.5 * math.cos(math.radians(lat1))
    return math.hypot(d_lat, d_lon)


def move_lat_lon(lat: float, lon: float, heading_deg: float, distance_m: float) -> tuple[float, float]:
    rad = math.radians(heading_deg)
    d_north = distance_m * math.cos(rad)
    d_east = distance_m * math.sin(rad)
    new_lat = lat + d_north / 111319.5
    new_lon = lon + d_east / (111319.5 * max(0.2, math.cos(math.radians(lat))))
    return new_lat, new_lon


def _build_uav_state(
    uav_id: str,
    system_id: int,
    waypoints: List[tuple[float, float, float]],
    flight_plan_id: str | None = None,
    speed_cruise: float = 14.0,
    battery: float = 99.0,
) -> Dict[str, Any]:
    start_lat, start_lon, start_alt = waypoints[0]
    cruise_alt = waypoints[1][2] if len(waypoints) > 1 else 75.0
    return {
        "uav_id": uav_id,
        "flight_plan_id": flight_plan_id,
        "system_id": system_id,
        "speed_cruise": speed_cruise,
        "waypoints": waypoints,
        "seg_idx": 0,
        "seg_dir": 1,
        "seg_t": 0.0,
        "lat": start_lat,
        "lon": start_lon,
        "alt": start_alt,
        "home_lat": start_lat,
        "home_lon": start_lon,
        "default_cruise_alt": cruise_alt,
        "target_alt": None,
        "heading_deg": 90.0,
        "heading_override_deg": None,
        "mode": "AUTO.MISSION",
        "armed": True,
        "battery": battery,
    }


def _create_initial_states() -> Dict[str, Dict[str, Any]]:
    states: Dict[str, Dict[str, Any]] = {}
    for idx, route in enumerate(UAV_ROUTES):
        states[route["uav_id"]] = _build_uav_state(
            uav_id=route["uav_id"],
            system_id=route["system_id"],
            waypoints=list(route["waypoints"]),
            flight_plan_id=route.get("flight_plan_id"),
            speed_cruise=route["speed_cruise"],
            battery=99.0 - idx * 4.0,
        )

    db_path = Path(os.getenv("UTM_MONITORING_DB", "data/monitoring.sqlite3"))
    if db_path.exists():
        try:
            with closing(sqlite3.connect(str(db_path))) as db:
                rows = db.execute(
                    "SELECT plan_id, occurred_at, payload FROM ops_plans ORDER BY occurred_at DESC"
                ).fetchall()
                for plan_id, occurred_at, raw_payload in rows:
                    plan = json.loads(raw_payload)
                    callsign = str(plan.get("callsign") or "").strip()
                    status = str(plan.get("status") or "").upper()
                    wps = plan.get("waypoints") or []
                    if (
                        not callsign
                        or callsign in states
                        or status not in ("ACTIVE", "SCHEDULED")
                        or len(wps) < 2
                        or float(occurred_at) < 1796000000.0
                    ):
                        continue
                    norm_wps = normalize_coords_to_danang_mvp(
                        [(float(w["latitude"]), float(w["longitude"]), float(w.get("altitude_m", 75.0))) for w in wps],
                        seed_key=str(plan_id),
                    )
                    states[callsign] = _build_uav_state(
                        uav_id=callsign,
                        system_id=len(states) + 1,
                        waypoints=norm_wps,
                        flight_plan_id=str(plan_id),
                        speed_cruise=max(8.0, min(22.0, float(plan.get("avg_speed_mps") or 14.0))),
                        battery=96.0,
                    )
        except Exception:
            pass

    return states


MOCK_UAV_STATES: Dict[str, Dict[str, Any]] = _create_initial_states()
connected_clients: Set[WebSocket] = set()
_sim_start_wall = time.time()
_sim_task: asyncio.Task[None] | None = None


def build_uav_tick(state: Dict[str, Any], dt: float, elapsed_ms: int, now_iso: str) -> Dict[str, Any]:
    waypoints = state["waypoints"]
    mode = state["mode"]
    vx = 0.0
    vy = 0.0
    climb_rate = 0.0
    groundspeed = 0.0
    heading = state["heading_deg"]
    lat = state["lat"]
    lon = state["lon"]
    rel_alt = state["alt"]
    landed_state = "IN_AIR" if rel_alt > 1.0 else "ON_GROUND"
    flight_mode = mode

    if mode == "AUTO.LOITER":
        if state["target_alt"] is not None:
            diff_alt = state["target_alt"] - rel_alt
            step_alt = max(-4.0 * dt, min(4.0 * dt, diff_alt))
            rel_alt = max(0.0, rel_alt + step_alt)
            climb_rate = step_alt / dt
        landed_state = "IN_AIR" if rel_alt > 0.5 else "ON_GROUND"

    elif mode == "AUTO.LAND":
        step_alt = max(-rel_alt, -3.5 * dt)
        rel_alt = max(0.0, rel_alt + step_alt)
        climb_rate = step_alt / dt if rel_alt > 0.0 else 0.0
        if rel_alt <= 0.4:
            rel_alt = 0.0
            state["armed"] = False
            landed_state = "ON_GROUND"
        else:
            landed_state = "LANDING"

    elif mode == "AUTO.TAKEOFF":
        state["armed"] = True
        target_alt = float(state["target_alt"] or state["default_cruise_alt"])
        diff_alt = target_alt - rel_alt
        step_alt = max(-4.0 * dt, min(4.0 * dt, diff_alt))
        rel_alt = max(0.0, rel_alt + step_alt)
        climb_rate = step_alt / dt
        landed_state = "TAKING_OFF" if rel_alt < 5.0 else "IN_AIR"
        if abs(diff_alt) <= 1.0:
            state["mode"] = "AUTO.MISSION"
            flight_mode = "AUTO.MISSION"

    elif mode == "AUTO.RTL":
        home_dist = haversine_m(lat, lon, state["home_lat"], state["home_lon"])
        if home_dist > 5.0:
            heading = calc_bearing_deg(lat, lon, state["home_lat"], state["home_lon"])
            groundspeed = float(state["speed_cruise"])
            step_dist = min(home_dist, groundspeed * dt)
            lat, lon = move_lat_lon(lat, lon, heading, step_dist)
            vx = groundspeed * math.cos(math.radians(heading))
            vy = groundspeed * math.sin(math.radians(heading))
            landed_state = "IN_AIR"
        else:
            step_alt = max(-rel_alt, -3.5 * dt)
            rel_alt = max(0.0, rel_alt + step_alt)
            climb_rate = step_alt / dt if rel_alt > 0.0 else 0.0
            if rel_alt <= 0.4:
                rel_alt = 0.0
                state["armed"] = False
                landed_state = "ON_GROUND"
            else:
                landed_state = "LANDING"

    elif mode == "MANUAL_HEADING":
        state["armed"] = True
        heading = float(state["heading_override_deg"] if state["heading_override_deg"] is not None else heading)
        groundspeed = float(state["speed_cruise"])
        lat, lon = move_lat_lon(lat, lon, heading, groundspeed * dt)
        vx = groundspeed * math.cos(math.radians(heading))
        vy = groundspeed * math.sin(math.radians(heading))
        if state["target_alt"] is not None:
            diff_alt = state["target_alt"] - rel_alt
            step_alt = max(-4.0 * dt, min(4.0 * dt, diff_alt))
            rel_alt = max(0.0, rel_alt + step_alt)
            climb_rate = step_alt / dt
        landed_state = "IN_AIR" if rel_alt > 0.5 else "ON_GROUND"

    else:
        state["armed"] = True
        if len(waypoints) < 2:
            return build_uav_tick({**state, "mode": "AUTO.LOITER"}, dt, elapsed_ms, now_iso)

        def _segment_pair(idx: int, direction: int):
            if direction >= 0:
                return waypoints[idx], waypoints[idx + 1]
            return waypoints[idx + 1], waypoints[idx]

        seg_idx = min(state["seg_idx"], len(waypoints) - 2)
        seg_dir = state.get("seg_dir", 1)
        (lat_a, lon_a, alt_a), (lat_b, lon_b, alt_b) = _segment_pair(seg_idx, seg_dir)

        d_north = (lat_b - lat_a) * 111319.5
        d_east = (lon_b - lon_a) * 111319.5 * math.cos(math.radians(lat_a))
        d_alt = alt_b - alt_a
        seg_dist = max(1.0, math.sqrt(d_north**2 + d_east**2 + d_alt**2))

        speed_mps = float(state["speed_cruise"])
        seg_duration = max(1.5, seg_dist / speed_mps)
        state["seg_t"] += dt / seg_duration

        if state["seg_t"] >= 1.0:
            state["seg_t"] = 0.0
            if seg_idx + 1 < len(waypoints) - 1:
                seg_idx += 1
            else:
                seg_idx = 0
                state["battery"] = 99.0
            seg_dir = 1
            state["seg_idx"] = seg_idx
            state["seg_dir"] = seg_dir
            (lat_a, lon_a, alt_a), (lat_b, lon_b, alt_b) = _segment_pair(seg_idx, seg_dir)
            d_north = (lat_b - lat_a) * 111319.5
            d_east = (lon_b - lon_a) * 111319.5 * math.cos(math.radians(lat_a))
            d_alt = alt_b - alt_a
            seg_dist = max(1.0, math.sqrt(d_north**2 + d_east**2 + d_alt**2))
            seg_duration = max(1.5, seg_dist / speed_mps)

        t = state["seg_t"]
        lat = lat_a + (lat_b - lat_a) * t
        lon = lon_a + (lon_b - lon_a) * t
        wp_alt = max(0.0, alt_a + (alt_b - alt_a) * t)
        if state["target_alt"] is not None:
            diff_alt = state["target_alt"] - rel_alt
            step_alt = max(-4.0 * dt, min(4.0 * dt, diff_alt))
            rel_alt = max(0.0, rel_alt + step_alt)
            climb_rate = step_alt / dt
        else:
            rel_alt = wp_alt
            climb_rate = d_alt / seg_duration

        vx = d_north / seg_duration
        vy = d_east / seg_duration
        groundspeed = math.hypot(vx, vy)
        heading = calc_bearing_deg(lat_a, lon_a, lat_b, lon_b)
        flight_mode = "AUTO.MISSION"
        landed_state = "IN_AIR"

    state["lat"] = lat
    state["lon"] = lon
    state["alt"] = rel_alt
    state["heading_deg"] = heading
    state["battery"] = max(20.0, state["battery"] - 0.004)
    battery = state["battery"]
    alt_msl = GROUND_MSL + rel_alt

    local_x = (lat - HOME_LAT) * 111319.5
    local_y = (lon - HOME_LON) * 111319.5 * math.cos(math.radians(HOME_LAT))

    return {
        "uav_id": state["uav_id"],
        "flight_plan_id": state.get("flight_plan_id"),
        "system_id": state["system_id"],
        "status": {
            "connected": True,
            "armed": bool(state["armed"]),
            "flight_mode": flight_mode,
            "landed_state": landed_state,
        },
        "position": {
            "latitude": round(lat, 7),
            "longitude": round(lon, 7),
            "altitude_msl_m": round(alt_msl, 2),
            "relative_altitude_m": round(rel_alt, 2),
        },
        "local_position": {
            "x_m": round(local_x, 3),
            "y_m": round(local_y, 3),
            "z_m": round(-rel_alt, 3),
        },
        "velocity": {
            "vx_m_s": round(vx, 2),
            "vy_m_s": round(vy, 2),
            "vz_m_s": round(-climb_rate, 2),
            "groundspeed_m_s": round(groundspeed, 2),
            "climb_rate_m_s": round(climb_rate, 2),
        },
        "attitude": {
            "roll_deg": round(math.sin((elapsed_ms + state["system_id"] * 500) / 1500.0) * 1.8, 2),
            "pitch_deg": round(-3.5 if groundspeed > 2.0 else 0.2, 2),
            "yaw_deg": round(heading, 2),
            "heading_deg": round(heading, 1),
        },
        "battery": {
            "voltage_v": round(14.8 + (battery / 100.0) * 2.0, 2),
            "remaining_percent": round(battery, 1),
        },
        "gps": {
            "fix_type": 3,
            "satellites": 10,
        },
        "timestamps": {
            "source_timestamp_ms": elapsed_ms,
            "backend_timestamp": now_iso,
        },
    }


async def _simulation_loop() -> None:
    dt = 0.1  # 10 Hz
    while True:
        elapsed_ms = int((time.time() - _sim_start_wall) * 1000)
        now_iso = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        packets: List[Dict[str, Any]] = [
            build_uav_tick(uav_state, dt, elapsed_ms, now_iso)
            for uav_state in MOCK_UAV_STATES.values()
        ]
        if connected_clients:
            dead: List[WebSocket] = []
            for ws in list(connected_clients):
                try:
                    for pkt in packets:
                        await ws.send_json(pkt)
                except Exception:
                    dead.append(ws)
            for ws in dead:
                connected_clients.discard(ws)
        await asyncio.sleep(dt)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global _sim_task
    _sim_task = asyncio.create_task(_simulation_loop())
    try:
        yield
    finally:
        if _sim_task:
            _sim_task.cancel()


app = FastAPI(title="Mock PX4 Multi-UAV Telemetry & Command Server (10Hz)", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
async def root():
    port = int(os.getenv("PORT", "8000"))
    return {
        "service": "Mock PX4 Multi-UAV Telemetry Server (10Hz)",
        "uavs": list(MOCK_UAV_STATES.keys()),
        "websocket": f"ws://localhost:{port}/ws/telemetry",
        "commands_endpoint": f"http://localhost:{port}/api/commands",
        "status": "running",
    }


@app.post("/api/integration/flight-plans")
async def accept_flight_plan(payload: Dict[str, Any]):
    fp = payload.get("flightPlan") or payload
    serial = str(fp.get("serialNumber") or fp.get("callsign") or fp.get("droneId") or "uav-1")
    wps_raw = fp.get("waypoints") or []
    status = str(fp.get("status") or "APPROVED").upper()
    seed_key = str(fp.get("flightId") or serial)
    norm_wps = normalize_coords_to_danang_mvp(
        [
            (float(w["latitude"]), float(w["longitude"]), float(w.get("altitude", w.get("altitude_m", 75.0))))
            for w in wps_raw
        ],
        seed_key=seed_key,
    )

    target_id = serial
    flight_plan_id = str(fp.get("flightId") or "") or None
    if target_id not in MOCK_UAV_STATES and norm_wps:
        MOCK_UAV_STATES[target_id] = _build_uav_state(
            uav_id=target_id,
            system_id=len(MOCK_UAV_STATES) + 1,
            waypoints=norm_wps,
            flight_plan_id=flight_plan_id,
            speed_cruise=14.0,
            battery=99.0,
        )
    elif target_id in MOCK_UAV_STATES:
        state = MOCK_UAV_STATES[target_id]
        state["flight_plan_id"] = flight_plan_id
        if len(norm_wps) >= 2:
            state["waypoints"] = norm_wps
            state["seg_idx"] = 0
            state["seg_dir"] = 1
            state["seg_t"] = 0.0
            state["lat"], state["lon"], state["alt"] = state["waypoints"][0]
            state["home_lat"], state["home_lon"], _ = state["waypoints"][0]
        if status == "CANCELLED":
            state["mode"] = "AUTO.RTL"
        elif status == "COMPLETED":
            state["mode"] = "AUTO.LAND"
            state["target_alt"] = 0.0
        else:
            state["mode"] = "AUTO.MISSION"
            state["heading_override_deg"] = None
            state["target_alt"] = None

    return {"status": "ACCEPTED", "eventId": payload.get("eventId")}


@app.post("/api/commands")
async def send_command(req: CommandRequest):
    state = MOCK_UAV_STATES.get(req.uav_id)
    if state is None:
        raise HTTPException(status_code=404, detail={"feedback": {"message": f"Không tìm thấy UAV '{req.uav_id}'"}})

    cmd = req.command_type.upper()
    params = req.parameters

    if cmd == "HOLD_POSITION":
        state["mode"] = "AUTO.LOITER"
        msg = f"{req.uav_id} đang giữ vị trí trên không (AUTO.LOITER)"
    elif cmd == "LAND":
        state["mode"] = "AUTO.LAND"
        state["target_alt"] = 0.0
        msg = f"{req.uav_id} đang hạ cánh thẳng đứng về 0m AGL"
    elif cmd == "TAKEOFF":
        state["mode"] = "AUTO.TAKEOFF"
        state["target_alt"] = float(params.get("target_altitude_m") or state["default_cruise_alt"])
        state["armed"] = True
        msg = f"{req.uav_id} đang cất cánh lên {round(state['target_alt'])}m AGL"
    elif cmd == "RESUME_MISSION":
        state["mode"] = "AUTO.MISSION"
        state["heading_override_deg"] = None
        state["target_alt"] = None
        msg = f"{req.uav_id} tiếp tục bay theo tuyến đường kế hoạch (AUTO.MISSION)"
    elif cmd == "RTL":
        state["mode"] = "AUTO.RTL"
        state["heading_override_deg"] = None
        msg = f"{req.uav_id} đang quay về điểm xuất phát Home (AUTO.RTL)"
    elif cmd == "CHANGE_ALTITUDE":
        if "target_altitude_m" in params and params["target_altitude_m"] is not None:
            new_alt = float(params["target_altitude_m"])
        else:
            new_alt = float(state["alt"]) + float(params.get("delta_m") or 10.0)
        state["target_alt"] = min(200.0, max(5.0, new_alt))
        msg = f"{req.uav_id} đổi mục tiêu độ cao sang {round(state['target_alt'], 1)}m AGL"
    elif cmd == "CHANGE_SPEED":
        if "target_speed_mps" in params and params["target_speed_mps"] is not None:
            new_spd = float(params["target_speed_mps"])
        else:
            new_spd = float(state["speed_cruise"]) + float(params.get("delta_mps") or 2.0)
        state["speed_cruise"] = min(30.0, max(1.0, new_spd))
        msg = f"{req.uav_id} đổi tốc độ bay sang {round(state['speed_cruise'], 1)} m/s"
    elif cmd == "CHANGE_HEADING":
        if "target_heading_deg" in params and params["target_heading_deg"] is not None:
            new_hdg = float(params["target_heading_deg"])
        else:
            new_hdg = float(state["heading_deg"]) + float(params.get("delta_deg") or 30.0)
        state["heading_override_deg"] = new_hdg % 360.0
        state["mode"] = "MANUAL_HEADING"
        msg = f"{req.uav_id} chuyển hướng bay sang {round(state['heading_override_deg'], 1)}°"
    else:
        raise HTTPException(status_code=400, detail={"feedback": {"message": f"Lệnh không hỗ trợ: {cmd}"}})

    return {
        "status": "ACCEPTED",
        "uav_id": req.uav_id,
        "command_type": cmd,
        "feedback": {"message": msg},
    }


@app.websocket("/ws/telemetry")
async def telemetry_ws(websocket: WebSocket):
    await websocket.accept()
    connected_clients.add(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        connected_clients.discard(websocket)


if __name__ == "__main__":
    port = int(os.getenv("PORT", "8000"))
    print(f"Starting Mock PX4 Multi-UAV Telemetry & Command Server on ws://localhost:{port}/ws/telemetry (10Hz)...")
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="warning")
