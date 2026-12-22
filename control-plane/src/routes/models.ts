import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import {
  ClusterEventType,
  ModelImportExistingPolicy,
  ModelImportMode,
  ModelLifecycleState,
} from '@sardeenz/types';

import type { RouteDeps } from './deps.js';
import {
  ControlPlaneError,
  StateConflictError,
  type ImportBlocker,
  type ImportValidationError,
} from '../errors.js';
import { wakeClaimFailuresTotal } from '../health/metrics.js';
import { isContainedIn } from '../utils/path-containment.js';
import { normalizeWeightsPath } from '../utils/normalize-weights-path.js';
import {
  assertModelNameRoutableForProtocol,
  assertValidModelName,
  MODEL_NAME_PATTERN,
} from '../utils/model-name.js';
import { assertValidInstanceId } from '../utils/instance-id.js';
import { assertValidImportId } from '../utils/import-id.js';
import {
  assertedActor,
  buildMoveAuditParams,
  buildSystemAuditLine,
  MOVE_ACTION_NAME,
  SYSTEM_ACTOR_PREFIX,
} from '../utils/audit-log.js';
import type { ModelRecord } from '../services/model-repository.js';
import {
  buildModelExportDocument,
  serializeModelExportDocument,
} from '../services/model-export.js';
import {
  parseModelImportDocument,
  type NormalizedImportEntry,
} from '../services/model-import-document.js';
import type { ModelImportExecutor } from '../services/model-import.js';
import type {
  MoveInitiator,
  MoveStartInput,
  MoveStartResult,
} from '../services/move-initiation.js';
import {
  deriveAggregateState,
  type InstanceState,
  type RunnerDisposition,
} from '../services/model-lifecycle.js';
import { refreshModelRoutingState } from '../services/sleep-wake.js';
import { validateModelPath } from '../services/weights-validation.js';
import { coLocationGroup, type CoLocationContext } from '../services/placement.js';
import type { EvictionCandidate } from '../services/eviction.js';
import { WorkerHttpError, type WorkerClient } from '../clients/worker.js';

interface DeployBody {
  modelName: string;
  runnerType: string;
  modelPath: string;
  requiredMemory: number;
  deviceType?: string;
  tensorParallel?: number;
  engineConfig?: Record<string, unknown>;
  engineArgs?: string[];
  runtimeModule?: string;
  servedModelName?: string;
  displayName?: string;
  pinned?: boolean;
  allowCoLocation?: boolean;
  allowUnsafeWeights?: boolean;
  allowAutoMove?: boolean;
}

type UpdateModelBody = Omit<DeployBody, 'modelName' | 'tensorParallel' | 'pinned'> & {
  tensorParallel: number;
  pinned: boolean;
  allowCoLocation: boolean;
  allowUnsafeWeights: boolean;
};

interface MoveBody {
  targetWorkerId: string;
  targetDeviceIndices: number[];
}

interface DeleteModelRouteWithOptionalForceQueryParameter {
  Params: { modelName: string };
  Querystring: { force?: boolean | string };
}

interface StopModelRouteWithOptionalForceQueryParameter {
  Params: { modelName: string };
  Querystring: { force?: boolean | string };
}

// Mirrors the worker-agent contract's runtimeModule pattern; it becomes a SIF filename segment.
const RUNTIME_MODULE_PATTERN = /^[A-Za-z0-9_.-]+$/;

// engineArgs sanity caps (#126 review) — generous enough for any real vLLM invocation while
// bounding the payload the control plane accepts and forwards to a worker.
const MAX_ENGINE_ARGS_COUNT = 128;
const MAX_ENGINE_ARG_LENGTH = 512;

/**
 * Wording stored in an import operation for an *unexpected* failure. The operation ledger is
 * served to `admin-readonly` readers on every replica (and persists for 24 h), so raw exception
 * text (connection strings, paths, constraint names) never enters it: the full error is logged
 * server-side and the operator correlates it by request id.
 */
const IMPORT_OPERATION_FAILED = 'operation failed; see control-plane logs';

/**
 * Wording stored in an import DELETE operation whose runner teardown could not be confirmed
 * (matrix row 21). Fixed text: the shared ledger is admin-readonly-visible, so the raw worker
 * error stays in the route's log line.
 */
const TEARDOWN_UNCONFIRMED = 'runner teardown could not be confirmed';

// STARTING is deliberately stoppable: teardown resolves the worker's pending runner by instanceId
// and cancels its retained launch handle. PENDING remains excluded because placement/reclamation
// may still be running without a worker target. ERROR is included because sleepWake.stopModel knows
// how to settle it (see VALID_TRANSITIONS in model-lifecycle.ts).
const STOPPABLE_STATES: ReadonlySet<ModelLifecycleState> = new Set([
  ModelLifecycleState.STARTING,
  ModelLifecycleState.ACTIVE,
  ModelLifecycleState.SLEEPING,
  ModelLifecycleState.ERROR,
]);

// Delete is rejected from these transient states (M10 decision, #140): every one has
// fire-and-forget background work in flight (deploy/start/wake orchestration, sleep drain,
// or a running stop) that no synchronous teardown can cancel — deleting would release the
// VRAM reservation and the lifecycle key while startRunner still completes on the worker,
// orphaning a runner holding VRAM the budget counts as free. The complement — ACTIVE,
// SLEEPING, STOPPED, ERROR — is deletable with 202: stopModel settles ERROR/SLEEPING/ACTIVE
// via VALID_TRANSITIONS, and a STOPPED record carries no live process.
const TRANSIENT_FOR_DELETE: ReadonlySet<ModelLifecycleState> = new Set([
  ModelLifecycleState.PENDING,
  ModelLifecycleState.DRAINING,
  ModelLifecycleState.STOPPING,
]);

/** Mint a fresh instance identity. Control-plane-assigned, no coordination needed (ADR-019 §0). */
function mintInstanceId(): string {
  return `inst-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stop one instance's runner, clear its Redis lifecycle state, and delete its Postgres row.
 * Isolated: every failure is caught, logged with `context`, and never rethrown — a caller
 * fanning this out over several instances (via `Promise.allSettled`) is guaranteed that one
 * instance's teardown failure never aborts, or is even visible to, the others. Returns `true` on
 * success, `false` on failure (already logged) so the caller can count/report failures without
 * re-catching.
 *
 * On a non-404 `stopRunner` failure (or an unresolvable worker), the process is left running and
 * this function returns `false` with the Redis record retained. That retained record does not
 * strand the process forever: e.g. after Delete's unconditional model-row removal, it becomes an
 * orphan (Redis instance, no Postgres model row), and `ReconciliationService.reapOrphanedInstances`
 * now best-effort re-attempts `stopRunner` on it before dropping the record, rather than silently
 * dropping a still-live process's bookkeeping (round-3 review, #157).
 */
async function teardownInstance(
  app: FastifyInstance,
  deps: RouteDeps,
  modelName: string,
  instance: Pick<InstanceState, 'instanceId' | 'runnerHost' | 'runnerPort'>,
  context: string,
  requestId?: string,
): Promise<boolean> {
  try {
    const runnerClient =
      instance.runnerHost && instance.runnerPort
        ? deps.createRunnerClient(instance.runnerHost, instance.runnerPort, requestId)
        : null;
    // Grab workerId/runnerId up front — they survive stopModel's state transitions (it never
    // clears them), but reading them here rather than after keeps the "what do we need to reap
    // the process" and "did stopModel settle" concerns visually separate.
    const state = await deps.lifecycle.getInstance(modelName, instance.instanceId);
    let workerClient: WorkerClient | null = null;
    let runnerId = state?.runnerId ?? null;
    let runnerConfirmedAbsent = false;
    // Runner fate, stated by whichever branch below settles the process (#286). Required by
    // removeInstance so the audited dispositions can never be reached by accident.
    let disposition: RunnerDisposition;
    // A pending start has no runnerId persisted in Redis yet. Resolve it before the lifecycle
    // transition so Stop/Delete can cancel the worker's retained launch handle.
    if (state?.workerId && !runnerId) {
      const worker = deps.workerPool.getWorker(state.workerId);
      if (!worker) {
        app.log.warn(
          { modelName, instanceId: instance.instanceId, workerId: state.workerId },
          `${context}: cannot reap runner process; worker unknown`,
        );
        throw new Error(`worker ${state.workerId} is unknown`);
      }
      workerClient = deps.createWorkerClient(worker.managementUrl, requestId);
      const lookup = await workerClient.getRunnerByInstance(instance.instanceId);
      if (lookup.status === 'absent') runnerConfirmedAbsent = true;
      else runnerId = lookup.runnerId;
    }
    await deps.sleepWake.stopModel(modelName, instance.instanceId, runnerClient);

    // #157: stopModel only updates state/routing/budget — it never terminates the runner
    // process. Reap it here so every teardown path (delete, stop, instance-delete, eviction)
    // actually frees the VRAM the process holds.
    if (runnerId && state?.workerId) {
      if (!workerClient) {
        const worker = deps.workerPool.getWorker(state.workerId);
        if (!worker) {
          app.log.warn(
            { modelName, instanceId: instance.instanceId, workerId: state.workerId },
            `${context}: cannot reap runner process; worker unknown`,
          );
          throw new Error(`worker ${state.workerId} is unknown`);
        }
        workerClient = deps.createWorkerClient(worker.managementUrl, requestId);
      }
      try {
        await workerClient.stopRunner(runnerId);
      } catch (stopErr: unknown) {
        // The worker no longer tracks this runner (already exited and reaped) — not a
        // failure, the process is already gone. Typed status check (round-3 review, Low 1):
        // a response body that happens to contain the substring "returned 404" must not be
        // misclassified as this tolerated case.
        if (stopErr instanceof WorkerHttpError && stopErr.status === 404) {
          app.log.debug(
            { modelName, instanceId: instance.instanceId, runnerId },
            `${context}: runner already gone (404 from worker)`,
          );
        } else {
          throw stopErr;
        }
      }
      disposition = 'runner-stopped';
    } else if (runnerConfirmedAbsent) {
      app.log.debug(
        { modelName, instanceId: instance.instanceId },
        `${context}: worker confirms no live or in-progress runner`,
      );
      disposition = 'runner-absent';
    } else {
      app.log.warn(
        { modelName, instanceId: instance.instanceId },
        `${context}: cannot reap runner process; no runnerId (nothing dispatched yet — see #140)`,
      );
      // A record that claims a runner but no worker (the pre-#286 hole) is not 'not-dispatched':
      // something was dispatched, we just cannot reach it — audit it, and let the reverse sweep
      // find the runner by instanceId on whichever worker still reports it.
      disposition = state?.runnerId ? 'worker-unreachable' : 'not-dispatched';
    }

    await deps.lifecycle.removeInstance(modelName, instance.instanceId, disposition);
    await deps.instanceRepository.delete(instance.instanceId).catch(() => {});
    return true;
  } catch (err: unknown) {
    // stopModel deliberately settles STOPPING → STOPPED before this helper reaps the worker
    // process. If the reap is ambiguous, STOPPED would strand a retained lifecycle record and
    // make /start reject it forever. Reclassify it as an observable, reconcilable ERROR while
    // preserving its worker/device/runner bookkeeping.
    try {
      const retained = await deps.lifecycle.getInstance(modelName, instance.instanceId);
      if (retained?.state === ModelLifecycleState.STOPPED) {
        await deps.lifecycle.transition(modelName, instance.instanceId, ModelLifecycleState.ERROR, {
          errorMessage: `${context}: runner teardown could not be confirmed`,
        });
        await refreshModelRoutingState(deps.lifecycle, deps.routingMap, modelName);
      }
    } catch (stateErr) {
      app.log.warn(
        { err: stateErr, modelName, instanceId: instance.instanceId },
        `${context}: could not persist retained teardown error state`,
      );
    }
    app.log.error(
      { err, modelName, instanceId: instance.instanceId },
      `${context}: instance teardown failed`,
    );
    return false;
  }
}

/**
 * Assemble the CoLocationContext for one elastic opt-in placement (#276): the non-terminal
 * instance snapshot, the modelName → runnerType map, and the retained-hold sets per
 * (worker, device). Built only when record.allowCoLocation is true; absent context keeps
 * placement byte-identical to pre-#276 behavior.
 */
async function buildCoLocationContext(deps: RouteDeps): Promise<CoLocationContext> {
  const [instances, records] = await Promise.all([
    deps.lifecycle.getAllInstances(),
    deps.modelRepository.findAll(),
  ]);
  const runnerTypeByModel = new Map(records.map((r) => [r.name, r.runnerType]));
  const holdsByDevice = new Map<string, Set<string>>();
  for (const budget of deps.memoryBudget.getAllBudgets()) {
    for (const device of budget.devices) {
      const holders = deps.memoryBudget.getReservationHolders(budget.workerId, device.deviceIndex);
      if (holders.size === 0) continue;
      holdsByDevice.set(`${budget.workerId}:${device.deviceIndex}`, new Set(holders.keys()));
    }
  }
  return { instances, runnerTypeByModel, holdsByDevice };
}

/**
 * Per-device shortfall computation for the wake pre-check (#276). For each of the waking
 * instance's devices: shortfall = requiredPerDevice − (device.availableBytes + the waker's own
 * hold on that device). Adding the waker's hold back is the fix: sleep never released the
 * reservation (sleep keeps holds), so availableBytes already nets it out and the old
 * worker-wide sum compared the full requiredMemory against a figure that still contained the
 * waker's share — a phantom shortfall that evicted an innocent co-tenant. Legacy rows without
 * deviceIndices fall back to today's worker-wide check verbatim (deviceIndex null, full
 * requiredMemory).
 */
function wakeShortfalls(
  deps: RouteDeps,
  instance: InstanceState,
  requiredMemory: number,
): { deviceIndex: number | null; requiredBytes: number }[] {
  if (!instance.workerId) return [];
  const budget = deps.memoryBudget.getWorkerBudget(instance.workerId);
  const devices = budget?.devices ?? [];

  if (!instance.deviceIndices || instance.deviceIndices.length === 0) {
    const totalAvailable = devices.reduce((sum, d) => sum + d.availableBytes, 0);
    return totalAvailable < requiredMemory
      ? [{ deviceIndex: null, requiredBytes: requiredMemory }]
      : [];
  }

  const perDeviceRequired = requiredMemory / instance.deviceIndices.length;
  const shortfalls: { deviceIndex: number | null; requiredBytes: number }[] = [];
  for (const deviceIndex of instance.deviceIndices) {
    const device = devices.find((d) => d.deviceIndex === deviceIndex);
    const wakerHold =
      deps.memoryBudget
        .getReservationHolders(instance.workerId, deviceIndex)
        .get(instance.instanceId)?.bytes ?? 0;
    const available = (device?.availableBytes ?? 0) + wakerHold;
    if (available < perDeviceRequired) {
      shortfalls.push({ deviceIndex, requiredBytes: perDeviceRequired - available });
    }
  }
  return shortfalls;
}

/**
 * Victim selection for the wake pre-check, scoped per shortfall (#276): a real shortfall on
 * device D selects victims ONLY from the waker's device-D co-location group — worker-wide
 * victims would tear down a healthy co-tenant on a different device for a shortfall on D (the
 * same innocent-eviction class the per-device check exposed). ERROR instances with retained
 * holds on D (runnerStartAmbiguous zombies) join the group via the held ids. Legacy
 * (deviceIndex null) shortfalls keep the worker-wide scope verbatim. Victim sizing matches the
 * shortfall's unit: a per-device shortfall is compared against per-device figures
 * (requiredMemory / tensorParallel — a TP-T victim frees only its device share), the legacy
 * worker-wide shortfall against whole-model figures. Victims from several short devices are
 * unioned and deduped by instanceId, and the union is bounded by the operator's per-cycle cap
 * (`SARDEENZ_EVICTION_MAX_PER_CYCLE`) — the bound the pre-#276 single-call path had (each
 * per-device selectVictims call is capped internally, so without this slice a two-short-device
 * wake could tear down 2× the cap).
 */
function selectWakeVictims(
  deps: RouteDeps,
  instance: InstanceState,
  shortfalls: { deviceIndex: number | null; requiredBytes: number }[],
  allInstances: InstanceState[],
  pinnedModels: ReadonlySet<string>,
  memoryByModel: ReadonlyMap<string, number>,
  perDeviceMemoryByModel: ReadonlyMap<string, number>,
): EvictionCandidate[] {
  const workerId = instance.workerId ?? '';
  const victims = new Map<string, EvictionCandidate>();
  for (const shortfall of shortfalls) {
    let candidates = allInstances;
    if (shortfall.deviceIndex !== null) {
      const heldIds = new Set(
        deps.memoryBudget.getReservationHolders(workerId, shortfall.deviceIndex).keys(),
      );
      candidates = coLocationGroup(workerId, shortfall.deviceIndex, allInstances, heldIds);
    }
    const sizing = shortfall.deviceIndex === null ? memoryByModel : perDeviceMemoryByModel;
    const selected = deps.eviction.selectVictims(
      candidates,
      new Set(pinnedModels),
      shortfall.requiredBytes,
      new Set([workerId]),
      new Map(sizing),
    );
    for (const victim of selected) {
      victims.set(victim.instanceId, victim);
    }
  }
  return [...victims.values()].slice(0, deps.config.evictionMaxPerCycle);
}

/**
 * Process-local in-flight claim sets, created once per `registerModelRoutes` and shared between
 * the route handlers and `deployFromRecord`. Hoisted into one object (rather than left as closures)
 * so the launch pipeline can consult `deletingInFlight` — the model-DELETE claim — and refuse to
 * mint (or, mid-reclamation, dispatch) an instance for a model whose teardown is already
 * backgrounding, closing the launch-vs-delete race from the launch side (#173).
 */
interface RouteClaims {
  readonly stoppingInFlight: Set<string>;
  readonly instanceOpInFlight: Set<string>;
  readonly deletingInFlight: Set<string>;
  readonly movingInFlight: Set<string>;
  /** Add/start launch is between its snapshot and dispatch; a move cannot safely enter then. */
  readonly launchingInFlight: Set<string>;
  readonly modelLifecycleInFlight: Set<string>;
  readonly configurationUpdateInFlight: Set<string>;
}

interface DeployFromRecordOptions {
  /** Correlation id of the route's client request, threaded to the worker/runner calls (#342). */
  requestId?: string;
  fixedPlacement?: { workerId: string; deviceIndices: number[] };
  /** A move needs this promise; ordinary deployments remain fire-and-forget. */
  awaitDeployment?: boolean;
  /** The move that owns the claim may launch its own replacement. */
  allowMoveClaim?: boolean;
  /** Durable move ownership to verify immediately before dispatching a replacement runner. */
  moveOperationId?: string;
  /** Same-request POST only: its path was just validated with the full marker check. */
  skipWeightsValidation?: boolean;
}

/** Outcome of one awaited model removal (the DELETE route ignores it; the import executor reads it). */
interface RemoveModelResult {
  ok: boolean;
  /** The model was actually removed. */
  removed: boolean;
  previousState?: ModelLifecycleState;
  instanceCount?: number;
  reason?: 'transient-state' | 'operation-in-progress' | 'move-in-progress' | 'teardown-failed';
  /** The offending instance's state, when the refusal was a transient instance (#174). */
  state?: string;
  instanceId?: string;
  message?: string;
}

/** What a started removal reports immediately, plus the promise that settles it. */
interface ModelRemovalStart {
  previousState: ModelLifecycleState;
  /** STOPPED for the row-only path, STOPPING for a backgrounded teardown. */
  state: ModelLifecycleState;
  message: string;
  completion: Promise<RemoveModelResult>;
}

/**
 * Per-caller policies of the shared removal pipeline. The DELETE route keeps its historical
 * best-effort cleanup; the import executor opts into the stricter contract of matrix row 21.
 */
interface ModelRemovalOptions {
  /**
   * An unconfirmed runner teardown must retain the model row and fail the removal instead of
   * deleting the configuration: the import job may immediately recreate the same name, and a
   * process that might still be alive must not be replaced behind the operator's back. The
   * DELETE route does not set this (its 202 already answered and cleanup is best-effort).
   */
  retainRowOnTeardownFailure?: boolean;
}

/**
 * A refused removal, carrying both the wire blocker (preflight `details.blockers`) and the exact
 * `ControlPlaneError` the DELETE route has always thrown for that refusal. One reason string is
 * not enough to reproduce the route's distinct `details.reason` values, so the error travels
 * alongside.
 */
interface RemovalBlocker {
  blocker: ImportBlocker;
  error: ControlPlaneError;
}

/**
 * Runs the placement → reserve → transition → dispatch pipeline for a stored model record,
 * creating exactly one new instance identified by `instanceId`. Shared by `POST /api/v1/models`
 * (record just created, first instance), `POST /api/v1/models/:modelName/instances` (record
 * already has ≥0 other instances, this is an additional replica), and
 * `POST /api/v1/models/:modelName/start` (record already existed, zero instances). Owns only the
 * Redis instance state it creates — on synchronous failure it removes that Redis key, but never
 * touches the Postgres `models` row or other instances; the caller decides what happens to those.
 */
async function deployFromRecord(
  app: FastifyInstance,
  deps: RouteDeps,
  claims: RouteClaims,
  record: ModelRecord,
  instanceId: string,
  options: DeployFromRecordOptions = {},
): Promise<{
  instanceId: string;
  state: ModelLifecycleState;
  message: string;
  deployment?: Promise<void>;
}> {
  // #173: a model DELETE claims `deletingInFlight` synchronously, then backgrounds the teardown
  // over a snapshot of the model's instances. A launch dispatched into that window (add-instance,
  // start, or a same-named deploy) mints an instance the snapshot never saw, so its runner
  // survives the delete's model-row removal — the orphaned-runner race #140 set out to close,
  // reached from the launch side. Refuse before any Redis/budget state is created. This is the
  // top-of-pipeline guard shared by all three callers; the reclamation branch below re-checks
  // right before its (post-await) dispatch.
  const assertLaunchAllowed = (): void => {
    if (claims.deletingInFlight.has(record.name)) {
      throw ControlPlaneError.operationInProgress(
        record.name,
        'start a new instance for',
        'delete-in-progress',
        'a delete is already in progress',
      );
    }
    if (claims.movingInFlight.has(record.name) && !options.allowMoveClaim) {
      throw ControlPlaneError.operationInProgress(
        record.name,
        'start a new instance for',
        'move-in-progress',
        'a move is already in progress',
      );
    }
    if (claims.configurationUpdateInFlight.has(record.name)) {
      throw ControlPlaneError.operationInProgress(
        record.name,
        'start a new instance for',
        'configuration-update-in-progress',
        'a configuration update is in progress',
      );
    }
  };
  const assertMoveStillOwned = async (): Promise<void> => {
    if (!options.moveOperationId) return;
    const operation = await deps.lifecycle.getMoveOperation(record.name);
    if (operation?.operationId !== options.moveOperationId) {
      throw ControlPlaneError.operationInProgress(
        record.name,
        'start a move replacement for',
        'move-ownership-lost',
        'the durable move transaction is no longer owned by this request',
      );
    }
  };
  assertLaunchAllowed();

  // Re-checked here (not just at deploy time) so a stored modelPath that predates a narrowed
  // weightsDir, or that reached the table by any path other than the validated deploy route,
  // is still rejected before a runner is launched from it. This syntactic check runs for every
  // caller; the real-path re-check below adds existence and symlink resolution, and only the
  // same-request POST skips it, having just validated with the full marker check.
  if (!isContainedIn(record.modelPath, deps.config.weightsDir)) {
    throw ControlPlaneError.invalidRequest(
      `Model ${record.name} has a stored modelPath outside the weights directory`,
    );
  }
  // Real-path re-check at launch (ADR-032 amendment 2): a symlink inside the root that points
  // outside it fails here even though the syntactic check above passed. Existence is enforced
  // too (one retry absorbs CephFS attribute-cache lag); markers are deliberately authoring-time
  // only, so a directory whose marker files are not visible yet cannot block a wake — the
  // engine's own error is the honest one then.
  if (!options.skipWeightsValidation) {
    const weightsVerdict = await validateModelPath({
      modelPath: record.modelPath,
      weightsDir: deps.config.weightsDir,
      checkContents: false,
      allowUnmarked: true,
      logger: app.log,
    });
    if (weightsVerdict.outcome === 'refused') {
      throw ControlPlaneError.invalidRequest(weightsVerdict.message);
    }
  }

  if (record.requiredMemory === null || record.requiredMemory <= 0) {
    throw ControlPlaneError.invalidRequest(
      `Model ${record.name} has no stored requiredMemory; cannot start`,
    );
  }
  const requiredMemory = record.requiredMemory;
  const tensorParallel = record.tensorParallel;

  const runnerMeta = await deps.catalogService.resolveRunnerMetadata(record.runnerType);
  assertModelNameRoutableForProtocol(record.name, runnerMeta.protocol);

  let redisCreated = false;
  try {
    await deps.lifecycle.createInstance(
      record.name,
      instanceId,
      null,
      runnerMeta.protocol,
      normalizeWeightsPath(record.modelPath),
    );
    redisCreated = true;

    // Refresh budgets before the first placement, mirroring the eviction-retry path below.
    // In-memory budgets age up to a full reconciliation interval between refreshAll() runs, and
    // place() skips stale budgets — without this, a deploy landing late in the reconciliation
    // window can spuriously skip a healthy worker (or trigger an unnecessary eviction).
    await deps.memoryBudget.refreshAll();
    const workers = deps.workerPool.getAllWorkers();
    const budgets = new Map(deps.memoryBudget.getAllBudgets().map((b) => [b.workerId, b]));

    const placementRequest = {
      modelName: record.name,
      runnerType: record.runnerType,
      requiredMemory,
      deviceType: record.deviceType ?? undefined,
      tensorParallel,
      ...(record.allowCoLocation ? { allowCoLocation: true } : {}),
    };
    // Built only on opt-in: without a context the pipeline is byte-identical to pre-#276.
    const coLocationContext = record.allowCoLocation
      ? await buildCoLocationContext(deps)
      : undefined;

    const result = options.fixedPlacement
      ? deps.placement.placeFixed(
          placementRequest,
          options.fixedPlacement.workerId,
          options.fixedPlacement.deviceIndices,
          workers,
          budgets,
          coLocationContext,
        )
      : deps.placement.place(placementRequest, workers, budgets, coLocationContext);

    if (result) {
      for (const device of result.devices) {
        deps.memoryBudget.reserveCapacity(
          result.workerId,
          device.deviceIndex,
          instanceId,
          requiredMemory / tensorParallel,
          { coLocated: result.coLocated === true },
        );
      }

      await deps.lifecycle.transition(record.name, instanceId, ModelLifecycleState.STARTING, {
        workerId: result.workerId,
        deviceIndices: result.devices.map((d) => d.deviceIndex),
      });

      await deps.instanceRepository.create({
        instanceId,
        modelName: record.name,
        workerId: result.workerId,
        deviceIndices: result.devices.map((d) => d.deviceIndex),
      });

      // #173: the top-of-pipeline guard ran several awaits ago (catalog lookup, budget refresh,
      // transition, row insert) — a model DELETE landing in that window snapshots without this
      // instance and claims `deletingInFlight`. Re-check right before the fire-and-forget dispatch,
      // mirroring the reclamation branch below. Throwing routes through the outer catch, which
      // removes the Redis key and releases the reservation; the Postgres row is dropped here so
      // nothing outlives the 409 (the delete's CASCADE would catch it anyway).
      if (claims.deletingInFlight.has(record.name)) {
        await deps.instanceRepository.delete(instanceId).catch(() => {});
        throw ControlPlaneError.operationInProgress(
          record.name,
          'start a new instance for',
          'delete-in-progress',
          'a delete is already in progress',
        );
      }
      assertLaunchAllowed();
      // A leader handoff can remove an abandoned move record while the old request is between
      // placement and dispatch. Never create a runner after losing the durable transaction.
      await assertMoveStillOwned();

      const deployment = deps.deployOrchestration.deployModel({
        modelName: record.name,
        instanceId,
        workerId: result.workerId,
        runnerType: record.runnerType,
        modelPath: record.modelPath,
        requiredMemory,
        deviceType: record.deviceType ?? undefined,
        tensorParallel,
        engineConfig: record.engineConfig ?? undefined,
        engineArgs: record.engineArgs ?? undefined,
        runtimeModule: record.runtimeModule ?? undefined,
        servedModelName: record.servedModelName ?? undefined,
        allowUnsafeWeights: record.allowUnsafeWeights,
        protocol: runnerMeta.protocol,
        entrypoint: runnerMeta.entrypoint,
        devices: result.devices,
        isCancelled: () =>
          claims.stoppingInFlight.has(record.name) ||
          claims.deletingInFlight.has(record.name) ||
          claims.instanceOpInFlight.has(`${record.name}:${instanceId}`),
        ...(options.requestId ? { requestId: options.requestId } : {}),
        ...(options.moveOperationId ? { isStillOwner: () => deps.leaderElection.isLeader } : {}),
      });
      if (!options.awaitDeployment) {
        void deployment.catch((err: unknown) => {
          app.log.error(
            { err, modelName: record.name, instanceId },
            'Background deploy orchestration failed',
          );
        });
      }

      return {
        instanceId,
        state: ModelLifecycleState.STARTING,
        message: `Placed on worker ${result.workerId}`,
        deployment,
      };
    }

    if (options.fixedPlacement) {
      throw ControlPlaneError.placementFailed(
        record.name,
        'fixed-target-insufficient-capacity-or-incompatible',
      );
    }

    const eligibleWorkerIds = deps.placement.eligibleWorkerIds(placementRequest, workers);
    if (eligibleWorkerIds.size === 0) {
      throw ControlPlaneError.placementFailed(record.name, 'No worker with sufficient capacity');
    }

    const allInstances = await deps.lifecycle.getAllInstances();
    const inferenceTs = await deps.lifecycle.getLastInferenceTimestamps(
      allInstances.map((s) => s.modelName),
    );
    for (const s of allInstances) {
      s.lastInferenceAt = inferenceTs.get(s.modelName) ?? s.lastInferenceAt;
    }
    const allRecords = await deps.modelRepository.findAll();
    const pinnedModels = new Set(allRecords.filter((r) => r.pinned).map((r) => r.name));
    const memoryByModel = new Map(
      allRecords.filter((r) => r.requiredMemory !== null).map((r) => [r.name, r.requiredMemory!]),
    );

    const victims = deps.eviction.selectVictims(
      allInstances,
      pinnedModels,
      requiredMemory,
      eligibleWorkerIds,
      memoryByModel,
    );

    if (victims.length === 0) {
      throw ControlPlaneError.placementFailed(record.name, 'No worker with sufficient capacity');
    }

    const deployment = (async () => {
      try {
        const stopTimer = deps.eviction.startTimer();
        // Registry semantics: DB row for the *model* is kept; only the evicted instance's Redis
        // state and Postgres row are cleared (see #121, extended to instances by #120). Isolated
        // per victim (Promise.allSettled over teardownInstance, which never throws) so one
        // victim's teardown failure can't strand the others still holding VRAM the budget no
        // longer thinks is theirs to give — the capacity check below simply won't reclaim
        // whatever a failed teardown left behind.
        const results = await Promise.allSettled(
          victims.map(async (victim) => {
            const victimState = await deps.lifecycle.getInstance(
              victim.modelName,
              victim.instanceId,
            );
            const ok = await teardownInstance(
              app,
              deps,
              victim.modelName,
              {
                instanceId: victim.instanceId,
                runnerHost: victimState?.runnerHost ?? null,
                runnerPort: victimState?.runnerPort ?? null,
              },
              'Eviction (capacity reclamation)',
              options.requestId,
            );
            if (ok) deps.eviction.recordEviction('capacity');
            return ok;
          }),
        );
        stopTimer();

        const victimFailures = results.filter(
          (r) => r.status === 'rejected' || r.value === false,
        ).length;
        if (victimFailures > 0) {
          app.log.error(
            { modelName: record.name, victimFailures, totalVictims: victims.length },
            'Some eviction victims failed teardown during capacity reclamation',
          );
        }

        await deps.memoryBudget.refreshAll();
        const refreshedBudgets = new Map(
          deps.memoryBudget.getAllBudgets().map((b) => [b.workerId, b]),
        );
        const reclaimed = deps.placement.place(
          placementRequest,
          workers,
          refreshedBudgets,
          // Fresh post-teardown snapshot: the victims' holds are gone, so the guard must see
          // the current group — a stale context could keep headroom wrongly blocked (or open).
          record.allowCoLocation ? await buildCoLocationContext(deps) : undefined,
        );

        if (!reclaimed) {
          throw ControlPlaneError.placementFailed(
            record.name,
            'No worker with sufficient capacity after capacity reclamation',
          );
        }

        for (const device of reclaimed.devices) {
          deps.memoryBudget.reserveCapacity(
            reclaimed.workerId,
            device.deviceIndex,
            instanceId,
            requiredMemory / tensorParallel,
            { coLocated: reclaimed.coLocated === true },
          );
        }

        await deps.lifecycle.transition(record.name, instanceId, ModelLifecycleState.STARTING, {
          workerId: reclaimed.workerId,
          deviceIndices: reclaimed.devices.map((d) => d.deviceIndex),
        });

        await deps.instanceRepository.create({
          instanceId,
          modelName: record.name,
          workerId: reclaimed.workerId,
          deviceIndices: reclaimed.devices.map((d) => d.deviceIndex),
        });

        // #173: eviction + re-placement above spans several awaits, so a model DELETE may have
        // claimed `deletingInFlight` since the top-of-pipeline guard passed. Re-check right before
        // the fire-and-forget dispatch — the last point we can still avoid launching a runner the
        // in-flight delete's snapshot never saw. If claimed, release the reservation we just made
        // and settle the instance to ERROR (mirroring this block's own catch below, rather than
        // removing the Redis key: the delete's teardown + reconciliation reap the remnant, and a
        // remaining ERROR row is the same terminal, deletable state that catch produces). Skip the
        // dispatch.
        if (claims.deletingInFlight.has(record.name)) {
          deps.memoryBudget.releaseInstanceReservations(instanceId);
          await deps.lifecycle.transition(record.name, instanceId, ModelLifecycleState.ERROR, {
            errorMessage: 'Deployment aborted: model delete in progress',
          });
          await refreshModelRoutingState(deps.lifecycle, deps.routingMap, record.name);
          app.log.warn(
            { modelName: record.name, instanceId },
            'Capacity reclamation aborted: model delete claimed mid-flight',
          );
          return;
        }
        assertLaunchAllowed();

        await deps.deployOrchestration.deployModel({
          modelName: record.name,
          instanceId,
          workerId: reclaimed.workerId,
          runnerType: record.runnerType,
          modelPath: record.modelPath,
          requiredMemory,
          deviceType: record.deviceType ?? undefined,
          tensorParallel,
          engineConfig: record.engineConfig ?? undefined,
          engineArgs: record.engineArgs ?? undefined,
          runtimeModule: record.runtimeModule ?? undefined,
          servedModelName: record.servedModelName ?? undefined,
          allowUnsafeWeights: record.allowUnsafeWeights,
          protocol: runnerMeta.protocol,
          entrypoint: runnerMeta.entrypoint,
          devices: reclaimed.devices,
          isCancelled: () =>
            claims.stoppingInFlight.has(record.name) ||
            claims.deletingInFlight.has(record.name) ||
            claims.instanceOpInFlight.has(`${record.name}:${instanceId}`),
          ...(options.requestId ? { requestId: options.requestId } : {}),
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        app.log.error(
          { err, modelName: record.name, instanceId },
          'Background capacity reclamation failed',
        );

        try {
          await deps.lifecycle.transition(record.name, instanceId, ModelLifecycleState.ERROR, {
            errorMessage: message,
          });
          await refreshModelRoutingState(deps.lifecycle, deps.routingMap, record.name);
        } catch {
          // Intentionally swallowed — do not mask the original error.
        }

        deps.notifications
          .createNotification({
            title: 'Model deployment failed',
            description: `${record.name}: ${message}`,
            variant: 'danger',
            source: { type: 'model', name: record.name },
          })
          .catch((notifyErr: unknown) => {
            app.log.debug(
              { err: notifyErr, modelName: record.name },
              'Failed to create failure notification',
            );
          });
      }
    })();

    return {
      instanceId,
      state: ModelLifecycleState.PENDING,
      message: 'Capacity reclamation in progress',
      deployment,
    };
  } catch (err) {
    if (redisCreated) {
      await deps.lifecycle
        .removeInstance(record.name, instanceId, 'not-dispatched')
        .catch(() => {});
    }
    // The direct-place branch above reserves capacity before the transition/instanceRepository
    // writes that can still throw synchronously here; release is idempotent and a no-op if this
    // instanceId never reserved anything (e.g. failure happened before placement even ran), so
    // it's safe to call unconditionally rather than tracking whether reserveCapacity ran.
    deps.memoryBudget.releaseInstanceReservations(instanceId);
    throw err;
  }
}

/** Build the InstanceDetail wire shape from an in-memory InstanceState plus its Postgres row. */
function toInstanceDetail(
  instance: InstanceState,
  createdAt: string | undefined,
  measuredByInstance: Map<string, number>,
): Record<string, unknown> {
  return {
    instanceId: instance.instanceId,
    state: instance.state,
    workerId: instance.workerId ?? undefined,
    deviceIndices: instance.deviceIndices ?? undefined,
    runnerEndpoint:
      instance.runnerHost && instance.runnerPort
        ? { host: instance.runnerHost, port: instance.runnerPort }
        : undefined,
    // Measured (NVML), not the configured requiredMemory — see ModelInfo.currentMemory. Absent
    // when this instance has no measurement.
    currentMemory: measuredByInstance.get(instance.instanceId) ?? undefined,
    stateChangedAt: instance.stateChangedAt ?? undefined,
    errorMessage: instance.errorMessage ?? undefined,
    createdAt: createdAt ?? instance.stateChangedAt,
  };
}

export function registerModelRoutes(app: FastifyInstance, deps: RouteDeps): void {
  // Model names with a Stop synchronously claimed but not yet backgrounded-complete. Closes the
  // double-Stop race: two concurrent Stop calls can both read the same settled state before
  // either mutates anything, since Stop's teardown is fully backgrounded and none of ACTIVE/
  // SLEEPING/ERROR has a uniform valid edge straight to STOPPING in VALID_TRANSITIONS (only
  // SLEEPING and DRAINING do — see model-lifecycle.ts), so a synchronous state transition can't
  // serve as the claim for all three. This in-process set does instead; it never touches
  // VALID_TRANSITIONS. Keyed on modelName (not instanceId) — a model-level Stop claims the whole
  // model, since it acts on every instance at once. Only the leader instance runs mutating
  // routes, so per-process state is sufficient — no cross-instance coordination needed.
  const stoppingInFlight = new Set<string>();

  // Same race, instance-scoped: two concurrent DELETE/sleep/wake calls on one instance can both
  // read the same settled state before either mutates anything. Keyed on `${modelName}:
  // ${instanceId}` (not just instanceId) purely for readability in logs/errors — instanceId alone
  // is already globally unique. Shared across all three instance-scoped ops rather than one Set
  // per op: an instance can only be meaningfully doing one of delete/sleep/wake at a time, so
  // claiming across all three is the more conservative (and simpler) guard.
  const instanceOpInFlight = new Set<string>();

  // Model-delete analogue of stoppingInFlight (#140): closes the double-DELETE window — two
  // concurrent Deletes can both read the same settled state before either mutates anything,
  // since teardown is fully backgrounded. Keyed on modelName and held until the background
  // teardown completes. Deliberately a separate set from stoppingInFlight: Stop and Delete
  // are orthogonal operations that need only each exclude themselves.
  const deletingInFlight = new Set<string>();

  // Deploy-side per-model claim, symmetric to deletingInFlight (#171): closes the window in which
  // a new model's Postgres row exists but `deployFromRecord` has not yet created its Redis
  // instance. DELETE's record-only fast path (zero visible instances + a row) would otherwise
  // remove the row and return 202 in exactly that window, and the launch that follows would run a
  // runner with no model row. Held from before the row commit until `deployFromRecord` settles;
  // by then the Redis instance exists and DELETE's ordinary instance guards apply.
  const deployingInFlight = new Set<string>();

  // A move owns the model from replacement reservation until the old runner has been reaped.
  // The local set closes same-leader races; the durable MoveOperation fences a leader handoff.
  const movingInFlight = new Set<string>();
  const launchingInFlight = new Set<string>();
  const modelLifecycleInFlight = new Set<string>();
  const configurationUpdateInFlight = new Set<string>();

  // Bundle the three sets so the shared `deployFromRecord` pipeline can see `deletingInFlight`
  // (#173). The bare names above are still used directly by the route handlers in this closure.
  const claims: RouteClaims = {
    stoppingInFlight,
    instanceOpInFlight,
    deletingInFlight,
    movingInFlight,
    launchingInFlight,
    modelLifecycleInFlight,
    configurationUpdateInFlight,
  };
  const assertNoMove = async (modelName: string, action: string): Promise<void> => {
    const durableMove = await deps.lifecycle.getMoveOperation(modelName);
    // Re-read the process-local fence after the await: a concurrent request may have claimed it
    // while Redis was being queried.
    if (movingInFlight.has(modelName) || durableMove) {
      throw ControlPlaneError.operationInProgress(
        modelName,
        action,
        'move-in-progress',
        'a move is already in progress',
      );
    }
  };
  const clearMoveForDelete = async (modelName: string, force: boolean): Promise<void> => {
    const operation = await deps.lifecycle.getMoveOperation(modelName);
    if (!operation) return;

    // Once replacement cleanup has begun, the move has already failed and delete may safely
    // supersede it. Force-delete is the operator escape hatch for every other stranded phase.
    // A move still owned by this process is not stranded: let its detached task settle first.
    if (movingInFlight.has(modelName) || (!force && operation.phase !== 'REPLACEMENT_CLEANUP')) {
      throw ControlPlaneError.operationInProgress(
        modelName,
        'delete',
        'move-in-progress',
        'a move is already in progress',
      );
    }

    const removed = await deps.lifecycle.removeMoveOperation(modelName, operation.operationId);
    if (!removed && (await deps.lifecycle.getMoveOperation(modelName))) {
      throw ControlPlaneError.operationInProgress(
        modelName,
        'delete',
        'move-in-progress',
        'a move is already in progress',
      );
    }
    // Close the narrow race where the initiating request created the durable operation just
    // before delete claimed the model, but added its process-local claim during the CAS above.
    if (movingInFlight.has(modelName)) {
      throw ControlPlaneError.operationInProgress(
        modelName,
        'delete',
        'move-in-progress',
        'a move is already in progress',
      );
    }
  };
  const hasInstanceOperation = (modelName: string): boolean =>
    [...instanceOpInFlight].some((key) => key.startsWith(`${modelName}:`));
  /** Any non-move lifecycle claim on the model that refuses a move (`operation-in-progress`). */
  const hasLifecycleClaim = (modelName: string): boolean =>
    deletingInFlight.has(modelName) ||
    stoppingInFlight.has(modelName) ||
    launchingInFlight.has(modelName) ||
    modelLifecycleInFlight.has(modelName) ||
    configurationUpdateInFlight.has(modelName) ||
    hasInstanceOperation(modelName);
  const assertMoveAdmission = async (modelName: string): Promise<void> => {
    const durableMove = await deps.lifecycle.getMoveOperation(modelName);
    if (movingInFlight.has(modelName) || durableMove) {
      throw ControlPlaneError.operationInProgress(
        modelName,
        'move',
        'move-in-progress',
        'a move is already in progress',
      );
    }
    if (hasLifecycleClaim(modelName)) {
      throw ControlPlaneError.operationInProgress(
        modelName,
        'move',
        'operation-in-progress',
        'another lifecycle operation is already in progress',
      );
    }
  };

  /** ADR-045 decision 4: read-only, process-local. The durable MoveOperation is not consulted. */
  const isModelBusy = (modelName: string): boolean =>
    movingInFlight.has(modelName) || hasLifecycleClaim(modelName);

  // ---------------------------------------------------------------------------
  // Model removal (DELETE route + import executor)
  // ---------------------------------------------------------------------------

  /**
   * The DELETE route's non-force refusal checks that need no I/O, in its historical order.
   * Read-only: returns the blocker (wire shape) plus the exact error the route throws. The
   * durable-move check is deliberately separate: `beginModelRemoval` must add its claim
   * synchronously after these checks (nothing awaited in between), and `clearMoveForDelete`
   * performs the move refusal with the same 409 afterwards.
   */
  const syncRemovalBlocker = (
    modelName: string,
    instances: InstanceState[],
  ): RemovalBlocker | undefined => {
    if (configurationUpdateInFlight.has(modelName)) {
      return {
        blocker: { modelName, reason: 'operation-in-progress' },
        error: ControlPlaneError.operationInProgress(
          modelName,
          'delete',
          'configuration-update-in-progress',
          'a configuration update is in progress',
        ),
      };
    }
    if (instances.length === 0) {
      if (deletingInFlight.has(modelName)) {
        return {
          blocker: { modelName, reason: 'operation-in-progress' },
          error: ControlPlaneError.operationInProgress(
            modelName,
            'delete',
            'delete-in-progress',
            'a delete is already in progress',
          ),
        };
      }
      if (deployingInFlight.has(modelName) || launchingInFlight.has(modelName)) {
        return {
          blocker: { modelName, reason: 'operation-in-progress' },
          error: ControlPlaneError.operationInProgress(
            modelName,
            'delete',
            'operation-in-progress',
            'a deployment is already in progress',
          ),
        };
      }
    }
    // #174: report the specific transient instance (state + id), not the aggregate.
    const transientInstance = instances.find((i) => TRANSIENT_FOR_DELETE.has(i.state));
    if (transientInstance) {
      return {
        blocker: {
          modelName,
          reason: 'transient-state',
          state: transientInstance.state,
          instanceId: transientInstance.instanceId,
        },
        error: ControlPlaneError.invalidInstanceState(
          modelName,
          transientInstance.instanceId,
          transientInstance.state,
          'delete',
        ),
      };
    }
    if (deletingInFlight.has(modelName)) {
      return {
        blocker: { modelName, reason: 'operation-in-progress' },
        error: ControlPlaneError.operationInProgress(
          modelName,
          'delete',
          'delete-in-progress',
          'a delete is already in progress',
        ),
      };
    }
    if (stoppingInFlight.has(modelName)) {
      return {
        blocker: { modelName, reason: 'operation-in-progress' },
        error: ControlPlaneError.operationInProgress(
          modelName,
          'delete',
          'stop-in-progress',
          'a stop is already in progress',
        ),
      };
    }
    const busyInstance = instances.find((i) =>
      instanceOpInFlight.has(`${modelName}:${i.instanceId}`),
    );
    if (busyInstance) {
      return {
        blocker: {
          modelName,
          reason: 'operation-in-progress',
          instanceId: busyInstance.instanceId,
        },
        error: ControlPlaneError.operationInProgress(
          modelName,
          'delete',
          'instance-operation-in-progress',
          `an operation is already in progress on instance ${busyInstance.instanceId}`,
        ),
      };
    }
    return undefined;
  };

  /**
   * The full non-force refusal set, for the import preflight (which runs outside any claim): the
   * synchronous checks plus the durable-move lookup, both in the DELETE route's historical order.
   */
  const removalBlocker = async (
    modelName: string,
    instances: InstanceState[],
  ): Promise<RemovalBlocker | undefined> => {
    const sync = syncRemovalBlocker(modelName, instances);
    if (sync) return sync;
    const move = await deps.lifecycle.getMoveOperation(modelName);
    if (move && (movingInFlight.has(modelName) || move.phase !== 'REPLACEMENT_CLEANUP')) {
      return {
        blocker: { modelName, reason: 'move-in-progress' },
        error: ControlPlaneError.operationInProgress(
          modelName,
          'delete',
          'move-in-progress',
          'a move is already in progress',
        ),
      };
    }
    return undefined;
  };

  /**
   * The DELETE route's backgrounded teardown, extracted verbatim so the import executor can await
   * it. Releases the model claim (`deletingInFlight`) in its own `finally`, after the awaited
   * teardown completes — exactly the lifetime the inline route used to own.
   */
  const finishModelTeardown = async (
    modelName: string,
    instances: InstanceState[],
    requestId?: string,
    options: ModelRemovalOptions = {},
  ): Promise<RemoveModelResult> => {
    try {
      // Isolated per instance (Promise.allSettled over teardownInstance, which never throws) —
      // one instance's teardown failure must not strand the others, and the model row / routing
      // map cleanup below must still run so the record doesn't survive a partial delete.
      const results = await Promise.allSettled(
        instances.map((instance) =>
          teardownInstance(app, deps, modelName, instance, 'Delete', requestId),
        ),
      );
      const failures = results.filter((r) => r.status === 'rejected' || r.value === false).length;
      if (failures > 0) {
        app.log.error(
          { modelName, failures, total: instances.length },
          'Some instances failed teardown during model delete',
        );
        // Matrix row 21 (import only): a runner whose stop is unconfirmed may still hold VRAM and
        // serve traffic. Retain the row so the paired CREATE fails instead of racing a live process.
        if (options.retainRowOnTeardownFailure) {
          return {
            ok: false,
            removed: false,
            reason: 'teardown-failed',
            message: TEARDOWN_UNCONFIRMED,
          };
        }
      }

      // A lost startRunner reply is qualitatively different from an ordinary teardown failure:
      // there may be an unaddressable live process. Do not CASCADE its SQL row or remove the
      // observable lifecycle record/capacity hold; reconciliation/manual cleanup needs those
      // facts to find it again.
      const hasAmbiguousStart = (
        await Promise.all(
          instances.map(async (instance) =>
            deps.lifecycle.getInstance(modelName, instance.instanceId),
          ),
        )
      ).some((instance) => instance?.runnerStartAmbiguous);
      if (hasAmbiguousStart) {
        app.log.warn(
          { modelName },
          'Model delete deferred because a runner start reply is ambiguous',
        );
        return {
          ok: false,
          removed: false,
          reason: 'teardown-failed',
          message: 'a runner start reply is ambiguous',
        };
      }

      try {
        // CASCADE on the FK cleans up any instance rows this loop didn't reach (e.g. one created
        // concurrently after the snapshot above, or one whose teardown failed above).
        await deps.modelRepository.delete(modelName);
        await deps.routingMap.removeModel(modelName);
        app.log.info({ modelName }, 'Model removed');
        return { ok: true, removed: true };
      } catch (err: unknown) {
        app.log.error({ err, modelName }, 'Background model deletion failed');
        return {
          ok: false,
          removed: false,
          reason: 'teardown-failed',
          message: IMPORT_OPERATION_FAILED,
        };
      }
    } finally {
      deletingInFlight.delete(modelName);
    }
  };

  /**
   * Snapshot → refusal → claim → move-clear → (row-only delete | backgrounded teardown). The
   * DELETE route returns the same 202 body from the result and backgrounds `completion`; the
   * import executor awaits it.
   */
  const beginModelRemoval = async (
    modelName: string,
    requestId?: string,
    options: ModelRemovalOptions = {},
  ): Promise<ModelRemovalStart> => {
    const [instances, record] = await Promise.all([
      deps.lifecycle.getInstancesForModel(modelName),
      deps.modelRepository.findByName(modelName),
    ]);
    if (instances.length === 0 && !record) {
      throw ControlPlaneError.modelNotFound(modelName);
    }
    const blocker = syncRemovalBlocker(modelName, instances);
    if (blocker) throw blocker.error;

    // Claim synchronously right after the checks (nothing awaited in between): a second DELETE
    // landing here must see the claim. The durable-move refusal comes from
    // `clearMoveForDelete` — the same `move-in-progress` 409, and a throw releases the claim.
    deletingInFlight.add(modelName);
    try {
      await clearMoveForDelete(modelName, false);
    } catch (err) {
      deletingInFlight.delete(modelName);
      throw err;
    }

    if (instances.length === 0) {
      try {
        await deps.modelRepository.delete(modelName);
        return {
          previousState: ModelLifecycleState.STOPPED,
          state: ModelLifecycleState.STOPPED,
          message: 'Model record removed',
          completion: Promise.resolve({ ok: true, removed: true }),
        };
      } finally {
        // The row-only delete is synchronous (no detached teardown to own the claim), so the
        // claim must be released here on success as well as on failure: a leaked claim would
        // refuse every later launch of the name (`assertLaunchAllowed`) until a restart.
        deletingInFlight.delete(modelName);
      }
    }

    deps.notifications
      .createNotification({
        title: 'Model deleted',
        description: `${modelName} removal initiated (${instances.length} instance(s))`,
        variant: 'info',
        source: { type: 'model', name: modelName },
      })
      .catch((err: unknown) => {
        app.log.debug({ err, modelName }, 'Failed to create delete notification');
      });

    const completion = finishModelTeardown(modelName, instances, requestId, options);
    return {
      previousState: deriveAggregateState(instances),
      state: ModelLifecycleState.STOPPING,
      message: 'Model removal initiated',
      completion,
    };
  };

  /** Await one removal; never throws. Used by the import executor's DELETE operation. */
  const removeModelAwaiting = async (
    modelName: string,
    requestId?: string,
  ): Promise<RemoveModelResult> => {
    try {
      // Matrix row 21: a teardown that cannot be confirmed retains the row and fails the op, so
      // the service fails the paired CREATE (`existing model could not be removed`).
      const start = await beginModelRemoval(modelName, requestId, {
        retainRowOnTeardownFailure: true,
      });
      return await start.completion;
    } catch (error) {
      if (error instanceof ControlPlaneError) {
        // #174 carries `{modelName, instanceId, currentState, action}` rather than a `reason`;
        // classify on the shape so a model that turned transient between the preflight and this
        // operation is reported as transient-state, not as an operation conflict.
        const state = error.details?.['currentState'];
        if (error.code === 'INVALID_STATE' && typeof state === 'string') {
          const instanceId = error.details?.['instanceId'];
          const detail = {
            ok: false,
            removed: false,
            reason: 'transient-state' as const,
            state,
            ...(typeof instanceId === 'string' ? { instanceId } : {}),
            message: error.message,
          };
          app.log.warn({ modelName, ...detail }, 'Model import delete refused');
          return detail;
        }
        return {
          ok: false,
          removed: false,
          reason: 'operation-in-progress',
          message: error.message,
        };
      }
      // An unexpected throw (repository/Redis failure) is logged in full here and reduced to a
      // fixed message for the shared operation ledger.
      app.log.error({ err: error, modelName }, 'Model import delete failed');
      return {
        ok: false,
        removed: false,
        reason: 'teardown-failed',
        message: IMPORT_OPERATION_FAILED,
      };
    }
  };

  /**
   * The import job's executor: the same inventory union the list route serves, the same refusal
   * checks the DELETE route runs, the awaited teardown above, and the deploy route's row-create →
   * one-instance launch pipeline.
   */
  const createModelImportExecutor = (): ModelImportExecutor => ({
    // The job's audit lines go through the request-independent Fastify logger: `notificationLogger`
    // (the service's logger) is console-based, so its objects would never reach the documented
    // `| json | audit = true` collection.
    audit: (event, message) => {
      app.log.info(event, message);
    },

    inventory: async () => {
      const [records, instances] = await Promise.all([
        deps.modelRepository.findAll(),
        deps.lifecycle.getAllInstances(),
      ]);
      const names = records.map((r) => r.name);
      const seen = new Set(names);
      const instanceOnly = [...new Set(instances.map((i) => i.modelName))]
        .filter((n) => !seen.has(n))
        .sort();
      return [...names, ...instanceOnly];
    },

    preflightBlockers: async (modelNames) => {
      const all = await deps.lifecycle.getAllInstances();
      const byModel = new Map<string, InstanceState[]>();
      for (const instance of all) {
        const list = byModel.get(instance.modelName) ?? [];
        list.push(instance);
        byModel.set(instance.modelName, list);
      }
      const blockers: ImportBlocker[] = [];
      for (const name of modelNames) {
        const found = await removalBlocker(name, byModel.get(name) ?? []);
        if (found) blockers.push(found.blocker);
      }
      return blockers;
    },

    destroy: async (name, requestId) => {
      const result = await removeModelAwaiting(name, requestId);
      return result.ok
        ? { ok: true }
        : { ok: false, message: result.message ?? 'model could not be removed' };
    },

    create: async (entry) => {
      if (deployingInFlight.has(entry.modelName)) {
        return { ok: false, message: 'a deployment is already in progress' };
      }
      deployingInFlight.add(entry.modelName);
      try {
        try {
          await deps.modelRepository.create({
            name: entry.modelName,
            runnerType: entry.runnerType,
            modelPath: entry.modelPath,
            requiredMemory: entry.requiredMemory,
            deviceType: entry.deviceType,
            tensorParallel: entry.tensorParallel,
            engineConfig: entry.engineConfig,
            engineArgs: entry.engineArgs,
            runtimeModule: entry.runtimeModule,
            servedModelName: entry.servedModelName,
            displayName: entry.displayName,
            pinned: entry.pinned,
            allowCoLocation: entry.allowCoLocation,
            allowUnsafeWeights: entry.allowUnsafeWeights,
            allowAutoMove: entry.allowAutoMove,
          });
        } catch (err) {
          if (err instanceof Error && err.message.includes('unique')) {
            return { ok: false, message: 'a model with this name already exists' };
          }
          app.log.error({ err, modelName: entry.modelName }, 'Model import row create failed');
          return { ok: false, message: IMPORT_OPERATION_FAILED };
        }

        // Imported models are restored as stopped configuration (no instance is started).
        // The operator must start them explicitly, so an import never triggers placement or a
        // potential star-storm of concurrent starts.
        return { ok: true, instanceId: '', state: ModelLifecycleState.STOPPED };
      } finally {
        deployingInFlight.delete(entry.modelName);
      }
    },
  });

  /**
   * The deploy route's filesystem-only entry checks, restated for one import entry. Sequential
   * calls are deliberate (≤50 stat/readdir pairs against a shared FS). One error per entry is
   * enough to reject it; the pure structural pass already reported every bad field.
   */
  const validateImportEntry = async (
    index: number,
    entry: NormalizedImportEntry,
  ): Promise<ImportValidationError[]> => {
    const out: ImportValidationError[] = [];
    const err = (field: string, message: string): void => {
      out.push({ index, modelName: entry.modelName, field, message });
    };
    if (!isContainedIn(entry.modelPath, deps.config.weightsDir)) {
      err('modelPath', 'modelPath must be an absolute path inside the weights directory');
    }
    const meta = await deps.catalogService.resolveRunnerMetadata(entry.runnerType);
    try {
      assertModelNameRoutableForProtocol(entry.modelName, meta.protocol);
    } catch (e) {
      err('modelName', errorMessage(e));
    }
    if (!entry.allowUnsafeWeights && out.length === 0) {
      const refused = await deps.weightsPolicy.findRefusedWeightFiles(entry.modelPath);
      if (refused.length > 0) {
        err(
          'modelPath',
          `modelPath contains pickle-based weight files (${refused.join(', ')}) that can ` +
            'execute arbitrary code on workers. Convert to safetensors, or deploy with ' +
            'allowUnsafeWeights (SARDEENZ_ALLOW_UNSAFE_WEIGHTS=1) if you trust their source',
        );
      }
    }
    if (out.length === 0) {
      const verdict = await validateModelPath({
        modelPath: entry.modelPath,
        weightsDir: deps.config.weightsDir,
        checkContents: true,
        allowUnmarked: entry.allowUnsafeWeights,
        logger: app.log,
      });
      if (verdict.outcome === 'refused') err('modelPath', verdict.message);
    }
    return out;
  };

  const importExecutor = createModelImportExecutor();

  app.post<{ Body: DeployBody }>('/api/v1/models', async (request, reply) => {
    if (!deps.leaderElection.isLeader) {
      throw ControlPlaneError.notLeader();
    }

    const body = request.body;
    if (
      !body?.modelName ||
      typeof body.modelName !== 'string' ||
      !body.runnerType ||
      typeof body.runnerType !== 'string' ||
      !body.modelPath ||
      typeof body.modelPath !== 'string' ||
      typeof body.requiredMemory !== 'number' ||
      body.requiredMemory <= 0
    ) {
      throw ControlPlaneError.invalidRequest(
        'modelName (string), runnerType (string), modelPath (string), and requiredMemory (positive number) are required',
      );
    }

    assertValidModelName(body.modelName);

    if (!isContainedIn(body.modelPath, deps.config.weightsDir)) {
      throw ControlPlaneError.invalidRequest(
        'modelPath must be an absolute path inside the weights directory',
      );
    }

    if (
      body.tensorParallel !== undefined &&
      (typeof body.tensorParallel !== 'number' || body.tensorParallel < 1)
    ) {
      throw ControlPlaneError.invalidRequest('tensorParallel must be a positive integer');
    }

    if (body.allowCoLocation !== undefined && typeof body.allowCoLocation !== 'boolean') {
      throw ControlPlaneError.invalidRequest('allowCoLocation must be a boolean');
    }

    if (body.allowUnsafeWeights !== undefined && typeof body.allowUnsafeWeights !== 'boolean') {
      throw ControlPlaneError.invalidRequest('allowUnsafeWeights must be a boolean');
    }
    if (body.allowAutoMove !== undefined && typeof body.allowAutoMove !== 'boolean') {
      throw ControlPlaneError.invalidRequest('allowAutoMove must be a boolean');
    }

    if (
      body.runtimeModule !== undefined &&
      (typeof body.runtimeModule !== 'string' || !RUNTIME_MODULE_PATTERN.test(body.runtimeModule))
    ) {
      throw ControlPlaneError.invalidRequest(
        'runtimeModule must match ^[A-Za-z0-9_.-]+$ (e.g. "vllm-0.21")',
      );
    }

    if (body.engineArgs !== undefined) {
      if (!Array.isArray(body.engineArgs) || body.engineArgs.some((a) => typeof a !== 'string')) {
        throw ControlPlaneError.invalidRequest('engineArgs must be an array of strings');
      }
      // Sanity caps, not a real security boundary (the launcher's RESERVED_ENGINE_FLAGS check is)
      // — just cheap defense-in-depth against a pathological payload reaching the worker (#126
      // review).
      if (body.engineArgs.length > MAX_ENGINE_ARGS_COUNT) {
        throw ControlPlaneError.invalidRequest(
          `engineArgs must contain at most ${MAX_ENGINE_ARGS_COUNT} elements`,
        );
      }
      if (body.engineArgs.some((a) => a.length > MAX_ENGINE_ARG_LENGTH)) {
        throw ControlPlaneError.invalidRequest(
          `each engineArgs element must be at most ${MAX_ENGINE_ARG_LENGTH} characters`,
        );
      }
    }

    if (
      body.servedModelName !== undefined &&
      (typeof body.servedModelName !== 'string' || !MODEL_NAME_PATTERN.test(body.servedModelName))
    ) {
      throw ControlPlaneError.invalidRequest('servedModelName must match ^[A-Za-z0-9._/-]{1,200}$');
    }

    let trimmedDisplayName: string | undefined;
    if (body.displayName !== undefined) {
      if (typeof body.displayName !== 'string') {
        throw ControlPlaneError.invalidRequest('displayName must be a string');
      }
      trimmedDisplayName = body.displayName.trim();
      if (trimmedDisplayName.length === 0 || trimmedDisplayName.length > 200) {
        throw ControlPlaneError.invalidRequest(
          'displayName must be 1–200 characters when provided',
        );
      }
    }

    // Advisory early refusal (#336): the runner shim inside the SIF is the enforcement point;
    // this 400 only gives the operator feedback at the deploy form instead of a failed start.
    // Covers the rc4→rc5 window in which the shipped shim ignores the env var. Fail-open on an
    // unreadable directory (the service logs and returns []).
    if (body.allowUnsafeWeights !== true) {
      const refused = await deps.weightsPolicy.findRefusedWeightFiles(body.modelPath);
      if (refused.length > 0) {
        throw ControlPlaneError.invalidRequest(
          `modelPath contains pickle-based weight files (${refused.join(', ')}) that can ` +
            'execute arbitrary code on workers. Convert to safetensors, or deploy with ' +
            'allowUnsafeWeights (SARDEENZ_ALLOW_UNSAFE_WEIGHTS=1) if you trust their source',
        );
      }
    }

    // Validate against the real filesystem (ADR-032 amendment 1/2): real-path containment plus
    // absence and marker checks, strict only while the control plane can read the weights root
    // (fail-open with one warn otherwise — the shim inside the SIF stays the authority).
    const weightsVerdict = await validateModelPath({
      modelPath: body.modelPath,
      weightsDir: deps.config.weightsDir,
      checkContents: true,
      allowUnmarked: body.allowUnsafeWeights === true,
      logger: app.log,
    });
    if (weightsVerdict.outcome === 'refused') {
      throw ControlPlaneError.invalidRequest(weightsVerdict.message);
    }

    // #171: claim the model before the row commit, because the row exists — and DELETE's
    // record-only fast path is reachable (zero Redis instances) — until `deployFromRecord` writes
    // the first instance. A same-named deploy in flight is refused outright rather than sharing
    // the claim: a second request's release in `finally` must never clear the first one's.
    if (deployingInFlight.has(body.modelName)) {
      throw ControlPlaneError.operationInProgress(
        body.modelName,
        'deploy',
        'operation-in-progress',
        'a deployment is already in progress',
      );
    }
    deployingInFlight.add(body.modelName);
    try {
      let record: ModelRecord;
      try {
        record = await deps.modelRepository.create({
          name: body.modelName,
          runnerType: body.runnerType,
          modelPath: body.modelPath,
          requiredMemory: body.requiredMemory,
          deviceType: body.deviceType,
          tensorParallel: body.tensorParallel,
          engineConfig: body.engineConfig,
          engineArgs: body.engineArgs,
          runtimeModule: body.runtimeModule,
          servedModelName: body.servedModelName,
          displayName: trimmedDisplayName,
          pinned: body.pinned,
          allowCoLocation: body.allowCoLocation,
          allowUnsafeWeights: body.allowUnsafeWeights,
          allowAutoMove: body.allowAutoMove,
        });
      } catch (err) {
        if (err instanceof Error && err.message.includes('unique')) {
          throw ControlPlaneError.modelAlreadyExists(body.modelName);
        }
        throw err;
      }

      const instanceId = mintInstanceId();
      try {
        const { state, message } = await deployFromRecord(app, deps, claims, record, instanceId, {
          requestId: request.id,
          skipWeightsValidation: true,
        });
        return reply.code(202).send({ modelName: record.name, instanceId, state, message });
      } catch (err) {
        // Placement failed synchronously — roll back the DB row so the name is free to retry.
        await deps.modelRepository.delete(record.name).catch(() => {});
        throw err;
      }
    } finally {
      deployingInFlight.delete(body.modelName);
    }
  });

  app.post<{ Params: { modelName: string } }>(
    '/api/v1/models/:modelName/instances',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName } = request.params;
      assertValidModelName(modelName);

      const record = await deps.modelRepository.findByName(modelName);
      if (!record) {
        throw ControlPlaneError.modelNotFound(modelName);
      }
      await assertNoMove(modelName, 'add an instance for');
      const instanceId = mintInstanceId();
      launchingInFlight.add(modelName);
      let state: ModelLifecycleState;
      let message: string;
      try {
        const launch = await deployFromRecord(app, deps, claims, record, instanceId, {
          requestId: request.id,
        });
        state = launch.state;
        message = launch.message;
        // Keep the admission fence through the asynchronous runner start, not merely until its
        // STARTING record exists. A move admitted in that gap could otherwise race a launch.
        if (launch.deployment) {
          void launch.deployment
            .then(
              () => undefined,
              () => undefined,
            )
            .finally(() => launchingInFlight.delete(modelName));
        } else {
          launchingInFlight.delete(modelName);
        }
      } catch (err) {
        launchingInFlight.delete(modelName);
        throw err;
      }

      return reply.code(202).send({ modelName, instanceId, state, message });
    },
  );

  const startMoveUnaudited = async (input: MoveStartInput): Promise<MoveStartResult> => {
    if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();

    const { modelName, instanceId } = input;
    assertValidModelName(modelName);
    assertValidInstanceId(instanceId);
    // Input is untrusted at runtime (HTTP body); keep the defensive checks.
    if (
      typeof input.targetWorkerId !== 'string' ||
      input.targetWorkerId.length === 0 ||
      !Array.isArray(input.targetDeviceIndices) ||
      input.targetDeviceIndices.length === 0 ||
      input.targetDeviceIndices.some((index) => !Number.isInteger(index) || index < 0) ||
      new Set(input.targetDeviceIndices).size !== input.targetDeviceIndices.length
    ) {
      throw new ControlPlaneError(
        400,
        'INVALID_REQUEST',
        'A target worker and unique non-negative device indices are required',
        { reason: 'invalid-move-target' },
      );
    }

    // A capacity-reclamation deployment may be asynchronously starting while its model-level
    // claim is held. Reject it before reading the source instance so an in-flight operation wins
    // deterministically over a concurrently removed/replaced lifecycle record.
    await assertMoveAdmission(modelName);

    const [record, source] = await Promise.all([
      deps.modelRepository.findByName(modelName),
      deps.lifecycle.getInstance(modelName, instanceId),
    ]);
    if (!record || !source) {
      throw new ControlPlaneError(
        404,
        'MODEL_NOT_FOUND',
        `Model instance not found: ${modelName}/${instanceId}`,
        {
          modelName,
          instanceId,
          reason: 'instance-not-found',
        },
      );
    }
    await assertMoveAdmission(modelName);
    if (source.state !== ModelLifecycleState.ACTIVE) {
      throw ControlPlaneError.invalidState(`${modelName}/${instanceId}`, source.state, 'move');
    }
    if (!source.workerId || !source.runnerHost || !source.runnerPort) {
      throw new ControlPlaneError(
        500,
        'INTERNAL_ERROR',
        `Active instance ${instanceId} of ${modelName} has no runner endpoint`,
      );
    }
    if (input.targetDeviceIndices.length !== record.tensorParallel) {
      throw new ControlPlaneError(
        400,
        'INVALID_REQUEST',
        'Target device count must equal tensor parallelism',
        { reason: 'tensor-parallel-mismatch' },
      );
    }
    const targetWorker = deps.workerPool.getWorker(input.targetWorkerId);
    if (!targetWorker) throw ControlPlaneError.workerNotFound(input.targetWorkerId);
    if (
      input.targetDeviceIndices.some(
        (index) => !targetWorker.devices.some((device) => device.deviceIndex === index),
      )
    ) {
      throw new ControlPlaneError(
        400,
        'INVALID_REQUEST',
        'Target device does not exist on target worker',
        {
          reason: 'target-device-not-found',
          targetWorkerId: input.targetWorkerId,
        },
      );
    }
    if (
      source.workerId === input.targetWorkerId &&
      source.deviceIndices?.length === input.targetDeviceIndices.length &&
      source.deviceIndices.every((index) => input.targetDeviceIndices.includes(index))
    ) {
      throw new ControlPlaneError(
        400,
        'INVALID_REQUEST',
        'Target placement is identical to source placement',
        { reason: 'identical-source-placement' },
      );
    }

    // The snapshot and target checks above contain no mutation, but another operation can claim
    // while their asynchronous reads settle. Claim only after rechecking every model operation.
    await assertMoveAdmission(modelName);
    const operationId = randomUUID();
    const replacementInstanceId = mintInstanceId();
    const now = new Date().toISOString();
    const operationCreated = await deps.lifecycle.createMoveOperation({
      operationId,
      modelName,
      sourceInstanceId: instanceId,
      replacementInstanceId,
      targetWorkerId: input.targetWorkerId,
      targetDeviceIndices: input.targetDeviceIndices,
      phase: 'REPLACEMENT_STARTING',
      createdAt: now,
      updatedAt: now,
    });
    if (!operationCreated) {
      throw ControlPlaneError.operationInProgress(
        modelName,
        'move',
        'move-in-progress',
        'a move is already in progress',
      );
    }
    movingInFlight.add(modelName);
    try {
      const launch = await deployFromRecord(app, deps, claims, record, replacementInstanceId, {
        fixedPlacement: {
          workerId: input.targetWorkerId,
          deviceIndices: input.targetDeviceIndices,
        },
        awaitDeployment: true,
        allowMoveClaim: true,
        moveOperationId: operationId,
        requestId: input.requestId,
      });
      const runMove = async (): Promise<void> => {
        try {
          await launch.deployment;
          if (!deps.leaderElection.isLeader) return;
          await deps.lifecycle.updateMoveOperation(modelName, operationId, {
            phase: 'REPLACEMENT_READY',
          });
        } catch (err) {
          if (!deps.leaderElection.isLeader) return;
          await deps.lifecycle.updateMoveOperation(modelName, operationId, {
            phase: 'REPLACEMENT_CLEANUP',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        } finally {
          try {
            await deps.moveOrchestration.resume(modelName);
          } finally {
            movingInFlight.delete(modelName);
          }
        }
      };
      void runMove().catch((err: unknown) => {
        // A detached orchestration must never reach the process-level unhandled rejection hook.
        app.log.error(
          { err, modelName, instanceId, replacementInstanceId },
          'Move task terminated',
        );
      });
      return { operationId, sourceInstanceId: instanceId, replacementInstanceId };
    } catch (err) {
      movingInFlight.delete(modelName);
      await deps.lifecycle.removeMoveOperation(modelName, operationId).catch(() => {});
      throw err;
    }
  };

  const startMove = async (input: MoveStartInput): Promise<MoveStartResult> => {
    if (input.actor === undefined) return startMoveUnaudited(input);
    const actor = input.actor;
    // The reservation holds both ways: only `system:` identities may start an audited move
    // without a request (programming error otherwise).
    if (!actor.startsWith(SYSTEM_ACTOR_PREFIX)) {
      throw new Error(`System-initiated move actor must start with "${SYSTEM_ACTOR_PREFIX}"`);
    }
    // System-initiated starts have no request, so no hook line: emit exactly one through the
    // request-independent Fastify logger (as the import executor's `audit` sink does).
    const emit = (result: { status: number } | { error: unknown }): void => {
      app.log.info(
        buildSystemAuditLine({
          actor,
          action: MOVE_ACTION_NAME,
          target: { modelName: input.modelName, instanceId: input.instanceId },
          params: buildMoveAuditParams(input),
          ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
          result,
        }),
        'audit',
      );
    };
    let started: MoveStartResult;
    try {
      started = await startMoveUnaudited(input);
    } catch (err) {
      emit({ error: err });
      throw err;
    }
    emit({ status: 202 });
    return started;
  };

  const moveInitiator: MoveInitiator = { start: startMove, isBusy: isModelBusy };
  deps.moveInitiation?.bind(moveInitiator);

  app.post<{
    Params: { modelName: string; instanceId: string };
    Body: MoveBody;
  }>('/api/v1/models/:modelName/instances/:instanceId/move', async (request, reply) => {
    if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();

    const { modelName, instanceId } = request.params;
    assertValidModelName(modelName);
    assertValidInstanceId(instanceId);
    // The body is untrusted at runtime; startMove re-checks its shape and answers the same 400.
    const body = request.body as Partial<MoveBody> | null | undefined;
    const started = await startMove({
      modelName,
      instanceId,
      targetWorkerId: body?.targetWorkerId as string,
      targetDeviceIndices: body?.targetDeviceIndices as number[],
      requestId: request.id,
    });
    return reply.code(202).send({
      modelName,
      sourceInstanceId: started.sourceInstanceId,
      replacementInstanceId: started.replacementInstanceId,
    });
  });

  app.get<{ Querystring: { state?: string } }>('/api/v1/models', async (request, reply) => {
    const stateFilter = request.query.state as ModelLifecycleState | undefined;

    if (stateFilter && !Object.values(ModelLifecycleState).includes(stateFilter)) {
      throw ControlPlaneError.invalidRequest(`Invalid state filter: ${stateFilter}`);
    }

    const [allInstances, allRecords] = await Promise.all([
      deps.lifecycle.getAllInstances(),
      deps.modelRepository.findAll(),
    ]);

    const instancesByModel = new Map<string, InstanceState[]>();
    for (const instance of allInstances) {
      const existing = instancesByModel.get(instance.modelName);
      if (existing) existing.push(instance);
      else instancesByModel.set(instance.modelName, [instance]);
    }
    const recordMap = new Map(allRecords.map((r) => [r.name, r]));

    const modelNames = new Set([...instancesByModel.keys(), ...allRecords.map((r) => r.name)]);
    const inferenceTs = await deps.lifecycle.getLastInferenceTimestamps([...modelNames]);
    const measuredByInstance = deps.memoryBudget.getMeasuredByInstance();

    const models = [];

    for (const name of modelNames) {
      const instances = instancesByModel.get(name) ?? [];
      const record = recordMap.get(name);
      const workerIds = [
        ...new Set(instances.flatMap((instance) => (instance.workerId ? [instance.workerId] : []))),
      ].sort();

      const currentState = deriveAggregateState(instances);
      if (stateFilter && currentState !== stateFilter) continue;

      // Measured (NVML), summed across the model's instances. Absent when none of them have a
      // measurement (model not running, or the worker(s) can't measure) — see ModelInfo.currentMemory.
      let currentMemory: number | undefined;
      for (const instance of instances) {
        const measured = measuredByInstance.get(instance.instanceId);
        if (measured !== undefined) {
          currentMemory = (currentMemory ?? 0) + measured;
        }
      }

      models.push({
        modelName: name,
        displayName: record?.displayName ?? undefined,
        state: currentState,
        runnerType: record?.runnerType ?? 'unknown',
        runtimeModule: record?.runtimeModule ?? undefined,
        instanceCount: instances.length,
        // Unambiguous only with exactly one instance — with N instances, the per-instance
        // breakdown lives at GET /api/v1/models/{modelName}.
        workerId: instances.length === 1 ? (instances[0].workerId ?? undefined) : undefined,
        workerIds,
        requiredMemory: record?.requiredMemory ?? undefined,
        currentMemory,
        lastInferenceAt: inferenceTs.get(name) ?? undefined,
        pinned: record?.pinned ?? false,
        createdAt: record?.createdAt?.toISOString() ?? instances[0]?.stateChangedAt ?? undefined,
      });
    }

    return reply.code(200).send({ models });
  });

  app.get<{ Params: { modelName: string } }>(
    '/api/v1/models/:modelName',
    async (request, reply) => {
      const { modelName } = request.params;
      assertValidModelName(modelName);

      const [instances, record, instanceRows] = await Promise.all([
        deps.lifecycle.getInstancesForModel(modelName),
        deps.modelRepository.findByName(modelName),
        deps.instanceRepository.findByModel(modelName),
      ]);

      if (instances.length === 0 && !record) {
        throw ControlPlaneError.modelNotFound(modelName);
      }

      const createdAtByInstance = new Map(
        instanceRows.map((row) => [row.instanceId, row.createdAt.toISOString()]),
      );
      const inferenceTs = await deps.lifecycle.getLastInferenceTimestamps([modelName]);
      const measuredByInstance = deps.memoryBudget.getMeasuredByInstance();

      const detail = {
        modelName,
        displayName: record?.displayName ?? undefined,
        state: deriveAggregateState(instances),
        runnerType: record?.runnerType ?? 'unknown',
        modelPath: record?.modelPath ?? '',
        requiredMemory: record?.requiredMemory ?? 0,
        deviceType: record?.deviceType ?? undefined,
        tensorParallel: record?.tensorParallel ?? 1,
        engineConfig: record?.engineConfig ?? undefined,
        engineArgs: record?.engineArgs ?? undefined,
        runtimeModule: record?.runtimeModule ?? undefined,
        servedModelName: record?.servedModelName ?? undefined,
        pinned: record?.pinned ?? false,
        allowCoLocation: record?.allowCoLocation ?? false,
        allowUnsafeWeights: record?.allowUnsafeWeights ?? false,
        allowAutoMove: record?.allowAutoMove ?? true,
        instances: instances.map((instance) =>
          toInstanceDetail(
            instance,
            createdAtByInstance.get(instance.instanceId),
            measuredByInstance,
          ),
        ),
        lastInferenceAt: inferenceTs.get(modelName) ?? undefined,
        createdAt: record?.createdAt?.toISOString() ?? instances[0]?.stateChangedAt ?? '',
        updatedAt: record?.updatedAt?.toISOString() ?? instances[0]?.stateChangedAt ?? '',
      };

      return reply.code(200).send(detail);
    },
  );

  app.put<{ Params: { modelName: string }; Body: UpdateModelBody }>(
    '/api/v1/models/:modelName',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();

      const { modelName } = request.params;
      const body = request.body;
      assertValidModelName(modelName);
      await assertNoMove(modelName, 'modify');

      const [record, instances] = await Promise.all([
        deps.modelRepository.findByName(modelName),
        deps.lifecycle.getInstancesForModel(modelName),
      ]);
      if (!record) throw ControlPlaneError.modelNotFound(modelName);
      if (instances.length > 0) {
        throw ControlPlaneError.invalidState(modelName, deriveAggregateState(instances), 'modify');
      }
      if (
        deletingInFlight.has(modelName) ||
        stoppingInFlight.has(modelName) ||
        launchingInFlight.has(modelName) ||
        modelLifecycleInFlight.has(modelName) ||
        configurationUpdateInFlight.has(modelName) ||
        hasInstanceOperation(modelName)
      ) {
        throw ControlPlaneError.operationInProgress(
          modelName,
          'modify',
          'operation-in-progress',
          'another lifecycle operation is already in progress',
        );
      }

      if (
        !body?.runnerType ||
        typeof body.runnerType !== 'string' ||
        !body.modelPath ||
        typeof body.modelPath !== 'string' ||
        typeof body.requiredMemory !== 'number' ||
        body.requiredMemory <= 0
      ) {
        throw ControlPlaneError.invalidRequest(
          'runnerType (string), modelPath (string), and requiredMemory (positive number) are required',
        );
      }
      if (!isContainedIn(body.modelPath, deps.config.weightsDir)) {
        throw ControlPlaneError.invalidRequest(
          'modelPath must be an absolute path inside the weights directory',
        );
      }
      if (!Number.isInteger(body.tensorParallel) || body.tensorParallel < 1) {
        throw ControlPlaneError.invalidRequest('tensorParallel must be a positive integer');
      }
      if (typeof body.pinned !== 'boolean') {
        throw ControlPlaneError.invalidRequest('pinned must be a boolean');
      }
      if (typeof body.allowCoLocation !== 'boolean') {
        throw ControlPlaneError.invalidRequest('allowCoLocation must be a boolean');
      }
      if (typeof body.allowUnsafeWeights !== 'boolean') {
        throw ControlPlaneError.invalidRequest('allowUnsafeWeights must be a boolean');
      }
      if (body.allowAutoMove !== undefined && typeof body.allowAutoMove !== 'boolean') {
        throw ControlPlaneError.invalidRequest('allowAutoMove must be a boolean');
      }
      if (
        body.runtimeModule !== undefined &&
        (typeof body.runtimeModule !== 'string' || !RUNTIME_MODULE_PATTERN.test(body.runtimeModule))
      ) {
        throw ControlPlaneError.invalidRequest(
          'runtimeModule must match ^[A-Za-z0-9_.-]+$ (e.g. "vllm-0.21")',
        );
      }
      if (body.engineArgs !== undefined) {
        if (
          !Array.isArray(body.engineArgs) ||
          body.engineArgs.some((arg) => typeof arg !== 'string')
        ) {
          throw ControlPlaneError.invalidRequest('engineArgs must be an array of strings');
        }
        if (body.engineArgs.length > MAX_ENGINE_ARGS_COUNT) {
          throw ControlPlaneError.invalidRequest(
            `engineArgs must contain at most ${MAX_ENGINE_ARGS_COUNT} elements`,
          );
        }
        if (body.engineArgs.some((arg) => arg.length > MAX_ENGINE_ARG_LENGTH)) {
          throw ControlPlaneError.invalidRequest(
            `each engineArgs element must be at most ${MAX_ENGINE_ARG_LENGTH} characters`,
          );
        }
      }
      if (
        body.servedModelName !== undefined &&
        (typeof body.servedModelName !== 'string' || !MODEL_NAME_PATTERN.test(body.servedModelName))
      ) {
        throw ControlPlaneError.invalidRequest(
          'servedModelName must match ^[A-Za-z0-9._/-]{1,200}$',
        );
      }

      let trimmedDisplayName: string | undefined;
      if (body.displayName !== undefined) {
        if (typeof body.displayName !== 'string') {
          throw ControlPlaneError.invalidRequest('displayName must be a string');
        }
        trimmedDisplayName = body.displayName.trim();
        if (trimmedDisplayName.length === 0 || trimmedDisplayName.length > 200) {
          throw ControlPlaneError.invalidRequest(
            'displayName must be 1–200 characters when provided',
          );
        }
      }

      // Advisory early refusal (#336) — see the deploy route's note: the shim enforces, this
      // only 400s at the edit form. Fail-open on an unreadable directory.
      if (body.allowUnsafeWeights !== true) {
        const refused = await deps.weightsPolicy.findRefusedWeightFiles(body.modelPath);
        if (refused.length > 0) {
          throw ControlPlaneError.invalidRequest(
            `modelPath contains pickle-based weight files (${refused.join(', ')}) that can ` +
              'execute arbitrary code on workers. Convert to safetensors, or deploy with ' +
              'allowUnsafeWeights (SARDEENZ_ALLOW_UNSAFE_WEIGHTS=1) if you trust their source',
          );
        }
      }

      // Validate against the real filesystem (ADR-032 amendment 1/2) — see the deploy route's
      // note: strict only while the weights root is readable, fail-open with one warn otherwise.
      const weightsVerdict = await validateModelPath({
        modelPath: body.modelPath,
        weightsDir: deps.config.weightsDir,
        checkContents: true,
        allowUnmarked: body.allowUnsafeWeights === true,
        logger: app.log,
      });
      if (weightsVerdict.outcome === 'refused') {
        throw ControlPlaneError.invalidRequest(weightsVerdict.message);
      }

      configurationUpdateInFlight.add(modelName);
      // Between the pre-claim read above and taking the claim, a /start can read
      // the pre-edit record and create a PENDING instance. The sampler must not
      // attribute its bytes to the new path — it now uses launchWeightsPath,
      // but we also refuse here so the edit does not land while a launch
      // is borrowing the pre-edit identity.
      const pendingInstances = await deps.lifecycle.getInstancesForModel(modelName);
      if (pendingInstances.length > 0) {
        throw ControlPlaneError.invalidState(
          modelName,
          deriveAggregateState(pendingInstances),
          'modify',
        );
      }
      if (launchingInFlight.has(modelName)) {
        throw ControlPlaneError.operationInProgress(
          modelName,
          'modify',
          'operation-in-progress',
          'a lifecycle operation is already in progress',
        );
      }
      try {
        // Between the pre-claim read above and taking the claim, a /start can read
        // the pre-edit record and create a PENDING instance. The sampler must not
        // attribute its bytes to the new path — it now uses launchWeightsPath,
        // but we also refuse here so the edit does not land while a launch
        // is borrowing the pre-edit identity.
        const pendingInstances = await deps.lifecycle.getInstancesForModel(modelName);
        if (pendingInstances.length > 0) {
          throw ControlPlaneError.invalidState(
            modelName,
            deriveAggregateState(pendingInstances),
            'modify',
          );
        }
        if (launchingInFlight.has(modelName)) {
          throw ControlPlaneError.operationInProgress(
            modelName,
            'modify',
            'operation-in-progress',
            'a lifecycle operation is already in progress',
          );
        }
        const updated = await deps.modelRepository.update(modelName, {
          runnerType: body.runnerType,
          modelPath: body.modelPath,
          requiredMemory: body.requiredMemory,
          deviceType: body.deviceType,
          tensorParallel: body.tensorParallel,
          engineConfig: body.engineConfig,
          engineArgs: body.engineArgs,
          runtimeModule: body.runtimeModule,
          servedModelName: body.servedModelName,
          displayName: trimmedDisplayName,
          pinned: body.pinned,
          allowCoLocation: body.allowCoLocation,
          allowUnsafeWeights: body.allowUnsafeWeights,
          allowAutoMove: body.allowAutoMove,
        });
        if (!updated) throw ControlPlaneError.modelNotFound(modelName);
        app.log.info({ modelName }, 'Stopped model configuration updated');
      } finally {
        configurationUpdateInFlight.delete(modelName);
      }

      return reply.code(200).send({
        modelName,
        state: ModelLifecycleState.STOPPED,
        previousState: ModelLifecycleState.STOPPED,
        message: 'Model configuration updated',
      });
    },
  );

  app.delete<DeleteModelRouteWithOptionalForceQueryParameter>(
    '/api/v1/models/:modelName',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName } = request.params;
      const force = request.query.force === true || request.query.force === 'true';
      assertValidModelName(modelName);

      if (!force) {
        // One implementation, shared with the import executor: snapshot → refusal ladder → claim
        // → move-clear → notification → teardown, with the same 202/409 surface. The teardown is
        // detached exactly as the inline route detached it, and `finishModelTeardown` owns the
        // claim release after the drain.
        const start = await beginModelRemoval(modelName, request.id);
        void start.completion;
        return reply.code(202).send({
          modelName,
          state: start.state,
          previousState: start.previousState,
          message: start.message,
        });
      }

      const [instances, record] = await Promise.all([
        deps.lifecycle.getInstancesForModel(modelName),
        deps.modelRepository.findByName(modelName),
      ]);

      if (instances.length === 0 && !record) {
        throw ControlPlaneError.modelNotFound(modelName);
      }
      if (configurationUpdateInFlight.has(modelName)) {
        throw ControlPlaneError.operationInProgress(
          modelName,
          'delete',
          'configuration-update-in-progress',
          'a configuration update is in progress',
        );
      }

      if (deletingInFlight.has(modelName)) {
        throw ControlPlaneError.operationInProgress(
          modelName,
          'delete',
          'delete-in-progress',
          'a delete is already in progress',
        );
      }
      if (stoppingInFlight.has(modelName)) {
        throw ControlPlaneError.operationInProgress(
          modelName,
          'delete',
          'stop-in-progress',
          'a stop is already in progress',
        );
      }
      const busyInstance = instances.find((instance) =>
        instanceOpInFlight.has(`${modelName}:${instance.instanceId}`),
      );
      if (busyInstance) {
        throw ControlPlaneError.operationInProgress(
          modelName,
          'delete',
          'instance-operation-in-progress',
          `an operation is already in progress on instance ${busyInstance.instanceId}`,
        );
      }

      deletingInFlight.add(modelName);
      try {
        await clearMoveForDelete(modelName, true);
        await Promise.all(
          instances.map((instance) =>
            deps.lifecycle.removeInstance(modelName, instance.instanceId, 'operator-forced'),
          ),
        );
        for (const instance of instances) {
          deps.memoryBudget.releaseInstanceReservations(instance.instanceId);
        }
        await deps.routingMap.removeModel(modelName);
        await deps.modelRepository.delete(modelName);
        app.log.warn(
          { modelName, instanceIds: instances.map((instance) => instance.instanceId) },
          'Model force-deleted without runner teardown',
        );
      } finally {
        deletingInFlight.delete(modelName);
      }

      return reply.code(202).send({
        modelName,
        state: ModelLifecycleState.STOPPED,
        previousState: deriveAggregateState(instances),
        message: 'Model force-deleted without runner teardown',
      });
    },
  );

  app.post<{ Params: { modelName: string } }>(
    '/api/v1/models/:modelName/sleep',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName } = request.params;
      assertValidModelName(modelName);
      await assertNoMove(modelName, 'sleep');

      const instances = await deps.lifecycle.getInstancesForModel(modelName);
      if (instances.length === 0) {
        throw ControlPlaneError.modelNotFound(modelName);
      }

      const active = instances.filter((i) => i.state === ModelLifecycleState.ACTIVE);
      if (active.length === 0) {
        throw ControlPlaneError.invalidState(modelName, deriveAggregateState(instances), 'sleep');
      }

      for (const instance of active) {
        if (!instance.runnerHost || !instance.runnerPort) {
          throw new ControlPlaneError(
            500,
            'INTERNAL_ERROR',
            `Instance ${instance.instanceId} of ${modelName} has no runner endpoint`,
          );
        }
      }
      await assertNoMove(modelName, 'sleep');
      if (modelLifecycleInFlight.has(modelName)) {
        throw ControlPlaneError.operationInProgress(
          modelName,
          'sleep',
          'operation-in-progress',
          'another lifecycle operation is already in progress',
        );
      }
      // Claim before the first state mutation and retain it until every background drain settles.
      modelLifecycleInFlight.add(modelName);

      // Atomically claim ACTIVE → DRAINING for every active instance before launching
      // background work.
      try {
        for (const instance of active) {
          await deps.lifecycle.transition(
            modelName,
            instance.instanceId,
            ModelLifecycleState.DRAINING,
          );
        }
        await refreshModelRoutingState(deps.lifecycle, deps.routingMap, modelName);
      } catch (err) {
        modelLifecycleInFlight.delete(modelName);
        throw err;
      }

      deps.notifications
        .createNotification({
          title: 'Model sleep initiated',
          description: `${modelName} is draining (${active.length} instance(s))`,
          variant: 'info',
          source: { type: 'model', name: modelName },
        })
        .catch((err: unknown) => {
          app.log.debug({ err, modelName }, 'Failed to create sleep notification');
        });

      void Promise.allSettled(
        active.map((instance) =>
          deps.sleepWake.sleepModel(
            modelName,
            instance.instanceId,
            deps.createRunnerClient(instance.runnerHost!, instance.runnerPort!, request.id),
            // Correlate the background drain (#342): `request.log` already binds this request's id
            // (`requestIdLogLabel` in server.ts), so no child is needed here.
            request.log,
          ),
        ),
      )
        .then((results) => {
          results.forEach((result, index) => {
            if (result.status === 'rejected') {
              app.log.error(
                { err: result.reason, modelName, instanceId: active[index].instanceId },
                'Background sleep failed',
              );
            }
          });
        })
        .finally(() => modelLifecycleInFlight.delete(modelName));

      return reply.code(202).send({
        modelName,
        state: ModelLifecycleState.DRAINING,
        previousState: ModelLifecycleState.ACTIVE,
        message: `Sleep initiated for ${active.length} instance(s)`,
      });
    },
  );

  app.post<{ Params: { modelName: string } }>(
    '/api/v1/models/:modelName/wake',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName } = request.params;
      assertValidModelName(modelName);
      await assertNoMove(modelName, 'wake');

      const instances = await deps.lifecycle.getInstancesForModel(modelName);
      if (instances.length === 0) {
        throw ControlPlaneError.modelNotFound(modelName);
      }

      const alreadyStarting = instances.filter((i) => i.state === ModelLifecycleState.STARTING);
      const sleeping = instances.filter((i) => i.state === ModelLifecycleState.SLEEPING);

      if (sleeping.length === 0) {
        if (alreadyStarting.length > 0) {
          return reply.code(202).send({
            modelName,
            state: ModelLifecycleState.STARTING,
            previousState: ModelLifecycleState.STARTING,
            message: 'Model is already waking up',
          });
        }
        throw ControlPlaneError.invalidState(modelName, deriveAggregateState(instances), 'wake');
      }

      for (const instance of sleeping) {
        if (!instance.runnerHost || !instance.runnerPort) {
          throw new ControlPlaneError(
            500,
            'INTERNAL_ERROR',
            `Instance ${instance.instanceId} of ${modelName} has no runner endpoint`,
          );
        }
      }
      await assertNoMove(modelName, 'wake');
      if (modelLifecycleInFlight.has(modelName)) {
        throw ControlPlaneError.operationInProgress(
          modelName,
          'wake',
          'operation-in-progress',
          'another lifecycle operation is already in progress',
        );
      }
      modelLifecycleInFlight.add(modelName);

      // Atomically claim SLEEPING → STARTING for every sleeping instance before launching
      // background work. Concurrent wake requests will fail this transition for instances
      // already claimed and simply skip them below.
      const claimed: InstanceState[] = [];
      try {
        for (const instance of sleeping) {
          try {
            await deps.lifecycle.transition(
              modelName,
              instance.instanceId,
              ModelLifecycleState.STARTING,
            );
            claimed.push(instance);
          } catch (err) {
            if (err instanceof StateConflictError) {
              // Lost the race on this instance — another concurrent wake claimed it first.
              continue;
            }
            // A real failure (Redis down, store error, corrupt record): the instance is neither
            // claimed nor woken, so surface it instead of dropping it silently (#303). The 202
            // body still reports `claimed.length`, honest about the partial wake (D5).
            app.log.error({ err, modelName, instanceId: instance.instanceId }, 'Wake claim failed');
            wakeClaimFailuresTotal.inc();
            void deps.clusterEvents?.publish({
              type: ClusterEventType.MODEL_STATE_CHANGED,
              modelName,
              timestamp: new Date().toISOString(),
              message: `Wake claim failed for ${instance.instanceId} of ${modelName}: ${
                err instanceof Error ? err.message : String(err)
              }`,
              data: { instanceId: instance.instanceId, reason: 'wake-claim-failed' },
            });
          }
        }
        await refreshModelRoutingState(deps.lifecycle, deps.routingMap, modelName);
      } catch (err) {
        modelLifecycleInFlight.delete(modelName);
        throw err;
      }

      deps.notifications
        .createNotification({
          title: 'Model wake initiated',
          description: `${modelName} is waking up (${claimed.length} instance(s))`,
          variant: 'info',
          source: { type: 'model', name: modelName },
        })
        .catch((err: unknown) => {
          app.log.debug({ err, modelName }, 'Failed to create wake notification');
        });

      void (async () => {
        try {
          const record = await deps.modelRepository.findByName(modelName);
          const requiredMemory = record?.requiredMemory ?? 0;
          const wakeTasks: Promise<void>[] = [];

          for (const instance of claimed) {
            if (requiredMemory > 0 && instance.workerId) {
              // #276: per-device shortfall check that excludes the waking instance's own hold (sleep
              // never released it, so availableBytes already nets it out — the old worker-wide sum
              // produced a phantom shortfall and evicted an innocent co-tenant). Legacy rows without
              // deviceIndices fall back to the worker-wide check verbatim.
              const shortfalls = wakeShortfalls(deps, instance, requiredMemory);

              if (shortfalls.length > 0) {
                const allInstances = await deps.lifecycle.getAllInstances();
                const inferenceTs = await deps.lifecycle.getLastInferenceTimestamps(
                  allInstances.map((s) => s.modelName),
                );
                for (const s of allInstances) {
                  s.lastInferenceAt = inferenceTs.get(s.modelName) ?? s.lastInferenceAt;
                }
                const allRecords = await deps.modelRepository.findAll();
                const pinnedModels = new Set(allRecords.filter((r) => r.pinned).map((r) => r.name));
                pinnedModels.add(modelName);
                const memoryByModel = new Map(
                  allRecords
                    .filter((r) => r.requiredMemory !== null)
                    .map((r) => [r.name, r.requiredMemory!]),
                );
                // Per-device victim sizing for the per-device shortfalls (#276): the LRU strategy
                // must compare a device shortfall against what eviction actually frees on THAT
                // device, so each candidate's figure is requiredMemory / tensorParallel. Built
                // from the same allRecords snapshot; the `|| 1` keeps the figure finite for a
                // degenerate 0 record (route validation already enforces >= 1 on deploy/update).
                const perDeviceMemoryByModel = new Map(
                  allRecords
                    .filter((r) => r.requiredMemory !== null)
                    .map((r) => [r.name, r.requiredMemory! / (r.tensorParallel || 1)]),
                );

                // Victim scope: per shortfall, only the waker's device co-location group (worker-wide
                // victims tore down healthy co-tenants on other devices for a shortfall on one
                // device — the same innocent-eviction class the per-device check exposed).
                const victims = selectWakeVictims(
                  deps,
                  instance,
                  shortfalls,
                  allInstances,
                  pinnedModels,
                  memoryByModel,
                  perDeviceMemoryByModel,
                );

                // Isolated per victim, same rationale as deployFromRecord's eviction loop: one
                // victim's teardown failure must not throw out of the wake task and strand the
                // remaining `claimed` instances (whose wakeModel dispatch below would then never
                // run, leaving them stuck in STARTING until reconciliation times out).
                const victimResults = await Promise.allSettled(
                  victims.map(async (victim) => {
                    const vs = await deps.lifecycle.getInstance(
                      victim.modelName,
                      victim.instanceId,
                    );
                    const ok = await teardownInstance(
                      app,
                      deps,
                      victim.modelName,
                      {
                        instanceId: victim.instanceId,
                        runnerHost: vs?.runnerHost ?? null,
                        runnerPort: vs?.runnerPort ?? null,
                      },
                      'Eviction (wake capacity reclamation)',
                      request.id,
                    );
                    if (ok) deps.eviction.recordEviction('wake');
                    return ok;
                  }),
                );
                const victimFailures = victimResults.filter(
                  (r) => r.status === 'rejected' || r.value === false,
                ).length;
                if (victimFailures > 0) {
                  app.log.error(
                    {
                      modelName,
                      instanceId: instance.instanceId,
                      victimFailures,
                      totalVictims: victims.length,
                    },
                    'Some eviction victims failed teardown during wake capacity reclamation',
                  );
                }
              }
            }

            const runnerClient = deps.createRunnerClient(
              instance.runnerHost!,
              instance.runnerPort!,
              request.id,
            );
            wakeTasks.push(
              deps.sleepWake
                .wakeModel(modelName, instance.instanceId, runnerClient, { claimed: true })
                .catch((err: unknown) => {
                  app.log.error(
                    { err, modelName, instanceId: instance.instanceId },
                    'Background wake failed',
                  );
                }),
            );
          }

          // Each dispatch already has a catch, so this aggregate cannot reject.
          await Promise.all(wakeTasks);
        } catch (err) {
          app.log.error(
            { err, modelName, claimed: claimed.length },
            'Background wake orchestration failed',
          );
        } finally {
          modelLifecycleInFlight.delete(modelName);
        }
      })();

      return reply.code(202).send({
        modelName,
        state: ModelLifecycleState.STARTING,
        previousState: ModelLifecycleState.SLEEPING,
        message: `Wake initiated for ${claimed.length} instance(s)`,
      });
    },
  );

  app.post<StopModelRouteWithOptionalForceQueryParameter>(
    '/api/v1/models/:modelName/stop',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName } = request.params;
      const force = request.query.force === true || request.query.force === 'true';
      assertValidModelName(modelName);
      await assertNoMove(modelName, 'stop');

      const instances = await deps.lifecycle.getInstancesForModel(modelName);
      if (instances.length === 0) {
        // No runtime state = nothing to stop. Mirrors sleep/wake. A record with no
        // instances is already "stopped"; use start or delete on it instead.
        throw ControlPlaneError.modelNotFound(modelName);
      }

      const aggregateState = deriveAggregateState(instances);
      if (force) {
        if (stoppingInFlight.has(modelName)) {
          throw ControlPlaneError.operationInProgress(
            modelName,
            'force stop',
            'stop-in-progress',
            'a stop is already in progress',
          );
        }
        stoppingInFlight.add(modelName);
        try {
          await Promise.all(
            instances.map(async (instance) => {
              await deps.lifecycle.removeInstance(
                modelName,
                instance.instanceId,
                'operator-forced',
              );
              await deps.instanceRepository.delete(instance.instanceId).catch(() => {});
              deps.memoryBudget.releaseInstanceReservations(instance.instanceId);
            }),
          );
          await deps.routingMap.removeModel(modelName);
          app.log.warn(
            { modelName, instanceIds: instances.map((instance) => instance.instanceId) },
            'Model force-stopped without runner teardown',
          );
        } finally {
          stoppingInFlight.delete(modelName);
        }
        return reply.code(202).send({
          modelName,
          state: ModelLifecycleState.STOPPED,
          previousState: aggregateState,
          message: 'Model force-stopped without runner teardown',
        });
      }

      if (!instances.some((i) => STOPPABLE_STATES.has(i.state))) {
        throw ControlPlaneError.invalidState(modelName, aggregateState, 'stop');
      }

      if (stoppingInFlight.has(modelName)) {
        throw ControlPlaneError.invalidState(modelName, aggregateState, 'stop');
      }
      await assertNoMove(modelName, 'stop');
      if (stoppingInFlight.has(modelName)) {
        throw ControlPlaneError.invalidState(modelName, aggregateState, 'stop');
      }
      stoppingInFlight.add(modelName);

      const stoppable = instances.filter((i) => STOPPABLE_STATES.has(i.state));

      deps.notifications
        .createNotification({
          title: 'Model stop initiated',
          description: `${modelName} is stopping (${stoppable.length} instance(s))`,
          variant: 'info',
          source: { type: 'model', name: modelName },
        })
        .catch((err: unknown) => {
          app.log.debug({ err, modelName }, 'Failed to create stop notification');
        });

      void (async () => {
        try {
          // Isolated per instance (Promise.allSettled over teardownInstance, which never
          // throws) — one instance's teardown failure must not leave the rest running and
          // holding VRAM the budget no longer accounts for. Record deliberately retained — this
          // is Stop, not Delete (see #121).
          const results = await Promise.allSettled(
            stoppable.map((instance) =>
              teardownInstance(app, deps, modelName, instance, 'Stop', request.id),
            ),
          );
          const failures = results.filter(
            (r) => r.status === 'rejected' || r.value === false,
          ).length;
          if (failures > 0) {
            app.log.error(
              { modelName, failures, total: stoppable.length },
              'Some instances failed teardown during model stop',
            );
          } else {
            app.log.info({ modelName, count: stoppable.length }, 'Model instances stopped');
          }
        } finally {
          stoppingInFlight.delete(modelName);
        }
      })();

      return reply.code(202).send({
        modelName,
        state: ModelLifecycleState.STOPPING,
        previousState: aggregateState,
        message: `Stop initiated for ${stoppable.length} instance(s)`,
      });
    },
  );

  app.post<{ Params: { modelName: string } }>(
    '/api/v1/models/:modelName/start',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName } = request.params;
      assertValidModelName(modelName);

      const [instances, record] = await Promise.all([
        deps.lifecycle.getInstancesForModel(modelName),
        deps.modelRepository.findByName(modelName),
      ]);

      if (!record) {
        throw ControlPlaneError.modelNotFound(modelName);
      }

      if (instances.length > 0) {
        // Instances exist — the model is running or transitioning, not stopped. Use
        // POST /api/v1/models/{modelName}/instances to add a replica instead.
        throw ControlPlaneError.invalidState(modelName, deriveAggregateState(instances), 'start');
      }

      await assertNoMove(modelName, 'start');
      const instanceId = mintInstanceId();
      launchingInFlight.add(modelName);
      let newState: ModelLifecycleState;
      let message: string;
      try {
        const launch = await deployFromRecord(app, deps, claims, record, instanceId, {
          requestId: request.id,
        });
        newState = launch.state;
        message = launch.message;
        if (launch.deployment) {
          void launch.deployment
            .then(
              () => undefined,
              () => undefined,
            )
            .finally(() => launchingInFlight.delete(modelName));
        } else {
          launchingInFlight.delete(modelName);
        }
      } catch (err) {
        launchingInFlight.delete(modelName);
        throw err;
      }

      return reply.code(202).send({
        modelName,
        instanceId,
        state: newState,
        previousState: ModelLifecycleState.STOPPED,
        message,
      });
    },
  );

  app.delete<{ Params: { modelName: string; instanceId: string } }>(
    '/api/v1/models/:modelName/instances/:instanceId',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName, instanceId } = request.params;
      assertValidModelName(modelName);
      assertValidInstanceId(instanceId);
      await assertNoMove(modelName, 'delete an instance for');

      const instance = await deps.lifecycle.getInstance(modelName, instanceId);
      if (!instance) {
        throw ControlPlaneError.modelNotFound(`${modelName}/${instanceId}`);
      }

      if (TRANSIENT_FOR_DELETE.has(instance.state)) {
        throw ControlPlaneError.invalidState(
          `${modelName}/${instanceId}`,
          instance.state,
          'delete',
        );
      }
      await assertNoMove(modelName, 'delete an instance for');

      const claimKey = `${modelName}:${instanceId}`;
      if (instanceOpInFlight.has(claimKey)) {
        throw ControlPlaneError.invalidState(
          `${modelName}/${instanceId}`,
          instance.state,
          'delete',
        );
      }
      instanceOpInFlight.add(claimKey);

      const previousState = instance.state;

      deps.notifications
        .createNotification({
          title: 'Model instance removal initiated',
          description: `${modelName} (${instanceId})`,
          variant: 'info',
          source: { type: 'model', name: modelName },
        })
        .catch((err: unknown) => {
          app.log.debug({ err, modelName, instanceId }, 'Failed to create notification');
        });

      void (async () => {
        try {
          const ok = await teardownInstance(
            app,
            deps,
            modelName,
            instance,
            'Instance delete',
            request.id,
          );
          if (ok) {
            app.log.info({ modelName, instanceId }, 'Model instance removed');
          }
        } finally {
          instanceOpInFlight.delete(claimKey);
        }
      })();

      return reply.code(202).send({
        modelName,
        instanceId,
        state: ModelLifecycleState.STOPPING,
        previousState,
        message: 'Instance removal initiated',
      });
    },
  );

  app.post<{ Params: { modelName: string; instanceId: string } }>(
    '/api/v1/models/:modelName/instances/:instanceId/sleep',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName, instanceId } = request.params;
      assertValidModelName(modelName);
      assertValidInstanceId(instanceId);
      await assertNoMove(modelName, 'sleep an instance for');

      const instance = await deps.lifecycle.getInstance(modelName, instanceId);
      if (!instance) {
        throw ControlPlaneError.modelNotFound(`${modelName}/${instanceId}`);
      }

      if (instance.state !== ModelLifecycleState.ACTIVE) {
        throw ControlPlaneError.invalidState(`${modelName}/${instanceId}`, instance.state, 'sleep');
      }

      if (!instance.runnerHost || !instance.runnerPort) {
        throw new ControlPlaneError(
          500,
          'INTERNAL_ERROR',
          `Instance ${instanceId} of ${modelName} has no runner endpoint`,
        );
      }
      await assertNoMove(modelName, 'sleep an instance for');

      const claimKey = `${modelName}:${instanceId}`;
      if (instanceOpInFlight.has(claimKey)) {
        throw ControlPlaneError.invalidState(`${modelName}/${instanceId}`, instance.state, 'sleep');
      }
      instanceOpInFlight.add(claimKey);

      try {
        await deps.lifecycle.transition(modelName, instanceId, ModelLifecycleState.DRAINING);
        await refreshModelRoutingState(deps.lifecycle, deps.routingMap, modelName);
      } catch (err) {
        instanceOpInFlight.delete(claimKey);
        throw err;
      }

      deps.notifications
        .createNotification({
          title: 'Model instance sleep initiated',
          description: `${modelName} (${instanceId}) is draining`,
          variant: 'info',
          source: { type: 'model', name: modelName },
        })
        .catch((err: unknown) => {
          app.log.debug({ err, modelName, instanceId }, 'Failed to create sleep notification');
        });

      const runnerClient = deps.createRunnerClient(
        instance.runnerHost,
        instance.runnerPort,
        request.id,
      );

      deps.sleepWake
        // `request.log` already binds this request's id (`requestIdLogLabel` in server.ts), so the
        // background drain's routing-map lines correlate without a child logger (#342).
        .sleepModel(modelName, instanceId, runnerClient, request.log)
        .catch((err: unknown) => {
          app.log.error({ err, modelName, instanceId }, 'Background sleep failed');
        })
        .finally(() => {
          instanceOpInFlight.delete(claimKey);
        });

      return reply.code(202).send({
        modelName,
        instanceId,
        state: ModelLifecycleState.DRAINING,
        previousState: ModelLifecycleState.ACTIVE,
        message: 'Sleep initiated',
      });
    },
  );

  app.post<{ Params: { modelName: string; instanceId: string } }>(
    '/api/v1/models/:modelName/instances/:instanceId/wake',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName, instanceId } = request.params;
      assertValidModelName(modelName);
      assertValidInstanceId(instanceId);
      await assertNoMove(modelName, 'wake an instance for');

      const instance = await deps.lifecycle.getInstance(modelName, instanceId);
      if (!instance) {
        throw ControlPlaneError.modelNotFound(`${modelName}/${instanceId}`);
      }

      if (instance.state === ModelLifecycleState.STARTING) {
        return reply.code(202).send({
          modelName,
          instanceId,
          state: ModelLifecycleState.STARTING,
          previousState: ModelLifecycleState.STARTING,
          message: 'Instance is already waking up',
        });
      }

      if (instance.state !== ModelLifecycleState.SLEEPING) {
        throw ControlPlaneError.invalidState(`${modelName}/${instanceId}`, instance.state, 'wake');
      }

      if (!instance.runnerHost || !instance.runnerPort) {
        throw new ControlPlaneError(
          500,
          'INTERNAL_ERROR',
          `Instance ${instanceId} of ${modelName} has no runner endpoint`,
        );
      }
      await assertNoMove(modelName, 'wake an instance for');

      const claimKey = `${modelName}:${instanceId}`;
      if (instanceOpInFlight.has(claimKey)) {
        throw ControlPlaneError.invalidState(`${modelName}/${instanceId}`, instance.state, 'wake');
      }
      instanceOpInFlight.add(claimKey);

      try {
        await deps.lifecycle.transition(modelName, instanceId, ModelLifecycleState.STARTING);
        await refreshModelRoutingState(deps.lifecycle, deps.routingMap, modelName);
      } catch (err) {
        instanceOpInFlight.delete(claimKey);
        throw err;
      }

      deps.notifications
        .createNotification({
          title: 'Model instance wake initiated',
          description: `${modelName} (${instanceId}) is waking up`,
          variant: 'info',
          source: { type: 'model', name: modelName },
        })
        .catch((err: unknown) => {
          app.log.debug({ err, modelName, instanceId }, 'Failed to create wake notification');
        });

      const runnerClient = deps.createRunnerClient(
        instance.runnerHost,
        instance.runnerPort,
        request.id,
      );

      deps.sleepWake
        .wakeModel(modelName, instanceId, runnerClient, { claimed: true })
        .catch((err: unknown) => {
          app.log.error({ err, modelName, instanceId }, 'Background wake failed');
        })
        .finally(() => {
          instanceOpInFlight.delete(claimKey);
        });

      return reply.code(202).send({
        modelName,
        instanceId,
        state: ModelLifecycleState.STARTING,
        previousState: ModelLifecycleState.SLEEPING,
        message: 'Wake initiated',
      });
    },
  );

  // ---------------------------------------------------------------------------
  // Model list export / import
  // ---------------------------------------------------------------------------

  // GET /api/v1/model-export — configuration only, YAML or JSON. A read: any replica answers.
  app.get<{ Querystring: { format?: string | string[] } }>(
    '/api/v1/model-export',
    async (request, reply) => {
      const { format } = request.query;
      if (
        format !== undefined &&
        (typeof format !== 'string' || !['json', 'yaml'].includes(format))
      ) {
        throw ControlPlaneError.invalidRequest('format must be json or yaml');
      }
      const chosen: 'json' | 'yaml' = format === 'yaml' ? 'yaml' : 'json';
      const [records, instances] = await Promise.all([
        deps.modelRepository.findAll(),
        deps.lifecycle.getAllInstances(),
      ]);
      const names = new Set(records.map((r) => r.name));
      for (const name of new Set(instances.map((i) => i.modelName))) {
        if (!names.has(name)) {
          app.log.warn(
            { modelName: name },
            'Model has no configuration row; it cannot be exported',
          );
        }
      }
      for (const record of records) {
        if (record.requiredMemory === null) {
          app.log.warn(
            { modelName: record.name },
            'Exported model has no requiredMemory; an import will reject this entry',
          );
        }
      }
      const body = serializeModelExportDocument(
        buildModelExportDocument(records, new Date()),
        chosen,
      );
      return reply
        .code(200)
        .type(
          chosen === 'yaml' ? 'application/yaml; charset=utf-8' : 'application/json; charset=utf-8',
        )
        .send(body);
    },
  );

  // POST /api/v1/model-imports — validate the whole document, then start one detached job.
  app.post<{ Body: unknown }>(
    '/api/v1/model-imports',
    { bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();

      const body = request.body as
        { mode?: unknown; onExisting?: unknown; document?: unknown } | null | undefined;
      const mode = body?.mode;
      if (mode !== ModelImportMode.MERGE && mode !== ModelImportMode.REPLACE_ALL) {
        throw ControlPlaneError.invalidRequest('mode must be MERGE or REPLACE_ALL');
      }
      if (typeof body?.document !== 'string' || body.document.length === 0) {
        throw ControlPlaneError.invalidRequest('document must be a non-empty string');
      }
      const onExisting = body.onExisting ?? ModelImportExistingPolicy.KEEP;
      if (
        onExisting !== ModelImportExistingPolicy.KEEP &&
        onExisting !== ModelImportExistingPolicy.REPLACE
      ) {
        throw ControlPlaneError.invalidRequest('onExisting must be KEEP or REPLACE');
      }

      const parsed = parseModelImportDocument(body.document, {
        maxModels: deps.config.modelImportMaxModels,
        maxBytes: deps.config.modelImportMaxDocumentBytes,
        mode,
      });
      if (!parsed.ok) throw ControlPlaneError.importDocumentInvalid(parsed.reason, parsed.errors);

      // Filesystem-only checks, sequentially and only once the structural pass is clean: nothing
      // is stopped, deleted or created until every entry's weights path has passed.
      const errors: ImportValidationError[] = [];
      for (const [index, entry] of parsed.entries.entries()) {
        if (errors.length >= 50) break;
        const entryErrors = await validateImportEntry(index, entry);
        errors.push(...entryErrors);
      }
      if (errors.length > 0) {
        throw ControlPlaneError.importDocumentInvalid('invalid', errors.slice(0, 50));
      }

      const status = await deps.modelImport.start(
        {
          mode,
          onExisting,
          entries: parsed.entries,
          requestId: request.id,
          // The job outlives this request and its audit line, so the asserted identity travels
          // with it (capped by `assertedActor`, same policy as the audit line).
          actor: assertedActor(request),
        },
        importExecutor,
      );
      return reply.code(202).send(status);
    },
  );

  // GET /api/v1/model-imports — in-flight plus the last 20 terminal jobs, newest first.
  app.get('/api/v1/model-imports', async (_request, reply) => {
    return reply.code(200).send({ imports: await deps.modelImport.list() });
  });

  // GET /api/v1/model-imports/:importId — one job from the shared ledger (any replica).
  app.get<{ Params: { importId: string } }>(
    '/api/v1/model-imports/:importId',
    async (request, reply) => {
      assertValidImportId(request.params.importId);
      const status = await deps.modelImport.get(request.params.importId);
      if (!status) throw ControlPlaneError.modelImportNotFound(request.params.importId);
      return reply.code(200).send(status);
    },
  );
}
