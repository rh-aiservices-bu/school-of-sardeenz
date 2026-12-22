# ADR-047: Every Runner Owns Its kvcached Pool; the Worker Reports the Device's Pools in Physical Memory

## Status

Accepted (2026-12-14), implemented by
[#442](https://github.com/rh-aiservices-bu/school-of-sardeenz/pull/442) (`a9d1924`), with the
runner images pinning kvcached `92c512d` on all three vLLM versions. Applies the physical-usage
clamp that [ADR-029](adr-029-colocation-hold-and-pressure-stop.md) Decision 3 pre-authorised, and
removes the gap [ADR-045](adr-045-pressure-driven-automatic-moves.md) recorded as "the pool total
is virtual and not net of weights". Verified against kvcached `92c512d` by reading its source
(the control segment keeps the 24-byte payload and appends a `KVCOFD01` protocol trailer); **not
yet verified on a GPU**: the runner SIFs must be republished and the co-tenancy gate (spike Gate
9d) re-run.

## Context

Sardeenz pinned `KVCACHED_IPC_NAME` to one name per GPU (`kvcached_vllm_GPU0`), on the assumption
that co-located runners must share a segment for kvcached's elastic sharing to work. kvcached does
not work that way. Its 24-byte segment (`total_size`, `used_size`, `prealloc_size`) is the control
block of **one engine instance**:

- at start, the instance writes its own limit to `total_size` and zeroes the two usage fields;
- on every page map or unmap it overwrites `used_size`/`prealloc_size` with its own counters;
- a watcher thread polls `total_size` every 100 ms and resizes the instance's pool to it — this
  is how `kvctl limit` works;
- on exit the instance unlinks the file.

Elastic sharing comes from somewhere else: before mapping a page, each allocator asks the driver
for the device's free memory (`cudaMemGetInfo`) and keeps `(1 − KVCACHED_GPU_UTILIZATION)` of the
device total in reserve (5% by default). When no page can be backed, the allocation is refused
and the engine waits or preempts; it is not a CUDA out-of-memory error. Upstream states the rule
directly: distinct instances need distinct IPC names.

With one name per GPU, two co-located runners therefore:

- reported whichever runner wrote last — the dashboard's "KVCache used" was one runner's figure,
  not the device's;
- resized each other: the second runner's startup limit became the first runner's resize target;
- lost the segment when either stopped, after which the worker reported no pool at all (a
  recreated file has `total_size` 0, which reads as "no pool");
- would have shared one tensor-parallel socket directory, which kvcached also derives from the
  name.

Separately, `total_size` is a limit, not memory. vLLM under kvcached sizes it as device total ×
`--gpu-memory-utilization`, less the engine's own weights and activation peak — it ignores
co-tenants. On a 15 GiB T4 with two 1B models each pool advertises about 10.6 GiB while 5.5 GiB
is free. The worker relayed that figure as the device's pool total, and three consumers treated it
as capacity: the dashboard bar, the co-location headroom (`cap% × totalBytes`), and the two pool
ratios (`usedBytes / totalBytes`), which could not reach their thresholds before the device was
full.

## Decision

1. **One segment per runner.** The vLLM shim names its segment
   `kvcached_vllm_GPU<indices>_p<management port>`; the port is unique among a worker's live
   runners. An operator-set `KVCACHED_IPC_NAME` still wins. The shim removes its own segments once
   its engine has exited, because a killed engine cannot.
2. **A runner reports only its own pool.** `KVCachePoolStats` in the engine-runner contract gains
   an optional `scope: runner`; the block is the runner's limit and counters, safe to sum. The
   block is tagged only when the shim derived the segment name: an operator-pinned
   `KVCACHED_IPC_NAME` may be shared by co-located runners, so its block stays unscoped and the
   worker counts it once. The `KVCOFD01` control-segment trailer kvcached writes keeps the same
   24-byte payload; the shim reads both the 24-byte and the 32-byte forms.
3. **The worker sums per device.** `usedBytes` and `preallocBytes` are physical pages and add up
   exactly. Blocks without a scope come from runner images that predate this ADR, or from a runner
   whose `KVCACHED_IPC_NAME` an operator pinned; in both cases every runner on a device describes
   the same segment and it is counted once, not summed.
4. **The worker bounds the sum by the device's memory.** In the report it publishes,
   `freeBytes = min(Σ remaining limits, device free − 5% of device total)` and
   `totalBytes = usedBytes + preallocBytes + freeBytes`. The device figures are the ones in the
   same report (NVML, or the ledger where NVML is absent). The four fields and their partition
   invariant are unchanged in the worker-agent and control-plane contracts; their meaning is now
   physical memory throughout.
5. **Consumers keep their formulas.** They were written against a capacity figure and now receive
   one:
   - the pool-pressure stop and the rebalancer's `kv-pool` signal read a ratio that reaches 100%
     exactly when kvcached can map no further page;
   - the co-location headroom stays
     `min(min(freeBytes + preallocBytes, totalBytes), cap% × totalBytes)` on top of measured
     availability, so the policy overcommit is at most `cap%` of what the pools can reach, instead
     of `cap%` of a figure larger than the device;
   - the dashboard shows used, preallocated and room to grow, and re-applies the device bound
     itself so a worker that predates this ADR cannot display more room than the GPU has free.

## Consequences

- **Behaviour change for two opt-in features.** With `SARDEENZ_POOL_PRESSURE_ENABLED=true` or a
  rebalance mode other than `off`, the pool ratio now rises as the device fills, whatever fills it.
  A device whose free memory falls inside kvcached's reserve reports a full pool even with little
  KV in use, and can trigger a wave or an episode it never could before. That is the condition the
  signals exist for, but thresholds tuned against the old figure should be reviewed. Both
  features default to off. The `SardeenzControlPlanePoolPressure` alert follows the same ratio.
- **The headroom is smaller, and still an overcommit.** With the default cap of 50, a co-located
  deploy can be admitted for up to half the reachable pool beyond measured availability (about
  2.9 GiB on the T4 example, down from 5.3 GiB). `freeBytes` is device free memory that
  `availableBytes` already counts; the cap is what bounds the overlap. `0` remains plain byte-fit.
  What changes the risk more is the failure mode: kvcached refuses the allocation at the wall, so
  an overcommitted device queues or preempts requests instead of losing an engine.
- **The saturation evidence is still owed.** Gate 9b's stress run (drive KV to the wall while
  sampling NVML) has not been run; this ADR rests on source reading for the allocator behaviour.
- **Rolling upgrades are safe in both orders.** A new worker with old runner images counts their
  shared segment once, as before. An old worker with new runner images relays the first runner's
  own pool: one runner's figures, virtual total — no worse than what it showed already.
- **Runner images must be republished** for the per-runner segment to take effect; the worker
  and dashboard changes alone only correct the capacity figure.
- **A mixed rollout leaves legacy segments behind.** Old runner images share one per-GPU
  segment; a killed one leaves `kvcached_vllm_GPU<n>` in `/dev/shm`, which the new runners do not
  own and do not remove. `/dev/shm` is pod-local, so restarting the worker pod clears them;
  otherwise remove the files only after confirming no runner uses them.
- **`kvctl` can address one model.** Each runner's limit is now a separate segment, so
  `kvctl limit kvcached_vllm_GPU0_p<port> <size>` caps one model's KV cache at runtime without
  touching its co-tenants. Nothing in Sardeenz writes limits yet.

## Non-goals

- Changing the headroom formula or its default cap.
- Setting `KVCACHED_GPU_UTILIZATION`; the worker's 5% reserve mirrors kvcached's default and must
  change with it if that variable is ever set for runners.
- Bounding a model's KV demand (`--max-model-len`, `--max-num-seqs`), which stays a per-model
  deployment choice.
