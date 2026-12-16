"""Durable, idempotent UTM Ops handoff. Planned paths never create observed UAVs."""

import asyncio
from contextlib import closing
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
import hmac
import json
import math
import os
from pathlib import Path
import sqlite3
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query, WebSocket, WebSocketDisconnect
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, model_validator

from backend.app.services.mvp_airspace import is_inside_danang, normalize_coords_to_danang_mvp

router = APIRouter(tags=["UTM Ops flight plans"])


class Coordinates(BaseModel):
    horizontalReference: Literal["WGS84"]
    epsg: Literal[4326]
    altitudeReference: Literal["AGL", "MSL", "AMSL", "WGS84"]
    altitudeUnit: Literal["m"]
    timeReference: Literal["UTC"]


class Waypoint(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    latitude: float = Field(ge=-90, le=90)
    longitude: float = Field(ge=-180, le=180)
    altitude: float = Field(ge=-500, le=50000)
    time: AwareDatetime


class OpsPlan(BaseModel):
    flightId: UUID
    droneId: UUID
    serialNumber: str = Field(min_length=1, max_length=255)
    operatorId: UUID
    droneType: Literal["MULTIROTOR", "FIXED_WING", "HYBRID"] | None = None
    uvin: str | None = None
    registrationStatus: Literal["PENDING", "APPROVED", "REJECTED", "REVOKED"] | None = None
    crewMemberId: UUID | None = None
    crewMemberName: str | None = None
    assignedCertificateCode: str | None = None
    assignedCertificateType: str | None = None
    performanceProfile: dict[str, float | int | None] | None = None
    departureName: str | None = None
    destinationName: str | None = None
    startTime: AwareDatetime
    endTime: AwareDatetime
    status: Literal["APPROVED", "ACTIVE", "COMPLETED", "CANCELLED"]
    sampleIntervalSeconds: int | None = Field(default=None, ge=5, le=3600)
    waypoints: list[Waypoint] = Field(min_length=2, max_length=10000)

    @model_validator(mode="after")
    def validate_route(self):
        if self.startTime >= self.endTime:
            raise ValueError("endTime must follow startTime")
        if self.waypoints[0].time != self.startTime or self.waypoints[-1].time != self.endTime:
            raise ValueError("Waypoint endpoints must match the flight window")
        if any(a.time >= b.time for a, b in zip(self.waypoints, self.waypoints[1:])):
            raise ValueError("Waypoint times must increase")
        return self


class FlightPlanEvent(BaseModel):
    schemaVersion: Literal["1.0"]
    eventId: UUID
    eventType: Literal["flightplan.accepted", "flightplan.status.changed", "flightplan.cancelled"]
    occurredAt: AwareDatetime
    coordinateSystem: Coordinates
    flightPlan: OpsPlan

    @model_validator(mode="after")
    def validate_transition(self):
        allowed = {
            "flightplan.accepted": {"APPROVED"},
            "flightplan.status.changed": {"ACTIVE", "COMPLETED"},
            "flightplan.cancelled": {"CANCELLED"},
        }
        if self.flightPlan.status not in allowed[self.eventType]:
            raise ValueError("Event type does not match flight status")
        return self


def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    lat1_r, lat2_r = math.radians(lat1), math.radians(lat2)
    dlat = lat2_r - lat1_r
    dlon = math.radians(lon2 - lon1)
    hav = math.sin(dlat / 2) ** 2 + math.cos(lat1_r) * math.cos(lat2_r) * math.sin(dlon / 2) ** 2
    return 6371000.0 * 2.0 * math.asin(math.sqrt(min(1.0, max(0.0, hav))))


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    lat1_r, lat2_r = math.radians(lat1), math.radians(lat2)
    dlon = math.radians(lon2 - lon1)
    y = math.sin(dlon) * math.cos(lat2_r)
    x = math.cos(lat1_r) * math.sin(lat2_r) - math.sin(lat1_r) * math.cos(lat2_r) * math.cos(dlon)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def _parse_iso_utc(raw: str) -> datetime:
    dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def planned_speed(a: Waypoint, b: Waypoint) -> float:
    distance = _haversine_m(a.latitude, a.longitude, b.latitude, b.longitude)
    return distance / (b.time - a.time).total_seconds()


def _compute_plan_metrics(waypoints: list[Waypoint], start_time: datetime, end_time: datetime) -> tuple[int, float, float]:
    total_distance_m = sum(
        _haversine_m(a.latitude, a.longitude, b.latitude, b.longitude)
        for a, b in zip(waypoints, waypoints[1:])
    )
    duration_seconds = max(0, round((end_time - start_time).total_seconds()))
    avg_speed_mps = (total_distance_m / duration_seconds) if duration_seconds > 0 else 0.0
    return duration_seconds, round(total_distance_m, 1), round(avg_speed_mps, 2)


def monitoring_plan(event: FlightPlanEvent) -> dict:
    plan = event.flightPlan
    normalized_coords = normalize_coords_to_danang_mvp(
        [(p.latitude, p.longitude, p.altitude) for p in plan.waypoints],
        seed_key=str(plan.flightId),
    )
    norm_waypoints = [
        point.model_copy(update={"latitude": lat, "longitude": lon, "altitude": alt})
        for point, (lat, lon, alt) in zip(plan.waypoints, normalized_coords)
    ]
    duration_seconds, total_distance_m, avg_speed_mps = _compute_plan_metrics(
        norm_waypoints, plan.startTime, plan.endTime
    )
    default_interval = int(os.getenv("UTM_SAMPLE_INTERVAL_S", "60"))
    sample_interval_s = min(3600, max(5, plan.sampleIntervalSeconds or default_interval))
    result = {
        "plan_id": str(plan.flightId), "uav_id": str(plan.droneId),
        "callsign": plan.serialNumber, "operator_id": str(plan.operatorId),
        "departure_time_utc": plan.startTime.isoformat(),
        "estimated_arrival_time_utc": plan.endTime.isoformat(),
        "duration_seconds": duration_seconds,
        "total_distance_m": total_distance_m,
        "avg_speed_mps": avg_speed_mps,
        "sample_interval_seconds": sample_interval_s,
        "altitude_reference": "MSL" if event.coordinateSystem.altitudeReference == "AMSL"
        else event.coordinateSystem.altitudeReference,
        "waypoints": [
            {"id": f"{plan.flightId}-WP-{i + 1}", "name": f"WP {i + 1}",
             "latitude": point.latitude, "longitude": point.longitude,
             "altitude_m": point.altitude, "planned_time_utc": point.time.isoformat(),
             "planned_speed_mps": planned_speed(norm_waypoints[i - 1], point) if i else
             planned_speed(point, norm_waypoints[1])}
            for i, point in enumerate(norm_waypoints)
        ],
        # Monitoring tolerances, not a claim that Ops granted an airspace corridor.
        "corridor_width_m": 50, "altitude_corridor_m": 15, "time_tolerance_s": 10,
        "status": "SCHEDULED" if plan.status == "APPROVED" else plan.status,
        "source": "UTM_OPS", "departure_name": plan.departureName,
        "destination_name": plan.destinationName,
    }
    if plan.droneType is not None:
        result["drone_type"] = plan.droneType
    if plan.uvin is not None:
        result["uvin"] = plan.uvin
    if plan.registrationStatus is not None:
        result["registration_status"] = plan.registrationStatus
    if plan.crewMemberId is not None:
        result["crew_member_id"] = str(plan.crewMemberId)
    if plan.crewMemberName is not None:
        result["crew_member_name"] = plan.crewMemberName
    if plan.assignedCertificateCode is not None:
        result["assigned_certificate_code"] = plan.assignedCertificateCode
    if plan.assignedCertificateType is not None:
        result["assigned_certificate_type"] = plan.assignedCertificateType
    return result


def _interpolate_plan_dict(plan_dict: dict, target_dt: datetime) -> dict:
    wps = plan_dict["waypoints"]
    start_dt = _parse_iso_utc(plan_dict["departure_time_utc"])
    end_dt = _parse_iso_utc(plan_dict["estimated_arrival_time_utc"])
    duration_s = max(0, round((end_dt - start_dt).total_seconds()))

    cum_dists = [0.0]
    for a, b in zip(wps, wps[1:]):
        cum_dists.append(cum_dists[-1] + _haversine_m(a["latitude"], a["longitude"], b["latitude"], b["longitude"]))
    total_dist = round(cum_dists[-1], 1)

    target_epoch = target_dt.timestamp()
    start_epoch = start_dt.timestamp()
    end_epoch = end_dt.timestamp()
    at_utc = target_dt.isoformat()

    if target_epoch <= start_epoch:
        first, nxt = wps[0], wps[1]
        return {
            "plan_id": plan_dict["plan_id"],
            "uav_id": plan_dict["uav_id"],
            "callsign": plan_dict.get("callsign", plan_dict["uav_id"]),
            "at_utc": at_utc,
            "status_at_time": "BEFORE_DEPARTURE",
            "latitude": first["latitude"],
            "longitude": first["longitude"],
            "altitude_m": first["altitude_m"],
            "heading_deg": round(_bearing_deg(first["latitude"], first["longitude"], nxt["latitude"], nxt["longitude"]), 1),
            "progress_percent": 0.0,
            "elapsed_seconds": 0,
            "remaining_seconds": duration_s,
            "duration_seconds": duration_s,
            "total_distance_m": total_dist,
        }

    if target_epoch >= end_epoch:
        prev, last = wps[-2], wps[-1]
        return {
            "plan_id": plan_dict["plan_id"],
            "uav_id": plan_dict["uav_id"],
            "callsign": plan_dict.get("callsign", plan_dict["uav_id"]),
            "at_utc": at_utc,
            "status_at_time": "AFTER_ARRIVAL",
            "latitude": last["latitude"],
            "longitude": last["longitude"],
            "altitude_m": last["altitude_m"],
            "heading_deg": round(_bearing_deg(prev["latitude"], prev["longitude"], last["latitude"], last["longitude"]), 1),
            "progress_percent": 100.0,
            "elapsed_seconds": duration_s,
            "remaining_seconds": 0,
            "duration_seconds": duration_s,
            "total_distance_m": total_dist,
        }

    wp_epochs = [_parse_iso_utc(w["planned_time_utc"]).timestamp() for w in wps]
    seg_idx = len(wps) - 2
    for idx in range(len(wps) - 1):
        if wp_epochs[idx] <= target_epoch <= wp_epochs[idx + 1]:
            seg_idx = idx
            break

    a, b = wps[seg_idx], wps[seg_idx + 1]
    t0, t1 = wp_epochs[seg_idx], wp_epochs[seg_idx + 1]
    ratio = min(1.0, max(0.0, (target_epoch - t0) / (t1 - t0))) if t1 > t0 else 0.0
    lat = a["latitude"] + ratio * (b["latitude"] - a["latitude"])
    lon = a["longitude"] + ratio * (b["longitude"] - a["longitude"])
    alt = round(a["altitude_m"] + ratio * (b["altitude_m"] - a["altitude_m"]), 1)
    heading = round(_bearing_deg(a["latitude"], a["longitude"], b["latitude"], b["longitude"]), 1)
    elapsed_s = max(0, round(target_epoch - start_epoch))
    remaining_s = max(0, duration_s - elapsed_s)
    dist_here = cum_dists[seg_idx] + ratio * (cum_dists[seg_idx + 1] - cum_dists[seg_idx])
    progress = round((dist_here / total_dist) * 100.0, 1) if total_dist > 0 else round(((target_epoch - start_epoch) / (end_epoch - start_epoch)) * 100.0, 1)

    return {
        "plan_id": plan_dict["plan_id"],
        "uav_id": plan_dict["uav_id"],
        "callsign": plan_dict.get("callsign", plan_dict["uav_id"]),
        "at_utc": at_utc,
        "status_at_time": "IN_FLIGHT",
        "latitude": lat,
        "longitude": lon,
        "altitude_m": alt,
        "heading_deg": heading,
        "progress_percent": min(100.0, max(0.0, progress)),
        "elapsed_seconds": elapsed_s,
        "remaining_seconds": remaining_s,
        "duration_seconds": duration_s,
        "total_distance_m": total_dist,
    }


def _sample_plan_dict(plan_dict: dict, interval_s: int) -> list[dict]:
    step = min(3600, max(5, int(interval_s)))
    start_dt = _parse_iso_utc(plan_dict["departure_time_utc"])
    end_dt = _parse_iso_utc(plan_dict["estimated_arrival_time_utc"])
    start_epoch = start_dt.timestamp()
    end_epoch = end_dt.timestamp()
    epochs: list[float] = []
    cur = start_epoch
    while cur < end_epoch:
        epochs.append(cur)
        cur += step
    epochs.append(end_epoch)

    samples = []
    for ep in epochs:
        dt = datetime.fromtimestamp(ep, tz=timezone.utc)
        pos = _interpolate_plan_dict(plan_dict, dt)
        samples.append({
            "plan_id": plan_dict["plan_id"],
            "sample_time_utc": pos["at_utc"],
            "sample_time_epoch": ep,
            "offset_seconds": pos["elapsed_seconds"],
            "latitude": pos["latitude"],
            "longitude": pos["longitude"],
            "altitude_m": pos["altitude_m"],
            "progress_percent": pos["progress_percent"],
        })
    return samples


class FlightPlanStore:
    def __init__(self, path: str):
        self.path = path
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS ops_events (event_id TEXT PRIMARY KEY, digest TEXT NOT NULL)")
            db.execute("""CREATE TABLE IF NOT EXISTS ops_plans (
                plan_id TEXT PRIMARY KEY, occurred_at REAL NOT NULL, rank INTEGER NOT NULL,
                payload TEXT NOT NULL)""")
            db.execute("""CREATE TABLE IF NOT EXISTS ops_plan_samples (
                plan_id TEXT NOT NULL,
                sample_time_utc TEXT NOT NULL,
                sample_time_epoch REAL NOT NULL,
                latitude REAL NOT NULL,
                longitude REAL NOT NULL,
                altitude_m REAL NOT NULL,
                progress_percent REAL NOT NULL,
                PRIMARY KEY (plan_id, sample_time_epoch)
            )""")
            db.execute("CREATE INDEX IF NOT EXISTS idx_ops_plan_samples_time ON ops_plan_samples(sample_time_epoch)")
            self._normalize_existing_plans_to_danang_mvp(db)
            self._backfill_missing_samples(db)

    def _normalize_existing_plans_to_danang_mvp(self, db: sqlite3.Connection) -> None:
        default_interval = min(3600, max(5, int(os.getenv("UTM_SAMPLE_INTERVAL_S", "60"))))
        rows = db.execute("SELECT plan_id, payload FROM ops_plans").fetchall()
        for plan_id, raw_payload in rows:
            plan_dict = json.loads(raw_payload)
            wps = plan_dict.get("waypoints", [])
            if len(wps) < 2:
                continue
            if all(is_inside_danang(float(w["latitude"]), float(w["longitude"])) for w in wps):
                continue

            mapped = normalize_coords_to_danang_mvp(
                [(float(w["latitude"]), float(w["longitude"]), float(w["altitude_m"])) for w in wps],
                seed_key=plan_id,
            )
            for wp, (lat, lon, alt) in zip(wps, mapped):
                wp["latitude"] = lat
                wp["longitude"] = lon
                wp["altitude_m"] = alt

            wp_epochs = [_parse_iso_utc(w["planned_time_utc"]).timestamp() for w in wps]
            for idx, wp in enumerate(wps):
                a, b = (wps[idx - 1], wp) if idx > 0 else (wp, wps[1])
                dt_s = max(0.001, (wp_epochs[idx] - wp_epochs[idx - 1]) if idx > 0 else (wp_epochs[1] - wp_epochs[0]))
                wp["planned_speed_mps"] = _haversine_m(a["latitude"], a["longitude"], b["latitude"], b["longitude"]) / dt_s

            start_dt = _parse_iso_utc(plan_dict["departure_time_utc"])
            end_dt = _parse_iso_utc(plan_dict["estimated_arrival_time_utc"])
            duration_s = max(0, round((end_dt - start_dt).total_seconds()))
            total_dist = round(
                sum(_haversine_m(a["latitude"], a["longitude"], b["latitude"], b["longitude"]) for a, b in zip(wps, wps[1:])),
                1,
            )
            interval_s = int(plan_dict.get("sample_interval_seconds") or default_interval)
            plan_dict["duration_seconds"] = duration_s
            plan_dict["total_distance_m"] = total_dist
            plan_dict["avg_speed_mps"] = round(total_dist / duration_s, 2) if duration_s > 0 else 0.0
            plan_dict["sample_interval_seconds"] = interval_s

            db.execute("UPDATE ops_plans SET payload=? WHERE plan_id=?", (json.dumps(plan_dict), plan_id))
            samples = _sample_plan_dict(plan_dict, interval_s)
            db.execute("DELETE FROM ops_plan_samples WHERE plan_id=?", (plan_id,))
            db.executemany(
                "INSERT INTO ops_plan_samples VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    (
                        s["plan_id"],
                        s["sample_time_utc"],
                        s["sample_time_epoch"],
                        s["latitude"],
                        s["longitude"],
                        s["altitude_m"],
                        s["progress_percent"],
                    )
                    for s in samples
                ],
            )

    def _backfill_missing_samples(self, db: sqlite3.Connection) -> None:
        default_interval = min(3600, max(5, int(os.getenv("UTM_SAMPLE_INTERVAL_S", "60"))))
        rows = db.execute("SELECT plan_id, payload FROM ops_plans").fetchall()
        for plan_id, raw_payload in rows:
            has_samples = db.execute(
                "SELECT 1 FROM ops_plan_samples WHERE plan_id=? LIMIT 1", (plan_id,)
            ).fetchone()
            if has_samples:
                continue
            plan_dict = json.loads(raw_payload)
            if len(plan_dict.get("waypoints", [])) < 2:
                continue
            interval_s = int(plan_dict.get("sample_interval_seconds") or default_interval)
            samples = _sample_plan_dict(plan_dict, interval_s)
            if not samples:
                continue
            start_dt = _parse_iso_utc(plan_dict["departure_time_utc"])
            end_dt = _parse_iso_utc(plan_dict["estimated_arrival_time_utc"])
            duration_s = max(0, round((end_dt - start_dt).total_seconds()))
            wps = plan_dict["waypoints"]
            total_dist = round(
                sum(_haversine_m(a["latitude"], a["longitude"], b["latitude"], b["longitude"]) for a, b in zip(wps, wps[1:])),
                1,
            )
            plan_dict.setdefault("duration_seconds", duration_s)
            plan_dict.setdefault("total_distance_m", total_dist)
            plan_dict.setdefault("avg_speed_mps", round(total_dist / duration_s, 2) if duration_s > 0 else 0.0)
            plan_dict.setdefault("sample_interval_seconds", interval_s)
            db.execute("UPDATE ops_plans SET payload=? WHERE plan_id=?", (json.dumps(plan_dict), plan_id))
            db.executemany(
                "INSERT OR IGNORE INTO ops_plan_samples VALUES (?, ?, ?, ?, ?, ?, ?)",
                [
                    (
                        s["plan_id"],
                        s["sample_time_utc"],
                        s["sample_time_epoch"],
                        s["latitude"],
                        s["longitude"],
                        s["altitude_m"],
                        s["progress_percent"],
                    )
                    for s in samples
                ],
            )

    def snapshot(self) -> list[dict]:
        with closing(sqlite3.connect(self.path)) as db:
            return [json.loads(row[0]) for row in db.execute("SELECT payload FROM ops_plans ORDER BY plan_id")]

    def get_plan(self, plan_id: str) -> dict | None:
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute("SELECT payload FROM ops_plans WHERE plan_id=?", (plan_id,)).fetchone()
            return json.loads(row[0]) if row else None

    def get_stored_samples(self, plan_id: str) -> list[dict]:
        with closing(sqlite3.connect(self.path)) as db:
            rows = db.execute(
                """SELECT sample_time_utc, sample_time_epoch, latitude, longitude, altitude_m, progress_percent
                   FROM ops_plan_samples WHERE plan_id=? ORDER BY sample_time_epoch""",
                (plan_id,),
            ).fetchall()
            if not rows:
                return []
            start_ep = rows[0][1]
            return [
                {
                    "sample_time_utc": r[0],
                    "offset_seconds": max(0, round(r[1] - start_ep)),
                    "latitude": r[2],
                    "longitude": r[3],
                    "altitude_m": r[4],
                    "progress_percent": r[5],
                }
                for r in rows
            ]

    def accept(self, event: FlightPlanEvent) -> tuple[dict, dict | None]:
        event_id = str(event.eventId)
        digest = hashlib.sha256(event.model_dump_json().encode()).hexdigest()
        plan = monitoring_plan(event)
        rank = {"SCHEDULED": 1, "ACTIVE": 2, "COMPLETED": 3, "CANCELLED": 3}[plan["status"]]
        timestamp = event.occurredAt.timestamp()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            duplicate = db.execute("SELECT digest FROM ops_events WHERE event_id=?", (event_id,)).fetchone()
            if duplicate:
                if duplicate[0] != digest:
                    raise HTTPException(409, "eventId already used for a different payload")
                return {"status": "ACCEPTED", "eventId": event_id, "duplicate": True, "applied": False}, None
            previous = db.execute("SELECT occurred_at, rank, payload FROM ops_plans WHERE plan_id=?",
                                  (plan["plan_id"],)).fetchone()
            applied = previous is None or (
                timestamp >= previous[0] and rank >= previous[1]
                and (previous[1] < 3 or json.loads(previous[2])["status"] == plan["status"]))
            db.execute("INSERT INTO ops_events VALUES (?, ?)", (event_id, digest))
            if applied:
                db.execute("INSERT OR REPLACE INTO ops_plans VALUES (?, ?, ?, ?)",
                           (plan["plan_id"], timestamp, rank, json.dumps(plan)))
                samples = _sample_plan_dict(plan, plan["sample_interval_seconds"])
                db.execute("DELETE FROM ops_plan_samples WHERE plan_id=?", (plan["plan_id"],))
                db.executemany(
                    "INSERT INTO ops_plan_samples VALUES (?, ?, ?, ?, ?, ?, ?)",
                    [
                        (
                            s["plan_id"],
                            s["sample_time_utc"],
                            s["sample_time_epoch"],
                            s["latitude"],
                            s["longitude"],
                            s["altitude_m"],
                            s["progress_percent"],
                        )
                        for s in samples
                    ],
                )
        return {"status": "ACCEPTED", "eventId": event_id, "duplicate": False, "applied": applied}, plan if applied else None


@lru_cache
def get_store() -> FlightPlanStore:
    return FlightPlanStore(os.getenv("UTM_MONITORING_DB", "data/monitoring.sqlite3"))


subscribers: set[WebSocket] = set()
handoff_lock = asyncio.Lock()


def _verify_integration_key(x_utm_integration_key: str | None) -> None:
    token = os.getenv("UTM_MONITORING_TOKEN", "").strip()
    if len(token) < 16:
        raise HTTPException(503, "UTM_MONITORING_TOKEN must be configured (at least 16 characters)")
    if not hmac.compare_digest((x_utm_integration_key or "").encode(), token.encode()):
        raise HTTPException(401, "Invalid integration key")


async def _broadcast_ws(message: dict) -> None:
    for socket in list(subscribers):
        try:
            await asyncio.wait_for(socket.send_json(message), 2)
        except (TimeoutError, RuntimeError, WebSocketDisconnect, OSError):
            subscribers.discard(socket)


@router.post("/api/integration/flight-plans")
async def receive_plan(event: FlightPlanEvent, x_utm_integration_key: str | None = Header(default=None)):
    _verify_integration_key(x_utm_integration_key)
    async with handoff_lock:
        ack, plan = get_store().accept(event)
        if plan is not None:
            await _broadcast_ws({"type": "flight_plan.update", "payload": plan})
        return ack


@router.post("/api/integration/geozones")
async def receive_geozone(payload: dict, x_utm_integration_key: str | None = Header(default=None)):
    _verify_integration_key(x_utm_integration_key)
    await _broadcast_ws({"type": "khoi1.geozone.update", "payload": payload})
    return {"status": "ACCEPTED", "eventId": payload.get("eventId")}


@router.post("/api/integration/safety-configs")
async def receive_safety_config(payload: dict, x_utm_integration_key: str | None = Header(default=None)):
    _verify_integration_key(x_utm_integration_key)
    await _broadcast_ws({"type": "khoi1.safety.update", "payload": payload})
    return {"status": "ACCEPTED", "eventId": payload.get("eventId")}


@router.post("/api/integration/drones")
async def receive_drone(payload: dict, x_utm_integration_key: str | None = Header(default=None)):
    _verify_integration_key(x_utm_integration_key)
    await _broadcast_ws({"type": "khoi1.drone.update", "payload": payload})
    return {"status": "ACCEPTED", "eventId": payload.get("eventId")}


@router.post("/api/integration/crew")
async def receive_crew(payload: dict, x_utm_integration_key: str | None = Header(default=None)):
    _verify_integration_key(x_utm_integration_key)
    await _broadcast_ws({"type": "khoi1.crew.update", "payload": payload})
    return {"status": "ACCEPTED", "eventId": payload.get("eventId")}


@router.websocket("/ws/flight-plans")
async def watch_plans(socket: WebSocket):
    await socket.accept()
    try:
        async with handoff_lock:
            await socket.send_json({"type": "flight_plan.snapshot", "payload": get_store().snapshot()})
            subscribers.add(socket)
        while True:
            await socket.receive_text()
    except WebSocketDisconnect:
        pass
    finally:
        subscribers.discard(socket)


def _resolve_target_dt(at: str | None) -> datetime:
    if not at:
        return datetime.now(timezone.utc)
    try:
        return _parse_iso_utc(at)
    except ValueError as exc:
        raise HTTPException(400, f"Invalid ISO-8601 timestamp for 'at': {at}") from exc


@router.get("/api/flight-plans/airspace-snapshot")
async def airspace_snapshot_at(at: str | None = Query(default=None, description="ISO-8601 UTC timestamp")):
    target_dt = _resolve_target_dt(at)
    plans = [
        p for p in get_store().snapshot()
        if p.get("status") not in ("CANCELLED", "COMPLETED")
    ]
    flights = [_interpolate_plan_dict(p, target_dt) for p in plans]
    return {
        "at_utc": target_dt.isoformat(),
        "count": len(flights),
        "flights": flights,
    }


@router.get("/api/flight-plans/{plan_id}/position")
async def get_plan_position_at(plan_id: str, at: str | None = Query(default=None, description="ISO-8601 UTC timestamp")):
    plan = get_store().get_plan(plan_id)
    if plan is None:
        raise HTTPException(404, f"Flight plan '{plan_id}' not found")
    target_dt = _resolve_target_dt(at)
    return _interpolate_plan_dict(plan, target_dt)


@router.get("/api/flight-plans/{plan_id}/samples")
async def get_plan_samples(
    plan_id: str,
    interval_s: int | None = Query(default=None, ge=5, le=3600, description="Sampling interval in seconds (5..3600)"),
):
    store = get_store()
    plan = store.get_plan(plan_id)
    if plan is None:
        raise HTTPException(404, f"Flight plan '{plan_id}' not found")
    if interval_s is None:
        samples = store.get_stored_samples(plan_id)
        used_interval = plan.get("sample_interval_seconds", 60)
    else:
        raw_samples = _sample_plan_dict(plan, interval_s)
        samples = [
            {
                "sample_time_utc": s["sample_time_utc"],
                "offset_seconds": s["offset_seconds"],
                "latitude": s["latitude"],
                "longitude": s["longitude"],
                "altitude_m": s["altitude_m"],
                "progress_percent": s["progress_percent"],
            }
            for s in raw_samples
        ]
        used_interval = interval_s
    return {
        "plan_id": plan_id,
        "duration_seconds": plan.get("duration_seconds"),
        "total_distance_m": plan.get("total_distance_m"),
        "interval_seconds": used_interval,
        "count": len(samples),
        "samples": samples,
    }
