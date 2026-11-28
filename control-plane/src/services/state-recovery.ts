import {
  ClusterEventType,
  ModelLifecycleState,
  RunnerProcessState,
  WorkerStatus,
} from '@sardeenz/types';
import type { ControlPlaneComponents, Protocol } from '@sardeenz/types';

import type { RunnerClient } from '../clients/runner.js';
import type { RunnerSummary, WorkerClient } from '../clients/worker.js';
import { recoveryStalled, recoveryVerdictsTotal } from '../health/metrics.js';
import type { ClusterEventSink } from './cluster-events.js';
import type { InstanceRecord, InstanceRepository } from './instance-repository.js';
import type { ModelRecord, ModelRepository } from './model-repository.js';
import type { InstanceState, ModelLifecycleService } from './model-lifecycle.js';
import type { MemoryBudgetService } from './memory-budget.js';
import type { ReconciliationLogger } from './reconciliation.js';
import type { RoutingMapService, RunnerEndpoint } from './routing-map.js';
import { refreshModelRoutingState } from './sleep-wake.js';
import type { WorkerPoolService } from './worker-pool.js';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

/** One probed worker in the tick's snapshot. */
export interface RecoveryWorkerSnapshot {
  reachable: boolean;
  /** `null` when the worker could not answer: inconclusive, never evidence (#286 rule). */
  runners: RunnerSummary[] | null;
}

/** The tick's single enumeration of what each reachable worker hosts, keyed by workerId. */
export type RecoverySnapshot = Map<string, RecoveryWorkerSnapshot>;

/**
 * How one ledger row was classified this tick. Only `adopt_*` writes a Redis record; only
 * `runner_absent` leaves the row for the evidence-based prune in the same tick.
 */
export type RecoveryVerdict =
  | 'adopt_ready'
  | 'adopt_sleeping'
  | 'runner_absent'
  | 'worker_unreachable'
  | 'ambiguous'
  | 'deferred_catalog';

/** Verdicts that keep the row and therefore count toward a stall episode. */
const STALLING_VERDICTS: ReadonlySet<RecoveryVerdict> = new Set<RecoveryVerdict>([
  'worker_unreachable',
  'ambiguous',
  'deferred_catalog',
]);

/**
 * Per-tick adoption budget, the same bounding idea as `UNCLAIMED_REAP_MAX_PER_CYCLE`: each
 * adoption is a Redis write plus a runner probe, so a worker advertising thousands of registry
 * entries after a flush must not turn one leader tick into an unbounded loop. Rows past the
 * budget carry no verdict this tick and are re-derived next tick — never dropped.
 */
const RECOVERY_MAX_ADOPTS_PER_TICK = 50;

export interface StateRecoveryDeps {
  instanceRepository: InstanceRepository;
  /** The model row supplies the protocol source (`runnerType`) and the placement hold. */
  modelRepository: ModelRepository;
  lifecycle: ModelLifecycleService;
  workerPool: WorkerPoolService;
  routingMap: RoutingMapService;
  memoryBudget: MemoryBudgetService;
  /** Strict: null when the catalog cannot resolve the runnerType (⇒ defer, never `openai`). */
  resolveProtocol(runnerType: string): Promise<Protocol | null>;
  createWorkerClient(baseUrl: string): WorkerClient;
  createRunnerClient(host: string, port: number): RunnerClient;
  /** `{prefix}:cluster-events` publisher — `publish()` never throws (audit-only path). */
  events: ClusterEventSink;
  logger: ReconciliationLogger;
  /** Consecutive stalling ticks before a row is reported stalled (config.ts env knob). */
  stalledAfterTicks: number;
}

/** A row ready to be re-adopted: everything the record and its hold need, resolved once. */
interface Adoption {
  verdict: 'adopt_ready' | 'adopt_sleeping';
  summary: RunnerSummary;
  model: ModelRecord;
  protocol: Protocol;
  /** Per-device placement hold: requiredMemory / tensorParallel (validated > 0 in evaluate). */
  holdBytes: number;
  /** Narrowed from the row: `evaluate` only reaches an adoption through a reachable worker. */
  workerId: string;
  /** Runner endpoint fields, narrowed from the contract's READY-only optionals. */
  host: string;
  port: number;
  enginePort: number;
}

type Evaluation = Adoption | { verdict: Exclude<RecoveryVerdict, Adoption['verdict']> };

/**
 * State recovery after a Redis loss (#241, milestone M23 decision D1).
 *
 * All runtime state normally lives in Redis while Postgres holds the models + instances ledger.
 * A flush (or a restart without persistence) empties Redis — instance records, worker heartbeats,
 * routing entries — while the runner processes keep holding VRAM. This service re-derives runtime
 * state from the durable ledger on every leader tick, and the rest of the tick consumes its
 * snapshot as the single piece of evidence it may act on:
 *
 * - a row whose worker answers `GET /runners` with this instance READY is re-adopted: a whole
 *   record through the `SET NX` primitive (the CAS map has no `PENDING → ACTIVE/SLEEPING` edge),
 *   plus its memory holds and — for an awake runner — its routing endpoint. Protocol comes from
 *   `models.runner_type` through a strict catalog lookup; an unresolvable catalog defers the model
 *   rather than guessing a protocol family.
 * - a row whose worker is unreachable, whose registry lists the instance as anything but READY, or
 *   whose model cannot be resolved is inconclusive: the row is kept, counted, and re-evaluated
 *   next tick. Inconclusive is never evidence (the #286 rule).
 * - a row whose worker is reachable and whose registry does not list the instance is absent — the
 *   one shape the instance-table step may prune on.
 *
 * Nothing here is destructive: a second flush mid-recovery re-derives the same verdicts, and a
 * control-plane restart only resets the stall counters (the conservative direction — it can delay
 * the stall alert, never skip it). Rows for a worker that never returns are kept indefinitely and
 * reported as stalled; the operator remedy is retiring the model through the existing
 * leader-gated delete API (#250 documents it).
 */
export class StateRecoveryService {
  /** instanceId → consecutive ticks the row could not be adopted. */
  private readonly stalledTicks = new Map<string, number>();
  /** instanceIds already reported stalled in the current episode (one event per episode). */
  private readonly stalledReported = new Set<string>();

  constructor(private readonly deps: StateRecoveryDeps) {}

  /**
   * Probe every worker in the ledger's `worker_id`s ∪ the worker pool, classify the rows Redis no
   * longer holds a record for, and return the snapshot the rest of the tick reads.
   */
  async run(): Promise<RecoverySnapshot> {
    const [rows, records] = await Promise.all([
      this.deps.instanceRepository.findAll(),
      // Non-strict: a partial Redis read must not turn rows into prune candidates. The prune step
      // re-reads the record set itself; the recovery probes candidates against the evidence above.
      this.deps.lifecycle.getAllInstances(),
    ]);

    const snapshot = await this.probeWorkers(rows);
    const recordIds = new Set(records.map((instance) => instance.instanceId));
    const candidates = rows.filter((row) => !recordIds.has(row.instanceId));

    const affected = new Set<string>();
    const stalledThisTick = new Set<string>();
    // Rows this tick left without a verdict (adoption budget exhausted). An unclassified row must
    // neither increment nor reset its stall episode: clearing it here would drop a still-stalled
    // row's counter and its `stalledReported` entry, so the gauge would fall to 0 and a second
    // `RECOVERY_STALLED` would fire for the same never-recovered instance.
    const unclassified = new Set<string>();
    const stalledEvents: ClusterEvent[] = [];
    const learnedModels = new Map<string, ModelRecord | null>();
    const deferredModels = new Set<string>();
    let adoptions = 0;

    for (const row of candidates) {
      // Budget exhausted: the remaining rows stay unclassified this tick (no verdict, no stall
      // increment, no episode clear) and are re-derived next tick.
      if (adoptions >= RECOVERY_MAX_ADOPTS_PER_TICK) {
        unclassified.add(row.instanceId);
        continue;
      }

      const evaluation = await this.evaluate(row, snapshot, learnedModels, deferredModels);
      recoveryVerdictsTotal.inc({ verdict: evaluation.verdict });

      if (evaluation.verdict === 'adopt_ready' || evaluation.verdict === 'adopt_sleeping') {
        await this.adopt(row, evaluation, affected);
        adoptions += 1;
        this.clearStall(row.instanceId);
        continue;
      }

      if (!STALLING_VERDICTS.has(evaluation.verdict)) {
        // runner_absent: the row is pruned on this same snapshot, so no episode to track.
        this.clearStall(row.instanceId);
        continue;
      }

      stalledThisTick.add(row.instanceId);
      const event = this.noteStall(row);
      if (event) stalledEvents.push(event);
    }

    // Rows that healed (a record exists again) or were pruned end their episode silently; rows the
    // budget left unclassified keep theirs untouched.
    for (const instanceId of [...this.stalledTicks.keys()]) {
      if (unclassified.has(instanceId)) continue;
      if (!stalledThisTick.has(instanceId)) this.clearStall(instanceId);
    }

    // Model-level routing state is derived through the service, never written directly (#331/D9).
    for (const modelName of affected) {
      await refreshModelRoutingState(
        this.deps.lifecycle,
        this.deps.routingMap,
        modelName,
        this.deps.logger,
      );
    }

    // Audit-only: `publish()` never throws (ClusterEventPublisher swallows and logs), so the tick
    // must not depend on it.
    for (const event of stalledEvents) void this.deps.events.publish(event);
    recoveryStalled.set(this.stalledReported.size > 0 ? 1 : 0);

    return snapshot;
  }

  /**
   * One `GET /runners` per worker that is both in the worker set (ledger ∪ pool) and currently in
   * the pool with a non-OFFLINE status. Workers that are not in the pool (the flush tick) get no
   * entry: their rows cannot be probed, which is itself the `worker_unreachable` outcome.
   */
  private async probeWorkers(rows: readonly InstanceRecord[]): Promise<RecoverySnapshot> {
    const snapshot: RecoverySnapshot = new Map();
    const workerIds = new Set<string>();
    for (const row of rows) {
      if (row.workerId !== null) workerIds.add(row.workerId);
    }
    for (const worker of this.deps.workerPool.getAllWorkers()) workerIds.add(worker.workerId);

    for (const workerId of workerIds) {
      const worker = this.deps.workerPool.getWorker(workerId);
      if (!worker || worker.status === WorkerStatus.OFFLINE) continue;
      try {
        snapshot.set(workerId, {
          reachable: true,
          runners: await this.deps.createWorkerClient(worker.managementUrl).listRunners(),
        });
      } catch (err) {
        snapshot.set(workerId, { reachable: false, runners: null });
        this.deps.logger.warn(
          { workerId, err: err instanceof Error ? err.message : String(err) },
          'Worker probe failed — its instance rows stay unadoptable this tick (inconclusive)',
        );
      }
    }
    return snapshot;
  }

  /** Classify one ledger row against this tick's snapshot. Writes no state. */
  private async evaluate(
    row: InstanceRecord,
    snapshot: RecoverySnapshot,
    learnedModels: Map<string, ModelRecord | null>,
    deferredModels: Set<string>,
  ): Promise<Evaluation> {
    const workerId = row.workerId;
    const evidence = workerId === null ? undefined : snapshot.get(workerId);

    if (workerId === null || !evidence || !evidence.reachable || evidence.runners === null) {
      this.deps.logger.warn(
        {
          instanceId: row.instanceId,
          modelName: row.modelName,
          workerId,
          reason: 'worker-unreachable',
        },
        'Instance row is unadoptable: its worker is unknown or unreachable — keeping the row',
      );
      return { verdict: 'worker_unreachable' };
    }

    if (!learnedModels.has(row.modelName)) {
      learnedModels.set(row.modelName, await this.deps.modelRepository.findByName(row.modelName));
    }
    const model = learnedModels.get(row.modelName) ?? null;
    if (
      row.deviceIndices === null ||
      !model ||
      model.requiredMemory === null ||
      model.requiredMemory <= 0 ||
      model.tensorParallel < 1
    ) {
      // No safe adoption shape: never fabricate a record (#288 precedent). These states cannot
      // exist for a deployed model (deploy refuses a null requiredMemory; tensorParallel defaults
      // to 1), so this is a safety branch, not a designed state.
      this.deps.logger.warn(
        { instanceId: row.instanceId, modelName: row.modelName, workerId, reason: 'ambiguous' },
        'Instance row is unadoptable: placement or model configuration is incomplete — keeping the row',
      );
      return { verdict: 'ambiguous' };
    }

    const summary = evidence.runners.find((runner) => runner.instanceId === row.instanceId);
    if (!summary) return { verdict: 'runner_absent' };

    if (
      summary.state !== RunnerProcessState.READY ||
      typeof summary.host !== 'string' ||
      typeof summary.port !== 'number' ||
      typeof summary.enginePort !== 'number'
    ) {
      this.deps.logger.warn(
        {
          instanceId: row.instanceId,
          modelName: row.modelName,
          workerId,
          state: summary.state,
          reason: 'ambiguous',
        },
        'Instance row is unadoptable: its runner is not READY with a complete endpoint — keeping the row',
      );
      return { verdict: 'ambiguous' };
    }

    const protocol = await this.deps.resolveProtocol(model.runnerType);
    if (protocol === null) {
      if (!deferredModels.has(row.modelName)) {
        deferredModels.add(row.modelName);
        this.deps.logger.warn(
          { modelName: row.modelName, runnerType: model.runnerType },
          'Deferring state recovery: the runner catalog cannot resolve this model’s protocol family',
        );
      }
      return { verdict: 'deferred_catalog' };
    }

    try {
      const sleepStatus = await this.deps
        .createRunnerClient(summary.host, summary.port)
        .getSleepStatus();
      // `getSleepStatus` blind-casts the 200 body, so a shape-violating answer must be treated as
      // inconclusive, never evidence — the same rule the worker's `GET /runners` answer gets. An
      // unknown sleep state must not put a possibly-sleeping runner into the routing map.
      const isSleeping: unknown = sleepStatus?.isSleeping;
      if (typeof isSleeping !== 'boolean') {
        this.deps.logger.warn(
          {
            instanceId: row.instanceId,
            modelName: row.modelName,
            host: summary.host,
            port: summary.port,
            reason: 'ambiguous',
          },
          'Instance row is unadoptable: the runner sleep-status answer is malformed — keeping the row',
        );
        return { verdict: 'ambiguous' };
      }
      return {
        verdict: isSleeping ? 'adopt_sleeping' : 'adopt_ready',
        summary,
        model,
        protocol,
        holdBytes: model.requiredMemory / model.tensorParallel,
        host: summary.host,
        port: summary.port,
        enginePort: summary.enginePort,
        workerId,
      };
    } catch (err) {
      this.deps.logger.warn(
        {
          instanceId: row.instanceId,
          modelName: row.modelName,
          host: summary.host,
          port: summary.port,
          err: err instanceof Error ? err.message : String(err),
          reason: 'ambiguous',
        },
        'Instance row is unadoptable: the runner sleep-status probe failed — keeping the row',
      );
      return { verdict: 'ambiguous' };
    }
  }

  /**
   * Write the recovered record, then its memory holds and (for an awake runner) its routing
   * endpoint. Always consumes one unit of the adoption budget.
   */
  private async adopt(
    row: InstanceRecord,
    adoption: Adoption,
    affected: Set<string>,
  ): Promise<void> {
    const { summary, model, protocol, workerId } = adoption;

    const state: InstanceState = {
      instanceId: row.instanceId,
      modelName: row.modelName,
      state:
        adoption.verdict === 'adopt_ready'
          ? ModelLifecycleState.ACTIVE
          : ModelLifecycleState.SLEEPING,
      protocol,
      workerId,
      runnerId: summary.runnerId,
      runnerHost: adoption.host,
      runnerPort: adoption.port,
      runnerEnginePort: adoption.enginePort,
      deviceIndices: row.deviceIndices,
      // Unknown is not zero: readers recompute the last-inference time they need.
      lastInferenceAt: null,
      stateChangedAt: new Date().toISOString(),
      errorMessage: null,
    };

    const written = await this.deps.lifecycle.rehydrateInstance(state);
    if (!written) {
      // A record appeared concurrently (another leader tick, a route): the existing record wins,
      // so no routing or budget work happens here. The outcome is the same — the instance is
      // present — hence the verdict is counted either way.
      this.deps.logger.info(
        { instanceId: row.instanceId, modelName: row.modelName },
        'Recovered record already present — existing record wins',
      );
      return;
    }

    // Placement input only, never a user-facing reservation: the same hold arithmetic the deploy
    // path reserves (routes/models.ts). A sleeping runner keeps its hold — it still owns VRAM.
    for (const deviceIndex of row.deviceIndices ?? []) {
      this.deps.memoryBudget.reserveCapacity(
        workerId,
        deviceIndex,
        row.instanceId,
        adoption.holdBytes,
        { coLocated: model.allowCoLocation === true },
      );
    }

    if (adoption.verdict === 'adopt_ready') {
      const endpoint: RunnerEndpoint = {
        host: adoption.host,
        // The engine port is where inference is served and what the proxy targets (deploy path);
        // a sleeping runner deliberately gets no endpoint — it must not receive traffic.
        port: adoption.enginePort,
        weight: 1,
        healthy: true,
        runnerId: summary.runnerId,
      };
      await this.deps.routingMap.addEndpoint(row.modelName, endpoint, protocol);
    }

    affected.add(row.modelName);
    this.deps.logger.info(
      { instanceId: row.instanceId, modelName: row.modelName, workerId, state: state.state },
      'Re-adopted instance from the durable ledger after Redis loss',
    );
  }

  /**
   * Count one stalling tick for the row and, on the tick the threshold is crossed, return the
   * single `RECOVERY_STALLED` event for this instance's episode (null otherwise).
   */
  private noteStall(row: InstanceRecord): ClusterEvent | null {
    const stalledTicks = (this.stalledTicks.get(row.instanceId) ?? 0) + 1;
    this.stalledTicks.set(row.instanceId, stalledTicks);
    if (stalledTicks < this.deps.stalledAfterTicks || this.stalledReported.has(row.instanceId)) {
      return null;
    }
    this.stalledReported.add(row.instanceId);
    return {
      type: ClusterEventType.RECOVERY_STALLED,
      modelName: row.modelName,
      ...(row.workerId === null ? {} : { workerId: row.workerId }),
      timestamp: new Date().toISOString(),
      message:
        'Instance row stalled in state recovery: its worker has not returned. Retire the model ' +
        'through the leader-gated delete API (DELETE /api/v1/models/{name}) if the worker is gone.',
      data: {
        reason: 'recovery-stalled',
        instanceIds: [row.instanceId],
        modelNames: [row.modelName],
        stalledTicks,
      },
    };
  }

  private clearStall(instanceId: string): void {
    this.stalledTicks.delete(instanceId);
    this.stalledReported.delete(instanceId);
  }
}
