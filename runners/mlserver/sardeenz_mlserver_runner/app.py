"""FastAPI app exposing the engine-runner contract on top of an MLServer subprocess."""

from __future__ import annotations

import asyncio
import contextlib
import functools
import logging
import re
import uuid
from typing import Any

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from starlette.requests import ClientDisconnect

from . import state as st
from .cli import RunnerArgs
from .engine import MLServerEngine, scrape_active_requests
from .memory import memory_report
from .settings import build_model_settings, write_model_repository

log = logging.getLogger("sardeenz_mlserver_runner")

# The same adoption rule as every other service (#342): 1..=128 characters of
# [A-Za-z0-9._:-]. Anything else is replaced by a generated id, never truncated.
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


def _engine_version() -> str:
    try:
        import mlserver  # type: ignore

        return str(getattr(mlserver, "__version__", "unknown"))
    except Exception:
        return "unknown"


async def _health_poller(app: FastAPI) -> None:
    """Flip STARTING → READY once MLServer serves, then keep watching: flip → ERROR if the
    subprocess dies at any point (a post-startup crash must not leave the runner reporting READY
    forever)."""
    engine: MLServerEngine = app.state.engine
    status: st.RunnerStatus = app.state.status
    client: httpx.AsyncClient = app.state.client

    # Startup phase.
    status.set_progress(st.PHASE_LOADING_WEIGHTS, 10, "Starting MLServer engine")
    while status.state == st.STARTING:
        if not engine.is_alive():
            status.mark_error("MLServer engine process exited during startup")
            return
        if await engine.poll_ready(client):
            status.mark_ready()
            break
        await asyncio.sleep(1.0)

    # Liveness phase — a crash while READY/BUSY/SLEEPING (process alive during sleep) must surface.
    while True:
        await asyncio.sleep(2.0)
        if not engine.is_alive():
            if status.state in (st.READY, st.BUSY, st.SLEEPING):
                status.mark_error("MLServer engine process exited")
            return


def create_app(args: RunnerArgs) -> FastAPI:
    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):  # type: ignore[no-untyped-def]
        app.state.status = st.RunnerStatus()
        model_settings = build_model_settings(args.model, args.served_name)
        repo_dir = write_model_repository(model_settings)
        app.state.engine = MLServerEngine(args, repo_dir)
        app.state.client = httpx.AsyncClient()
        app.state.engine.start()
        poller = asyncio.create_task(_health_poller(app))
        try:
            yield
        finally:
            poller.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await poller
            app.state.engine.stop()
            await app.state.client.aclose()

    app = FastAPI(title="Sardeenz MLServer Runner", lifespan=lifespan)

    @app.middleware("http")
    async def _request_id(request: Request, call_next):
        """Adopt-or-generate the correlation id and echo it, logging only correlated calls (#342).

        The control plane sends `x-request-id` on its lifecycle calls; engine polling
        (`/health`) has no client request behind it, so it stays silent — otherwise every poll
        would add a log line. The printf-style message keeps the id greppable next to the line.
        An unhandled exception is rendered here as a 500 that keeps the id and logs one
        correlated traceback line (#388).
        """
        raw = request.headers.get("x-request-id")
        inbound = raw if raw and _REQUEST_ID_RE.fullmatch(raw) else None
        rid = inbound or str(uuid.uuid4())
        request.state.request_id = rid
        try:
            response = await call_next(request)
        except ClientDisconnect:
            # Peer abort, not a server fault: let the server layer close the connection (#388).
            raise
        except Exception:
            log.exception(
                "%s %s failed request_id=%s", request.method, request.url.path, rid
            )
            response = _error(500, "INTERNAL_ERROR", "Internal Server Error")
        else:
            if inbound:
                log.info(
                    "%s %s -> %d request_id=%s",
                    request.method,
                    request.url.path,
                    response.status_code,
                    rid,
                )
        response.headers["x-request-id"] = rid
        return response

    def status() -> st.RunnerStatus:
        return app.state.status

    @app.get("/health")
    async def get_health() -> JSONResponse:
        # MLServer has no vLLM-equivalent running/waiting gauge; the control plane drains
        # traffic via the routing map before /sleep. The REST server's in-progress gauge
        # (scraped off MLServer's metrics listener, #206) is still reported so the control
        # plane can observe drain completion instead of polling out the full sleep timeout —
        # omitted only when the scrape fails (None = unknown, never a fake 0).
        active = await scrape_active_requests(
            app.state.client,
            app.state.engine.metrics_url,
            app.state.engine.rest_metrics_prefix,
        )
        return JSONResponse(status().health(active_requests=active))

    @app.get("/capabilities")
    async def get_capabilities() -> JSONResponse:
        return JSONResponse(
            st.capabilities(
                _engine_version(),
                device_type=args.device_type,
                max_tensor_parallelism=max(1, args.tensor_parallel),
            )
        )

    @app.get("/memory-report")
    async def get_memory_report() -> JSONResponse:
        if status().state == st.STARTING:
            return _error(409, "MEMORY_UNAVAILABLE", "Runner is still starting")
        # Blocking torch/kvcached reads must not stall the event loop that serves /health.
        report = await asyncio.get_running_loop().run_in_executor(
            None, functools.partial(memory_report, args.device_type)
        )
        # MemoryReport.devices is minItems:1 — if no device could be introspected, fail closed
        # rather than emit a contract-invalid empty array.
        if not report["devices"]:
            return _error(409, "MEMORY_UNAVAILABLE", "No device memory could be introspected")
        return JSONResponse(report)

    @app.get("/progress")
    async def get_progress() -> JSONResponse:
        return JSONResponse(status().progress())

    @app.get("/sleep-status")
    async def get_sleep_status() -> JSONResponse:
        return JSONResponse(status().sleep_status())

    @app.post("/sleep")
    async def post_sleep(request: Request) -> JSONResponse:
        body: dict[str, Any] = await _json(request)
        level = body.get("level")
        if level != st.L1_HOST_RAM:
            return _error(400, "BAD_REQUEST", f"Unsupported sleep level: {level!r}")
        if status().state == st.STARTING:
            return _error(409, "NOT_READY", "Runner is still starting")

        # Blocking torch/kvcached reads must not stall the event loop that serves /health.
        report = await asyncio.get_running_loop().run_in_executor(
            None, functools.partial(memory_report, args.device_type)
        )
        freed = sum(d["memoryUsedBytes"] for d in report["devices"])
        try:
            await app.state.engine.sleep(app.state.client)
        except httpx.HTTPError as exc:
            return _error(500, "SLEEP_FAILED", f"MLServer sleep failed: {exc}")
        status().mark_sleeping(level)
        return JSONResponse(st.sleep_response(level, device_memory_freed_bytes=freed))

    @app.post("/wake")
    async def post_wake() -> JSONResponse:
        try:
            await app.state.engine.wake(app.state.client)
        except httpx.HTTPError as exc:
            return _error(500, "WAKE_FAILED", f"MLServer wake failed: {exc}")
        status().mark_awake()
        return JSONResponse(st.wake_response())

    return app


async def _json(request: Request) -> dict[str, Any]:
    try:
        return await request.json()
    except Exception:
        return {}


def _error(http_status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse({"error": message, "code": code}, status_code=http_status)
