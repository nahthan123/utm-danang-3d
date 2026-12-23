from pathlib import Path

from fastapi.testclient import TestClient

from backend.app.main import app, load_local_env


def test_load_local_env_reads_token_from_dotenv_without_overwriting_existing(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("UTM_MONITORING_TOKEN", raising=False)
    env_file = tmp_path / ".env"
    env_file.write_text('UTM_MONITORING_TOKEN="dotenv-shared-token-1234567890"\n', encoding="utf-8")

    load_local_env(env_files=[env_file], khoi1_properties=tmp_path / "missing.properties")
    assert (
        __import__("os").environ.get("UTM_MONITORING_TOKEN")
        == "dotenv-shared-token-1234567890"
    )

    # Existing OS env var must win over .env file
    monkeypatch.setenv("UTM_MONITORING_TOKEN", "explicit-os-token-9999999999")
    load_local_env(env_files=[env_file], khoi1_properties=tmp_path / "missing.properties")
    assert __import__("os").environ.get("UTM_MONITORING_TOKEN") == "explicit-os-token-9999999999"


def test_legacy_tactical_routes_disabled_by_default_on_port_8000():
    client = TestClient(app)
    root = client.get("/")
    assert root.status_code == 200
    body = root.json()
    assert body["legacy_tactical_routes_enabled"] is False
    assert "8002" in body["tactical_engine_url"]

    # Legacy tactical route must not run alongside standalone Khối 5 (:8002)
    legacy = client.get("/api/tactical/health")
    assert legacy.status_code == 404

    # Khối 1 integration endpoint remains active
    snap = client.get("/api/flight-plans/airspace-snapshot")
    assert snap.status_code == 200
