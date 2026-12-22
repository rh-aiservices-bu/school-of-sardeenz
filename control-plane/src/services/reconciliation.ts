import { ClusterEventType, ModelLifecycleState, RebalancingMode, WorkerStatus } from '@sardeenz/types';
import type { ControlPlaneComponents } from '@sardeenz/types';
import type { Redis } from '../clients/redis.js';
import { redisKey } from '../clients/redis.js';
import type { ModelLifecycleService, RunnerDisposition } from './model-lifecycle.js';
import type { EvictionEngine } from './eviction.js';
import type { SleepWakeService } from './sleep-wake.js';
import { coLocationGroup } from './placement.js';
import type { DiscoveryOutcome, WorkerPoolService } from './worker-pool.js';
import type { DeviceBudget, MemoryBudgetService } from './memory-budget.js';
import type { RoutingMapService } from './routing-map.js';
import type { NotificationService } from './notification.js';
import type { MoveInitiationService } from './move-initiation.js';
import {
  REBALANCE_MODE_FROZEN,
  type RebalancerTickMode,
  type RebalancerTickStep,
} from './rebalancer.js';
import type { RebalancingModeSource } from './rebalancing-settings.js';
import type { InstanceRepository } from './instance-repository.js';
import type { ModelRepository } from './model-repository.js';
import type { StartupLogCaptureService } from './startup-log-capture.js';
import { refreshModelRoutingState } from './sleep-wake.js';
import type {
  RecoverySnapshot,
  RecoveryWorkerSnapshot,
  StateRecoveryService,
} from './state-recovery.js';
import type { WorkerClient } from '../clients/worker.js';
import type { MoveOrchestrationService } from './move-orchestration.js';
import { WorkerHttpError, type RunnerSummary } from '../clients/worker.js';
import type { RunnerClient } from '../clients/runner.js';
import { isMeasured, runnerScopeBytesOnDevice } from './memory-budget.js';
import { normalizeWeightsPath } from '../utils/normalize-weights-path.js';
import {
  reconciliationTicksTotal,
  recordRebalanceMode,
  reconciliationStuckModelsTotal,
  reconciliationDeadWorkersTotal,
  reconciliationMissingRunnersTotal,
  reconciliationUnclaimedRunnersTotal,
  reconciliationTickDuration,
  reconciliationErrors,
  modelsTotal,
  workersTotal,
  deviceMemoryBytes,
  poolBytes,
  instanceStateAge,
} from '../health/metrics.js';

export interface ReconciliationLogger {
  debug(obj: Record<string, unknown>, msg: string): void;
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface ReconciliationConfig {
  readonly reconciliationIntervalSecs: number;
  readonly deployTimeoutSecs: number;
  readonly sleepTimeoutSecs: number;
  /**
   * How long a STARTING instance whose worker cannot be reached may go unprobed before
   * `reconcileMissingRunners` treats the miss as confirmed. STARTING instances are probed only
   * after this grace window — a fresh cold-start is a live operation on the worker (POST /runners
   * still in flight) that would be wrongly killed by an immediate reap; only a long-lived miss
   * (worker restarted blank, runner never recorded) is actionable here. A missed ACTIVE instance
   * is always confirmed immediately — it no longer serves anything, and the fast-fail stop path
   * (sleep-wake) already treats an unreachable runner as a one-poll-interval failure.
   */
  readonly missingRunnerProbeGraceSecs: number;
  // Phase 5 (#277) shared-pool pressure response. The evaluator is inert unless `enabled` is
  // true AND the eviction/sleep-wake collaborators are wired; every knob mirrors the
  // SARDEENZ_POOL_PRESSURE_* env (config.ts). Telemetry tolerance is structural: a device
  // without a usable kvCache block can never satisfy the predicate.
  readonly poolPressureEnabled: boolean;
  /** Trigger: kvCache.usedBytes / kvCache.totalBytes ≥ thresholdPercent / 100. Integer 1–100. */
  readonly poolPressureThresholdPercent: number;
  /**
   * Post-action target the response wave sizes its excess against (integer 0–100, < threshold,
   * validated at load). requiredBytes = usedBytes − min(usedBytes, floor(totalBytes × pct/100)).
   */
  readonly poolPressureReleaseTargetPercent: number;
  /** Consecutive triggering ticks before acting (integer ≥ 1). */
  readonly poolPressureDebounceTicks: number;
  /**
   * Per-tick victim budget for the pool-pressure wave (#277). The engine's own `maxPerCycle`
   * caps ONE selectVictims call; N fired devices in one tick would otherwise evict up to N×
   * this operator cap (the same per-tick bounding #276 gave the wake path's union), so the
   * evaluator threads the remaining budget across the tick's fired devices.
   */
  readonly evictionMaxPerCycle: number;
  /**
   * #403: consecutive completed discovery scans a worker's ACTIVE and STARTING instances — plus
   * the ERROR instances the reap already tracks for that worker — must stay absent from — absent
   * both from the worker pool and from the scan's `info` keys — before those instances are reaped
   * as belonging to a worker that vanished before discovery ever saw it. Default 3 (about 60–90 s
   * at the 30 s reconciliation interval), far above the ≤5 s a live worker needs to re-register a
   * lapsed `info` key (registration.ts), so a transient key loss can never cost a live worker its
   * instances. Integer 1–60.
   */
  readonly workerVanishedAfterTicks: number;
}

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

const CLUSTER_EVENTS_CHANNEL = 'cluster-events';

/** Consecutive unclaimed observations required before the reverse sweep stops a runner (#286). */
const UNCLAIMED_REAP_CONFIRM_TICKS = 2;

/**
 * Per-cycle reap budget for the reverse sweep (#286 review), the same bound the eviction engine's
 * `maxPerCycle` puts on one admission wave. Reaps are sequential worker DELETE calls plus a log
 * line, an event and a notification each; without a cap, a worker advertising thousands of fake
 * registry entries would turn the leader's reconciliation tick into an unbounded stop loop. A
 * confirmed runner left over stays confirmed (its counter is not reset) and is reaped next cycle.
 */
const UNCLAIMED_REAP_MAX_PER_CYCLE = 5;

/** #328: reserved `massDivergenceReported` key for the instance-table guard's episode. The set is
 * otherwise keyed by workerId; the row-side refusal is cluster-wide and has no worker, so it claims
 * this one reserved key. A worker literally named this string would collide — the failure mode is a
 * suppressed sweep event for that worker (the conservative direction). */
const INSTANCE_TABLE_EPISODE_KEY = 'instance-table';

/** The three series emitted per device by refreshMetrics (#254). */
const DEVICE_MEMORY_STATES = ['total', 'used', 'available'] as const;

/** Health poller grace for STARTING instances before polling their runner readiness (#484). */
const STARTING_HEALTH_POLL_GRACE_SECS = 30;
/** The four pool series emitted per device that reports a `kvCache` block (#341). */
const POOL_BYTES_STATES = ['total', 'used', 'prealloc', 'free'] as const;

/** `kvCache` field backing each `sardeenz_control_plane_pool_bytes{state}` value. */
const POOL_BYTES_FIELDS = {
  total: 'totalBytes',
  used: 'usedBytes',
  prealloc: 'preallocBytes',
  free: 'freeBytes',
} as const;

/**
 * Why a ledger row was kept instead of pruned (#241) — the `reason` of the prune step's warning
 * line, so an operator can tell "we never asked" from "we asked and the runner is still there".
 */
function keepReason(workerId: string | null, evidence?: RecoveryWorkerSnapshot): string {
  if (workerId === null) return 'worker-unknown';
  if (!evidence) return 'worker-not-probed';
  if (!evidence.reachable || evidence.runners === null) return 'worker-unreachable';
  return 'runner-still-listed';
}

const TRANSITIONAL_STATES: ReadonlyMap<ModelLifecycleState, 'deploy' | 'sleep'> = new Map([
  [ModelLifecycleState.STARTING, 'deploy'],
  [ModelLifecycleState.DRAINING, 'sleep'],
  [ModelLifecycleState.STOPPING, 'sleep'],
]);

export class ReconciliationService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private wasLeader = false;
  private running = false;
  private legacyPruneDone = false;
  private readonly clusterEventsChannel: string;
  /** Phase 5 (#277): `${workerId}:${deviceIndex}` → consecutive triggering ticks. Leader
   * failover naturally resets it (new service instance) — the conservative direction: it can
   * only delay action, never skip telemetry. */
  private readonly poolPressureTicks = new Map<string, number>();
  /** Runner→instance sweep (#286): `${workerId}:${instanceId}` → consecutive unclaimed observations.
   * Leader failover re-creates the service and re-arms every counter — the conservative direction:
   * it can only delay a reap, never skip the second confirmation. */
  private readonly unclaimedRunnerTicks = new Map<string, number>();
  /** Vanished-worker reap (#403): workerId → consecutive completed discovery scans in which the
   * worker was absent from both the pool and the scan. Cleared the moment the worker reappears or a
   * scan fails, and deleted when the episode is reaped. Leader failover re-arms it — the
   * conservative direction. Proof only: it says nothing about a teardown already in flight, which
   * is what `vanishedInstanceOwners` records. */
  private readonly vanishedWorkerTicks = new Map<string, number>();
  /** Vanished-worker reap (#403): instanceId → workerId for every instance this path selected as a
   * cleanup candidate, claimed before any fallible step. It is the teardown's own progress record:
   * a follower tick or a failed scan breaks the proof counter but must not forget a cleanup that
   * was already started, or an instance left in ERROR by a failed attempt could never be retried
   * without re-earning the whole window. Removed when the cleanup completes, when its worker is
   * observed again (it is not vanished) and, after the bounded miss grace, when the inventory no
   * longer contains it. */
  private readonly vanishedInstanceOwners = new Map<string, string>();
  /** Vanished-worker reap (#403): instanceId → consecutive completed inventory reads in which an
   * owned instance of an unobserved worker was absent from the returned records. `getAllInstances`
   * is tolerant — a failed per-key GET is skipped and a null pipeline batch yields `[]` — so a
   * single miss is not evidence that another path retired the record (#286's "absence of
   * knowledge" rule). Ownership survives a bounded grace of `MAX(3, workerVanishedAfterTicks)`
   * consecutive misses so a transiently unreadable record can reappear and retry. Entries exist
   * only for owned instances and are dropped whenever the instance is read again, its worker is
   * observed, its ownership is dropped or its cleanup completes. */
  private readonly vanishedOwnerMissTicks = new Map<string, number>();
  /** One departure announcement per continuous absence (#403): workerIds whose WORKER_LEFT event
   * and "Worker lost" notification were already published, by either cleanup path. Dropped for any
   * worker a tick observes registered again, so a genuine re-departure is announced anew. */
  private readonly announcedWorkerDepartures = new Set<string>();
  /** Mass-divergence refusal (#286 review): workerIds already reported during the current
   * divergence episode — plus, since #328, the reserved `'instance-table'` key for the row-side
   * guard's cluster-wide episode. Publishing once per worker (and once for the instance table) per
   * episode keeps a long-lived #241 state from adding one red row per worker per interval; the
   * set is cleared as soon as the divergence clears, so a recurrence is reported again.
   * `clearRunnerDivergenceEpisode` is the sweep's clear path and preserves the reserved key. */
  private readonly massDivergenceReported = new Set<string>();
  /** Device-memory label series emitted by the previous refreshMetrics pass (#254):
   * workerId → device indexes as strings. Replaced wholesale at the end of a pass, so a throw
   * leaves it stale for one tick and the next pass still computes the complete removal set. */
  private emittedDeviceSeries = new Map<string, Set<string>>();
  /** Pool-bytes label series emitted by the previous pass (#341), same shape and swap discipline
   * as `emittedDeviceSeries`: a device that stops reporting `kvCache` gets all four states
   * removed, because "absent means absent, not zero". */
  private emittedPoolSeries = new Map<string, Set<string>>();
  /** Lifecycle states that had at least one instance in the previous pass (#341). A state whose
   * last instance leaves gets its age series removed — otherwise a drained state keeps aging. */
  private emittedInstanceStateAge = new Set<string>();

  constructor(
    private readonly lifecycle: ModelLifecycleService,
    private readonly workerPool: WorkerPoolService,
    private readonly memoryBudget: MemoryBudgetService,
    private readonly routingMap: RoutingMapService,
    private readonly leaderElection: { readonly isLeader: boolean },
    private readonly config: ReconciliationConfig,
    private readonly logger: ReconciliationLogger,
    private readonly redis: Redis,
    keyPrefix: string,
    private readonly notifications?: NotificationService,
    private readonly instanceRepository?: InstanceRepository,
    private readonly modelRepository?: ModelRepository,
    // #157 round-3: lets reapOrphanedInstances reach the owning worker and terminate an orphan's
    // runner process before dropping its Redis record, instead of silently leaking it. Optional
    // (like instanceRepository/modelRepository above) so existing tests that don't wire it are
    // unaffected — reapOrphanedInstances itself already no-ops without modelRepository.
    private readonly createWorkerClient?: (baseUrl: string) => WorkerClient,
    private readonly moveOrchestration?: MoveOrchestrationService,
    private readonly startupLogCapture?: StartupLogCaptureService,
    // Phase 5 (#277) pool-pressure response collaborators. Optional (like the params above) so
    // existing tests that don't wire them are unaffected — evaluatePoolPressure itself no-ops
    // unless both are present. The engine is the same wired EvictionEngine the routes use, so
    // the circuit breaker and maxPerCycle budget are shared, never bypassed.
    private readonly eviction?: EvictionEngine,
    private readonly sleepWake?: SleepWakeService,
    // #241: state recovery after a Redis loss — re-derives runtime state from the durable ledger and
    // returns the tick's evidence snapshot, which the instance-table prune and the runner sweep
    // consume. Optional (like the params above) so harnesses that don't wire it are unaffected;
    // unwired, the prune has no evidence and deletes nothing.
    private readonly stateRecovery?: StateRecoveryService,
    // #406: resolves a dead leader's in-flight placements on promotion (and aborts local jobs on
    // demotion). Optional like the collaborators above so existing harnesses stay unaffected.
    private readonly weightsPlacement?: {
      syncLeadership(isLeader: boolean): Promise<void>;
    },
    // Model import ledger (#406 pattern): resolves a dead leader's in-flight import on promotion
    // and aborts the local job on demotion. Optional like the collaborators above.
    private readonly modelImport?: {
      syncLeadership(isLeader: boolean): Promise<void>;
    },
    // #416 (ADR-045): starts a move with the route's exact behaviour. Optional like the
    // collaborators above; nothing calls it until the rebalancer step (#421).
    private readonly moveInitiation?: MoveInitiationService,
    // #417 (ADR-045): the effective rebalancing mode, read every tick on every replica for the
    // mode gauge. Optional like the collaborators above; #421 reads the mode for its step.
    private readonly rebalancingSettings?: RebalancingModeSource,
    // #421 (ADR-045 D5-D7): the leader-only rebalancer step. Optional like the collaborators above.
    private readonly rebalancer?: RebalancerTickStep,
    // #449: leader-only measured memory profiling by weights location. Optional like collaborators above.
    private readonly memoryProfileStore?: {
      upsertSample(input: {
        weightsPath: string;
        runnerType: string;
        engineArgs: string[] | null;
        tensorParallel: number;
        deviceType: string;
        deviceCount: number;
        observedBytes: number;
        measuredAt: Date;
      }): Promise<void>;
    },
    private readonly createRunnerClient?: (host: string, port: number) => RunnerClient,
  ) {
    this.clusterEventsChannel = redisKey(keyPrefix, CLUSTER_EVENTS_CHANNEL);
  }

  start(): void {
    if (this.timer) return;
    const intervalMs = this.config.reconciliationIntervalSecs * 1000;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.logger.info(
      { intervalSecs: this.config.reconciliationIntervalSecs },
      'Reconciliation loop started',
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      this.logger.info({}, 'Reconciliation loop stopped');
    }
  }

  /** The mode this tick uses (also feeds the rebalancer step); `undefined` when unwired. */
  private async refreshRebalanceMode(): Promise<RebalancingMode | undefined> {
    if (!this.rebalancingSettings) return undefined;
    try {
      const mode = await this.rebalancingSettings.getEffectiveMode();
      recordRebalanceMode(mode);
      return mode;
    } catch (err) {
      // Store unreachable: the effective mode is off (decision 7), so the gauge must say so.
      recordRebalanceMode(RebalancingMode.off);
      throw err;
    }
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      const startedAt = Date.now();
      // Snapshot the leader verdict once; the whole tick runs with the verdict it started with
      // (the guarantee the single gate read gave before).
      const isLeader = this.leaderElection.isLeader;

      // Leader bookkeeping, in the base pre-refresh order: promotion detection, the tick counter
      // and the join-event baseline all precede the read-model refreshes.
      let workerIdsBefore: Set<string> | undefined;
      if (isLeader) {
        if (!this.wasLeader) {
          this.logger.info({}, 'Leader promotion detected — running full state rebuild');
          // #421 (decision 6): detector counters and the loaded ledger copy are leader-epoch
          // state; the first evaluation of this epoch reloads the shared ledger.
          this.rebalancer?.resetForLeadershipChange();
        }
        this.wasLeader = true;
        reconciliationTicksTotal.inc();
        workerIdsBefore = new Set(this.workerPool.getAllWorkers().map((w) => w.workerId));
        // #405: a promotion overwrites the projection from this replica's ledger (empty at boot),
        // so the previous leader's holds cannot leak, and the TTL is refreshed every leader tick
        // so a dead leader's holds expire. Before the read-model refresh: followers must never
        // load a projection older than this tick.
        await this.safeStep('publishMemoryHolds', () => this.memoryBudget.publishHolds());
      }

      // Read-model refresh — every replica. These steps only read shared Redis into the
      // in-memory maps the read routes serve, so a follower must run them each tick, or it
      // answers from its boot-time snapshot forever.
      const discovery = await this.safeStep('discoverWorkers', () =>
        this.workerPool.discoverWorkers(),
      );
      await this.safeStep('checkHeartbeats', () => this.workerPool.checkHeartbeats());

      // #406: the placements read model needs this replica's verdict every tick — adoption on
      // promotion, abort on demotion — for both roles, before any leader-only step.
      await this.safeStep(
        'syncWeightsPlacementLeadership',
        () => this.weightsPlacement?.syncLeadership(isLeader) ?? Promise.resolve(),
      );

      // #406 pattern: the import ledger needs this replica's verdict every tick too — adoption on
      // promotion resolves a dead leader's RUNNING import to INTERRUPTED before this replica
      // serves; demotion aborts the local job.
      await this.safeStep(
        'syncModelImportLeadership',
        () => this.modelImport?.syncLeadership(isLeader) ?? Promise.resolve(),
      );

      // #417 (ADR-045): the mode gauge reports what this replica reads now, on every replica and
      // every tick (leader and follower alike), so it never shows a boot-time value. On a failed
      // read the gauge reports `off` (it has no `frozen` label value).
      // #421: the same read feeds the rebalancer step, so there is one Postgres read per tick. A
      // failed read hands the step `frozen` (O27, ADR-045 D7: settle in-flight moves only; nothing
      // proposed, started or expired), not `off`; an unwired settings service is a plain `off`.
      const rebalanceMode: RebalancerTickMode =
        (await this.safeStep('refreshRebalanceMode', () => this.refreshRebalanceMode())) ??
        (this.rebalancingSettings ? REBALANCE_MODE_FROZEN : RebalancingMode.off);

      // #403: a worker this tick can still see registered is not absent, so its previous departure
      // no longer suppresses the next one. Reset before either cleanup path announces, so the one
      // announcement an episode makes survives the later ticks that can no longer see the worker.
      this.clearObservedDepartureAnnouncements(discovery);

      if (!isLeader) {
        // Mirror the leader's removal of dead workers in the read model, without any of the
        // leader-only effects (WORKER_LEFT event, instance teardown, deleteWorkerState).
        await this.safeStep('pruneDeadWorkersFromReadModel', () => {
          for (const w of this.workerPool.getDeadWorkers()) {
            this.workerPool.removeWorker(w.workerId);
          }
          return Promise.resolve();
        });
        // The refresh is restricted to the workers the replica still lists, not just the ids
        // pruned this tick: a dead worker's `info` key can be gone on the next tick (nothing to
        // prune) while its `workers:<id>:memory` key lingers, so an exclusion-only refresh would
        // resurrect the budget, the cluster summary and the BFF fallback snapshot. An empty pool
        // therefore yields no memory at all.
        const poolIds = new Set(this.workerPool.getAllWorkers().map((w) => w.workerId));
        await this.safeStep('refreshMemoryBudgets', () => this.memoryBudget.refreshAll(poolIds));

        // #403: a follower tick proves nothing, so a re-promoted leader must re-earn the whole
        // confirmation window instead of reusing proofs collected before the leadership break.
        this.vanishedWorkerTicks.clear();

        // #421: a follower never writes the ledger; drop the leader-epoch state so a later
        // promotion reloads it and the gauges do not report a demoted leader's figures.
        await this.safeStep('resetRebalancer', () => {
          this.rebalancer?.resetForLeadershipChange();
          return Promise.resolve();
        });

        this.wasLeader = false;
        return;
      }

      await this.safeStep('publishWorkerJoinEvents', async () => {
        for (const w of this.workerPool.getAllWorkers()) {
          // A promoted leader can re-discover a pruned dead worker from its lingering `info` key
          // (discovery never prunes); handleDeadWorkers publishes WORKER_LEFT for it later in the
          // same tick, so announcing a join first would only add noise.
          if (w.status === WorkerStatus.OFFLINE) continue;
          // Only workers this leader tick newly discovered are announced. A worker already in the
          // pool at promotion got there through the follower read-model refresh and is already
          // visible, so re-announcing it would duplicate a join on every failover.
          if (workerIdsBefore && !workerIdsBefore.has(w.workerId)) {
            await this.publishClusterEvent({
              type: ClusterEventType.WORKER_JOINED,
              workerId: w.workerId,
              timestamp: new Date().toISOString(),
              message: `Worker ${w.workerId} joined the cluster`,
            });
            this.notifications
              ?.createNotification({
                title: 'Worker joined',
                description: `Worker ${w.workerId} joined the cluster`,
                variant: 'info',
                source: { type: 'worker', name: w.workerId },
              })
              .catch(() => {});
          }
        }
      });

      await this.safeStep('handleDeadWorkers', () => this.handleDeadWorkers());
      if (!this.legacyPruneDone) {
        await this.safeStep('pruneLegacyInstanceKeys', () => this.pruneLegacyInstanceKeys());
        this.legacyPruneDone = true;
      }
      await this.safeStep('refreshMemoryBudgets', () => this.memoryBudget.refreshAll());
      // #405: the refresh just swept a vanished worker's holds out of the ledger; republish so a
      // follower's next tick sees exactly what this leader serves (and the value the tick's
      // budget snapshot was built from).
      await this.safeStep('publishMemoryHolds', () => this.memoryBudget.publishHolds());

      await this.safeStep('sampleMemoryProfiles', () => this.sampleMemoryProfiles());

      // #421 (ADR-045 D6): moves get the first chance — after the holds projection, before the
      // ADR-029 pool-pressure stop. Never stops, sleeps or evicts.
      await this.safeStep(
        'evaluateRebalancing',
        () => this.rebalancer?.evaluate(rebalanceMode) ?? Promise.resolve(),
      );

      // Phase 5 (#277): the pool-pressure evaluator reads the budgets refreshed above, so it
      // runs directly after refreshMemoryBudgets and before the update event publishes them.
      await this.safeStep('evaluatePoolPressure', () => this.evaluatePoolPressure());

      await this.safeStep('publishMemoryUpdateEvent', async () => {
        const budgets = this.memoryBudget.getAllBudgets();
        if (budgets.length > 0) {
          await this.publishClusterEvent({
            type: ClusterEventType.WORKER_MEMORY_UPDATED,
            timestamp: new Date().toISOString(),
            data: { workerCount: budgets.length },
          });
        }
      });

      await this.safeStep(
        'resumeMoves',
        () => this.moveOrchestration?.resumeAll() ?? Promise.resolve(),
      );
      await this.safeStep(
        'resumeStartupLogCapture',
        () => this.startupLogCapture?.resumeIncomplete() ?? Promise.resolve(),
      );
      // Health poller: STARTING instances whose runner is already READY flip to ACTIVE here so a
      // missed initial deploy-task transition (worker blip, deploy-task loss) does not wait for the
      // stuck-instance timeout to fire. Runs before recoverStuckInstances so it can rescue within
      // the 30 s grace window that recoverStuckInstances exempts for vanished-worker STARTING only.
      await this.safeStep('promoteReadyStarting', () => this.promoteReadyStarting());
      await this.safeStep('recoverStuckInstances', () => this.recoverStuckInstances(discovery));
      await this.safeStep('recoverAmbiguousStarts', () => this.recoverAmbiguousStarts());
      await this.safeStep('reconcileMissingRunners', () => this.reconcileMissingRunners());
      // #403: instances of a worker that vanished before discovery ever saw it are in no pool, so
      // every step above (all pool-gated) leaves them immortal. Proof is this tick's scan, so the
      // reap runs before recovery could re-adopt the very rows it must retire.
      await this.safeStep('reapVanishedWorkerInstances', () =>
        this.reapVanishedWorkerInstances(discovery),
      );
      // #241: recovery runs after the missing-runner probe (which may already drop records) and
      // before the instance-table prune, so the prune acts on this tick's evidence snapshot and
      // adoptions upstream are what let the #328 guard clear itself.
      const snapshot = await this.safeStep('recoverStateFromLedger', () =>
        this.stateRecovery ? this.stateRecovery.run() : Promise.resolve(undefined),
      );
      await this.safeStep('reconcileInstanceTable', () => this.reconcileInstanceTable(snapshot));
      await this.safeStep('reapOrphanedInstances', () => this.reapOrphanedInstances());
      await this.safeStep('reconcileUnclaimedRunners', () =>
        this.reconcileUnclaimedRunners(snapshot),
      );
      await this.safeStep('refreshMetrics', () => this.refreshMetrics());

      reconciliationTickDuration.observe((Date.now() - startedAt) / 1000);
    } finally {
      this.running = false;
    }
  }

  /**
   * Run one tick step, isolating its failure. Returns the step's value (undefined when it threw),
   * which is how the tick hands `recoverStateFromLedger`'s snapshot to the steps that consume it:
   * a failed recovery step therefore yields "no evidence" and the prune deletes nothing.
   */
  private async safeStep<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (err) {
      reconciliationErrors.inc({ step: name });
      this.logger.error(
        { step: name, err: err instanceof Error ? err.message : String(err) },
        'Reconciliation step failed',
      );
      return undefined;
    }
  }

  /**
   * Shared-pool pressure response (#277) — the system's first memory-pressure eviction trigger
   * (eviction is otherwise demand-only: deploy-fail and wake-shortfall). For each device whose
   * kvcached pool stays at/above the threshold for `poolPressureDebounceTicks` consecutive
   * ticks, reclaim capacity through the existing EvictionEngine, scoped to that device's
   * co-location group — a pressure event on device D never tears down a co-tenant on device E.
   *
   * Decision 2026-11-13 (issue comment 6855447351): victim action = STOP (the existing
   * teardown, stopModel + best-effort stopRunner). No sleep variant ships: stop frees
   * everything deterministically and needs no new accounting; victims are still sized by their
   * configured requiredMemory — the sizing overshoot it implies is accepted for a stop-based
   * response. The stop is deliberately DRAIN-FREE: stopModel receives a null runner client, so
   * waitForDrain never runs and in-flight requests are cut when the process is reaped —
   * pressure relief must not wait on the traffic causing the pressure (shim-side SIGTERM grace
   * still applies), so ADR-028's drain semantics are not engaged by this step.
   *
   * Telemetry tolerance is structural (never throws on absent stats): stale budgets, devices
   * without a kvCache block, and zero/negative pool totals are skipped — absent pool stats
   * never trigger anything. Malformed blocks are already dropped at ingestion
   * (memory-budget.ts validateKVCacheBlock), so a present block may be assumed well-formed.
   *
   * Single derivation of the group: #276's coLocationGroup (imported, never re-derived).
   * Sleeping members stay candidates (their kvcached segment keeps counting toward
   * usedBytes, and under a stop action both ACTIVE and SLEEPING are valid victims); ERROR
   * members join via their retained holds (getReservationHolders). The engine's own filters
   * (state, pinned, minActiveTimeSecs, zero-size) and budget (maxPerCycle, circuit breaker —
   * the same shared instance the deploy/wake paths use) all apply unchanged.
   */
  private async evaluatePoolPressure(): Promise<void> {
    const {
      poolPressureEnabled,
      poolPressureThresholdPercent,
      poolPressureReleaseTargetPercent,
      poolPressureDebounceTicks,
      evictionMaxPerCycle,
    } = this.config;
    if (!poolPressureEnabled || !this.eviction || !this.sleepWake) return;
    const eviction = this.eviction;
    const sleepWake = this.sleepWake;

    // A device that drops out of the sweep (removed report, decommissioned worker) must not
    // keep its counter: keys surviving this tick unobserved are pruned below.
    const observed = new Set<string>();

    // Per-tick victim budget: the fired devices of one tick share ONE `evictionMaxPerCycle`
    // allowance — the engine's maxPerCycle only caps a single selectVictims call, so N fired
    // devices would otherwise evict up to N× the operator cap (the same per-tick bounding
    // #276 gave the wake path's unioned victims).
    let tickBudget = evictionMaxPerCycle;

    for (const budget of this.memoryBudget.getAllBudgets()) {
      // Stale worker report: the figures may be minutes old — never act on them, and never
      // let trigger weight accumulate across the stale window (spec: increment on trigger,
      // reset to 0 otherwise — stale is treated exactly like absent telemetry).
      if (budget.stale) {
        for (const device of budget.devices) {
          this.poolPressureTicks.delete(`${budget.workerId}:${device.deviceIndex}`);
        }
        continue;
      }
      for (const device of budget.devices) {
        const key = `${budget.workerId}:${device.deviceIndex}`;
        observed.add(key);
        const kv = device.kvCache;
        // Absent pool stats never trigger (absent means absent, not zero); a non-positive
        // pool total has no meaningful ratio.
        if (!kv || kv.totalBytes <= 0) {
          this.poolPressureTicks.delete(key);
          continue;
        }

        const triggering = kv.usedBytes / kv.totalBytes >= poolPressureThresholdPercent / 100;
        const ticks = triggering ? (this.poolPressureTicks.get(key) ?? 0) + 1 : 0;
        if (triggering) {
          this.poolPressureTicks.set(key, ticks);
        } else {
          this.poolPressureTicks.delete(key);
        }
        if (!triggering || ticks < poolPressureDebounceTicks) continue;

        const fired = await this.respondToPoolPressure(
          budget.workerId,
          device.deviceIndex,
          kv,
          poolPressureThresholdPercent,
          poolPressureReleaseTargetPercent,
          tickBudget,
          eviction,
          sleepWake,
        );
        tickBudget -= fired;
        // One response per device per tick regardless of how much it relieved; the next tick
        // re-evaluates from the freshly refreshed budgets.
        this.poolPressureTicks.delete(key);
      }
    }
    for (const key of this.poolPressureTicks.keys()) {
      if (!observed.has(key)) this.poolPressureTicks.delete(key);
    }
  }
  /**
   * One pressure response wave for a fired (workerId, deviceIndex): scope victims to the
   * device's co-location group, select through the shared engine, and stop each victim via
   * the reconciliation-native teardown sequence (stopModel, then best-effort process reap via
   * the worker management API — NOT the routes-layer teardownInstance, which is not
   * importable into a service; reapOrphanedInstances is the in-service exemplar). Isolated
   * per victim: one failure never strands the others, and never throws out of the step.
   * Returns the number of victims actually stopped so the caller's per-tick budget can
   * account for them.
   *
   * Deliberately drain-free: `stopModel(..., null)` skips `waitForDrain` (sleep-wake.ts only
   * drains with a non-null runner client), so an ACTIVE victim's in-flight requests are cut
   * when the process is reaped. That is the intended pressure-relief posture — relief must
   * not wait on the very traffic causing the pressure (every other teardown path drains
   * first; this is the one deliberate asymmetry). The shim-side stop still gives the runner
   * its SIGTERM grace. Documented as a deviation in build-277.md.
   */
  private async respondToPoolPressure(
    workerId: string,
    deviceIndex: number,
    kv: NonNullable<DeviceBudget['kvCache']>,
    thresholdPercent: number,
    releaseTargetPercent: number,
    tickBudget: number,
    eviction: EvictionEngine,
    sleepWake: SleepWakeService,
  ): Promise<number> {
    const allInstances = await this.lifecycle.getAllInstances();
    // Enrich LRU ordering exactly like the existing eviction callers do (lastInferenceAt is
    // tracked per logical model, ADR-014) — BEFORE the group is built, so the group's members
    // carry fresh timestamps whatever coLocationGroup returns (references or copies).
    const inferenceTs = await this.lifecycle.getLastInferenceTimestamps(
      allInstances.map((s) => s.modelName),
    );
    for (const s of allInstances) {
      s.lastInferenceAt = inferenceTs.get(s.modelName) ?? s.lastInferenceAt;
    }

    // ERROR members that retain a reservation hold on this device join the group (the
    // runnerStartAmbiguous zombies); everyone else's membership is state-based.
    const heldIds = new Set(this.memoryBudget.getReservationHolders(workerId, deviceIndex).keys());
    const group = coLocationGroup(workerId, deviceIndex, allInstances, heldIds);

    // Solo-device guard: with a single resident, its pool usage IS the demand — evicting it
    // relieves nothing another tenant claims, so pressure on a solo device is not acted on.
    // The guard counts group members as-is (spec §3.3 pins it): a DRAINING member (a user
    // stop/sleep already in flight) passes the guard while not itself evictable — accepted,
    // since the engine then simply finds nothing to select.
    if (group.length < 2) {
      this.logger.debug(
        { workerId, deviceIndex, usedBytes: kv.usedBytes, totalBytes: kv.totalBytes },
        'Pool pressure on a solo-device group — nothing to evict',
      );
      return 0;
    }

    // Excess above the release target — the bytes the wave aims to free. Victims are credited
    // their FULL configured requiredMemory (engine semantics — the wake path's per-device
    // division is deliberately NOT applied here): a TP victim still frees its whole footprint
    // when stopped, and per-device overstatement was accepted by the decision comment
    // (6855447351 — stop frees everything anyway). Do not "fix" this to requiredMemory /
    // tensorParallel without revisiting that decision.
    const releaseTargetBytes = Math.min(
      kv.usedBytes,
      Math.floor((kv.totalBytes * releaseTargetPercent) / 100),
    );
    const requiredBytes = kv.usedBytes - releaseTargetBytes;

    const allRecords = (await this.modelRepository?.findAll()) ?? [];
    const pinnedModels = new Set(allRecords.filter((r) => r.pinned).map((r) => r.name));
    const memoryByModel = new Map(
      allRecords.filter((r) => r.requiredMemory !== null).map((r) => [r.name, r.requiredMemory!]),
    );

    // Belt-and-braces worker scope mirrors the wake path (routes/models.ts): the group is
    // already worker-filtered, the engine filter makes it explicit. `tickBudget` bounds this
    // device's slice of the tick-wide allowance (engine maxPerCycle caps the call too).
    const selected = eviction.selectVictims(
      group,
      pinnedModels,
      requiredBytes,
      new Set([workerId]),
      memoryByModel,
    );
    const victims = selected.slice(0, Math.max(0, tickBudget));
    if (victims.length === 0) {
      this.logger.debug(
        {
          workerId,
          deviceIndex,
          requiredBytes,
          selected: selected.length,
          tickBudget,
        },
        'Pool pressure fired but the engine selected no victims (breaker open, pinned, undersized, capped, or tick budget spent)',
      );
      return 0;
    }

    this.logger.warn(
      {
        workerId,
        deviceIndex,
        usedBytes: kv.usedBytes,
        totalBytes: kv.totalBytes,
        thresholdPercent,
        releaseTargetPercent,
        requiredBytes,
        tickBudget,
        victims: victims.map((v) => `${v.modelName}/${v.instanceId}`),
      },
      'Shared-pool pressure threshold sustained — evicting co-location group victims',
    );

    // Duration instrumentation matches the deploy/wake waves (routes/models.ts): without it
    // the Operations panel's eviction average silently skips pressure evictions while
    // evictions_total{reason="pressure"} counts them.
    const stopTimer = eviction.startTimer();
    const results = await Promise.allSettled(
      victims.map(async (victim): Promise<boolean> => {
        let stopped = false;
        try {
          // Teardown order per the spec's stop-action sequence: stopModel first (endpoint
          // removal → STOPPED → holds released — no CP-side drain, see the docblock), then
          // the best-effort process reap via the worker management API. The pre-stop state
          // read supplies the reap coordinates; it does not fence anything — the fencing is
          // the transition guards inside stopModel throwing on a stale snapshot, isolated
          // below.
          const state = await this.lifecycle.getInstance(victim.modelName, victim.instanceId);
          await sleepWake.stopModel(victim.modelName, victim.instanceId, null);
          // Runner fate for the record drop below (#286): confirmed only on the branch that
          // actually reached the worker; a dispatched runner we could not reach is audited.
          let disposition: RunnerDisposition;
          if (state?.workerId && state.runnerId && this.createWorkerClient) {
            const worker = this.workerPool.getWorker(state.workerId);
            if (worker) {
              try {
                await this.createWorkerClient(worker.managementUrl).stopRunner(state.runnerId);
              } catch (stopErr) {
                // 404 = already gone (the reapOrphanedInstances tolerance); anything else
                // fails this victim's teardown, handled below.
                if (!(stopErr instanceof WorkerHttpError && stopErr.status === 404)) {
                  throw stopErr;
                }
              }
              disposition = 'runner-stopped';
            } else {
              this.logger.warn(
                {
                  modelName: victim.modelName,
                  instanceId: victim.instanceId,
                  workerId: state.workerId,
                },
                'Pool-pressure reap skipped: worker unknown',
              );
              disposition = 'worker-unreachable';
            }
          } else {
            this.logger.warn(
              { modelName: victim.modelName, instanceId: victim.instanceId },
              'Pool-pressure reap skipped: no runnerId or worker client (nothing dispatched yet)',
            );
            // A record that claims a runner with no reachable client is not "nothing dispatched":
            // something was, we just cannot stop it — audit it so the reverse sweep can find it.
            disposition = state?.runnerId ? 'worker-unreachable' : 'not-dispatched';
          }
          // Registry semantics (matches the route-layer evictions): the DB row for the model
          // is kept; the victim instance's Redis state and Postgres row are cleared, and its
          // placement holds are released by stopModel itself.
          await this.lifecycle.removeInstance(victim.modelName, victim.instanceId, disposition);
          await this.instanceRepository?.delete(victim.instanceId).catch(() => {});
          eviction.recordEviction('pressure');
          this.logger.info(
            {
              workerId,
              deviceIndex,
              modelName: victim.modelName,
              instanceId: victim.instanceId,
            },
            'Pool-pressure eviction stopped instance',
          );
          this.notifications
            ?.createNotification({
              title: 'Model evicted — shared-pool pressure',
              description: `${victim.modelName} (${victim.instanceId}) stopped to relieve pressure on ${workerId} device ${deviceIndex}`,
              variant: 'danger',
              source: { type: 'model', name: victim.modelName },
            })
            .catch(() => {});
          stopped = true;
        } catch (err) {
          // Per-victim isolation (deploy/wake-path semantics): a transition guard collision
          // with a concurrent user action, a failed stopRunner, or a Redis error is logged and
          // reclassified if possible — the next tick re-evaluates from fresh telemetry.
          await this.reclassifyStrandedVictim(victim, err);
        }
        if (stopped) {
          // Outside the teardown try: a Redis publish failure must not log "teardown failed"
          // for a victim that was in fact stopped (publishClusterEvent logs its own errors).
          await this.publishClusterEvent({
            type: ClusterEventType.EVICTION_TRIGGERED,
            modelName: victim.modelName,
            workerId,
            timestamp: new Date().toISOString(),
            message: `Pool-pressure eviction on device ${deviceIndex}`,
            data: { deviceIndex, trigger: 'pool-pressure' },
          });
        }
        return stopped;
      }),
    );
    stopTimer();
    const failures = results.filter((r) => r.status === 'rejected' || r.value === false).length;
    if (failures > 0) {
      this.logger.error(
        { workerId, deviceIndex, failures, totalVictims: victims.length },
        'Some pool-pressure victims failed teardown',
      );
    }
    return victims.length - failures;
  }

  /**
   * A non-404 reap failure (or any teardown error after stopModel settled STOPPED) leaves a
   * retained record no tick step can recover: /start rejects STOPPED forever, and the live
   * process keeps VRAM the budget already counts free. Mirror teardownInstance
   * (routes/models.ts): reclassify the stranded STOPPED record as observable ERROR so the
   * operator sees it and a restart/stop cycle can reclaim it. Best-effort — a failure here is
   * logged, never thrown (the per-victim isolation above holds).
   */
  private async reclassifyStrandedVictim(
    victim: { modelName: string; instanceId: string },
    teardownErr: unknown,
  ): Promise<void> {
    this.logger.error(
      {
        modelName: victim.modelName,
        instanceId: victim.instanceId,
        err: teardownErr instanceof Error ? teardownErr.message : String(teardownErr),
      },
      'Pool-pressure victim teardown failed — isolated, remaining victims continue',
    );
    try {
      const retained = await this.lifecycle.getInstance(victim.modelName, victim.instanceId);
      if (retained?.state === ModelLifecycleState.STOPPED) {
        await this.lifecycle.transition(
          victim.modelName,
          victim.instanceId,
          ModelLifecycleState.ERROR,
          {
            errorMessage: 'Pool-pressure teardown could not be confirmed (runner reap failed)',
          },
        );
        await refreshModelRoutingState(this.lifecycle, this.routingMap, victim.modelName);
        this.logger.warn(
          { modelName: victim.modelName, instanceId: victim.instanceId },
          'Stranded pool-pressure victim reclassified STOPPED → ERROR',
        );
      }
    } catch (stateErr) {
      this.logger.warn(
        { err: stateErr, modelName: victim.modelName, instanceId: victim.instanceId },
        'Could not persist retained pool-pressure teardown error state',
      );
    }
  }

  /**
   * A worker whose heartbeat is gone is presumed dead: its instances' Redis records are removed
   * (ERROR transition first, so the audit says why) and their endpoints and reservations are
   * released. The Postgres ledger row is deliberately **not** deleted (#241): a missing heartbeat
   * has no grace, and a flush empties every heartbeat key at once, so deleting rows here would
   * destroy the only durable record of runners still holding VRAM. Row lifetime has one owner —
   * the evidence-based prune in `reconcileInstanceTable` — and a merely late worker loses its
   * Redis record for a tick and is re-adopted from its surviving row by `StateRecoveryService`.
   */
  private async handleDeadWorkers(): Promise<void> {
    const deadWorkers = this.workerPool.getDeadWorkers();
    if (deadWorkers.length === 0) return;

    this.logger.warn(
      { count: deadWorkers.length, workerIds: deadWorkers.map((w) => w.workerId) },
      'Dead workers detected',
    );

    const allInstances = await this.lifecycle.getAllInstances();

    for (const worker of deadWorkers) {
      const workerInstances = allInstances.filter(
        (i) => i.workerId === worker.workerId && this.isActiveOrTransitional(i.state),
      );

      for (const instance of workerInstances) {
        try {
          await this.lifecycle.transition(
            instance.modelName,
            instance.instanceId,
            ModelLifecycleState.ERROR,
            { errorMessage: `Worker ${worker.workerId} is dead` },
          );
          // Remove only this instance's endpoint — other instances of the same model on a live
          // worker must keep serving traffic. removeEndpoint no-ops if the instance never had an
          // endpoint registered (e.g. it died mid-STARTING).
          if (instance.runnerHost && instance.runnerPort) {
            await this.routingMap.removeEndpoint(
              instance.modelName,
              instance.runnerHost,
              instance.runnerEnginePort ?? instance.runnerPort,
            );
          }
          await refreshModelRoutingState(this.lifecycle, this.routingMap, instance.modelName);
          // The worker is presumed dead: its fate (and the runner's) is unknown by design, which
          // is exactly the audited 'worker-unreachable' disposition (#286).
          await this.lifecycle.removeInstance(
            instance.modelName,
            instance.instanceId,
            'worker-unreachable',
          );
          // No `instanceRepository.delete` here (#241): the ledger row survives so the instance can
          // be re-adopted when the worker comes back; the evidence-based prune retires it otherwise.
          this.memoryBudget.releaseInstanceReservations(instance.instanceId);
          reconciliationDeadWorkersTotal.inc();
          this.logger.info(
            {
              modelName: instance.modelName,
              instanceId: instance.instanceId,
              workerId: worker.workerId,
            },
            'Removed instance on dead worker',
          );
          this.notifications
            ?.createNotification({
              title: 'Model failed — worker lost',
              description: `${instance.modelName} (${instance.instanceId}) on ${worker.workerId}`,
              variant: 'danger',
              source: { type: 'model', name: instance.modelName },
            })
            .catch(() => {});
        } catch (err) {
          this.logger.error(
            {
              modelName: instance.modelName,
              instanceId: instance.instanceId,
              workerId: worker.workerId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Failed to handle instance on dead worker',
          );
        }
      }

      // #403: one departure announcement per continuous absence. This path is the first to see a
      // pooled worker die, so it claims the episode even when a per-instance cleanup above failed:
      // the vanished path may finish that leftover later, and must not announce the same departure.
      this.announcedWorkerDepartures.add(worker.workerId);
      await this.publishClusterEvent({
        type: ClusterEventType.WORKER_LEFT,
        workerId: worker.workerId,
        timestamp: new Date().toISOString(),
        message: `Worker ${worker.workerId} left the cluster (dead)`,
      });
      this.notifications
        ?.createNotification({
          title: 'Worker lost',
          description: `Worker ${worker.workerId} left the cluster`,
          variant: 'warning',
          source: { type: 'worker', name: worker.workerId },
        })
        .catch(() => {});
      // #240: the worker's keys are immortal otherwise — next tick's discoverWorkers would
      // resurrect it from `info` and re-emit WORKER_JOINED/WORKER_LEFT forever. Deleting is
      // best-effort: the reap must still complete when Redis is unavailable, and a failed
      // deletion is retried when the next reconciliation tick rediscovers the worker (its `info`
      // key is what discovery scans).
      try {
        await this.workerPool.deleteWorkerState(worker.workerId);
      } catch (err) {
        this.logger.warn(
          { workerId: worker.workerId, err: err instanceof Error ? err.message : String(err) },
          'Failed to delete dead worker Redis state — the next reconciliation tick retries the deletion',
        );
      }
      this.workerPool.removeWorker(worker.workerId);
      this.memoryBudget.clearWorkerReservations(worker.workerId);
    }
  }

  /**
   * STARTING instances whose runner already reports READY/BUSY are promoted to ACTIVE so a missed
   * initial deploy-task transition (worker restart, task loss) recovers within one reconciliation
   * tick instead of waiting for the 15-minute stuck timeout. Only STARTING instances beyond
   * STARTING_HEALTH_POLL_GRACE_SECS are polled; errors are treated as not-ready (deploy path
   * handles true failures via RunnerState.ERROR → timeout → ERROR). Uses runnerHost/runnerPort
   * already persisted by deploy-orchestration before waitForReady; skips records missing endpoint.
   */
  private async promoteReadyStarting(): Promise<void> {
    if (!this.createRunnerClient) return;
    const all = await this.lifecycle.getAllInstances();
    const now = Date.now();
    for (const inst of all) {
      if (inst.state !== ModelLifecycleState.STARTING) continue;
      if (!inst.runnerHost || !inst.runnerPort) continue;
      const ageSecs = (now - new Date(inst.stateChangedAt).getTime()) / 1000;
      if (!Number.isFinite(ageSecs) || ageSecs < STARTING_HEALTH_POLL_GRACE_SECS) continue;
      try {
        const runnerClient = this.createRunnerClient(inst.runnerHost, inst.runnerPort);
        const health = await runnerClient.getHealth();
        if ((health.state as string) !== 'READY' && (health.state as string) !== 'BUSY') continue;
        await this.lifecycle.transition(inst.modelName, inst.instanceId, ModelLifecycleState.ACTIVE, {
          runnerHost: inst.runnerHost,
          runnerPort: inst.runnerPort,
          runnerEnginePort: inst.runnerEnginePort ?? inst.runnerPort,
          runnerId: inst.runnerId ?? undefined,
        });
        await this.routingMap.addEndpoint(
          inst.modelName,
          {
            host: inst.runnerHost,
            port: inst.runnerEnginePort ?? inst.runnerPort,
            weight: 1,
            healthy: true,
            ...(inst.runnerId ? { runnerId: inst.runnerId } : {}),
          },
          inst.protocol,
        );
        await refreshModelRoutingState(this.lifecycle, this.routingMap, inst.modelName);
        this.memoryBudget.releaseInstanceReservations(inst.instanceId);
        await this.startupLogCapture?.markSucceeded(inst.instanceId).catch(() => {});
        this.logger.info(
          { modelName: inst.modelName, instanceId: inst.instanceId, workerId: inst.workerId },
          'Promoted STARTING instance to ACTIVE after health poller found READY',
        );
        this.notifications
          ?.createNotification({
            title: 'Model deployed',
            description: `${inst.modelName} (${inst.instanceId}) is now active`,
            variant: 'success',
            source: { type: 'model', name: inst.modelName },
          })
          .catch(() => {});
      } catch {
        // Deploy still in flight or runner unreachable — not ready, keep STARTING.
      }
    }
  }

  /**
   * Turn instances stuck in a transitional state past their timeout into ERROR.
   *
   * #403: the deferral below is STARTING-only — the one transitional state the vanished-worker
   * reap admits as a candidate. When a STARTING instance's worker is in no pool and no scan this
   * tick proves it registered — the scan failed, or completed and did not list it — the reap owns
   * the instance and retires it after its own confirmation window, with its own worker-episode
   * event; spending the deploy timeout here would flip it ERROR on a worker no operator was ever
   * told about and hand the reap
   * an already-terminal record. Anything short of proof of absence (a worker in the pool, a null
   * `workerId`, or a scan that lists the worker) keeps today's timeout.
   *
   * Every other transitional state is unaffected: the reap never admits DRAINING or STOPPING
   * (candidates are ACTIVE, STARTING and the tracked ERROR it wrote itself), so deferring one
   * would leave an immortal transitional record — no other step owns a vanished worker — with its
   * VRAM reservation and ledger row never released, plus a warn every tick. They keep the plain
   * timeout → ERROR.
   */
  private async recoverStuckInstances(discovery: DiscoveryOutcome | undefined): Promise<void> {
    const allInstances = await this.lifecycle.getAllInstances();
    const now = Date.now();

    for (const instance of allInstances) {
      const timeoutType = TRANSITIONAL_STATES.get(instance.state);
      if (timeoutType === undefined) continue;

      const timeoutSecs =
        timeoutType === 'deploy' ? this.config.deployTimeoutSecs : this.config.sleepTimeoutSecs;
      const timeoutMs = timeoutSecs * 1000;

      const stateAge = now - new Date(instance.stateChangedAt).getTime();
      if (stateAge <= timeoutMs) continue;

      // STARTING-only: it is the sole transitional state the vanished-worker reap admits, so it is
      // the only one whose timeout can be safely handed over. See the method docblock.
      if (
        instance.state === ModelLifecycleState.STARTING &&
        instance.workerId !== null &&
        !this.workerPool.getWorker(instance.workerId) &&
        (discovery?.ok !== true || !discovery.workerIds.includes(instance.workerId))
      ) {
        this.logger.warn(
          {
            modelName: instance.modelName,
            instanceId: instance.instanceId,
            workerId: instance.workerId,
            state: instance.state,
            stateAgeSecs: Math.round(stateAge / 1000),
          },
          'Worker is not registered — deferring the stuck-instance timeout to vanished-worker reaping',
        );
        continue;
      }

      try {
        await this.lifecycle.transition(
          instance.modelName,
          instance.instanceId,
          ModelLifecycleState.ERROR,
          {
            errorMessage: `Stuck in ${instance.state} for ${Math.round(stateAge / 1000)}s (timeout: ${timeoutSecs}s)`,
          },
        );
        // As with dead-worker handling: remove only this instance's endpoint, then recompute the
        // model-level aggregate — a healthy sibling replica must keep serving.
        if (instance.runnerHost && instance.runnerPort) {
          await this.routingMap.removeEndpoint(
            instance.modelName,
            instance.runnerHost,
            instance.runnerEnginePort ?? instance.runnerPort,
          );
        }
        await refreshModelRoutingState(this.lifecycle, this.routingMap, instance.modelName);
        reconciliationStuckModelsTotal.inc();
        this.logger.warn(
          {
            modelName: instance.modelName,
            instanceId: instance.instanceId,
            state: instance.state,
            stateAgeSecs: Math.round(stateAge / 1000),
            timeoutSecs,
          },
          'Recovered stuck instance',
        );
        this.notifications
          ?.createNotification({
            title: 'Model timed out',
            description: `${instance.modelName} (${instance.instanceId}) stuck in ${instance.state}`,
            variant: 'danger',
            source: { type: 'model', name: instance.modelName },
          })
          .catch(() => {});
      } catch (err) {
        this.logger.error(
          {
            modelName: instance.modelName,
            instanceId: instance.instanceId,
            state: instance.state,
            err: err instanceof Error ? err.message : String(err),
          },
          'Failed to recover stuck instance',
        );
      }
    }
  }

  /**
   * Self-heal for a control plane upgraded in place over pre-#120 Redis state: the old lifecycle
   * key shape (`{prefix}:models:{modelName}`, no instance segment) is invisible to every read
   * path now that `getAllInstances` requires a second `:`-delimited segment (see ADR-019), so it
   * would otherwise sit forever, silently disagreeing with per-model detail reads. Logs once per
   * key removed.
   */
  private async pruneLegacyInstanceKeys(): Promise<void> {
    const removed = await this.lifecycle.pruneLegacyInstanceKeys();
    for (const modelName of removed) {
      this.logger.warn(
        { modelName },
        'Removed orphaned pre-#120 Redis lifecycle key (single-segment, no instanceId) — see ADR-019',
      );
    }
  }

  /**
   * Heal divergence between the Postgres `instances` ledger and Redis runtime state. Synchronous
   * create/delete (routes/models.ts) are the primary writers of the Postgres table, so this only
   * needs to catch leaks: a Postgres row whose instance is genuinely gone (its runner was stopped,
   * its worker restarted blank, or a teardown crashed between the two deletes). No-ops when the
   * repository isn't wired (older test harnesses that don't need Postgres coverage).
   *
   * #241: a row is deleted **only on positive evidence** — its worker is reachable in this tick's
   * recovery snapshot and that worker's `GET /runners` answer does not list the row's `instanceId`.
   * An unreachable worker, a failed enumeration, or no snapshot at all is inconclusive and keeps
   * the row (logged with a `reason`); such a row was already counted by the recovery verdict pass.
   * Before #241 the predicate was "no Redis record", which destroyed the only durable record of
   * every runner on the cluster during a Redis flush.
   *
   * #328 guard (kept as belt-and-braces): when Redis returns *no* instance records at all while
   * the ledger has rows, every row would look orphaned at once. That is not leakage but divergence:
   * Redis state itself is gone (the #241 signature — a flush, a restart without persistence, a
   * failover to an empty replica), so the step refuses to prune anything and publishes the refusal
   * once per episode, reusing #286's mass-divergence notion (D1) — same counter family, same event
   * reason, same episode set — so the row-side guard and the runner-side sweep cannot disagree. It
   * clears by itself as soon as instance records reappear; with recovery wired, the adoptions
   * upstream are what make them reappear.
   *
   * Interaction with `handleDeadWorkers` (documented, not special-cased): a Redis flush erases the
   * worker heartbeats too, so `discoverWorkers()` rescans nothing, `checkHeartbeats()` marks the
   * still-registered workers OFFLINE and `handleDeadWorkers` removes them — but it cannot delete
   * instance rows through that path, because `getAllInstances()` is empty. A *partial* outage
   * (heartbeats expire while instance keys survive) is a different scenario, not this one.
   */
  private async reconcileInstanceTable(snapshot?: RecoverySnapshot): Promise<void> {
    if (!this.instanceRepository) return;

    const [pgInstances, redisInstances] = await Promise.all([
      this.instanceRepository.findAll(),
      this.lifecycle.getAllInstances(),
    ]);

    // Empty ledger: nothing to guard or heal — today's behaviour (a legitimately empty cluster must
    // never be blocked, and a legitimately drained one must keep draining).
    if (pgInstances.length === 0) return;

    // #328 mass-divergence guard (D1): Redis holds no instance records at all while the durable
    // ledger has rows — the #241 signature. Every row "orphaned" at once is divergence, not
    // leakage; prune nothing. Same notion, counter and episode semantics as the runner sweep's
    // refusal (`reconcileUnclaimedRunners`): the two cannot disagree.
    if (redisInstances.length === 0) {
      // Per tick (a per-tick fact), same counter as the sweep's refusal, distinct label.
      reconciliationUnclaimedRunnersTotal.inc({ action: 'refused_row_guard' });
      this.logger.error(
        {
          instanceCount: pgInstances.length,
          instanceIds: pgInstances.map((r) => r.instanceId),
          modelNames: [...new Set(pgInstances.map((r) => r.modelName))],
        },
        'Refusing to prune instance rows: the control plane holds no instance records at all (mass divergence — see #241)',
      );
      // Once per episode, not per tick: the reserved key participates in the same episode set.
      if (!this.massDivergenceReported.has(INSTANCE_TABLE_EPISODE_KEY)) {
        this.massDivergenceReported.add(INSTANCE_TABLE_EPISODE_KEY);
        await this.publishClusterEvent({
          type: ClusterEventType.RUNNER_ORPHANED,
          timestamp: new Date().toISOString(),
          message:
            'Instance rows retained while the control plane holds no instance records — refusing wholesale prune (mass-divergence guard, #241)',
          data: {
            reason: 'mass-divergence',
            instanceIds: pgInstances.map((r) => r.instanceId),
            modelNames: [...new Set(pgInstances.map((r) => r.modelName))],
          },
        });
      }
      return;
    }

    // Records exist again: the row-side episode is over, so a later divergence is re-reported (the
    // sweep's "past the guard" clear is the precedent).
    this.massDivergenceReported.delete(INSTANCE_TABLE_EPISODE_KEY);

    // #241: no snapshot means no evidence — the recovery step was not wired, or it failed this
    // tick. Deleting on "Redis has no record" is exactly the destructive behaviour this issue
    // removes, so every row is retained and the reason is logged once.
    if (!snapshot) {
      this.logger.warn(
        { instanceCount: pgInstances.length },
        'Instance-row prune skipped: no recovery snapshot this tick (recovery not wired or its step failed) — rows retained',
      );
      return;
    }

    const redisIds = new Set(redisInstances.map((i) => i.instanceId));

    for (const row of pgInstances) {
      if (redisIds.has(row.instanceId)) continue;
      const evidence = row.workerId === null ? undefined : snapshot.get(row.workerId);
      const provenAbsent =
        evidence !== undefined &&
        evidence.reachable &&
        evidence.runners !== null &&
        !evidence.runners.some((runner) => runner.instanceId === row.instanceId);
      if (!provenAbsent) {
        // Inconclusive is never evidence (the #286 rule): keep the row and say why.
        this.logger.warn(
          {
            instanceId: row.instanceId,
            modelName: row.modelName,
            workerId: row.workerId,
            reason: keepReason(row.workerId, evidence),
          },
          'Kept instance row: no positive evidence that its runner is gone',
        );
        continue;
      }
      try {
        await this.instanceRepository.delete(row.instanceId);
        this.logger.info(
          { instanceId: row.instanceId, modelName: row.modelName },
          'Pruned orphaned instance row (no matching Redis state)',
        );
      } catch (err) {
        this.logger.error(
          {
            instanceId: row.instanceId,
            modelName: row.modelName,
            err: err instanceof Error ? err.message : String(err),
          },
          'Failed to prune orphaned instance row',
        );
      }
    }
  }

  /**
   * Heal the opposite direction of `reconcileInstanceTable`: a Redis instance whose logical
   * model has no Postgres `models` row at all. This happens when a model Delete (or Stop) leaves
   * an instance behind after its teardown fails partway through — `stopModel`'s catch transitions
   * the instance to ERROR (never reaching `removeInstance`) before rethrowing, but the model-level
   * cleanup proceeds regardless (isolated per-instance, see `teardownInstance`), so the model row
   * (and, via CASCADE, its Postgres instance row) is gone while the Redis key and VRAM reservation
   * survive. Left alone, the orphan resurfaces the deleted model in `GET /models` (state ERROR)
   * forever. Every deploy path creates the Postgres `models` row before the Redis instance
   * (`routes/models.ts` — `modelRepository.create` runs before `deployFromRecord`'s
   * `lifecycle.createInstance`), and a synchronous deploy failure rolls back in the same order
   * (Redis instance removed inside `deployFromRecord`'s catch before the model row is deleted by
   * its caller) — so a Redis instance can never legitimately exist ahead of its model row *at any
   * single instant*. But this method's two reads are not a single instant: reading both stores
   * concurrently (`Promise.all`) would let an unrelated, in-flight deploy interleave between them
   * — its Postgres row could commit and its Redis instance be written entirely inside the window
   * between the two reads, in either order relative to them, producing a false orphan (a live,
   * mid-deploy instance reaped out from under a deploy that is still running). To make the
   * instantaneous write-ordering invariant above actually apply to a two-read comparison, the reads
   * must be sequential and ordered opposite to the writes: Redis (the *last*-written store) first,
   * then Postgres (the *first*-written store) second. Any instance observed in the Redis read has
   * necessarily had its model row committed *before* that Redis write, i.e. before the Redis read
   * even started — so the later Postgres read, which starts after the Redis read completes, is
   * guaranteed to see it. Belt-and-braces: a per-candidate `findByName` re-check immediately before
   * reaping catches the row even if this ordering invariant is ever broken by future code.
   *
   * Round-3 review (#157, Medium): dropping the Redis record here is not just bookkeeping — it's
   * also the last chance to terminate the runner process. `teardownInstance` (routes/models.ts)
   * already attempts this itself and retains the record on a non-404 failure specifically so this
   * method gets another shot; when `createWorkerClient` is wired, each candidate's `stopRunner` is
   * best-effort re-attempted before its record is dropped, and a non-404 failure here skips the
   * whole cleanup for that candidate (record retained, retried next tick) rather than dropping the
   * bookkeeping while the process stays alive and VRAM stays held.
   */
  private async reapOrphanedInstances(): Promise<void> {
    if (!this.modelRepository) return;
    const modelRepository = this.modelRepository;

    const allInstances = await this.lifecycle.getAllInstances();
    const allModels = await modelRepository.findAll();
    const modelNames = new Set(allModels.map((m) => m.name));
    const orphans = allInstances.filter((i) => !modelNames.has(i.modelName));

    for (const instance of orphans) {
      try {
        // Re-check right before reaping: closes the race even if a deploy's model row committed
        // after the sequential reads above but before we get here.
        const stillOrphaned = (await modelRepository.findByName(instance.modelName)) === null;
        if (!stillOrphaned) {
          this.logger.debug(
            { modelName: instance.modelName, instanceId: instance.instanceId },
            'Skipping reap: model row now exists (race with concurrent deploy)',
          );
          continue;
        }

        // Round-3 review (Medium): before dropping this orphan's record, best-effort terminate
        // its runner process — teardownInstance's own reap can fail non-404 and retain the
        // record for exactly this step to retry, and reconciliation was previously the dead end
        // where that retained record silently vanished next tick with the process still alive.
        // Runner fate for the drop below (#286): only the branch that reached the worker can
        // claim a stop; the two "drop anyway" shapes are audited.
        let disposition: RunnerDisposition = instance.runnerId
          ? 'worker-unreachable'
          : 'not-dispatched';
        if (instance.workerId && instance.runnerId && this.createWorkerClient) {
          const worker = this.workerPool.getWorker(instance.workerId);
          if (worker) {
            try {
              await this.createWorkerClient(worker.managementUrl).stopRunner(instance.runnerId);
              disposition = 'runner-stopped';
            } catch (stopErr) {
              if (stopErr instanceof WorkerHttpError && stopErr.status === 404) {
                // Already gone — fall through to the usual cleanup below.
                disposition = 'runner-stopped';
              } else {
                this.logger.warn(
                  {
                    modelName: instance.modelName,
                    instanceId: instance.instanceId,
                    workerId: instance.workerId,
                    err: stopErr instanceof Error ? stopErr.message : String(stopErr),
                  },
                  'Failed to reap orphan runner process — retaining record for retry next tick',
                );
                continue;
              }
            }
          } else {
            this.logger.debug(
              {
                modelName: instance.modelName,
                instanceId: instance.instanceId,
                workerId: instance.workerId,
              },
              'Cannot reap orphan runner process; worker not in pool — dropping record anyway',
            );
          }
        }

        this.memoryBudget.releaseInstanceReservations(instance.instanceId);
        if (instance.runnerHost && instance.runnerPort) {
          await this.routingMap.removeEndpoint(
            instance.modelName,
            instance.runnerHost,
            instance.runnerEnginePort ?? instance.runnerPort,
          );
        }
        await this.lifecycle.removeInstance(instance.modelName, instance.instanceId, disposition);
        this.logger.info(
          { modelName: instance.modelName, instanceId: instance.instanceId },
          'Reaped orphaned Redis instance with no matching model row',
        );
      } catch (err) {
        this.logger.error(
          {
            modelName: instance.modelName,
            instanceId: instance.instanceId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Failed to reap orphaned instance',
        );
      }
    }
  }

  /** #328: clear every worker-keyed divergence episode entry, preserving the instance-table guard's
   * reserved key. The sweep's clear paths (no reachable workers / nothing unclaimed / past the
   * guard) speak only to the runner-side episode: after a Redis flush the worker pool empties every
   * tick, and a wholesale clear here would un-arm the row-side key mid-episode and re-publish its
   * event every tick. The reserved key is armed and cleared only by `reconcileInstanceTable`. */
  private clearRunnerDivergenceEpisode(): void {
    for (const key of this.massDivergenceReported) {
      if (key !== INSTANCE_TABLE_EPISODE_KEY) this.massDivergenceReported.delete(key);
    }
  }

  /**
   * Runner→instance reconciliation (#286): the only direction that can recover a runner whose
   * instance record is already gone. Every other step here is record-driven; this one asks each
   * reachable worker what it is actually hosting and stops what the control plane cannot account
   * for.
   *
   * Safety design (a bad predicate here would kill serving models):
   * - only workers that are not OFFLINE are probed — same reachability rule as
   *   reconcileMissingRunners (see its docblock); a worker that cannot answer is inconclusive,
   *   never evidence;
   * - a runner whose `instanceId` matches ANY record or Postgres ledger row is claimed and never
   *   touched — a retained STOPPED/ERROR record still means the control plane knows the process
   *   exists, and a surviving ledger row means #241 is recovering it;
   * - mass-divergence refusal: with nothing claimed at all (no Redis records *and* no ledger rows),
   *   Redis state itself is evidently gone (the #241 signature) and reaping would stop every
   *   serving model. Refuse, publish one event per affected worker per episode (not per tick — the
   *   refusal is recounted every cycle, the red row is not repeated);
   * - two-tick confirmation: a transient delete racing a dispatch is a seconds-scale phenomenon,
   *   a leak is permanent. Reaping on the second consecutive observation costs one interval and
   *   removes the whole class of race-kill;
   * - bounded work per cycle: at most UNCLAIMED_REAP_MAX_PER_CYCLE reaps, and the confirmation
   *   map only holds keys observed this tick — a worker advertising a huge registry cannot turn
   *   one tick into an unbounded stop loop or unbounded leader memory (#286 review);
   * - the Postgres ledger is never touched: an unclaimed runner has no record to delete by
   *   construction, and reconcileInstanceTable owns Redis→Postgres pruning.
   */
  private async reconcileUnclaimedRunners(snapshot?: RecoverySnapshot): Promise<void> {
    if (!this.createWorkerClient) return;
    const createWorkerClient = this.createWorkerClient;

    const workers = this.workerPool
      .getAllWorkers()
      .filter((w) => w.status !== WorkerStatus.OFFLINE);
    if (workers.length === 0) {
      this.unclaimedRunnerTicks.clear();
      this.clearRunnerDivergenceEpisode();
      return;
    }

    // Strict: a partially-read record set would make live runners look unclaimed, and this read
    // decides what gets killed. A per-key read failure rejects, so the tick's safeStep aborts with
    // no reap instead of acting on a set it could not fully read (#286 review).
    const live = await this.lifecycle.getAllInstances({ strict: true });
    // #241 (D1 item 3): the claimed set is Redis records ∪ Postgres ledger rows. A live runner whose
    // durable row survived is being recovered — never leaked — even while its adoption is deferred.
    const rows = (await this.instanceRepository?.findAll()) ?? [];
    const claimed = new Set([
      ...live.map((i) => i.instanceId),
      ...rows.map((row) => row.instanceId),
    ]);
    const observed = new Set<string>();
    const perWorker: Array<{
      workerId: string;
      managementUrl: string;
      unclaimed: RunnerSummary[];
    }> = [];

    for (const worker of workers) {
      const probed = snapshot?.get(worker.workerId);
      let runners: RunnerSummary[];
      if (probed && !probed.reachable) {
        // The recovery pass already probed this worker and it could not answer. Re-asking would
        // only add a second failing request per tick to an unreachable worker.
        this.logger.warn(
          { workerId: worker.workerId, reason: 'probe-failed' },
          'Runner enumeration failed — skipping unclaimed-runner sweep for this worker',
        );
        continue;
      }
      if (probed?.runners != null) {
        // Reuse the tick's single enumeration instead of a second `GET /runners`.
        runners = probed.runners;
      } else {
        try {
          runners = await createWorkerClient(worker.managementUrl).listRunners();
        } catch (err) {
          // Inconclusive: the worker is not OFFLINE but could not answer. Never reap on a failed
          // probe (reapOrphanedInstances / reconcileMissingRunners share this rule).
          this.logger.warn(
            {
              workerId: worker.workerId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Runner enumeration failed — skipping unclaimed-runner sweep for this worker',
          );
          continue;
        }
      }
      const unclaimed = runners.filter((r) => !claimed.has(r.instanceId));
      for (const runner of unclaimed) observed.add(`${worker.workerId}:${runner.instanceId}`);
      if (unclaimed.length > 0) {
        perWorker.push({
          workerId: worker.workerId,
          managementUrl: worker.managementUrl,
          unclaimed,
        });
      }
    }

    // Entries not observed this tick are dropped: a runner that disappeared (or whose worker
    // became unreachable) must re-earn its confirmation window.
    for (const key of [...this.unclaimedRunnerTicks.keys()]) {
      if (!observed.has(key)) this.unclaimedRunnerTicks.delete(key);
    }

    const totalUnclaimed = perWorker.reduce((sum, w) => sum + w.unclaimed.length, 0);
    if (totalUnclaimed === 0) {
      this.clearRunnerDivergenceEpisode();
      return;
    }

    if (claimed.size === 0) {
      // Mass divergence: the control plane holds neither records nor ledger rows, so nothing can
      // account for anything (with rows present, nothing is unclaimed by construction). Clear the
      // confirmation counters so a post-recovery reap still needs two fresh observations.
      this.unclaimedRunnerTicks.clear();
      for (const { workerId, unclaimed } of perWorker) {
        // The refusal is counted per tick (it is a per-tick fact), but the event is published once
        // per worker per divergence episode: a long-lived #241 state must not add one red row per
        // worker on every interval.
        reconciliationUnclaimedRunnersTotal.inc({ action: 'refused_runner_sweep' });
        this.logger.error(
          {
            workerId,
            runnerIds: unclaimed.map((r) => r.runnerId),
            instanceIds: unclaimed.map((r) => r.instanceId),
          },
          'Refusing to reap unclaimed runners: the control plane holds neither instance records nor ledger rows (mass divergence — see #241)',
        );
        if (this.massDivergenceReported.has(workerId)) continue;
        this.massDivergenceReported.add(workerId);
        await this.publishClusterEvent({
          type: ClusterEventType.RUNNER_ORPHANED,
          workerId,
          timestamp: new Date().toISOString(),
          message:
            'Unclaimed runners detected while the control plane holds no instance records or ledger rows — refusing to reap (mass-divergence guard, #241)',
          data: {
            reason: 'mass-divergence',
            runnerIds: unclaimed.map((r) => r.runnerId),
            modelNames: [...new Set(unclaimed.map((r) => r.modelName))],
          },
        });
      }
      return;
    }

    // Past the guard: the divergence has cleared, so a later episode is reported again.
    this.clearRunnerDivergenceEpisode();

    let reapBudget = UNCLAIMED_REAP_MAX_PER_CYCLE;
    let deferred = 0;
    for (const { workerId, managementUrl, unclaimed } of perWorker) {
      for (const runner of unclaimed) {
        const key = `${workerId}:${runner.instanceId}`;
        const ticks = (this.unclaimedRunnerTicks.get(key) ?? 0) + 1;
        this.unclaimedRunnerTicks.set(key, ticks);
        if (ticks < UNCLAIMED_REAP_CONFIRM_TICKS) {
          this.logger.info(
            { workerId, runnerId: runner.runnerId, instanceId: runner.instanceId, ticks },
            'Unclaimed runner observed — awaiting confirmation before reaping',
          );
          continue;
        }
        if (reapBudget === 0) {
          // Confirmed but out of budget: the counter stays armed, so this is reaped next cycle.
          // Counted, then summarised once below — a hostile registry must not flood the log either.
          deferred++;
          continue;
        }
        reapBudget--;

        try {
          await createWorkerClient(managementUrl).stopRunner(runner.runnerId);
        } catch (err) {
          if (!(err instanceof WorkerHttpError && err.status === 404)) {
            // Leave the counter armed (= confirm threshold) and retry next tick: the runner is
            // still listed, so the divergence is self-healing.
            this.logger.warn(
              {
                workerId,
                runnerId: runner.runnerId,
                instanceId: runner.instanceId,
                err: err instanceof Error ? err.message : String(err),
              },
              'Failed to stop unclaimed runner — retrying next tick',
            );
            continue;
          }
          // 404 = already gone; fall through and account it as reaped.
        }

        this.unclaimedRunnerTicks.delete(key);
        reconciliationUnclaimedRunnersTotal.inc({ action: 'reaped' });
        this.logger.info(
          { workerId, runnerId: runner.runnerId, instanceId: runner.instanceId },
          'Stopped leaked runner with no control-plane instance record',
        );
        this.notifications
          ?.createNotification({
            title: 'Leaked runner stopped',
            description: `${runner.modelName} (${runner.instanceId}) was running on ${workerId} with no control-plane record`,
            variant: 'warning',
            source: { type: 'worker', name: workerId },
          })
          .catch(() => {});
        await this.publishClusterEvent({
          type: ClusterEventType.RUNNER_ORPHANED,
          modelName: runner.modelName,
          workerId,
          timestamp: new Date().toISOString(),
          message: `Leaked runner ${runner.runnerId} stopped (no instance record)`,
          data: {
            runnerId: runner.runnerId,
            instanceId: runner.instanceId,
            modelName: runner.modelName,
            reason: 'unclaimed',
          },
        });
      }
    }

    if (deferred > 0) {
      this.logger.warn(
        { deferred, maxPerCycle: UNCLAIMED_REAP_MAX_PER_CYCLE },
        'Unclaimed-runner reap budget exhausted — deferring the rest to the next cycle',
      );
    }
  }

  /**
   * Runner-level reconciliation (#166): catch instances whose record still claims a runner that
   * the hosting worker no longer runs. Worker-level reconciliation (handleDeadWorkers) only sees
   * the worker's heartbeat — a worker that restarts blank under the same `workerId` stays
   * ONLINE, so a ghost ACTIVE instance on it would otherwise linger as "running" (and burn the
   * full drain timeout when stopped) until the worker finally goes OFFLINE. This step probes
   * the runner itself via the worker management API (`GET /runners/{runnerId}`) and reaps
   * instances whose runner is absent.
   *
   * Probing policy (liveness-only — no state/health assertions, so a healthy worker + live
   * runner is never flagged):
   * - worker OFFLINE or not in the pool → never probe here; handleDeadWorkers (this tick) or
   *   later ticks own OFFLINE workers. Keeps the two paths from double-cleaning the same
   *   instance and from racing each other.
   * - worker reachable, probe 404 → runner genuinely absent → full reap (same cleanup as
   *   handleDeadWorkers).
   * - worker reachable, probe failed (network / 5xx) → inconclusive (the worker API is up but
   *   something is wrong asking it) → skip, retry next tick. Reaping on a failed probe would
   *   kill genuinely live instances during a blip.
   * - instance without a `runnerId` (fresh STARTING whose startRunner has not returned yet) →
   *   skip: there is nothing to address the probe by, and the address would appear on its own
   *   once the runner is up.
   * - STARTING instances additionally get a grace window (`missingRunnerProbeGraceSecs`): a
   *   long cold-start with the worker momentarily unreachable must not be killed on the first
   *   tick after STARTING; ACTIVE instances are reaped on the first confirmed miss — a
   *   confirmed-miss ACTIVE instance serves nothing, so waiting only prolongs the wrong
   *   dashboard state.
   */
  private async reconcileMissingRunners(): Promise<void> {
    if (!this.createWorkerClient) return;
    const createWorkerClient = this.createWorkerClient;

    const allInstances = await this.lifecycle.getAllInstances();
    const candidates = allInstances.filter((i) => {
      if (!i.runnerId || !i.workerId) return false;
      if (i.state !== ModelLifecycleState.ACTIVE && i.state !== ModelLifecycleState.STARTING) {
        return false;
      }
      const worker = this.workerPool.getWorker(i.workerId);
      // OFFLINE / unknown workers are the dead-worker path's jurisdiction — see doc comment.
      if (!worker || worker.status === WorkerStatus.OFFLINE) return false;
      return true;
    });
    if (candidates.length === 0) return;

    const graceMs = this.config.missingRunnerProbeGraceSecs * 1000;
    const now = Date.now();

    for (const instance of candidates) {
      // Grace window for STARTING: a confirmed miss is only actionable once the start has had
      // its full deploy budget to be a problem (fresh cold-starts skip entirely until then).
      if (
        instance.state === ModelLifecycleState.STARTING &&
        now - new Date(instance.stateChangedAt).getTime() <= graceMs
      ) {
        continue;
      }

      try {
        const workerId = instance.workerId;
        const runnerId = instance.runnerId;
        // Re-narrow: the `candidates` filter above already excluded null workerId/runnerId, but
        // that narrowing does not survive the loop, so guard again before use.
        if (!workerId || !runnerId) continue;
        const worker = this.workerPool.getWorker(workerId)!;
        let present: boolean;
        try {
          present = await createWorkerClient(worker.managementUrl).getRunner(runnerId);
        } catch (probeErr) {
          // Inconclusive — the worker's management API answered (it is ONLINE) but the probe
          // itself failed. Treat "could not ask" as not-yet-confirmed and retry next tick.
          this.logger.warn(
            {
              modelName: instance.modelName,
              instanceId: instance.instanceId,
              workerId: instance.workerId,
              runnerId: instance.runnerId,
              err: probeErr instanceof Error ? probeErr.message : String(probeErr),
            },
            'Runner liveness probe failed — skipping reap, will retry next tick',
          );
          continue;
        }
        if (present) continue;

        this.logger.warn(
          {
            modelName: instance.modelName,
            instanceId: instance.instanceId,
            workerId: instance.workerId,
            runnerId: instance.runnerId,
            state: instance.state,
          },
          'Runner no longer hosted by its worker — reaping instance record',
        );

        await this.lifecycle.transition(
          instance.modelName,
          instance.instanceId,
          ModelLifecycleState.ERROR,
          {
            errorMessage: `Runner ${instance.runnerId} no longer hosted by worker ${instance.workerId}`,
          },
        );
        if (instance.runnerHost && instance.runnerPort) {
          await this.routingMap.removeEndpoint(
            instance.modelName,
            instance.runnerHost,
            instance.runnerEnginePort ?? instance.runnerPort,
          );
        }
        await refreshModelRoutingState(this.lifecycle, this.routingMap, instance.modelName);
        // The probe above answered 404: the worker does not host this runner (#286).
        await this.lifecycle.removeInstance(
          instance.modelName,
          instance.instanceId,
          'runner-absent',
        );
        await this.instanceRepository?.delete(instance.instanceId);
        this.memoryBudget.releaseInstanceReservations(instance.instanceId);
        reconciliationMissingRunnersTotal.inc();
        this.logger.info(
          {
            modelName: instance.modelName,
            instanceId: instance.instanceId,
            workerId: instance.workerId,
            runnerId: instance.runnerId,
          },
          'Removed instance whose runner is missing on a live worker',
        );
        this.notifications
          ?.createNotification({
            title: 'Model failed — runner lost',
            description: `${instance.modelName} (${instance.instanceId}) on ${instance.workerId}`,
            variant: 'danger',
            source: { type: 'model', name: instance.modelName },
          })
          .catch(() => {});
      } catch (err) {
        // Per-instance isolation: one failed cleanup must not stop the rest of the tick — and
        // the instance stays for the next tick, so a transient Redis error is self-healing.
        this.logger.error(
          {
            modelName: instance.modelName,
            instanceId: instance.instanceId,
            workerId: instance.workerId,
            runnerId: instance.runnerId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Failed to handle instance with missing runner',
        );
      }
    }
  }

  /**
   * Reap instances of a worker that vanished before discovery ever saw it (#403).
   *
   * `handleDeadWorkers` owns workers that made it into the pool and then lost their heartbeat. A
   * worker that deregistered (or whose `info` key lapsed while no control plane was running) is in
   * no pool at all, so every other reap step — all of which require a pool member — leaves its
   * ACTIVE and STARTING instances immortal: stop/delete answer `worker <id> is unknown`, the stale
   * endpoint 502s, and the ledger row never clears. An instance of a proven-vanished worker is
   * orphaned in any of those states; in-pool OFFLINE and null-worker instances stay excluded.
   * Proven vanished means both at once: absent from this tick's pool AND from this tick's
   * *completed* `info` key scan, for `workerVanishedAfterTicks` consecutive proving ticks.
   *
   * Ownership, not the proof counter, is what finishes an interrupted teardown.
   * Every instance this path selects as a candidate — ACTIVE or STARTING, non-null `workerId`,
   * worker unobserved — is claimed in `vanishedInstanceOwners` before any fallible or destructive
   * step, and stays claimed through later state changes, through a follower tick (which clears
   * only the proof counter), through a failed scan and through a transiently unreadable inventory
   * read. The last is bounded: `getAllInstances` is tolerant, so an owned instance missing from a
   * read is retried for `MAX(3, workerVanishedAfterTicks)` consecutive misses before ownership is
   * dropped — one tolerant miss is not evidence another path retired the record (#286). An owned
   * instance that is in ERROR is retried immediately instead of re-earning a window the absence
   * already proved: that
   * is the shape a cleanup failing after its own ERROR write leaves. An ERROR instance is retired
   * **only** when this path owns it — one it selected earlier, one it wrote that ERROR for, or one
   * `recoverStuckInstances` deferred here instead of timing it out. A pre-existing ERROR row is
   * never adopted: the rows `handleDeadWorkers` retains per #241 are the common case (that path ran
   * while the worker was still in the pool, so this one never selected them), and they stay with
   * `reconcileInstanceTable`.
   *
   * A follower tick clears the counter: the reap is leader-only, so a follower tick restarts the
   * window — the proofs on either side of it cannot be chained, and a re-promoted leader re-earns
   * the whole window (while keeping the ownership of a teardown already in flight). A positive
   * observation invalidates the proof *before* any fallible read: a worker this tick can see
   * registered cannot be reaped even if the instance inventory read then throws.
   *
   * One departure announcement spans continuous absence across both paths. `handleDeadWorkers`
   * claims the worker when it publishes its own WORKER_LEFT (even if a per-instance cleanup failed);
   * this path publishes WORKER_LEFT and the "Worker lost" notification only for a worker not
   * already claimed, then claims it. The claim is dropped for any worker a tick observes registered
   * again, so a genuine re-departure is announced once more. A worker with an instance still
   * orphaned publishes nothing until every instance was retired, and one hidden by a tolerant
   * inventory read (a sibling record unreadable this tick) keeps its ownership and retries — the
   * absence continues either way.
   *
   * The proof set comes from the scan's KEYS, never its parsed payloads (#286): a worker whose
   * info blob is malformed is still registered. `undefined` (the step threw) and `ok: false` (the
   * scan could not complete) are "no evidence" and break the chain — a Redis outage must never
   * reap the cluster, and neither break acts on anything while ownership survives. In-pool OFFLINE
   * workers stay `handleDeadWorkers`' case, so the two cleanup paths never touch the same instance.
   *
   * The cleanup mirrors handleDeadWorkers and additionally deletes the Postgres ledger row. That
   * is a deliberate departure from the `No instanceRepository.delete here (#241)` rule there (which
   * stays intact for the dead-worker path): that rule protects a *presumptively* dead worker — a
   * missing heartbeat has no grace and a flush empties every key at once, so its rows must survive
   * for re-adoption — while this path only acts on a worker whose own registration key has been
   * absent for N consecutive completed scans. A failed delete leaves the Redis record gone and the
   * row present; the row is then kept by whichever guard owns the shape: the #328 mass-divergence
   * guard when Redis holds no instance records at all, otherwise the #241 inconclusive rule in
   * `reconcileInstanceTable` (the worker is in no pool, so no snapshot entry proves it absent).
   * Both are the conservative direction — this path never forces that prune.
   */
  private async reapVanishedWorkerInstances(
    discovery: DiscoveryOutcome | undefined,
  ): Promise<void> {
    if (discovery?.ok !== true) {
      // A thrown (undefined) or uncompleted scan is no evidence: break every proof chain. The
      // ownership map deliberately survives — a partially completed teardown must not be forgotten
      // just because this tick could not prove anything, and no path acts on a failed scan.
      this.vanishedWorkerTicks.clear();
      return;
    }

    // Observed = this tick's pool (any status: an OFFLINE member belongs to handleDeadWorkers)
    // ∪ the completed scan's key-derived worker ids.
    const observed = this.observedWorkerIds(discovery);

    // Invalidate proof on a positive observation *before any fallible read*: a worker this tick can
    // see registered cannot be proven vanished, and a later inventory failure must not preserve a
    // window a successful read would have reset.
    for (const workerId of [...this.vanishedWorkerTicks.keys()]) {
      if (observed.has(workerId)) this.vanishedWorkerTicks.delete(workerId);
    }
    for (const [instanceId, workerId] of [...this.vanishedInstanceOwners]) {
      if (observed.has(workerId)) {
        this.vanishedInstanceOwners.delete(instanceId);
        this.vanishedOwnerMissTicks.delete(instanceId);
      }
    }

    const instanceRepository = this.instanceRepository;
    if (!instanceRepository) {
      // An unwired ledger repository disables the path outright: the cleanup must delete the row,
      // and without that it would only leave behind the immortal row this step exists to retire.
      return;
    }

    const allInstances = await this.lifecycle.getAllInstances();
    const candidates = allInstances.filter((instance) => {
      if (instance.workerId === null || observed.has(instance.workerId)) return false;
      if (
        instance.state === ModelLifecycleState.ACTIVE ||
        instance.state === ModelLifecycleState.STARTING
      ) {
        return true;
      }
      // An ERROR instance joins only when this path selected it (or wrote that ERROR) earlier:
      // ownership, not the worker's proof counter, separates the teardown's own residue — and an
      // overdue start `recoverStuckInstances` deferred here — from a pre-existing ERROR row the
      // dead-worker path retains (#241). A counter-based rule would adopt those rows: a worker that
      // died while pooled was never seen by this path, yet later ticks count its absence.
      return (
        instance.state === ModelLifecycleState.ERROR &&
        this.vanishedInstanceOwners.get(instance.instanceId) === instance.workerId
      );
    });

    // Claim every candidate *before* any fallible or destructive step: from here on the cleanup is
    // this path's, and a follower tick or a failed scan can only reset the proof counter.
    for (const instance of candidates) {
      this.vanishedInstanceOwners.set(instance.instanceId, instance.workerId!);
    }

    // Counter and ownership hygiene (mirrors the unclaimed-runner sweep): a worker with no candidate
    // this tick must re-earn its confirmation window. An owned instance the read does not return is
    // *not* immediately evidence that another path retired it: `getAllInstances` is tolerant (a
    // failed per-key GET is skipped and a null pipeline batch yields `[]`), so one miss can be an
    // unreadable record whose next read would retry (#286's "absence of knowledge" rule). Keep the
    // ownership over a bounded grace and drop it only once the instance has been absent from that
    // many consecutive completed reads; the floor of 3 keeps the retry window at least as wide as
    // the proof window even when an operator lowers `workerVanishedAfterTicks` to 1 or 2.
    const candidateWorkers = new Set(candidates.map((instance) => instance.workerId!));
    const readableWorkerByInstance = new Map<string, string | null>();
    for (const instance of allInstances) {
      readableWorkerByInstance.set(instance.instanceId, instance.workerId);
    }
    const ownerMissGrace = Math.max(3, this.config.workerVanishedAfterTicks);
    for (const workerId of [...this.vanishedWorkerTicks.keys()]) {
      if (!candidateWorkers.has(workerId)) this.vanishedWorkerTicks.delete(workerId);
    }
    for (const [instanceId, workerId] of [...this.vanishedInstanceOwners]) {
      const readableWorker = readableWorkerByInstance.get(instanceId);
      if (readableWorker !== undefined) {
        // Readable this tick. Under the same vanished worker it is a candidate and the ownership
        // stands; under another worker the record was re-adopted elsewhere, so it is no longer
        // this teardown's residue.
        if (readableWorker !== workerId) this.vanishedInstanceOwners.delete(instanceId);
        this.vanishedOwnerMissTicks.delete(instanceId);
        continue;
      }
      const misses = (this.vanishedOwnerMissTicks.get(instanceId) ?? 0) + 1;
      if (misses >= ownerMissGrace) {
        // Absent from that many consecutive completed reads: another path retired the record (or it
        // never existed), so there is nothing left for this teardown to finish.
        this.vanishedInstanceOwners.delete(instanceId);
        this.vanishedOwnerMissTicks.delete(instanceId);
        continue;
      }
      this.vanishedOwnerMissTicks.set(instanceId, misses);
    }
    if (candidates.length === 0) return;

    const byWorker = new Map<string, typeof candidates>();
    for (const instance of candidates) {
      const workerId = instance.workerId!;
      const list = byWorker.get(workerId);
      if (list) list.push(instance);
      else byWorker.set(workerId, [instance]);
    }

    for (const [workerId, instances] of byWorker) {
      const ticks = (this.vanishedWorkerTicks.get(workerId) ?? 0) + 1;
      this.vanishedWorkerTicks.set(workerId, ticks);
      const armed = ticks >= this.config.workerVanishedAfterTicks;

      let attempted = 0;
      let cleaned = 0;
      let failed = 0;
      for (const instance of instances) {
        // The window arms the worker's whole candidate set. An instance this path itself left in
        // ERROR is retried immediately instead: its worker's absence is already proven, and the
        // only thing a follower tick or a failed scan cleared is this leader's proof counter.
        const immediateRetry =
          this.vanishedInstanceOwners.get(instance.instanceId) === workerId &&
          instance.state === ModelLifecycleState.ERROR;
        if (!armed && !immediateRetry) continue;
        attempted += 1;
        try {
          // An instance already in ERROR needs no transition — the lifecycle table allows no
          // ERROR → ERROR edge, and re-writing the state would only add a failure mode. This is
          // the shape left by a cleanup that failed after its ERROR write, or by a start that
          // timed out before the window closed; the rest of the sequence finishes the teardown.
          if (instance.state !== ModelLifecycleState.ERROR) {
            await this.lifecycle.transition(
              instance.modelName,
              instance.instanceId,
              ModelLifecycleState.ERROR,
              { errorMessage: `Worker ${workerId} is no longer registered` },
            );
          }
          // Remove only this instance's endpoint — other instances of the same model on a live
          // worker must keep serving traffic. removeEndpoint no-ops if the instance never had an
          // endpoint registered (e.g. it died mid-STARTING).
          if (instance.runnerHost && instance.runnerPort) {
            await this.routingMap.removeEndpoint(
              instance.modelName,
              instance.runnerHost,
              instance.runnerEnginePort ?? instance.runnerPort,
            );
          }
          await refreshModelRoutingState(this.lifecycle, this.routingMap, instance.modelName);
          await this.lifecycle.removeInstance(
            instance.modelName,
            instance.instanceId,
            'worker-unreachable',
          );
          this.memoryBudget.releaseInstanceReservations(instance.instanceId);
          // Deliberate #241 departure — see the method docblock. Optional-chain-free because the
          // repository was narrowed at the top of this method.
          await instanceRepository.delete(instance.instanceId);
          reconciliationDeadWorkersTotal.inc();
          // The teardown is complete for this instance: nothing is left to retry.
          this.vanishedInstanceOwners.delete(instance.instanceId);
          this.vanishedOwnerMissTicks.delete(instance.instanceId);
          cleaned += 1;
          this.logger.info(
            { modelName: instance.modelName, instanceId: instance.instanceId, workerId },
            'Removed instance of a vanished worker',
          );
        } catch (err) {
          // Per-instance isolation: one failed cleanup must not stop the rest of the tick, and
          // the instance stays owned for the next tick, so a transient store error is self-healing.
          failed += 1;
          this.logger.error(
            {
              modelName: instance.modelName,
              instanceId: instance.instanceId,
              workerId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Failed to handle instance of a vanished worker',
          );
        }
      }

      if (failed > 0) {
        // Partial (or zero) success is not an episode: an instance of this worker is still
        // orphaned, so the absence continues rather than ending and recurring. Once armed, keep the
        // counter at the threshold so the next tick retries at once, and claim nothing towards
        // operators — the worker-loss event is owed to the whole absence, not to the instances that
        // happened to clean up first.
        if (armed) this.vanishedWorkerTicks.set(workerId, this.config.workerVanishedAfterTicks);
        this.logger.warn(
          { workerId, cleanedInstances: cleaned, failedInstances: failed },
          'Failed to clean up every instance of a vanished worker — retrying on the next reconciliation tick',
        );
        continue;
      }

      if (attempted < instances.length) {
        // Not armed for the rest of the worker's candidates yet — only the owned-ERROR retry acted.
        // The window keeps its own count; nothing is claimed either way.
        if (attempted === 0) {
          this.logger.info(
            { workerId, instanceIds: instances.map((i) => i.instanceId), ticks },
            'Worker absent from a completed discovery scan — awaiting confirmation before reaping its instances',
          );
        }
        continue;
      }

      const pendingInstances = this.ownedInstanceCount(workerId);
      if (pendingInstances > 0) {
        // A sibling selected on an earlier tick is not in this tick's (tolerant) inventory read:
        // an unreadable or transiently absent record, never proof that it is gone. The absence
        // continues, so keep the counter at the threshold and claim nothing.
        this.vanishedWorkerTicks.set(workerId, this.config.workerVanishedAfterTicks);
        this.logger.warn(
          { workerId, cleanedInstances: cleaned, pendingInstances },
          'Vanished-worker cleanup is still pending for instances selected on an earlier tick — retrying on the next reconciliation tick',
        );
        continue;
      }

      // The episode ends here — every instance of the worker was cleaned — so a recurrence needs N
      // fresh proving ticks. One WORKER_LEFT and one notification per continuous absence: the
      // dead-worker path may already have announced this departure (it claims the id, and this
      // path never publishes a duplicate).
      this.vanishedWorkerTicks.delete(workerId);
      if (this.announcedWorkerDepartures.has(workerId)) {
        this.logger.info(
          { workerId },
          'Worker departure already announced for this absence — skipping the duplicate event',
        );
        continue;
      }
      this.announcedWorkerDepartures.add(workerId);

      await this.publishClusterEvent({
        type: ClusterEventType.WORKER_LEFT,
        workerId,
        timestamp: new Date().toISOString(),
        message: `Worker ${workerId} is no longer registered`,
      });
      this.notifications
        ?.createNotification({
          title: 'Worker lost',
          description: `Worker ${workerId} left the cluster`,
          variant: 'warning',
          source: { type: 'worker', name: workerId },
        })
        .catch(() => {});
    }
  }

  /** Worker ids a tick can see registered: the pool (any status) ∪ a completed scan's keys. */
  private observedWorkerIds(discovery: DiscoveryOutcome | undefined): Set<string> {
    const observed = new Set<string>(discovery?.ok === true ? discovery.workerIds : []);
    for (const worker of this.workerPool.getAllWorkers()) observed.add(worker.workerId);
    return observed;
  }

  /** #403: a worker a tick observes registered is not absent, so its previous departure no longer
   * suppresses the next one. Runs before either cleanup path acts, so an announcement made later in
   * the same tick keeps its claim. */
  private clearObservedDepartureAnnouncements(discovery: DiscoveryOutcome | undefined): void {
    if (this.announcedWorkerDepartures.size === 0) return;
    const observed = this.observedWorkerIds(discovery);
    for (const workerId of [...this.announcedWorkerDepartures]) {
      if (observed.has(workerId)) this.announcedWorkerDepartures.delete(workerId);
    }
  }

  /** Instances of `workerId` whose teardown this path owns but has not completed. */
  private ownedInstanceCount(workerId: string): number {
    let count = 0;
    for (const owner of this.vanishedInstanceOwners.values()) {
      if (owner === workerId) count += 1;
    }
    return count;
  }

  /**
   * Resolve POST /runners transport failures by the stable control-plane instance id. Capacity
   * stays held during the full deploy grace only when the worker reports ABSENT: an early 404
   * could merely mean the worker has not entered its handler yet. READY is explicitly stopped as
   * soon as it is discoverable; FAILED (a retained failed launch, #288) is stopped and reaped
   * immediately, since nothing more can arrive for the instance; STARTING and inconclusive probes
   * remain for the next tick.
   */
  private async recoverAmbiguousStarts(): Promise<void> {
    if (!this.createWorkerClient) return;
    const graceMs = this.config.missingRunnerProbeGraceSecs * 1000;
    const now = Date.now();
    const candidates = (await this.lifecycle.getAllInstances()).filter(
      (instance) =>
        instance.state === ModelLifecycleState.ERROR &&
        instance.runnerStartAmbiguous === true &&
        instance.workerId !== null,
    );

    for (const instance of candidates) {
      try {
        const worker = this.workerPool.getWorker(instance.workerId!);
        if (!worker || worker.status === WorkerStatus.OFFLINE) continue;
        const client = this.createWorkerClient(worker.managementUrl);
        const lookup = await client.getRunnerByInstance(instance.instanceId);
        if (lookup.status === 'starting') continue;
        // A retained failed launch is definitive: the worker's launch already failed and its
        // process could not be confirmed stopped, so nothing more can arrive for this instance and
        // it may still hold VRAM. Stop it and reap now — the absent grace does not apply — so a
        // restart cannot be admitted onto memory the zombie still occupies (#288).
        if (lookup.status === 'failed') {
          try {
            await client.stopRunner(lookup.runnerId);
          } catch (err) {
            if (!(err instanceof WorkerHttpError && err.status === 404)) throw err;
          }
        }
        if (
          lookup.status === 'absent' &&
          now - new Date(instance.stateChangedAt).getTime() <= graceMs
        ) {
          continue;
        }
        if (lookup.status === 'ready') {
          try {
            await client.stopRunner(lookup.runnerId);
          } catch (err) {
            if (!(err instanceof WorkerHttpError && err.status === 404)) throw err;
          }
        }

        if (instance.runnerHost && instance.runnerPort) {
          await this.routingMap.removeEndpoint(
            instance.modelName,
            instance.runnerHost,
            instance.runnerEnginePort ?? instance.runnerPort,
          );
        }
        await this.lifecycle.removeInstance(
          instance.modelName,
          instance.instanceId,
          lookup.status === 'ready' || lookup.status === 'failed'
            ? 'runner-stopped'
            : 'runner-absent',
        );
        await this.instanceRepository?.delete(instance.instanceId);
        this.memoryBudget.releaseInstanceReservations(instance.instanceId);
        await refreshModelRoutingState(this.lifecycle, this.routingMap, instance.modelName);
        this.logger.info(
          {
            modelName: instance.modelName,
            instanceId: instance.instanceId,
            workerId: instance.workerId,
            recoveredStatus: lookup.status,
          },
          'Reconciled ambiguous runner start',
        );
      } catch (err) {
        this.logger.warn(
          {
            modelName: instance.modelName,
            instanceId: instance.instanceId,
            workerId: instance.workerId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Ambiguous runner start remains unresolved; retaining capacity for retry',
        );
      }
    }
  }

  private async refreshMetrics(): Promise<void> {
    const allInstances = await this.lifecycle.getAllInstances();
    const stateCounts = new Map<string, number>();
    for (const state of Object.values(ModelLifecycleState)) {
      stateCounts.set(state, 0);
    }
    for (const instance of allInstances) {
      stateCounts.set(instance.state, (stateCounts.get(instance.state) ?? 0) + 1);
    }
    for (const [state, count] of stateCounts) {
      // Counts are now per-instance rather than per-logical-model (#120): a model with two ACTIVE
      // replicas contributes 2 to the ACTIVE count, not 1.
      modelsTotal.set({ state }, count);
    }

    // Oldest instance per state (#341). `models_total` is the count; this is the time dimension a
    // "stuck in STARTING for 15 minutes" alert needs. An unparseable `stateChangedAt` contributes
    // no age (nothing honest to report) rather than pretending the instance is brand new.
    const now = Date.now();
    const stateAges = new Map<string, number>();
    for (const instance of allInstances) {
      const changedAt = Date.parse(instance.stateChangedAt);
      if (Number.isNaN(changedAt)) continue;
      const ageSeconds = Math.max(0, (now - changedAt) / 1000);
      stateAges.set(instance.state, Math.max(stateAges.get(instance.state) ?? 0, ageSeconds));
    }
    for (const [state, ageSeconds] of stateAges) {
      instanceStateAge.set({ state }, ageSeconds);
    }

    const allWorkers = this.workerPool.getAllWorkers();
    const statusCounts = new Map<string, number>();
    for (const status of Object.values(WorkerStatus)) {
      statusCounts.set(status, 0);
    }
    for (const worker of allWorkers) {
      statusCounts.set(worker.status, (statusCounts.get(worker.status) ?? 0) + 1);
    }
    for (const [status, count] of statusCounts) {
      workersTotal.set({ status }, count);
    }

    const allBudgets = this.memoryBudget.getAllBudgets();
    // Series this pass wants (#254): workerId → device indexes. The diff against
    // emittedDeviceSeries below turns "no longer emitted" into an explicit removal — the gauge
    // keeps the last value forever otherwise, so a departed worker or a stale budget would leave
    // phantom VRAM in /metrics and in the Prometheus-scraped /api/metrics/memory and
    // /api/metrics/memory-history views (a removed series stops being scraped).
    const desired = new Map<string, Set<string>>();
    // Devices that reported a `kvCache` block this pass (#341), same diff-then-remove discipline.
    const desiredPool = new Map<string, Set<string>>();
    for (const budget of allBudgets) {
      // A stale budget is absent telemetry (same treatment as the pool-pressure evaluator): its
      // figures may be minutes old, so its series are dropped rather than frozen.
      if (budget.stale) continue;
      for (const device of budget.devices) {
        const deviceIndex = String(device.deviceIndex);
        deviceMemoryBytes.set(
          { worker_id: budget.workerId, device_index: deviceIndex, state: 'total' },
          device.totalBytes,
        );
        deviceMemoryBytes.set(
          { worker_id: budget.workerId, device_index: deviceIndex, state: 'used' },
          device.usedBytes,
        );
        deviceMemoryBytes.set(
          { worker_id: budget.workerId, device_index: deviceIndex, state: 'available' },
          device.availableBytes,
        );
        let deviceIndexes = desired.get(budget.workerId);
        if (!deviceIndexes) {
          deviceIndexes = new Set();
          desired.set(budget.workerId, deviceIndexes);
        }
        deviceIndexes.add(deviceIndex);

        // Only a device that reports a pool gets pool series: `kvCache` absent means absent, not
        // zero, so a feature-off cluster exports nothing and the pool-pressure alert stays silent.
        if (device.kvCache === undefined) continue;
        for (const state of POOL_BYTES_STATES) {
          poolBytes.set(
            { worker_id: budget.workerId, device_index: deviceIndex, state },
            device.kvCache[POOL_BYTES_FIELDS[state]],
          );
        }
        let poolDeviceIndexes = desiredPool.get(budget.workerId);
        if (!poolDeviceIndexes) {
          poolDeviceIndexes = new Set();
          desiredPool.set(budget.workerId, poolDeviceIndexes);
        }
        poolDeviceIndexes.add(deviceIndex);
      }
    }
    for (const [workerId, deviceIndexes] of this.emittedDeviceSeries) {
      const stillDesired = desired.get(workerId);
      for (const deviceIndex of deviceIndexes) {
        if (!stillDesired?.has(deviceIndex)) {
          this.clearDeviceSeries(workerId, deviceIndex);
        }
      }
    }
    for (const [workerId, deviceIndexes] of this.emittedPoolSeries) {
      const stillDesired = desiredPool.get(workerId);
      for (const deviceIndex of deviceIndexes) {
        if (!stillDesired?.has(deviceIndex)) {
          this.clearPoolSeries(workerId, deviceIndex);
        }
      }
    }
    // A state whose last instance left drops its age series; otherwise a drained state keeps
    // aging forever and the stuck-state alert fires on a state nobody is in.
    for (const state of this.emittedInstanceStateAge) {
      if (!stateAges.has(state)) {
        instanceStateAge.remove({ state });
      }
    }
    // Swapped last: a throw above leaves the previous maps, so the next pass re-diffs from them and
    // the removals it missed still happen (removing an absent series is a no-op).
    this.emittedDeviceSeries = desired;
    this.emittedPoolSeries = desiredPool;
    this.emittedInstanceStateAge = new Set(stateAges.keys());
  }

  /** Drop every series this gauge emitted for one worker/device (#254). Removing an already
   * absent series is a silent no-op in prom-client, so retries and repeat ticks are safe. */
  private clearDeviceSeries(workerId: string, deviceIndex: string): void {
    for (const state of DEVICE_MEMORY_STATES) {
      deviceMemoryBytes.remove({ worker_id: workerId, device_index: deviceIndex, state });
    }
  }

  /** Drop every pool series this gauge emitted for one worker/device (#341). */
  private clearPoolSeries(workerId: string, deviceIndex: string): void {
    for (const state of POOL_BYTES_STATES) {
      poolBytes.remove({ worker_id: workerId, device_index: deviceIndex, state });
    }
  }

  private async publishClusterEvent(event: ClusterEvent): Promise<void> {
    try {
      await this.redis.publish(this.clusterEventsChannel, JSON.stringify(event));
    } catch (err) {
      this.logger.error(
        { eventType: event.type, err: err instanceof Error ? err.message : String(err) },
        'Failed to publish cluster event',
      );
    }
  }

  /** #449 — leader-only sampling of measured NVML footprints by weights location.
   * Per ACTIVE instance with measured, fresh, runner-scope attribution: sum
   * runnerScopeBytesOnDevice across deviceIndices, then upsert into memory_profiles
   * keyed by normalized weights path. Failures are non-fatal (safeStep swallows them). */
  private async sampleMemoryProfiles(): Promise<void> {
    if (!this.memoryProfileStore) return;
    const instances = await this.lifecycle.getAllInstances();
    const store = this.memoryProfileStore;
    for (const inst of instances) {
      if (inst.state !== ModelLifecycleState.ACTIVE) continue;
      const deviceIndices = inst.deviceIndices;
      if (!deviceIndices || deviceIndices.length === 0) continue;
      const workerId = inst.workerId;
      if (!workerId) continue;
      const budget = this.memoryBudget.getWorkerBudget(workerId);
      if (!budget) continue;
      if (!isMeasured(budget) || budget.stale) continue;
      let observedBytes = 0;
      let found = false;
      for (const idx of deviceIndices) {
        const bytes = runnerScopeBytesOnDevice(budget.instanceMeasurements, inst.instanceId, idx);
        if (bytes !== undefined) {
          observedBytes += bytes;
          found = true;
        }
      }
      if (!found || observedBytes === 0) continue;
      // Prefer the launch-time weights path recorded on the instance record itself.
      // This closes the PUT-vs-/start race: a stopped model can be edited to a new path,
      // then started from the pre-edit row — without this, A's bytes would be written
      // under B's key and GREATEST would make it permanent. The model row is kept
      // as fallback for legacy instances that predate the field.
      const launchWeightsPath =
        typeof inst.launchWeightsPath === 'string' && inst.launchWeightsPath.length > 0
          ? normalizeWeightsPath(inst.launchWeightsPath)
          : null;
      let weightsPath: string;
      let deviceType: string;
      let runnerType: string;
      let engineArgs: string[] | null;
      let tensorParallel: number;
      if (launchWeightsPath) {
        weightsPath = launchWeightsPath;
        const md = await this.modelRepository?.findByName(inst.modelName);
        // Use the authoritative per-model qualifiers from the model row
        // (runnerType/engineArgs/tensorParallel/deviceType can change config
        // even while an instance is running), but never re-derive the path.
        deviceType =
          md?.deviceType ??
          budget.devices.find((d) => deviceIndices.includes(d.deviceIndex))?.deviceType ??
          'unknown';
        runnerType = md?.runnerType ?? 'unknown';
        engineArgs = md?.engineArgs ?? null;
        tensorParallel = md?.tensorParallel ?? 1;
        if (!md || runnerType === 'unknown') continue;
      } else {
        const md = await this.modelRepository?.findByName(inst.modelName);
        if (!md) continue;
        weightsPath = normalizeWeightsPath(md.modelPath);
        deviceType =
          md.deviceType ??
          budget.devices.find((d) => deviceIndices.includes(d.deviceIndex))?.deviceType ??
          'unknown';
        runnerType = md.runnerType;
        engineArgs = md.engineArgs;
        tensorParallel = md.tensorParallel ?? 1;
      }
      const deviceCount = deviceIndices.length;
      const live = await this.lifecycle.getInstance(inst.modelName, inst.instanceId);
      if (!live || live.state !== ModelLifecycleState.ACTIVE) continue;
      if (
        launchWeightsPath &&
        typeof live.launchWeightsPath === 'string' &&
        live.launchWeightsPath.length > 0 &&
        normalizeWeightsPath(live.launchWeightsPath) !== weightsPath
      )
        continue;
      await store.upsertSample({
        weightsPath,
        runnerType,
        engineArgs,
        tensorParallel,
        deviceType,
        deviceCount,
        observedBytes,
        measuredAt: new Date(),
      });
    }
  }

  private isActiveOrTransitional(state: ModelLifecycleState): boolean {
    return state !== ModelLifecycleState.STOPPED && state !== ModelLifecycleState.ERROR;
  }
}
