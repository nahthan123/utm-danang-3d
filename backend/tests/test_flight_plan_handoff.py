from copy import deepcopy
import json
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from backend.app.main import app
from backend.app.api import flight_plan_routes as routes

TOKEN = "test-monitoring-key-123456"
HEADERS = {"X-UTM-Integration-Key": TOKEN}
URL = "/api/integration/flight-plans"


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("UTM_MONITORING_TOKEN", TOKEN)
    monkeypatch.setenv("UTM_MONITORING_DB", str(tmp_path / "monitoring.sqlite3"))
    routes.get_store.cache_clear()
    with TestClient(app) as instance:
        yield instance
    routes.get_store.cache_clear()


@pytest.fixture
def event():
    return json.loads((Path(__file__).parent / "fixtures" / "ops-flightplan-accepted.json").read_text(encoding="utf-8"))


def test_push_is_broadcast_persisted_and_replayed_without_fabricating_telemetry(client, event):
    with client.websocket_connect("/ws/flight-plans") as ws:
        assert ws.receive_json() == {"type": "flight_plan.snapshot", "payload": []}
        result = client.post(URL, headers=HEADERS, json=event)
        assert result.status_code == 200
        assert result.json()["eventId"] == event["eventId"]
        update = ws.receive_json()
        assert update["type"] == "flight_plan.update"
        plan = update["payload"]
        assert plan["uav_id"] == event["flightPlan"]["droneId"]
        assert plan["plan_id"] == event["flightPlan"]["flightId"]
        assert plan["status"] == "SCHEDULED"
        assert plan["altitude_reference"] == "AGL"
        assert plan["waypoints"][0]["altitude_m"] == 60
        assert "position" not in plan
    # Reload the receiver store to exercise disk persistence, then connect a new dashboard.
    routes.get_store.cache_clear()
    with client.websocket_connect("/ws/flight-plans") as ws:
        assert ws.receive_json()["payload"] == [plan]
    assert client.post(URL, headers=HEADERS, json=event).json()["duplicate"] is True
    assert len(routes.get_store().snapshot()) == 1


def test_cancel_and_complete_cannot_be_undone_by_delayed_approval(client, event):
    assert client.post(URL, headers=HEADERS, json=event).status_code == 200
    cancel = deepcopy(event)
    cancel.update(eventId=str(uuid4()), eventType="flightplan.cancelled", occurredAt="2027-01-01T01:30:00Z")
    cancel["flightPlan"]["status"] = "CANCELLED"
    assert client.post(URL, headers=HEADERS, json=cancel).json()["applied"] is True
    delayed = deepcopy(event)
    delayed["eventId"] = str(uuid4())
    assert client.post(URL, headers=HEADERS, json=delayed).json()["applied"] is False
    delayed.update(eventId=str(uuid4()), occurredAt="2027-01-01T01:40:00Z")
    assert client.post(URL, headers=HEADERS, json=delayed).json()["applied"] is False
    assert routes.get_store().snapshot()[0]["status"] == "CANCELLED"


def test_active_and_completed_snapshots_work_without_receiving_original_approval(client, event):
    for status, occurred in [("ACTIVE", "02:00:00"), ("COMPLETED", "02:10:00")]:
        update = deepcopy(event)
        update.update(eventId=str(uuid4()), eventType="flightplan.status.changed", occurredAt=f"2027-01-01T{occurred}Z")
        update["flightPlan"]["status"] = status
        assert client.post(URL, headers=HEADERS, json=update).json()["applied"] is True
        assert routes.get_store().snapshot()[0]["status"] == status


def test_authentication_validation_and_event_id_collision(client, event, monkeypatch):
    assert client.post(URL, json=event).status_code == 401
    invalid = deepcopy(event)
    invalid["flightPlan"]["waypoints"][0]["latitude"] = 91
    assert client.post(URL, headers=HEADERS, json=invalid).status_code == 422
    invalid = deepcopy(event)
    invalid["flightPlan"]["waypoints"][1]["time"] = "2027-01-01T01:00:00Z"
    assert client.post(URL, headers=HEADERS, json=invalid).status_code == 422
    invalid = deepcopy(event)
    invalid["flightPlan"]["status"] = "CANCELLED"
    assert client.post(URL, headers=HEADERS, json=invalid).status_code == 422
    assert client.post(URL, headers=HEADERS, json=event).status_code == 200
    event["flightPlan"]["serialNumber"] = "different-drone"
    assert client.post(URL, headers=HEADERS, json=event).status_code == 409
    monkeypatch.delenv("UTM_MONITORING_TOKEN")
    assert client.post(URL, headers=HEADERS, json=event).status_code == 503


def test_legacy_amsl_is_mapped_to_msl_without_changing_altitude(client, event):
    event["coordinateSystem"]["altitudeReference"] = "AMSL"
    assert client.post(URL, headers=HEADERS, json=event).status_code == 200
    plan = routes.get_store().snapshot()[0]
    assert plan["altitude_reference"] == "MSL"
    assert plan["waypoints"][0]["altitude_m"] == 60
    assert "position" not in plan


def test_4d_duration_periodic_samples_and_position_queries(client, event):
    assert client.post(URL, headers=HEADERS, json=event).status_code == 200
    plan_id = event["flightPlan"]["flightId"]
    plan = routes.get_store().snapshot()[0]
    assert plan["duration_seconds"] == 600
    assert plan["total_distance_m"] > 0
    assert "position" not in plan

    # Stored SQLite samples (default 60s -> 11 samples across 10-minute window)
    stored = client.get(f"/api/flight-plans/{plan_id}/samples")
    assert stored.status_code == 200
    assert stored.json()["count"] == 11

    # On-demand 5-minute (300s) samples -> 0m, 5m, 10m
    samples_5m = client.get(f"/api/flight-plans/{plan_id}/samples?interval_s=300")
    assert samples_5m.status_code == 200
    assert samples_5m.json()["count"] == 3
    assert samples_5m.json()["samples"][1]["offset_seconds"] == 300
    assert samples_5m.json()["samples"][1]["progress_percent"] == pytest.approx(50.0, abs=0.5)

    # Exact position query at midpoint
    pos_mid = client.get(f"/api/flight-plans/{plan_id}/position?at=2027-01-01T02:05:00Z")
    assert pos_mid.status_code == 200
    assert pos_mid.json()["status_at_time"] == "IN_FLIGHT"
    assert pos_mid.json()["progress_percent"] == pytest.approx(50.0, abs=0.5)
    assert pos_mid.json()["duration_seconds"] == 600

    # Airspace snapshot query at midpoint returns active/scheduled flight
    snap = client.get("/api/flight-plans/airspace-snapshot?at=2027-01-01T02:05:00Z")
    assert snap.status_code == 200
    assert snap.json()["count"] == 1
    assert snap.json()["flights"][0]["plan_id"] == plan_id


def test_out_of_danang_waypoints_are_mapped_into_danang_mvp_zone(client, event):
    # Case 1: distant distinct coordinates (90, 87) -> (90, 90)
    far_plan = deepcopy(event)
    far_plan["eventId"] = str(uuid4())
    far_plan["flightPlan"]["flightId"] = str(uuid4())
    far_plan["flightPlan"]["waypoints"][0]["latitude"] = 90.0
    far_plan["flightPlan"]["waypoints"][0]["longitude"] = 87.0
    far_plan["flightPlan"]["waypoints"][1]["latitude"] = 90.0
    far_plan["flightPlan"]["waypoints"][1]["longitude"] = 90.0
    assert client.post(URL, headers=HEADERS, json=far_plan).status_code == 200

    # Case 2: distant identical coordinates (80, 90) -> (80, 90)
    identical_plan = deepcopy(event)
    identical_plan["eventId"] = str(uuid4())
    identical_plan["flightPlan"]["flightId"] = str(uuid4())
    identical_plan["flightPlan"]["waypoints"][0]["latitude"] = 80.0
    identical_plan["flightPlan"]["waypoints"][0]["longitude"] = 90.0
    identical_plan["flightPlan"]["waypoints"][1]["latitude"] = 80.0
    identical_plan["flightPlan"]["waypoints"][1]["longitude"] = 90.0
    assert client.post(URL, headers=HEADERS, json=identical_plan).status_code == 200

    plans = {p["plan_id"]: p for p in routes.get_store().snapshot()}
    for pid in (far_plan["flightPlan"]["flightId"], identical_plan["flightPlan"]["flightId"]):
        p = plans[pid]
        assert p["total_distance_m"] > 100.0
        for wp in p["waypoints"]:
            assert 15.95 <= wp["latitude"] <= 16.20
            assert 108.10 <= wp["longitude"] <= 108.35


def test_khoi1_crew_certificate_and_uvin_metadata_preserved(client, event):
    enriched = deepcopy(event)
    enriched["eventId"] = str(uuid4())
    enriched["flightPlan"]["flightId"] = str(uuid4())
    crew_id = str(uuid4())
    enriched["flightPlan"].update(
        droneType="HYBRID",
        uvin="VN-UAV-DN-009",
        registrationStatus="APPROVED",
        crewMemberId=crew_id,
        crewMemberName="Nguyen Van An",
        assignedCertificateCode="CAAV-RPAS-2026-01",
        assignedCertificateType="BVLOS",
    )

    with client.websocket_connect("/ws/flight-plans") as ws:
        assert ws.receive_json() == {"type": "flight_plan.snapshot", "payload": []}
        res = client.post(URL, headers=HEADERS, json=enriched)
        assert res.status_code == 200
        update = ws.receive_json()
        plan = update["payload"]
        assert plan["drone_type"] == "HYBRID"
        assert plan["uvin"] == "VN-UAV-DN-009"
        assert plan["registration_status"] == "APPROVED"
        assert plan["crew_member_id"] == crew_id
        assert plan["crew_member_name"] == "Nguyen Van An"
        assert plan["assigned_certificate_code"] == "CAAV-RPAS-2026-01"
        assert plan["assigned_certificate_type"] == "BVLOS"

    stored = routes.get_store().get_plan(enriched["flightPlan"]["flightId"])
    assert stored is not None
    assert stored["uvin"] == "VN-UAV-DN-009"
    assert stored["crew_member_name"] == "Nguyen Van An"


