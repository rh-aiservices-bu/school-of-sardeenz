"""Read this runner's kvcached elastic KV-cache pool stats from shared memory.

kvcached publishes each pool's state to a 24-byte POSIX shared-memory file in
``/dev/shm`` — ``[total_size, used_size, prealloc_size]`` as little-endian int64
(same struct ``kvtop`` displays, same file the C++ ``PageAllocator`` writes).
``total_size`` is the pool's **limit**: the virtual capacity the engine reserved
at startup (device total x ``--gpu-memory-utilization``, minus this engine's own
weights and activation peak — it is not net of co-tenants and can exceed what the
device can back). kvcached resizes the pool when the field is rewritten
(``kvctl limit``). ``used_size``/``prealloc_size`` are the physical bytes pinned
by in-use vs preallocated (reserved) pages. ``free`` is derived:
``max(0, total - used - prealloc)`` — limit not yet backed by memory.

**One segment per runner.** A segment belongs to one engine instance: every
instance rewrites ``total_size`` at start (zeroing the usage fields), overwrites
``used_size``/``prealloc_size`` with its own counters, polls ``total_size`` as its
own resize target, and unlinks the file when it exits. Two runners on one name
therefore clobber each other's figures and resize each other's pools; upstream
requires distinct names for distinct instances. Elastic sharing does not need a
common segment — each allocator checks the device's free physical memory
(``cudaMemGetInfo``) before mapping a page.

The launcher pins ``KVCACHED_IPC_NAME`` to ``kvcached_vllm_GPU<indices>_p<port>``
(see ``build_kvcached_ipc_name``); the management port is unique among a worker's
live runners. This module then reports only the segments this runner owns: that
name, plus the ``_g<id>`` twins kvcached creates for extra pools in the same
engine. The worker sums the per-runner blocks per device.

Read-only, fail-soft like the torch path in ``memory.py``: no owned segment, a
read error, or an unreadable struct means "no pool stats" (empty mapping) — never
an exception, and absence is never reported as zero.
"""

from __future__ import annotations

import fcntl
import os
import re
import struct
from typing import Any

#: Default location of kvcached's shared-memory segments. Overridable in tests
#: (monkeypatch); kvcached itself hardcodes /dev/shm.
SHM_DIR: str = "/dev/shm"

_MEM_INFO_STRUCT_SIZE = struct.calcsize("<qqq")  # 3 x int64 = 24 bytes

# kvcached keeps at most this many characters of an explicit segment name.
_MAX_IPC_NAME_LENGTH = 64

# Suffix kvcached appends for the second and later pools of one engine process.
_GROUP_SUFFIX_RE = re.compile(r"_g\d+")

# The segment name this runner's engine was launched with (set by the launcher
# through set_runner_ipc_name). None until the engine is started: no pool stats.
_runner_ipc_name: str | None = None


def build_kvcached_ipc_name(device_indices: list[int], port: int) -> str:
    """Segment name for one runner's pool(s): its GPUs plus its management port.

    The GPU tokens keep the name readable in ``kvtop``; the port makes it unique
    per runner, which kvcached requires of distinct engine instances.
    """
    gpus = "_GPU".join(str(i) for i in sorted(set(device_indices)))
    name = f"kvcached_vllm_GPU{gpus}_p{port}"
    # kvcached truncates names to 64 characters, which would cut the port off a
    # very wide tensor-parallel name; the port alone is what must survive.
    return name if len(name) <= _MAX_IPC_NAME_LENGTH else f"kvcached_vllm_p{port}"


def kvcached_ipc_name_for_env(raw_indices: str | None, port: int) -> str | None:
    """Segment name derived from SARDEENZ_DEVICE_INDICES, or None if unset/invalid."""
    if not raw_indices or not raw_indices.strip():
        return None
    try:
        indices = [int(part) for part in raw_indices.split(",") if part.strip()]
    except ValueError:
        return None
    if not indices:
        return None
    return build_kvcached_ipc_name(indices, port)


def set_runner_ipc_name(name: str | None) -> None:
    """Record the segment name this runner's engine uses (None: no kvcached pool)."""
    global _runner_ipc_name
    _runner_ipc_name = name or None


def runner_ipc_name() -> str | None:
    return _runner_ipc_name


def _owned_segment_names() -> list[str]:
    """Names in SHM_DIR that belong to this runner: its name and the ``_g<id>`` twins."""
    base = _runner_ipc_name
    if not base:
        return []
    try:
        names = os.listdir(SHM_DIR)
    except OSError:
        return []
    return sorted(
        name
        for name in names
        if name == base
        or (name.startswith(base) and _GROUP_SUFFIX_RE.fullmatch(name[len(base) :]))
    )


def _read_segment(path: str) -> tuple[int, int, int] | None:
    """Read one segment under a shared lock; None if missing/unreadable/zero-total."""
    try:
        with open(path, "r+b") as f:
            fcntl.flock(f, fcntl.LOCK_SH)
            try:
                if f.seek(0, os.SEEK_END) != _MEM_INFO_STRUCT_SIZE:
                    return None
                f.seek(0)
                total, used, prealloc = struct.unpack("<qqq", f.read(_MEM_INFO_STRUCT_SIZE))
            finally:
                fcntl.flock(f, fcntl.LOCK_UN)
    except (FileNotFoundError, PermissionError, OSError, struct.error):
        return None
    if total <= 0:
        return None
    return (total, used, prealloc)


def _pool_stats(total: int, used: int, prealloc: int) -> dict[str, Any]:
    return {
        "totalBytes": int(total),
        "usedBytes": max(0, int(used)),
        "preallocBytes": max(0, int(prealloc)),
        "freeBytes": max(0, int(total) - max(0, int(used)) - max(0, int(prealloc))),
        # This runner's own pool(s) only: safe to sum across co-located runners.
        "scope": "runner",
    }


def read_kvcached_pools(device_indices: list[int]) -> dict[int, dict[str, Any]]:
    """Per-device stats of the kvcached pool(s) this runner owns.

    Returns ``{deviceIndex: kvCache block}`` (block shape: engine-runner contract
    ``KVCachePoolStats``, ``scope: "runner"``). Empty mapping when the runner has
    no readable segment — the caller then omits the ``kvCache`` field.
    """
    if not device_indices:
        return {}
    stats = [
        info
        for name in _owned_segment_names()
        if (info := _read_segment(os.path.join(SHM_DIR, name))) is not None
    ]
    if not stats:
        return {}
    # Several pools in one engine (hybrid attention groups) sum. A tensor-parallel
    # engine's ranks all write the same file and each rank's PageAllocator tracks
    # its own device's pages, so the values are per-rank — i.e. the pool size on
    # each device. No split.
    block = _pool_stats(*(sum(part) for part in zip(*stats)))
    return {device_index: dict(block) for device_index in sorted(set(device_indices))}


def remove_runner_segments() -> None:
    """Unlink this runner's segments once its engine is gone (best effort).

    kvcached removes its segment on a clean exit; an engine that had to be killed
    leaves the file behind, where it would otherwise accumulate in /dev/shm.
    Call only after the engine process tree has exited.
    """
    for name in _owned_segment_names():
        try:
            os.unlink(os.path.join(SHM_DIR, name))
        except OSError:
            pass
