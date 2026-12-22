"""Pure-logic tests for the vLLM runner shim — no vLLM/torch/FastAPI required.

Run in-SIF (or any env with pytest) via `pytest` from runners/vllm/. These cover contract-shape
correctness and CLI/command construction; the engine + HTTP layers are exercised by the cluster
integration gates (Phase 4 Task 9). The `test_sum_metric_*` tests also drive the pure parser —
including its skip surface (`#` comments; `_total`/`_bucket`/`_created` suffix names are distinct
metrics, never summed) — while the `test_scrape_*` and `test_sleep_*` tests drive the /metrics
scrape and the app-level /sleep guard (issue #239); those scrape and app-level ones need FastAPI
and skip where it is absent.
"""

from __future__ import annotations

import logging
import struct
import sys
import types
from pathlib import Path

import httpx
import pytest

from sardeenz_vllm_runner import kvcached_pools as kp
from sardeenz_vllm_runner import memory as mem
from sardeenz_vllm_runner import state as st
from sardeenz_vllm_runner import weights as wp
from sardeenz_vllm_runner.cli import build_vllm_command, parse_args
from sardeenz_vllm_runner.engine import VllmEngine
from sardeenz_vllm_runner.metrics import sum_metric


def _install_fake_torch(monkeypatch: pytest.MonkeyPatch, device_count: int = 2) -> None:
    """Inject a fake `torch` module — torch isn't installed outside the runner-vllm image."""
    fake_torch = types.ModuleType("torch")
    fake_torch.cuda = types.SimpleNamespace(  # type: ignore[attr-defined]
        is_available=lambda: True,
        device_count=lambda: device_count,
        mem_get_info=lambda index: (1_000, 10_000),
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch)


def test_parse_args_defaults_engine_port_to_port_plus_one():
    args = parse_args(["--model", "/weights/llama", "--port", "9101"])
    assert args.model == "/weights/llama"
    assert args.port == 9101
    assert args.engine_port == 9102


def test_parse_args_forwards_engine_args_after_double_dash():
    args = parse_args(
        ["--model", "/w/m", "--port", "9101", "--", "--max-model-len", "8192", "--dtype", "bfloat16"]
    )
    assert args.engine_args == ["--max-model-len", "8192", "--dtype", "bfloat16"]


def test_parse_args_rejects_equal_ports():
    with pytest.raises(ValueError):
        parse_args(["--model", "/w/m", "--port", "9101", "--engine-port", "9101"])


def test_build_vllm_command_enables_sleep_mode_and_binds_default_engine_host():
    args = parse_args(["--model", "/w/m", "--port", "9101", "--engine-port", "9200"])
    cmd = build_vllm_command(args)
    assert cmd[:3] == ["vllm", "serve", "/w/m"]
    assert "--enable-sleep-mode" in cmd
    assert cmd[cmd.index("--port") + 1] == "9200"
    assert cmd[cmd.index("--host") + 1] == "0.0.0.0"


def test_parse_args_defaults_engine_host_to_all_interfaces():
    args = parse_args(["--model", "/w/m", "--port", "9101"])
    assert args.engine_host == "0.0.0.0"


def test_build_vllm_command_uses_custom_engine_host():
    args = parse_args(
        ["--model", "/w/m", "--port", "9101", "--engine-host", "10.0.0.5"]
    )
    cmd = build_vllm_command(args)
    assert cmd[cmd.index("--host") + 1] == "10.0.0.5"


def test_build_vllm_command_forwards_served_model_name_after_double_dash():
    # The worker passes the routing name through the `--` passthrough (see ApptainerLauncher), so the
    # in-SIF shim needs no dedicated flag — it forwards it verbatim to `vllm serve`.
    args = parse_args(
        ["--model", "/w/m", "--port", "9101", "--", "--served-model-name", "org/Llama-3"]
    )
    cmd = build_vllm_command(args)
    assert cmd[cmd.index("--served-model-name") + 1] == "org/Llama-3"


def test_build_vllm_command_adds_tensor_parallel_and_forwarded_args():
    args = parse_args(
        ["--model", "/w/m", "--port", "9101", "--tensor-parallel", "2", "--", "--quantization", "fp8"]
    )
    cmd = build_vllm_command(args)
    assert cmd[cmd.index("--tensor-parallel-size") + 1] == "2"
    assert cmd[-2:] == ["--quantization", "fp8"]


def test_vllm_sleep_level_maps_l1():
    assert st.vllm_sleep_level(st.L1_HOST_RAM) == 1


def test_vllm_sleep_level_rejects_unknown():
    with pytest.raises(ValueError):
        st.vllm_sleep_level("L2_DISK")


def test_capabilities_declares_kvcache_elastic_sharing():
    caps = st.capabilities("0.21.0", kvcached_enabled=True)
    assert caps["runnerType"] == "vllm"
    assert caps["engineName"] == "vLLM"
    assert caps["engineVersion"] == "0.21.0"
    assert caps["supportedModelTypes"] == ["LLM"]
    assert caps["supportedSleepLevels"] == [st.L1_HOST_RAM]
    assert caps["kvCacheElasticSharing"] is True


def test_capabilities_flag_off_when_kvcached_disabled():
    caps = st.capabilities("0.21.0", kvcached_enabled=False)
    assert caps["kvCacheElasticSharing"] is False


def test_status_lifecycle_transitions():
    status = st.RunnerStatus()
    assert status.state == st.STARTING
    health = status.health()
    assert health["state"] == st.STARTING
    assert "progress" in health  # progress present only while STARTING

    status.mark_ready()
    assert status.state == st.READY
    ready_health = status.health(active_requests=3)
    assert ready_health["state"] == st.READY
    assert ready_health["activeRequests"] == 3
    assert "progress" not in ready_health  # no progress once READY

    status.mark_sleeping(st.L1_HOST_RAM)
    assert status.sleep_status() == {"isSleeping": True, "level": st.L1_HOST_RAM}

    status.mark_awake()
    assert status.sleep_status() == {"isSleeping": False}


def test_sleep_and_wake_response_shapes():
    sr = st.sleep_response(st.L1_HOST_RAM, device_memory_freed_bytes=123)
    assert sr == {"state": st.SLEEPING, "level": st.L1_HOST_RAM, "deviceMemoryFreedBytes": 123}
    assert st.wake_response() == {"state": st.READY}


def test_health_error_state_carries_message():
    status = st.RunnerStatus()
    status.mark_error("boom")
    health = status.health()
    assert health["state"] == st.ERROR
    assert health["message"] == "boom"


def test_health_omits_active_requests_when_none():
    status = st.RunnerStatus()
    health = status.health(active_requests=None)
    assert "activeRequests" not in health


def test_health_includes_active_requests_when_present():
    status = st.RunnerStatus()
    health = status.health(active_requests=5)
    assert health["activeRequests"] == 5


def test_memory_report_remaps_device_indices_from_env(monkeypatch: pytest.MonkeyPatch):
    _install_fake_torch(monkeypatch, device_count=2)
    monkeypatch.setenv("SARDEENZ_DEVICE_INDICES", "3,7")
    report = mem.memory_report()
    assert [d["deviceIndex"] for d in report["devices"]] == [3, 7]


def test_memory_report_falls_back_to_local_index_without_env(monkeypatch: pytest.MonkeyPatch):
    _install_fake_torch(monkeypatch, device_count=2)
    monkeypatch.delenv("SARDEENZ_DEVICE_INDICES", raising=False)
    report = mem.memory_report()
    assert [d["deviceIndex"] for d in report["devices"]] == [0, 1]


def test_memory_report_reports_whole_device_usage_with_device_attribution(
    monkeypatch: pytest.MonkeyPatch,
):
    _install_fake_torch(monkeypatch, device_count=2)
    monkeypatch.delenv("SARDEENZ_DEVICE_INDICES", raising=False)
    report = mem.memory_report()
    assert report["devices"] == [
        {
            "deviceIndex": 0,
            "deviceType": "CUDA",
            "memoryUsedBytes": 9_000,  # whole device: 10_000 total - 1_000 free
            "memoryTotalBytes": 10_000,
            "attribution": "device",
        },
        {
            "deviceIndex": 1,
            "deviceType": "CUDA",
            "memoryUsedBytes": 9_000,
            "memoryTotalBytes": 10_000,
            "attribution": "device",
        },
    ]


# ---------------------------------------------------------------------------
# kvcached pool stats (issue #165)
# ---------------------------------------------------------------------------


def _write_segment(
    dir_path: Path, name: str, total: int, used: int, prealloc: int, *, marked: bool = True
) -> None:
    payload = struct.pack("<qqq", total, used, prealloc)
    (dir_path / name).write_bytes(payload + (kp._CONTROL_SEGMENT_MARKER if marked else b""))


@pytest.fixture
def shm(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """An empty stand-in for /dev/shm, with no runner segment name claimed."""
    monkeypatch.setattr(kp, "SHM_DIR", str(tmp_path))
    monkeypatch.setattr(kp, "_runner_ipc_name", None)
    monkeypatch.setattr(kp, "_runner_ipc_name_own", True)
    return tmp_path


def test_kvcached_ipc_name_is_unique_per_runner_port():
    assert kp.build_kvcached_ipc_name([3], 8100) == "kvcached_vllm_GPU3_p8100"
    assert kp.build_kvcached_ipc_name([1, 0], 8100) == "kvcached_vllm_GPU0_GPU1_p8100"
    assert kp.build_kvcached_ipc_name([2, 2, 1], 8104) == "kvcached_vllm_GPU1_GPU2_p8104"
    # Two runners on the same GPU never share a segment: kvcached treats a segment as one
    # engine instance's limit + counters, so a shared name clobbers both.
    assert kp.build_kvcached_ipc_name([0], 8100) != kp.build_kvcached_ipc_name([0], 8104)


def test_kvcached_ipc_name_keeps_the_port_when_too_long_for_kvcached():
    # kvcached keeps 64 characters of an explicit name; a truncated port would collide.
    name = kp.build_kvcached_ipc_name(list(range(10, 26)), 8100)
    assert name == "kvcached_vllm_p8100"
    assert len(kp.build_kvcached_ipc_name(list(range(8)), 65535)) <= 64


def test_kvcached_ipc_name_for_env():
    assert kp.kvcached_ipc_name_for_env("3", 8100) == "kvcached_vllm_GPU3_p8100"
    assert kp.kvcached_ipc_name_for_env("1,0", 8100) == "kvcached_vllm_GPU0_GPU1_p8100"
    assert kp.kvcached_ipc_name_for_env("", 8100) is None
    assert kp.kvcached_ipc_name_for_env(None, 8100) is None
    assert kp.kvcached_ipc_name_for_env("bogus", 8100) is None
    assert kp.kvcached_ipc_name_for_env(",,", 8100) is None


def test_read_kvcached_pools_reads_own_segment(shm: Path):
    _write_segment(shm, "kvcached_vllm_GPU3_p8100", 1_000_000, 400_000, 100_000)
    kp.set_runner_ipc_name("kvcached_vllm_GPU3_p8100")
    assert kp.read_kvcached_pools([3]) == {
        3: {
            "totalBytes": 1_000_000,
            "usedBytes": 400_000,
            "preallocBytes": 100_000,
            "freeBytes": 500_000,
            "scope": "runner",
        }
    }


def test_read_kvcached_pools_reads_legacy_unmarked_segment(shm: Path):
    # kvcached before the KVCOFD01 protocol wrote the 24-byte payload only.
    _write_segment(shm, "kvcached_vllm_GPU3_p8100", 1_000_000, 400_000, 100_000, marked=False)
    kp.set_runner_ipc_name("kvcached_vllm_GPU3_p8100")
    assert kp.read_kvcached_pools([3]) == {
        3: {
            "totalBytes": 1_000_000,
            "usedBytes": 400_000,
            "preallocBytes": 100_000,
            "freeBytes": 500_000,
            "scope": "runner",
        }
    }


def test_read_kvcached_pools_rejects_an_unknown_trailer(shm: Path):
    (shm / "kvcached_vllm_GPU0_p8100").write_bytes(struct.pack("<qqq", 8, 3, 2) + b"NOTKYVC!")
    kp.set_runner_ipc_name("kvcached_vllm_GPU0_p8100")
    assert kp.read_kvcached_pools([0]) == {}


def test_operator_pinned_name_reports_an_unscoped_block(shm: Path):
    # An operator-set name may be shared by co-located runners; without `scope` the
    # worker counts the segment once instead of summing it per runner.
    _write_segment(shm, "custom-pool", 1_000, 400, 100)
    kp.set_runner_ipc_name("custom-pool", own=False)
    assert kp.read_kvcached_pools([5]) == {
        5: {
            "totalBytes": 1_000,
            "usedBytes": 400,
            "preallocBytes": 100,
            "freeBytes": 500,
        }
    }


def test_read_kvcached_pools_ignores_co_tenant_and_foreign_segments(shm: Path):
    _write_segment(shm, "kvcached_vllm_GPU3_p8100", 1_000_000, 400_000, 100_000)
    # A co-located runner's pool on the same GPU: its own to report, never ours.
    _write_segment(shm, "kvcached_vllm_GPU3_p8104", 2_000_000, 700_000, 0)
    # A name that merely starts with ours (port 81000) is a different runner.
    _write_segment(shm, "kvcached_vllm_GPU3_p81000", 999, 1, 1)
    # The pre-fix shared per-GPU segment and an unrelated file: ignored.
    _write_segment(shm, "kvcached_vllm_GPU3", 555, 5, 5)
    _write_segment(shm, "unrelated", 5, 0, 0)
    # Our own second pool, not yet initialized (zero total): excluded from the sum.
    _write_segment(shm, "kvcached_vllm_GPU3_p8100_g1", 0, 0, 0)
    kp.set_runner_ipc_name("kvcached_vllm_GPU3_p8100")
    assert kp.read_kvcached_pools([3]) == {
        3: {
            "totalBytes": 1_000_000,
            "usedBytes": 400_000,
            "preallocBytes": 100_000,
            "freeBytes": 500_000,
            "scope": "runner",
        }
    }
    assert kp.read_kvcached_pools([]) == {}


def test_read_kvcached_pools_without_a_claimed_name_is_empty(shm: Path):
    _write_segment(shm, "kvcached_vllm_GPU0_p8100", 8, 3, 2)
    assert kp.read_kvcached_pools([0]) == {}


def test_read_kvcached_pools_skips_wrong_size(shm: Path):
    (shm / "kvcached_vllm_GPU0_p8100").write_bytes(b"short")
    kp.set_runner_ipc_name("kvcached_vllm_GPU0_p8100")
    assert kp.read_kvcached_pools([0]) == {}


def test_read_kvcached_pools_missing_shm_dir_is_empty(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(kp, "SHM_DIR", "/nonexistent/shm/dir")
    monkeypatch.setattr(kp, "_runner_ipc_name", "kvcached_vllm_GPU0_p8100")
    assert kp.read_kvcached_pools([0]) == {}


def test_read_kvcached_pools_missing_segment_is_absent_not_zero(shm: Path):
    kp.set_runner_ipc_name("kvcached_vllm_GPU0_p8100")
    assert kp.read_kvcached_pools([0]) == {}


def test_read_kvcached_pools_sums_this_runners_pool_groups(shm: Path):
    # Two pools in one engine (e.g. hybrid attention groups): the runner's figure is their sum.
    _write_segment(shm, "kvcached_vllm_GPU0_p8100", 1_000, 300, 100)
    _write_segment(shm, "kvcached_vllm_GPU0_p8100_g1", 2_000, 500, 200)
    kp.set_runner_ipc_name("kvcached_vllm_GPU0_p8100")
    assert kp.read_kvcached_pools([0]) == {
        0: {
            "totalBytes": 3_000,
            "usedBytes": 800,
            "preallocBytes": 300,
            "freeBytes": 1_900,
            "scope": "runner",
        }
    }


def test_read_kvcached_pools_tp_segment_counts_per_rank_not_split(shm: Path):
    # A tensor-parallel segment is written by every rank; each rank's allocator
    # tracks its own device's pages, so each owned device carries the full value.
    _write_segment(shm, "kvcached_vllm_GPU0_GPU1_p8100", 1_000, 400, 100)
    kp.set_runner_ipc_name("kvcached_vllm_GPU0_GPU1_p8100")
    pools = kp.read_kvcached_pools([0, 1])
    assert pools[0] == {
        "totalBytes": 1_000,
        "usedBytes": 400,
        "preallocBytes": 100,
        "freeBytes": 500,
        "scope": "runner",
    }
    assert pools[1] == pools[0]


def test_read_kvcached_pools_honours_an_operator_set_name(shm: Path):
    # A name that carries no GPU tokens still maps onto the runner's devices.
    _write_segment(shm, "custom-pool", 1_000, 400, 100)
    kp.set_runner_ipc_name("custom-pool")
    assert set(kp.read_kvcached_pools([5])) == {5}


def test_remove_runner_segments_unlinks_only_this_runners_files(shm: Path):
    _write_segment(shm, "kvcached_vllm_GPU0_p8100", 8, 3, 2)
    _write_segment(shm, "kvcached_vllm_GPU0_p8100_g1", 8, 3, 2)
    _write_segment(shm, "kvcached_vllm_GPU0_p8104", 8, 3, 2)
    kp.set_runner_ipc_name("kvcached_vllm_GPU0_p8100")
    kp.remove_runner_segments()
    assert sorted(f.name for f in shm.iterdir()) == ["kvcached_vllm_GPU0_p8104"]
    kp.remove_runner_segments()  # idempotent


def test_engine_start_gives_each_runner_its_own_segment_name(
    shm: Path, monkeypatch: pytest.MonkeyPatch
):
    launched: list[dict[str, str]] = []

    def _fake_popen(cmd, env, start_new_session):  # noqa: ANN001, ANN202
        del cmd, start_new_session
        launched.append(env)
        return types.SimpleNamespace(pid=1, poll=lambda: None)

    monkeypatch.setattr("sardeenz_vllm_runner.engine.subprocess.Popen", _fake_popen)
    monkeypatch.setenv("SARDEENZ_DEVICE_INDICES", "0")
    monkeypatch.delenv("KVCACHED_IPC_NAME", raising=False)

    VllmEngine(parse_args(["--model", "/weights/m", "--port", "8100"])).start()
    assert launched[-1]["KVCACHED_IPC_NAME"] == "kvcached_vllm_GPU0_p8100"
    assert kp.runner_ipc_name() == "kvcached_vllm_GPU0_p8100"

    # A co-located runner on the same GPU gets a different segment.
    VllmEngine(parse_args(["--model", "/weights/m", "--port", "8104"])).start()
    assert launched[-1]["KVCACHED_IPC_NAME"] == "kvcached_vllm_GPU0_p8104"

    # An operator-set name wins and is the one read back.
    monkeypatch.setenv("KVCACHED_IPC_NAME", "custom-pool")
    VllmEngine(parse_args(["--model", "/weights/m", "--port", "8108"])).start()
    assert launched[-1]["KVCACHED_IPC_NAME"] == "custom-pool"
    assert kp.runner_ipc_name() == "custom-pool"
    # A pinned name may be shared by co-located runners, so its block is unscoped.
    _write_segment(shm, "custom-pool", 8, 3, 2)
    assert kp.read_kvcached_pools([0]) == {
        0: {"totalBytes": 8, "usedBytes": 3, "preallocBytes": 2, "freeBytes": 3}
    }


def test_memory_report_attaches_kvcache_block(monkeypatch: pytest.MonkeyPatch, shm: Path):
    _install_fake_torch(monkeypatch, device_count=2)
    monkeypatch.setenv("SARDEENZ_DEVICE_INDICES", "3")
    _write_segment(shm, "kvcached_vllm_GPU3_p8100", 8, 3, 2)
    kp.set_runner_ipc_name("kvcached_vllm_GPU3_p8100")
    report = mem.memory_report()
    by_index = {d["deviceIndex"]: d for d in report["devices"]}
    assert by_index[3]["kvCache"] == {
        "totalBytes": 8,
        "usedBytes": 3,
        "preallocBytes": 2,
        "freeBytes": 3,
        "scope": "runner",
    }
    # A device the runner does not run on keeps no kvCache key — absent, not zero.
    assert "kvCache" not in by_index[1]


def test_memory_report_no_kvcache_without_device_indices(monkeypatch: pytest.MonkeyPatch, shm: Path):
    _install_fake_torch(monkeypatch, device_count=1)
    monkeypatch.delenv("SARDEENZ_DEVICE_INDICES", raising=False)
    _write_segment(shm, "kvcached_vllm_GPU0_p8100", 8, 3, 2)
    kp.set_runner_ipc_name("kvcached_vllm_GPU0_p8100")
    report = mem.memory_report()
    assert "kvCache" not in report["devices"][0]


# ---------------------------------------------------------------------------
# metrics.py + _scrape_active_requests + /sleep guard (issue #239)
# ---------------------------------------------------------------------------


_app: object = None  # set lazily by _get_app(); app.py needs FastAPI, so tests resolve it lazily


def _get_app():
    """Resolve the app module lazily — app.py pulls in FastAPI, which the pure-logic
    convention keeps optional here (skips where it is absent)."""
    global _app
    if _app is None:
        pytest.importorskip("fastapi")
        from sardeenz_vllm_runner import app as app_module

        _app = app_module
    return _app


class _FakeResp:
    def __init__(self, status_code: int, text: str) -> None:
        self.status_code = status_code
        self.text = text


class _FakeClient:
    def __init__(self, resp: object) -> None:
        self._resp = resp

    async def get(self, url: str, timeout: float) -> object:
        del url, timeout
        if isinstance(self._resp, Exception):
            raise self._resp
        return self._resp


def test_sum_metric_parses_labeled_vllm_series():
    # vLLM 0.26 emits every metric with a model_name label — the trailing-space
    # prefix match the old scrape used never hit these lines (the bug in #239).
    body = (
        "# HELP vllm:num_requests_running Number of requests in model execution batches.\n"
        "# TYPE vllm:num_requests_running gauge\n"
        'vllm:num_requests_running{model_name="meta-llama/Llama-3.1-8B-Instruct"} 8.0\n'
    )
    assert sum_metric(body, "vllm:num_requests_running") == 8.0


def test_sum_metric_sums_multiple_series():
    # Under TP/DP several series exist per metric (model_name, plus engine); all
    # engine ranks belong to this runner, so their sum is the signal.
    body = (
        'vllm:num_requests_running{model_name="m",engine="0"} 2.0\n'
        'vllm:num_requests_running{model_name="m",engine="1"} 1.5\n'
    )
    assert sum_metric(body, "vllm:num_requests_running") == 3.5


def test_sum_metric_ignores_suffix_names():
    # Histogram/counter suffixes (_bucket/_count/_sum/_total/_created) are distinct
    # metrics — a vllm:num_requests_running_total line must never be summed.
    body = (
        'vllm:num_requests_running_total{model_name="m"} 5.0\n'
        'vllm:num_requests_running_bucket{model_name="m",le="1.0"} 3.0\n'
        'vllm:num_requests_running_created{model_name="m"} 1.0\n'
    )
    assert sum_metric(body, "vllm:num_requests_running") is None


def test_sum_metric_skips_comment_lines():
    # # HELP / # TYPE lines are never data — and neither is a commented-out sample; the
    # identical line uncommented IS counted, so comment-skipping is pinned as real
    # behaviour. (The explicit startswith("#") guard in metrics.py is belt-and-braces:
    # a comment's fields[0] is "#", which the name-prefix match already excludes.)
    body = (
        "# HELP vllm:num_requests_running Number of requests in model execution batches.\n"
        "# TYPE vllm:num_requests_running gauge\n"
        '# vllm:num_requests_running{model_name="m"} 9.0\n'
    )
    assert sum_metric(body, "vllm:num_requests_running") is None
    uncommented = 'vllm:num_requests_running{model_name="m"} 9.0\n'
    assert sum_metric(uncommented, "vllm:num_requests_running") == 9.0


def test_sum_metric_none_when_absent():
    # Absent ≠ zero: "unknown" must stay distinct from "drained".
    assert sum_metric("", "vllm:num_requests_running") is None
    other = 'vllm:request_success_total{model_name="m"} 1.0\n'
    assert sum_metric(other, "vllm:num_requests_running") is None


def test_sum_metric_none_on_non_finite():
    # A NaN/±Inf sample is neither a contract integer nor valid JSON — the whole
    # call is None (checked before any int() in the caller).
    nan_body = 'vllm:num_requests_running{model_name="m"} NaN\n'
    assert sum_metric(nan_body, "vllm:num_requests_running") is None
    inf_body = 'vllm:num_requests_running{model_name="m"} +Inf\n'
    assert sum_metric(inf_body, "vllm:num_requests_running") is None
    mixed = (
        'vllm:num_requests_running{model_name="m",engine="0"} 2.0\n'
        'vllm:num_requests_running{model_name="m",engine="1"} NaN\n'
    )
    assert sum_metric(mixed, "vllm:num_requests_running") is None


@pytest.mark.anyio
async def test_scrape_active_requests_sums_running_and_waiting():
    body = (
        "# HELP vllm:num_requests_running Number of requests in model execution batches.\n"
        "# TYPE vllm:num_requests_running gauge\n"
        'vllm:num_requests_running{model_name="meta-llama/Llama-3.1-8B-Instruct"} 8.0\n'
        "# HELP vllm:num_requests_waiting Number of requests waiting to be processed.\n"
        "# TYPE vllm:num_requests_waiting gauge\n"
        'vllm:num_requests_waiting{model_name="meta-llama/Llama-3.1-8B-Instruct"} 2.0\n'
    )
    active = await _get_app()._scrape_active_requests(_FakeClient(_FakeResp(200, body)), "http://x")
    assert active == 10
    assert isinstance(active, int)  # contract types activeRequests as integer


@pytest.mark.anyio
async def test_scrape_active_requests_none_when_one_name_missing():
    # A half-parsed scrape is not a drain signal — both gauges or nothing.
    body = 'vllm:num_requests_running{model_name="m"} 8.0\n'
    active = await _get_app()._scrape_active_requests(_FakeClient(_FakeResp(200, body)), "http://x")
    assert active is None


@pytest.mark.anyio
async def test_scrape_active_requests_none_on_non_200():
    active = await _get_app()._scrape_active_requests(_FakeClient(_FakeResp(503, "")), "http://x")
    assert active is None


@pytest.mark.anyio
async def test_scrape_active_requests_none_when_unreachable():
    # Fail-open on scrape failure is the documented contract — None, not 0.
    active = await _get_app()._scrape_active_requests(
        _FakeClient(httpx.ConnectError("refused")), "http://x"
    )
    assert active is None


# --- app-level /sleep guard (through create_app, mirroring testing.py's seams) ----


class _FakeEngine:
    def __init__(self, args: object) -> None:
        del args
        self.base_url = "http://127.0.0.1:0"
        self.sleep_calls = 0

    def start(self) -> None: ...

    def is_alive(self) -> bool:
        return True

    async def poll_ready(self, client: object) -> bool:
        del client
        return True

    async def sleep(self, client: object, vllm_level: int) -> None:
        del client, vllm_level
        self.sleep_calls += 1

    async def wake(self, client: object) -> None:
        del client

    def stop(self, grace_seconds: float = 15.0) -> None:
        del grace_seconds


def _fake_memory_report(device_type: str = "CUDA") -> dict[str, object]:
    del device_type
    return {
        "devices": [
            {
                "deviceIndex": 0,
                "deviceType": "CUDA",
                "memoryUsedBytes": 2_000,
                "memoryTotalBytes": 10_000,
                "attribution": "device",
            }
        ]
    }


def _test_app(
    monkeypatch: pytest.MonkeyPatch,
    scrape_value: int | None,
    *,
    raise_server_exceptions: bool = True,
):
    pytest.importorskip("fastapi")
    from fastapi.testclient import TestClient

    app_module = _get_app()
    engine = _FakeEngine(None)
    monkeypatch.setattr(app_module, "VllmEngine", lambda args: engine)
    monkeypatch.setattr(app_module, "memory_report", _fake_memory_report)
    monkeypatch.setattr(
        app_module, "_scrape_active_requests", _scrape_returning(scrape_value)
    )
    app = app_module.create_app(parse_args(["--model", "/tmp/test-shim", "--port", "9101"]))
    return TestClient(app, raise_server_exceptions=raise_server_exceptions), engine


def _scrape_returning(value: int | None):
    async def _scrape(client: object, engine_base_url: str) -> int | None:
        del client, engine_base_url
        return value

    return _scrape


def test_sleep_guard_409_when_active_above_zero(monkeypatch: pytest.MonkeyPatch):
    client, engine = _test_app(monkeypatch, scrape_value=2)
    with client:
        resp = client.post("/sleep", json={"level": st.L1_HOST_RAM})
    assert resp.status_code == 409
    assert resp.json() == {"error": "Runner has active requests", "code": "NOT_READY"}
    assert engine.sleep_calls == 0


def test_sleep_proceeds_when_active_zero(monkeypatch: pytest.MonkeyPatch):
    client, engine = _test_app(monkeypatch, scrape_value=0)
    with client:
        resp = client.post("/sleep", json={"level": st.L1_HOST_RAM})
    assert resp.status_code == 200
    body = resp.json()
    assert body["state"] == st.SLEEPING
    assert body["deviceMemoryFreedBytes"] == 2_000
    assert engine.sleep_calls == 1


def test_sleep_proceeds_when_scrape_unknown(monkeypatch: pytest.MonkeyPatch):
    # Fail-open policy: a None (failed/unknown) scrape must not block the sleep.
    client, engine = _test_app(monkeypatch, scrape_value=None)
    with client:
        resp = client.post("/sleep", json={"level": st.L1_HOST_RAM})
    assert resp.status_code == 200
    assert engine.sleep_calls == 1


# --- engine control calls (#252): the real VllmEngine methods over a recording transport -----


async def _call_engine(
    engine: VllmEngine, name: str, *args: object, status: int = 200
) -> list[httpx.Request]:
    """Run one engine control call through ``httpx.MockTransport`` and return what it sent."""
    requests: list[httpx.Request] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(status)

    async with httpx.AsyncClient(transport=httpx.MockTransport(_handler)) as client:
        await getattr(engine, name)(client, *args)
    return requests


@pytest.mark.anyio
async def test_engine_sleep_posts_vllm_sleep_with_level_param():
    engine = VllmEngine(parse_args(["--model", "/tmp/test-shim", "--port", "9101"]))
    requests = await _call_engine(engine, "sleep", 1)  # 1 == vLLM's level for L1_HOST_RAM
    assert len(requests) == 1
    request = requests[0]
    assert (request.method, request.url.path) == ("POST", "/sleep")
    assert request.url.params["level"] == "1"
    assert request.url.port == 9102  # engine_port = --port + 1, loopback inside the SIF


@pytest.mark.anyio
async def test_engine_wake_posts_vllm_wake_up():
    engine = VllmEngine(parse_args(["--model", "/tmp/test-shim", "--port", "9101"]))
    requests = await _call_engine(engine, "wake")
    assert len(requests) == 1
    request = requests[0]
    assert (request.method, request.url.path) == ("POST", "/wake_up")
    assert not request.url.params


@pytest.mark.anyio
async def test_engine_sleep_raises_on_engine_error():
    # app.py maps httpx.HTTPError → 500 SLEEP_FAILED/WAKE_FAILED; raise_for_status is what
    # produces it, so a non-2xx must never look like a completed offload.
    engine = VllmEngine(parse_args(["--model", "/tmp/test-shim", "--port", "9101"]))
    with pytest.raises(httpx.HTTPStatusError):
        await _call_engine(engine, "sleep", 1, status=500)


# --- weights.py: pickle-format refusal (#336) ----------------------------------------------------


def test_refused_weight_files_lists_pickle_family(tmp_path):
    (tmp_path / "config.json").write_text("{}")
    (tmp_path / "pytorch_model.bin").write_bytes(b"pickle")
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "model.pt").write_bytes(b"torch")
    (tmp_path / "model.safetensors").write_bytes(b"tensors")
    (tmp_path / "model.bst").write_bytes(b"xgboost")
    (tmp_path / "pytorch_model.bin.index.json").write_text("{}")

    assert wp.refused_weight_files(str(tmp_path)) == ["pytorch_model.bin", "sub/model.pt"]


@pytest.mark.parametrize("name", ["m.pkl", "m.pickle", "m.joblib", "m.ckpt", "m.pth"])
def test_check_weights_refuses_sklearn_and_torch_archives(tmp_path, name):
    (tmp_path / name).write_bytes(b"pickle")

    with pytest.raises(wp.WeightsRefusedError) as excinfo:
        wp.check_weights(str(tmp_path), allow_unsafe=False)
    assert name in str(excinfo.value)
    assert "allowUnsafeWeights" in str(excinfo.value)
    assert "SARDEENZ_ALLOW_UNSAFE_WEIGHTS" in str(excinfo.value)


def test_check_weights_opt_in_allows_pickle(tmp_path):
    (tmp_path / "pytorch_model.bin").write_bytes(b"pickle")

    wp.check_weights(str(tmp_path), allow_unsafe=True)


def test_allow_unsafe_from_env_spellings():
    for value in ("1", "true", "TRUE"):
        assert wp.allow_unsafe_from_env({wp.ALLOW_UNSAFE_ENV: value}) is True
    for value in ("0", "yes", "on", ""):
        assert wp.allow_unsafe_from_env({wp.ALLOW_UNSAFE_ENV: value}) is False
    assert wp.allow_unsafe_from_env({}) is False


def test_check_weights_missing_directory_is_not_an_error(tmp_path):
    wp.check_weights(str(tmp_path / "does-not-exist"), allow_unsafe=False)


def test_app_lifespan_refuses_pickle_weights_before_engine_construction(
    monkeypatch: pytest.MonkeyPatch, tmp_path
):
    from fastapi.testclient import TestClient

    app_module = _get_app()
    pickle_dir = tmp_path / "pickle-model"
    pickle_dir.mkdir()
    (pickle_dir / "config.json").write_text("{}")
    (pickle_dir / "pytorch_model.bin").write_bytes(b"pickle")
    safe_dir = tmp_path / "safe-model"
    safe_dir.mkdir()
    (safe_dir / "config.json").write_text("{}")
    (safe_dir / "model.safetensors").write_bytes(b"not-really-weights")
    monkeypatch.delenv(wp.ALLOW_UNSAFE_ENV, raising=False)
    constructed: list[object] = []

    def _fake_engine(args: object) -> _FakeEngine:
        constructed.append(args)
        return _FakeEngine(args)

    monkeypatch.setattr(app_module, "VllmEngine", _fake_engine)
    refused_app = app_module.create_app(parse_args(["--model", str(pickle_dir), "--port", "9101"]))

    with pytest.raises(wp.WeightsRefusedError):
        with TestClient(refused_app):
            pass

    assert constructed == []
    # Positive control on the same seam: allowed weights do reach the engine factory, so the
    # empty list above proves the refusal fired rather than the monkeypatch being shadowed.
    allowed_app = app_module.create_app(parse_args(["--model", str(safe_dir), "--port", "9101"]))
    with TestClient(allowed_app):
        pass
    assert len(constructed) == 1


# ---------------------------------------------------------------------------
# x-request-id correlation (#342)
# ---------------------------------------------------------------------------


def test_request_id_is_echoed_and_logged(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture):
    client, _engine = _test_app(monkeypatch, scrape_value=0)
    caplog.set_level(logging.INFO)
    with client:
        resp = client.post("/wake", headers={"x-request-id": "m23-342-check"})

    assert resp.headers["x-request-id"] == "m23-342-check"
    assert any("request_id=m23-342-check" in record.getMessage() for record in caplog.records)


def test_invalid_request_id_is_replaced(monkeypatch: pytest.MonkeyPatch):
    client, _engine = _test_app(monkeypatch, scrape_value=0)
    with client:
        resp = client.post("/wake", headers={"x-request-id": "a" * 129})

    echoed = resp.headers["x-request-id"]
    assert echoed != "a" * 129
    assert len(echoed) <= 128
    assert echoed.isascii()


def test_uncorrelated_request_gets_an_id_but_logs_nothing(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
):
    client, _engine = _test_app(monkeypatch, scrape_value=0)
    caplog.set_level(logging.INFO)
    with client:
        resp = client.get("/health")

    assert resp.headers["x-request-id"]
    assert not any("request_id=" in record.getMessage() for record in caplog.records)


def test_unhandled_exception_500_carries_request_id(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
):
    def _boom() -> None:
        raise RuntimeError("boom")

    client, _engine = _test_app(monkeypatch, scrape_value=0, raise_server_exceptions=False)
    client.app.get("/_test/unhandled")(_boom)  # late registration is served (stack builds lazily)
    caplog.set_level(logging.INFO)
    with client:
        resp = client.get("/_test/unhandled", headers={"x-request-id": "m25-388-check"})
        assert resp.status_code == 500
        assert resp.headers["x-request-id"] == "m25-388-check"
        assert resp.headers["content-type"].startswith("application/json")
        assert resp.json() == {"error": "Internal Server Error", "code": "INTERNAL_ERROR"}
        assert "boom" not in resp.text

        records = [
            record
            for record in caplog.records
            if record.name == "sardeenz_vllm_runner"
            and "request_id=m25-388-check" in record.getMessage()
        ]
        assert len(records) == 1
        assert records[0].levelname == "ERROR"
        assert records[0].exc_info is not None

        # The ERROR line is not gated on an inbound header: no id in, generated id out + logged.
        caplog.clear()
        resp = client.get("/_test/unhandled")
        generated = resp.headers["x-request-id"]
        assert generated and generated != "m25-388-check"
        assert resp.status_code == 500
        assert resp.json() == {"error": "Internal Server Error", "code": "INTERNAL_ERROR"}

        records = [
            record
            for record in caplog.records
            if record.name == "sardeenz_vllm_runner"
            and "request_id=" in record.getMessage()
        ]
        assert len(records) == 1
        assert f"request_id={generated}" in records[0].getMessage()
        assert records[0].exc_info is not None


def test_client_disconnect_is_not_a_logged_500(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
):
    from starlette.requests import ClientDisconnect  # after _test_app's importorskip("fastapi")

    def _abort() -> None:
        raise ClientDisconnect()

    client, _engine = _test_app(monkeypatch, scrape_value=0, raise_server_exceptions=False)
    client.app.get("/_test/disconnect")(_abort)
    caplog.set_level(logging.INFO)
    with client:
        resp = client.get("/_test/disconnect", headers={"x-request-id": "m25-388-disconnect"})

    # Re-raised, so the 500 is built outside the middleware: no header, no shim record.
    assert resp.status_code == 500
    assert "x-request-id" not in resp.headers
    assert not any(
        record.name == "sardeenz_vllm_runner" and "request_id=" in record.getMessage()
        for record in caplog.records
    )
