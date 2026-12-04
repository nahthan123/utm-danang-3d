"""Local WebSocket & HTTP command relay for remote Pinggy/Ngrok simulator tunnels."""

import asyncio
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
import httpx
import websockets

router = APIRouter(tags=["Remote Simulator Tunnel Relay"])

_TUNNEL_BYPASS_HEADERS = {
    "X-Pinggy-No-Screen": "true",
    "ngrok-skip-browser-warning": "true",
}


@router.websocket("/ws/telemetry-relay")
async def ws_telemetry_relay(
    websocket: WebSocket,
    target: str = Query(..., description="Upstream ws:// or wss:// telemetry WebSocket URL"),
):
    parsed = urlparse(target.strip())
    if parsed.scheme not in {"ws", "wss"} or not parsed.netloc:
        await websocket.close(code=1008, reason="Invalid upstream WebSocket URL")
        return

    await websocket.accept()
    try:
        async with websockets.connect(
            target.strip(),
            additional_headers=_TUNNEL_BYPASS_HEADERS,
            open_timeout=10,
            ping_interval=20,
            ping_timeout=20,
        ) as upstream:
            async def _pump_upstream():
                async for msg in upstream:
                    text = msg if isinstance(msg, str) else msg.decode("utf-8", errors="replace")
                    await websocket.send_text(text)

            async def _pump_client():
                while True:
                    data = await websocket.receive_text()
                    await upstream.send(data)

            up_task = asyncio.create_task(_pump_upstream())
            down_task = asyncio.create_task(_pump_client())
            done, pending = await asyncio.wait(
                {up_task, down_task}, return_when=asyncio.FIRST_COMPLETED
            )
            for task in pending:
                task.cancel()
            for task in done:
                exc = task.exception()
                if exc and not isinstance(exc, (WebSocketDisconnect, asyncio.CancelledError)):
                    raise exc
    except (WebSocketDisconnect, asyncio.CancelledError):
        pass
    except Exception:
        try:
            await websocket.close(code=1011, reason="Upstream telemetry relay closed")
        except Exception:
            pass


@router.post("/api/commands-relay")
async def post_commands_relay(
    request: Request,
    target: str = Query(..., description="Upstream http:// or https:// commands endpoint URL"),
):
    parsed = urlparse(target.strip())
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise HTTPException(status_code=400, detail="Invalid upstream commands URL")

    body = await request.json()
    try:
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.post(
                target.strip(),
                json=body,
                headers={"Content-Type": "application/json", **_TUNNEL_BYPASS_HEADERS},
            )
        try:
            content = resp.json()
        except Exception:
            content = {"raw": resp.text}
        return JSONResponse(content=content, status_code=resp.status_code)
    except httpx.RequestError as exc:
        raise HTTPException(status_code=502, detail=f"Upstream command relay error: {exc}") from exc
