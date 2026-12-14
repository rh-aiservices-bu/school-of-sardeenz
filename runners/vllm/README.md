# runners/vllm — vLLM runner shim

The production vLLM runner. It runs **inside the vLLM SIF** and serves the [engine-runner
contract](../../packages/contracts/specs/engine-runner.yaml) while driving vLLM + kvcached. The
worker agent's `ApptainerLauncher` execs it:

```bash
apptainer exec --nv --bind /weights --bind /scratch <sif> \
  python3 -m sardeenz_vllm_runner --model /weights/<model> --port <PORT>
```

The shim lives in the SIF (co-versioned with the engine) so the `worker-base` image stays
engine-agnostic (ADR-010, [phase4.md](../../docs/project/phase4.md) Task 5).

## What it does

- Launches `vllm serve <model> --host 0.0.0.0 --port <engine-port> --enable-sleep-mode` (bind host
  configurable via `--engine-host`; #159) as a child process (the OpenAI-compatible inference
  server). Inference traffic flows straight to that port via the proxy — it is **not** part of
  this contract. This is an unauthenticated, proxy-only backend: do not expose the engine port
  through a direct Service, Ingress, or Route.
- Serves the runner-contract management API on `--port`:

  | Endpoint                             | Behaviour                                                                                                                                                          |
  | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `GET /health`                        | `STARTING` (with loading `progress`) → `READY` once vLLM serves; `ERROR` if it dies                                                                                |
  | `GET /capabilities`                  | Static declaration; sets `features.kvCacheElasticSharing` when kvcached is on                                                                                      |
  | `GET /memory-report`                 | Whole-device memory per device, `attribution: "device"` (409 while `STARTING`); per-device `kvCache` block for this runner's own kvcached pool (`scope: "runner"`) |
  | `POST /sleep`                        | Maps `L1_HOST_RAM` → vLLM `/sleep?level=1` (weights → host RAM)                                                                                                    |
  | `POST /wake`                         | vLLM `/wake_up`                                                                                                                                                    |
  | `GET /sleep-status`, `GET /progress` | State introspection                                                                                                                                                |

  The management endpoint is unauthenticated. `SARDEENZ_WORKER_TOKEN` protects the worker agent
  only, not this shim or its engine. vLLM does not bind the gRPC or metrics ports reserved in the
  worker's four-port block.

- On SIGTERM (uvicorn → lifespan shutdown) it SIGTERMs the vLLM process group, then SIGKILLs after
  a grace period — the whole tree drains on one signal (spike Gate 5).

## Layout

```
sardeenz_vllm_runner/
├── __main__.py   # `python3 -m sardeenz_vllm_runner` entrypoint (uvicorn)
├── app.py        # FastAPI wiring + STARTING→READY health poller
├── cli.py        # arg parsing + `vllm serve` command construction (pure)
├── engine.py     # vLLM subprocess lifecycle + dev-endpoint (/sleep, /wake_up) client
├── memory.py     # best-effort device memory report
├── metrics.py    # pure Prometheus text-exposition parser (drain signal)
├── kvcached_pools.py  # this runner's kvcached segment: name, stats, cleanup (#165, ADR-047)
├── state.py      # RunnerState machine + contract-shape response builders (pure)
├── weights.py    # pickle-weights refusal at startup (#336; see the security guide's trust boundary)
└── testing.py    # test-only adapter: fakes the engine/memory seams for the conformance suite
```

## Notes

- **kvcached pool segment (ADR-047):** the shim sets `KVCACHED_IPC_NAME` to
  `kvcached_vllm_GPU<indices>_p<management port>` unless the variable is already set. A segment is
  one engine instance's limit and usage counters, so co-located runners never share one; they share
  the GPU through kvcached's own free-memory check. `/memory-report` reads back only this runner's
  segment(s), and `stop()` removes them once the engine has exited. `kvtop` and `kvctl` on the
  worker list one segment per runner. All three vLLM images pin the same kvcached commit
  (`92c512d`), whose control segment keeps the 24-byte payload and appends a `KVCOFD01` trailer;
  the shim reads both forms. A shim-derived name is reported as `scope: runner`; an
  operator-pinned `KVCACHED_IPC_NAME` stays unscoped, because that name may be shared.
- **kvcached sleep levels:** the contract defines only `L1_HOST_RAM` (v0.1) → vLLM sleep level 1.
- **Weights-format refusal (#336):** `weights.py` scans the model directory at startup (app
  lifespan) and refuses pickle-based weight files (`.bin`, `.pt`, `.pth`, `.ckpt`, `.pkl`,
  `.pickle`, `.joblib`) unless `SARDEENZ_ALLOW_UNSAFE_WEIGHTS` is `1`/`true` — the worker emits
  that only for models deployed with `allowUnsafeWeights`. The suffix tuple must stay set-equal to
  the MLServer shim's and the control plane's copy (drift tests pin both directions). Policy and
  rationale: [Model weights trust boundary](../../docs/usage/deployment-security.md#model-weights-trust-boundary).
- **Memory attribution** is best-effort: the shim process owns no CUDA pool — `vllm serve` is a
  child process — so per-runner bytes aren't recoverable. `/memory-report` reports the whole-device
  used figure with `attribution: "device"`; consumers must not sum device-scope rows across
  co-located runners (the display rule belongs to the consumer layers, not the shim).
- **Handler concurrency:** the blocking `memory_report()` reads (torch `mem_get_info`, kvcached
  shared-memory) run on the default executor — `run_in_executor` in both the `/memory-report` and
  `/sleep` handlers — so a contended device read cannot stall the event loop that serves
  `/health` and the liveness poller. `memory_report` itself stays synchronous.
- **Dependencies** (`fastapi`, `uvicorn`, `httpx`, `vllm`, `torch`, `kvcached`) come from the
  `runner-vllm` image; `pyproject.toml` lists them for dev installs but does not pin them.

## Tests

`cli.py`/`state.py`/`metrics.py` are pure and unit-tested without vLLM/torch; `tests/test_app.py`
drives the real `create_app` over the conformance doubles through `httpx.ASGITransport` to pin
where handlers execute — the blocking `memory_report` reads run on the default executor, off the
event loop that serves `/health` — and the `/sleep` active-request guard's behaviour. It also
drives the real `_health_poller` through its startup-death, post-`READY`-death and
death-while-`SLEEPING` paths (its ticks elided, so no 2 s waits), and `tests/test_core.py` asserts
the engine control calls (`POST /sleep?level=1`, `POST /wake_up`) over an `httpx.MockTransport`
instead of a fake engine:

```bash
cd runners/vllm && python3 -m pytest
```

This suite plus the MLServer shim's and the shared `runners/conformance` suite run together in CI
(the `python` job) and via `make test-python` (after `make test-python-deps`).

The engine subprocess itself is exercised by the Phase 4 cluster integration gates (Task 9).
