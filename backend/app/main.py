"""
Khối 4 — UTM 3D Monitoring Backend (Port 8000).

Responsibilities:
- Receives approved Flight Plans, Geozones, SafetyConfig, Drones, and Crew webhooks from Khối 1 (:8080)
- Relays live telemetry streams over WebSocket (/ws/telemetry, /ws/flight-plans) to Khối 4 Frontend (:3000)

Note: Tactical conflict detection & resolution runs in the standalone Khối 5 service (`utm-tactical`, port 8002).
Legacy `/api/tactical/*` routes are disabled by default (set ENABLE_LEGACY_TACTICAL_ROUTES=true only for legacy testing).
"""

import os
from pathlib import Path
from typing import Iterable, Optional

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware


def _parse_kv_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw_line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if key:
            values[key] = val
    return values


def load_local_env(
    env_files: Optional[Iterable[Path]] = None,
    khoi1_properties: Optional[Path] = None,
) -> None:
    """
    Loads environment variables from local `.env` files without requiring python-dotenv.
    Existing process environment variables always take precedence.
    Falls back to sibling Khối 1 `application-local.properties` for UTM_MONITORING_TOKEN if unset.
    """
    repo_root = Path(__file__).resolve().parents[2]  # utm-3d/
    candidates = list(env_files) if env_files is not None else [
        repo_root / ".env.local",
        repo_root / ".env",
        repo_root / "backend" / ".env",
    ]
    for env_path in candidates:
        for k, v in _parse_kv_file(env_path).items():
            if v and not os.environ.get(k):
                os.environ[k] = v

    if not os.environ.get("UTM_MONITORING_TOKEN"):
        props_path = (
            khoi1_properties
            if khoi1_properties is not None
            else repo_root.parent / "utm-ops-mvp" / "application-local.properties"
        )
        token = _parse_kv_file(props_path).get("utm.integration.monitoring-token", "").strip()
        if token:
            os.environ["UTM_MONITORING_TOKEN"] = token


load_local_env()

from backend.app.api.flight_plan_routes import router as flight_plan_router  # noqa: E402
from backend.app.api.telemetry_relay_routes import router as telemetry_relay_router  # noqa: E402

ENABLE_LEGACY_TACTICAL_ROUTES = (
    os.getenv("ENABLE_LEGACY_TACTICAL_ROUTES", "false").strip().lower() in ("1", "true", "yes")
)

app = FastAPI(
    title="Da Nang UTM Monitoring Integration Backend (Khối 4)",
    description=(
        "Khối 4 Monitoring Integration & Telemetry Relay (:8000). "
        "Tactical deconfliction is served by standalone Khối 5 (`utm-tactical`, :8002)."
    ),
    version="2.0.0",
)

# Enable CORS for React frontend (Vite port 3000 / 5173 / localhost)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(flight_plan_router)
app.include_router(telemetry_relay_router)

if ENABLE_LEGACY_TACTICAL_ROUTES:
    from backend.app.api.tactical_routes import router as legacy_tactical_router  # noqa: E402

    app.include_router(legacy_tactical_router, deprecated=True)


@app.get("/")
def read_root():
    return {
        "system": "Da Nang UTM Monitoring Integration Backend (Khối 4)",
        "role": "Flight Plan Handoff & Telemetry Relay (Port 8000)",
        "docs_url": "/docs",
        "tactical_engine_url": os.getenv("VITE_TACTICAL_API_URL", "http://127.0.0.1:8002/api/tactical"),
        "legacy_tactical_routes_enabled": ENABLE_LEGACY_TACTICAL_ROUTES,
        "monitoring_token_configured": len(os.getenv("UTM_MONITORING_TOKEN", "").strip()) >= 16,
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("backend.app.main:app", host="127.0.0.1", port=8000, reload=True)
