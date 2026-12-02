"""FastAPI app exposing the engine-runner contract on top of a vLLM subprocess."""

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
from .engine import VllmEngine
from .memory import memory_report
from .metrics import sum_metric
from .weights import check_weights

log = logging.getLogger("sardeenz_vllm_runner")

# The same adoption rule as every other service (#342): 1..=128 characters of
# [A-Za-z0-9._:-]. Anything else is replaced by a generated id, never truncated.
_REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


def _engine_version() -> str:
    try:
        import vllm  # type: ignore

        return str(getattr(vllm, "__version__", "unknown"))
    except Exception:
        return "unknown"


def _kvcached_enabled() -> bool:
    import os

    return os.environ.get("ENABLE_KVCACHED", "true").lower() in ("1", "true", "yes", "on")


async def _scrape_active_requests(client: httpx.AsyncClient, engine_base_url: str) -> int | None:
    """Scrape vLLM's Prometheus /metrics for running+waiting request counts.

    Returns None (unknown) rather than 0 when the metric can't be read, so callers don't mistake
    "couldn't scrape" for "drained" — a false 0 would short-circuit the drain loop.
    """
    try:
        resp = await client.get(f"{engine_base_url}/metrics", timeout=2.0)
        if resp.status_code != 200:
            return None
        running = sum_metric(resp.text, "vllm:num_requests_running")
        waiting = sum_metric(resp.text, "vllm:num_requests_waiting")
        if running is None or waiting is None:
            return None  # half-parsed scrape is not a drain signal
        return int(running + waiting)  # non-finite samples already excluded above
    except Exception:
        return None


async def _health_poller(app: FastAPI) -> None:
    """Flip STARTING → READY once vLLM serves, then keep watching: flip → ERROR if the subprocess
    dies at any point (a post-startup crash must not leave the runner reporting READY forever)."""
    engine: VllmEngine = app.state.engine
    status: st.RunnerStatus = app.state.status
    client: httpx.AsyncClient = app.state.client

    # Startup phase.
    status.set_progress(st.PHASE_LOADING_WEIGHTS, 10, "Starting vLLM engine")
    while status.state == st.STARTING:
        if not engine.is_alive():
            status.mark_error("vLLM engine process exited during startup")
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
                status.mark_error("vLLM engine process exited")
            return


def create_app(args: RunnerArgs) -> FastAPI:
    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):  # type: ignore[no-untyped-def]
        check_weights(args.model)  # env-read default; no allow_unsafe argument here (#336)
        app.state.status = st.RunnerStatus()
        app.state.engine = VllmEngine(args)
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

    app = FastAPI(title="Sardeenz vLLM Runner", lifespan=lifespan)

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
        active = await _scrape_active_requests(app.state.client, app.state.engine.base_url)
        return JSONResponse(status().health(active_requests=active))

    @app.get("/capabilities")
    async def get_capabilities() -> JSONResponse:
        return JSONResponse(
            st.capabilities(
                _engine_version(),
                device_type=args.device_type,
                max_tensor_parallelism=max(1, args.tensor_parallel),
                kvcached_enabled=_kvcached_enabled(),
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
        active = await _scrape_active_requests(app.state.client, app.state.engine.base_url)
        if active is not None and active > 0:
            return _error(409, "NOT_READY", "Runner has active requests")

        # Blocking torch/kvcached reads must not stall the event loop that serves /health.
        report = await asyncio.get_running_loop().run_in_executor(
            None, functools.partial(memory_report, args.device_type)
        )
        freed = sum(d["memoryUsedBytes"] for d in report["devices"])
        try:
            await app.state.engine.sleep(app.state.client, st.vllm_sleep_level(level))
        except httpx.HTTPError as exc:
            return _error(500, "SLEEP_FAILED", f"vLLM sleep failed: {exc}")
        status().mark_sleeping(level)
        return JSONResponse(st.sleep_response(level, device_memory_freed_bytes=freed))

    @app.post("/wake")
    async def post_wake() -> JSONResponse:
        try:
            await app.state.engine.wake(app.state.client)
        except httpx.HTTPError as exc:
            return _error(500, "WAKE_FAILED", f"vLLM wake failed: {exc}")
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
