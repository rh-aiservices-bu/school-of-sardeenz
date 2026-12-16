import { randomUUID } from 'node:crypto';
import {
  ClusterEventType,
  ModelLifecycleState,
  RebalanceRecommendationMode,
  RebalanceRecommendationStatus,
  RebalanceStateChangedReason,
  RebalancingMode,
  type ControlPlaneComponents,
} from '@sardeenz/types';

import { ControlPlaneError } from '../errors.js';
import {
  rebalanceBreakerOpen,
  rebalancePressuredDevices,
  recordRebalanceOutcome,
  type RebalanceOutcome,
} from '../health/metrics.js';
import type { ClusterEventSink } from './cluster-events.js';
import type { MemoryBudgetService } from './memory-budget.js';
import type { ModelLifecycleService, MoveOperation } from './model-lifecycle.js';
import type { MoveFinishEvent } from './move-orchestration.js';
import { REBALANCER_ACTOR, type MoveInitiationService } from './move-initiation.js';
import type { ModelRepository } from './model-repository.js';
import type { NotificationService } from './notification.js';
import type { PlacementPipeline } from './placement.js';
import {
  deviceKey,
  PressureDetector,
  PressureReliefPolicy,
  type PolicySnapshot,
  type RebalancePolicy,
  type RebalancePolicyConfig,
} from './rebalance-policy.js';
import {
  currentRecordFor,
  deriveBreaker,
  deriveCooldowns,
  MAX_FAILURE_REASON_LENGTH,
  recordDeviceKey,
  type LedgerEpisode,
  type RebalanceRecommendation,
  type RebalancingLedger,
  type RebalancingLedgerConfig,
  type RebalancingLedgerState,
} from './rebalancing-ledger.js';
import type { WorkerPoolService } from './worker-pool.js';

// The rebalancer (ADR-045 D5-D7, M29 #421): the leader-only tick step that turns pressure episodes
// into recommendation records, executes them in automatic mode through the ordinary move
// transaction (`MoveInitiationService.start`), settles in-flight moves, and serves the apply and
// dismiss actions. All ledger changes go through `RebalancingLedger.mutate` (one write per tick).
//
// This module only ever *starts moves*. It never stops, sleeps or removes a model, and it does not
// touch the ADR-029 pool-pressure response.

export type RebalancerConfig = RebalancePolicyConfig & RebalancingLedgerConfig;

export interface RebalancerLogger {
  debug(obj: Record<string, unknown>, msg: string): void;
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface RebalancerDeps {
  config: RebalancerConfig;
  ledger: RebalancingLedger;
  lifecycle: Pick<
    ModelLifecycleService,
    | 'getAllInstances'
    | 'getInstance'
    | 'getMoveOperation'
    | 'getAllMoveOperations'
    | 'getLastInferenceTimestamps'
  >;
  memoryBudget: Pick<MemoryBudgetService, 'getAllBudgets' | 'getReservationHolders'>;
  workerPool: Pick<WorkerPoolService, 'getAllWorkers'>;
  modelRepository: Pick<ModelRepository, 'findAll'>;
  moveInitiation: Pick<MoveInitiationService, 'start' | 'isBusy'>;
  notifications?: Pick<NotificationService, 'createNotification'>;
  clusterEvents?: ClusterEventSink;
  logger: RebalancerLogger;
  /** The shared placement pipeline (index.ts), so the policy places with the deploy path's options. */
  placement?: PlacementPipeline;
  policy?: RebalancePolicy;
  detector?: PressureDetector;
  /** Test seam. */
  now?: () => Date;
}

/**
 * The mode the tick hands the rebalancer: a stored/default mode, or `frozen` when the settings
 * store could not be read (O27). Frozen proposes and starts nothing, but settles in-flight moves
 * and leaves records, episodes and detector state exactly as they are; only an explicit `off`
 * performs decision 5's expiry.
 */
export const REBALANCE_MODE_FROZEN = 'frozen' as const;
export type RebalancerTickMode = RebalancingMode | typeof REBALANCE_MODE_FROZEN;

/** What `ReconciliationService` calls. */
export interface RebalancerTickStep {
  evaluate(mode: RebalancerTickMode): Promise<void>;
  resetForLeadershipChange(): void;
}

type NotificationParams = Parameters<NotificationService['createNotification']>[0];
type StateData = { recommendationId?: string; workerId?: string; deviceIndex?: number };
/** A refusal notice waiting for its episode's state to reach the shared ledger. */
type PendingRefusalNotice = { device: string; since: string; notice: NotificationParams };

const { PROPOSED, APPLYING, APPLIED, FAILED, DISMISSED, EXPIRED } = RebalanceRecommendationStatus;
const Reason = RebalanceStateChangedReason;

/** Finish verdicts cached from finished moves (leader-local, FIFO). */
const MAX_CACHED_FINISHES = 64;

/** Refused automatic start: 30 s doubling, capped at 15 min (one shipped tick is 30 s). */
const REFUSAL_BACKOFF_BASE_MS = 30_000;
const REFUSAL_BACKOFF_MAX_MS = 900_000;
function refusalDelayMs(attempts: number): number {
  return Math.min(REFUSAL_BACKOFF_BASE_MS * 2 ** (attempts - 1), REFUSAL_BACKOFF_MAX_MS);
}

function sameTarget(
  a: RebalanceRecommendation['target'],
  b: RebalanceRecommendation['target'],
): boolean {
  if (a.workerId !== b.workerId || a.deviceIndices.length !== b.deviceIndices.length) return false;
  const x = [...a.deviceIndices].sort((p, q) => p - q);
  const y = [...b.deviceIndices].sort((p, q) => p - q);
  return x.every((v, i) => v === y[i]);
}

function cap(text: string): string {
  return text.length > MAX_FAILURE_REASON_LENGTH ? text.slice(0, MAX_FAILURE_REASON_LENGTH) : text;
}

export class Rebalancer implements RebalancerTickStep {
  private readonly detector: PressureDetector;
  private readonly policy: RebalancePolicy;
  private readonly finishes = new Map<string, { success: boolean; message: string | undefined }>();
  /**
   * Refusal notices whose ledger write has not persisted yet, keyed by device and episode `since`.
   * Emitted by the mutation (tick or route) that shares their episode's state, never replayed after
   * a leadership change, and dropped whenever the ledger discards the local copy those notices
   * describe (`dropStashedNoticesIfDiscarded`).
   */
  private readonly pendingRefusalNotices = new Map<string, PendingRefusalNotice>();
  /** undefined = not yet derived this leadership epoch. */
  private breakerOpen: boolean | undefined;

  constructor(private readonly deps: RebalancerDeps) {
    this.detector = deps.detector ?? new PressureDetector(deps.config);
    this.policy = deps.policy ?? new PressureReliefPolicy(deps.config, deps.placement);
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  /** Leadership change (either direction): drop every leader-epoch field. Never throws, no I/O. */
  resetForLeadershipChange(): void {
    this.detector.reset();
    this.deps.ledger.invalidate();
    // A promoted leader never observed the attempts a stashed notice describes, and its own later
    // refusal is the first shared one.
    this.pendingRefusalNotices.clear();
    this.breakerOpen = undefined;
    rebalancePressuredDevices.set(0);
    rebalanceBreakerOpen.set(0);
  }

  readShared(): Promise<RebalancingLedgerState> {
    return this.deps.ledger.readShared();
  }

  /**
   * Move-orchestration finish listener: remembers each move's verdict (and, on failure, why) so the
   * settle step reports the move's own result rather than inferring it from the replacement's state
   * at the next tick (O-candidate I).
   */
  recordMoveFinish(event: MoveFinishEvent): void {
    const id = event.operation.replacementInstanceId;
    if (!id) return;
    const message = event.success ? undefined : event.failureMessage;
    this.finishes.delete(id);
    this.finishes.set(id, { success: event.success, message });
    while (this.finishes.size > MAX_CACHED_FINISHES) {
      const oldest = this.finishes.keys().next().value as string;
      this.finishes.delete(oldest);
    }
  }

  /** False while the episode's last refusal says the next attempt is not due yet. */
  private mayAttempt(ep: LedgerEpisode, now: Date): boolean {
    const backoff = ep.refusalBackoff;
    // `asEpisode` drops a stored value whose `retryAfter` does not parse, so a value that entered
    // through the loader cannot be `NaN` here.
    return !backoff || Date.parse(backoff.retryAfter) <= now.getTime();
  }

  // ---------------------------------------------------------------------------------------------
  // Tick step
  // ---------------------------------------------------------------------------------------------

  async evaluate(mode: RebalancerTickMode): Promise<void> {
    const now = this.now();
    const nowIso = now.toISOString();
    const { config, lifecycle, memoryBudget, workerPool, modelRepository, moveInitiation } =
      this.deps;
    const effects: Array<() => void> = [];
    const reasons = new Map<RebalanceStateChangedReason, { data: StateData; message: string }>();
    const noteReason = (
      reason: RebalanceStateChangedReason,
      data: StateData,
      message: string,
    ): void => {
      if (!reasons.has(reason)) reasons.set(reason, { data, message });
    };
    const outcome = (
      r: { trigger: { signal: RebalanceRecommendation['trigger']['signal'] } },
      o: RebalanceOutcome,
    ): void => {
      effects.push(() => recordRebalanceOutcome(r.trigger.signal, o));
    };
    const expire = (r: RebalanceRecommendation): void => {
      r.status = EXPIRED;
      r.updatedAt = nowIso;
      outcome(r, 'expired');
      noteReason(
        Reason.recommendation_updated,
        { recommendationId: r.id },
        'Rebalancing: recommendation expired',
      );
    };

    const mutation = this.deps.ledger.mutate(async (draft) => {
      // Phase A: every fallible read, before any start() call.
      const applying = draft.recommendations.filter((r) => r.status === APPLYING);
      const settleInputs: Array<{
        r: RebalanceRecommendation;
        op: MoveOperation | null;
        replacementState: ModelLifecycleState | undefined;
        replacementError: string | null | undefined;
      }> = [];
      for (const r of applying) {
        const op = await lifecycle.getMoveOperation(r.modelName);
        const replacement = r.replacementInstanceId
          ? await lifecycle.getInstance(r.modelName, r.replacementInstanceId)
          : null;
        settleInputs.push({
          r,
          op,
          replacementState: replacement?.state,
          replacementError: replacement?.errorMessage,
        });
      }

      let budgets: ReturnType<MemoryBudgetService['getAllBudgets']> = [];
      let workers: ReturnType<WorkerPoolService['getAllWorkers']> = [];
      let instances: Awaited<ReturnType<ModelLifecycleService['getAllInstances']>> = [];
      let holdsByDevice = new Map<string, Set<string>>();
      let models = new Map<string, Awaited<ReturnType<ModelRepository['findAll']>>[number]>();
      let moveOps: MoveOperation[] = [];
      if (mode !== RebalancingMode.off && mode !== REBALANCE_MODE_FROZEN) {
        budgets = memoryBudget.getAllBudgets();
        workers = workerPool.getAllWorkers();
        instances = await lifecycle.getAllInstances();
        // Enrich LRU ordering like the other LRU consumers do (lastInferenceAt is per logical model).
        const ts = await lifecycle.getLastInferenceTimestamps(instances.map((s) => s.modelName));
        for (const s of instances) s.lastInferenceAt = ts.get(s.modelName) ?? s.lastInferenceAt;
        holdsByDevice = new Map();
        for (const b of budgets) {
          for (const d of b.devices) {
            const holders = memoryBudget.getReservationHolders(b.workerId, d.deviceIndex);
            if (holders.size === 0) continue;
            holdsByDevice.set(deviceKey(b.workerId, d.deviceIndex), new Set(holders.keys()));
          }
        }
        models = new Map((await modelRepository.findAll()).map((m) => [m.name, m]));
        moveOps = await lifecycle.getAllMoveOperations();
      }

      // Phase B: decisions and guarded start() calls. Nothing below may throw after a start.

      // Step 2 - settle in-flight moves (every mode).
      for (const { r, op, replacementState, replacementError } of settleInputs) {
        if (op && op.replacementInstanceId === r.replacementInstanceId) continue; // still running
        r.updatedAt = nowIso;
        // The move's own verdict (finish listener) wins; fall back to the replacement's state.
        const finish = r.replacementInstanceId
          ? this.finishes.get(r.replacementInstanceId)
          : undefined;
        const succeeded = finish ? finish.success : replacementState === ModelLifecycleState.ACTIVE;
        if (succeeded) {
          r.status = APPLIED;
          outcome(r, 'applied');
        } else {
          r.status = FAILED;
          r.failureReason = cap(finish?.message ?? replacementError ?? 'move did not complete');
          outcome(r, 'failed');
        }
        noteReason(
          Reason.recommendation_updated,
          { recommendationId: r.id },
          'Rebalancing: recommendation updated',
        );
      }

      // Frozen (settings store unreadable, O27): settling above is all that runs. No expiry, no
      // episode or detector changes, no proposals, no starts.
      if (mode === REBALANCE_MODE_FROZEN) return;

      // Step 1 - off: expire proposals, drop episodes, forget debounce. Dropping the episodes is what
      // ends every dismissal's suppression; a `DISMISSED` record itself stays terminal.
      if (mode === RebalancingMode.off) {
        for (const r of draft.recommendations) {
          if (r.status === PROPOSED) expire(r);
        }
        const first = draft.episodes[0];
        if (first) {
          noteReason(
            Reason.episode_closed,
            { workerId: first.workerId, deviceIndex: first.deviceIndex },
            `Rebalancing: episode closed on ${first.workerId} GPU ${first.deviceIndex}`,
          );
          draft.episodes = [];
        }
        this.detector.reset();
        return;
      }

      // Step 3 - detect. Oldest-first: the first row per device survives (failover seed).
      const input = [...draft.episodes].sort((a, b) => a.since.localeCompare(b.since));
      const result = this.detector.evaluate({
        budgets,
        instances,
        holdsByDevice,
        openEpisodes: input,
        now,
      });
      const prevByKey = new Map<string, LedgerEpisode>();
      for (const e of input) {
        const k = deviceKey(e.workerId, e.deviceIndex);
        if (!prevByKey.has(k)) prevByKey.set(k, e);
      }
      draft.episodes = result.open.map((ep) => {
        const prev = prevByKey.get(deviceKey(ep.workerId, ep.deviceIndex));
        return {
          ...ep,
          remedy: prev?.remedy ?? 'pending',
          noTargetNotified: prev?.noTargetNotified ?? false,
          ...(prev?.refusalBackoff ? { refusalBackoff: prev.refusalBackoff } : {}),
          ...(prev?.refusalNotified === true ? { refusalNotified: true } : {}),
          ...(prev?.dismissedRecordId ? { dismissedRecordId: prev.dismissedRecordId } : {}),
        };
      });
      for (const ep of result.opened) {
        noteReason(
          Reason.episode_opened,
          { workerId: ep.workerId, deviceIndex: ep.deviceIndex },
          `Rebalancing: episode opened on ${ep.workerId} GPU ${ep.deviceIndex}`,
        );
      }
      for (const c of result.closed) {
        noteReason(
          Reason.episode_closed,
          { workerId: c.episode.workerId, deviceIndex: c.episode.deviceIndex },
          `Rebalancing: episode closed on ${c.episode.workerId} GPU ${c.episode.deviceIndex}`,
        );
      }
      if (result.duplicates.length > 0) {
        this.deps.logger.warn(
          { count: result.duplicates.length },
          'Dropped duplicate rebalancing episode rows',
        );
      }
      const openKeys = new Set(draft.episodes.map((e) => deviceKey(e.workerId, e.deviceIndex)));
      for (const r of draft.recommendations) {
        if (r.status === PROPOSED && !openKeys.has(recordDeviceKey(r))) {
          expire(r);
        }
      }

      const cooldowns = deriveCooldowns(draft.recommendations, now, config);
      const moveOpModels = new Set(moveOps.map((o) => o.modelName));
      const budgetsByWorker = new Map(budgets.map((b) => [b.workerId, b]));
      const snapshotFor = (episodeKey: string): PolicySnapshot => {
        const excludedModels = new Set<string>([...moveOpModels, ...cooldowns.excludedModels]);
        for (const r of draft.recommendations) {
          if (
            (r.status === PROPOSED || r.status === APPLYING) &&
            recordDeviceKey(r) !== episodeKey
          ) {
            excludedModels.add(r.modelName);
          }
        }
        return {
          workers,
          budgets: budgetsByWorker,
          instances,
          holdsByDevice,
          models,
          openEpisodes: draft.episodes,
          excludedModels,
          excludedTargets: cooldowns.excludedTargets,
          isBusy: (m: string): boolean => {
            try {
              return moveInitiation.isBusy(m);
            } catch {
              return true; // unbound initiator: conservative
            }
          },
          now,
        };
      };
      const episodeFor = (k: string): LedgerEpisode | undefined =>
        draft.episodes.find((e) => deviceKey(e.workerId, e.deviceIndex) === k);

      // Step 4 - re-validate standing proposals against a fresh decision.
      for (const r of draft.recommendations) {
        if (r.status !== PROPOSED) continue;
        const k = recordDeviceKey(r);
        const ep = episodeFor(k);
        if (!ep) continue;
        const d = this.policy.decide(ep, snapshotFor(k));
        if (
          d.kind !== 'move' ||
          d.modelName !== r.modelName ||
          d.sourceInstanceId !== r.sourceInstanceId ||
          !sameTarget(d.target, r.target)
        ) {
          expire(r);
        }
      }

      // Step 5 - propose, and execute in automatic mode.
      let applyingCount = draft.recommendations.filter((r) => r.status === APPLYING).length;
      const breakerOpenNow = deriveBreaker(draft.recommendations, now, config).open;
      const mayStart = (): boolean =>
        mode === RebalancingMode.automatic &&
        !breakerOpenNow &&
        applyingCount === 0 &&
        moveOps.length === 0;

      const tryStart = async (
        ep: LedgerEpisode,
        rec: RebalanceRecommendation,
      ): Promise<{ replacementInstanceId: string } | undefined> => {
        try {
          return await moveInitiation.start({
            modelName: rec.modelName,
            instanceId: rec.sourceInstanceId,
            targetWorkerId: rec.target.workerId,
            targetDeviceIndices: [...rec.target.deviceIndices],
            actor: REBALANCER_ACTOR,
            requestId: rec.id,
          });
        } catch (err) {
          const details = err instanceof ControlPlaneError ? err.details : undefined;
          const code = err instanceof ControlPlaneError ? err.code : 'INTERNAL_ERROR';
          const reason = (details as { reason?: unknown } | undefined)?.reason;
          const attempts = (ep.refusalBackoff?.attempts ?? 0) + 1;
          const delayMs = refusalDelayMs(attempts);
          ep.refusalBackoff = {
            attempts,
            retryAfter: new Date(now.getTime() + delayMs).toISOString(),
          };
          // One notice per episode, not per attempt: a successful start clears the retry delay but
          // not this flag, so a later refusal in the same episode stays silent. The notice is queued
          // apart from `effects` because it describes shared episode state: `flushRefusalNotices`
          // emits it in whichever mutation (this tick, or a route that re-persists the dirty draft)
          // first reaches Redis.
          if (!ep.refusalNotified) {
            ep.refusalNotified = true;
            const device = deviceKey(ep.workerId, ep.deviceIndex);
            this.pendingRefusalNotices.set(`${device}|${ep.since}`, {
              device,
              since: ep.since,
              notice: {
                title: 'Automatic move refused',
                description: `Move ${rec.modelName} → ${rec.target.workerId} GPU ${rec.target.deviceIndices.join(', ')} was refused (${code}: ${String(reason)}); the next attempt is due after ${Math.round(delayMs / 1000)} s`,
                variant: 'warning',
                source: { type: 'model', name: rec.modelName },
              },
            });
          }
          this.deps.logger.info(
            {
              modelName: rec.modelName,
              recommendationId: rec.id,
              code,
              reason,
              attempts,
              retryAfterMs: delayMs,
            },
            'Automatic move refused; backing off',
          );
          return undefined;
        }
      };
      const announceStart = (rec: RebalanceRecommendation): void => {
        effects.push(() =>
          this.notify({
            title: `Automatic move started: ${rec.modelName} → ${rec.target.workerId}`,
            description: `Relieving ${rec.trigger.workerId} GPU ${rec.trigger.deviceIndex} (${rec.trigger.signal})`,
            variant: 'info',
            source: { type: 'model', name: rec.modelName },
          }),
        );
        noteReason(
          Reason.recommendation_updated,
          { recommendationId: rec.id },
          'Rebalancing: automatic move started',
        );
      };

      const ordered = [...draft.episodes].sort((a, b) => a.since.localeCompare(b.since));
      for (const ep of ordered) {
        const k = deviceKey(ep.workerId, ep.deviceIndex);
        const existing = currentRecordFor(ep, draft.recommendations);
        if (existing) {
          if (existing.status === PROPOSED && mayStart() && this.mayAttempt(ep, now)) {
            // 5b: a standing proposal becomes an automatic move (advisory -> automatic switch).
            // A backed-off episode falls through to the `continue`: its record already exists, so
            // there is no proposal left to create.
            const started = await tryStart(ep, existing);
            if (started) {
              delete ep.refusalBackoff;
              existing.status = APPLYING;
              existing.updatedAt = nowIso;
              existing.initiatedBy = REBALANCER_ACTOR;
              existing.replacementInstanceId = started.replacementInstanceId;
              applyingCount += 1;
              announceStart(existing);
            }
          }
          continue;
        }

        if (ep.dismissedRecordId) continue; // the episode's dismissal is still in force

        // A step-4 decision is never reused: the exclusion set it saw may have changed since (a
        // record on another device expired earlier in this same tick), so the decision is computed
        // on this snapshot.
        const snapshot = snapshotFor(k);
        const d = this.policy.decide(ep, snapshot);
        if (d.kind === 'no-target') {
          ep.remedy = 'no-target';
          if (!ep.noTargetNotified) {
            ep.noTargetNotified = true;
            const pct = ep.totalBytes > 0 ? Math.round((ep.usedBytes * 100) / ep.totalBytes) : 0;
            effects.push(() => {
              this.notify({
                title: 'GPU under memory pressure — no model could be relocated',
                description: `Worker ${ep.workerId} GPU ${ep.deviceIndex}: ${ep.signal} at ${pct}% and no candidate could be placed`,
                variant: 'warning',
                source: { type: 'worker', name: ep.workerId },
              });
              recordRebalanceOutcome(ep.signal, 'no_target');
            });
            noteReason(
              Reason.no_target,
              { workerId: ep.workerId, deviceIndex: ep.deviceIndex },
              `Rebalancing: no relocation target for ${ep.workerId} GPU ${ep.deviceIndex}`,
            );
          }
          continue;
        }

        ep.remedy = 'pending';
        const rec: RebalanceRecommendation = {
          id: randomUUID(),
          status: PROPOSED,
          createdAt: nowIso,
          updatedAt: nowIso,
          mode:
            mode === RebalancingMode.automatic
              ? RebalanceRecommendationMode.automatic
              : RebalanceRecommendationMode.advisory,
          trigger: d.trigger,
          modelName: d.modelName,
          sourceInstanceId: d.sourceInstanceId,
          footprintBytes: d.footprintBytes,
          sufficient: d.sufficient,
          target: d.target,
        };
        if (mayStart()) {
          // A backed-off episode attempts nothing and records nothing: a refusal must not gain a
          // second lifecycle (a PROPOSED row created only to be auto-started later), and the
          // operator already has the once-per-episode notice.
          if (!this.mayAttempt(ep, now)) continue;
          const started = await tryStart(ep, rec);
          if (!started) continue; // refused: nothing recorded; the backoff gates the next attempt
          delete ep.refusalBackoff;
          rec.status = APPLYING;
          rec.initiatedBy = REBALANCER_ACTOR;
          rec.replacementInstanceId = started.replacementInstanceId;
          draft.recommendations.unshift(rec);
          applyingCount += 1;
          outcome(rec, 'proposed');
          announceStart(rec);
        } else {
          draft.recommendations.unshift(rec);
          outcome(rec, 'proposed');
          effects.push(() =>
            this.notify({
              title: 'Rebalancing recommendation',
              description: `Move ${rec.modelName} off ${rec.trigger.workerId} GPU ${rec.trigger.deviceIndex} to ${rec.target.workerId} GPU ${rec.target.deviceIndices.join(', ')}`,
              variant: 'info',
              source: { type: 'model', name: rec.modelName },
            }),
          );
          noteReason(
            Reason.recommendation_updated,
            { recommendationId: rec.id },
            'Rebalancing: recommendation proposed',
          );
        }
      }
    }, now);
    let persisted: boolean;
    try {
      ({ persisted } = await mutation);
    } catch (error) {
      this.dropStashedNoticesIfDiscarded();
      throw error;
    }

    // After the (single) write: side effects, breaker transition, gauges.
    if (persisted) this.flushRefusalNotices();
    for (const run of effects) run();
    for (const [reason, { data, message }] of reasons) this.publish(reason, data, message, nowIso);

    // Frozen (O27): nothing can start, so the breaker's transition is neither announced nor
    // published — and the edge is not consumed: the first non-frozen tick announces the live state,
    // but only against an evaluated one (a leadership change leaves `breakerOpen` undefined, which
    // announces nothing). Both gauges keep their last evaluated value across a frozen tick; a
    // leadership change zeroes them until the next non-frozen tick.
    if (mode !== REBALANCE_MODE_FROZEN) {
      const snap = this.deps.ledger.snapshot();
      const breaker = deriveBreaker(snap.recommendations, now, config);
      if (
        this.breakerOpen !== undefined &&
        breaker.open !== this.breakerOpen &&
        mode !== RebalancingMode.off
      ) {
        if (breaker.open) {
          this.notify({
            title: 'Automatic rebalancing paused',
            description: `${breaker.consecutiveFailures} consecutive automatic moves failed; paused until ${breaker.openUntil}`,
            variant: 'danger',
            source: { type: 'system' },
          });
        } else {
          this.notify({
            title: 'Automatic rebalancing resumed',
            description: 'The failure window has passed',
            variant: 'info',
            source: { type: 'system' },
          });
        }
        this.publish(
          Reason.breaker_changed,
          {},
          breaker.open ? 'Rebalancing: breaker opened' : 'Rebalancing: breaker closed',
          nowIso,
        );
      }
      this.breakerOpen = breaker.open;
      rebalanceBreakerOpen.set(breaker.open ? 1 : 0);
      rebalancePressuredDevices.set(mode === RebalancingMode.off ? 0 : snap.episodes.length);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Routes
  // ---------------------------------------------------------------------------------------------

  /**
   * Start the recommended move for a PROPOSED record. Works while a system move is APPLYING and
   * while the breaker is open (decision 9). `start` gets no `actor` (the request's own audit line
   * records the human); a refusal propagates unchanged and the record stays PROPOSED.
   */
  async applyRecommendation(
    id: string,
    actor: string,
    requestId: string,
  ): Promise<RebalanceRecommendation> {
    const now = this.now();
    // Set once `start()` has resolved: from then on the move exists and cannot be undone.
    let started: { replacementInstanceId: string; modelName: string } | undefined;
    let result: RebalanceRecommendation;
    let persisted = false;
    try {
      ({ result, persisted } = await this.deps.ledger.mutate(async (draft) => {
        const r = draft.recommendations.find((x) => x.id === id);
        if (!r) throw ControlPlaneError.rebalanceRecommendationNotFound(id);
        if (r.status !== PROPOSED) throw ControlPlaneError.recommendationNotProposed(id, r.status);
        const move = await this.deps.moveInitiation.start({
          modelName: r.modelName,
          instanceId: r.sourceInstanceId,
          targetWorkerId: r.target.workerId,
          targetDeviceIndices: [...r.target.deviceIndices],
          requestId,
        });
        started = { replacementInstanceId: move.replacementInstanceId, modelName: r.modelName };
        r.status = APPLYING;
        r.updatedAt = now.toISOString();
        r.initiatedBy = actor;
        r.replacementInstanceId = move.replacementInstanceId;
        this.deps.logger.info(
          {
            recommendationId: id,
            modelName: r.modelName,
            sourceInstanceId: r.sourceInstanceId,
            target: r.target,
            replacementInstanceId: move.replacementInstanceId,
            actor,
            requestId,
          },
          'Rebalancing recommendation applied; move started',
        );
        return structuredClone(r);
      }, now));
    } catch (err) {
      this.dropStashedNoticesIfDiscarded();
      if (!started) throw err; // start() itself refused (or nothing ran): the contract's "nothing moved"
      // The move is running but the record could not be committed (lost leadership, CAS conflict,
      // ...). A retryable 503 would lie ("nothing moved"), so surface a non-retryable 500.
      this.deps.logger.warn(
        {
          recommendationId: id,
          modelName: started.modelName,
          replacementInstanceId: started.replacementInstanceId,
          actor,
          requestId,
          code: err instanceof ControlPlaneError ? err.code : 'INTERNAL_ERROR',
        },
        'Move started but the recommendation record could not be updated',
      );
      throw ControlPlaneError.rebalanceMoveStartedRecordNotUpdated(started.replacementInstanceId);
    }
    // This route's write can be the one that shares a dirty refusal episode; announce it here so the
    // notice and the flag land in the same call.
    if (persisted) this.flushRefusalNotices();
    this.publish(
      Reason.recommendation_updated,
      { recommendationId: id },
      'Rebalancing: recommendation applied',
      now.toISOString(),
    );
    return result;
  }

  /**
   * PROPOSED -> DISMISSED. The record stays terminal; suppression rides a marker on the device's
   * open episode, so it ends exactly when that episode closes.
   */
  async dismissRecommendation(id: string): Promise<RebalanceRecommendation> {
    const now = this.now();
    let result: RebalanceRecommendation;
    let persisted: boolean;
    try {
      ({ result, persisted } = await this.deps.ledger.mutate((draft) => {
        const r = draft.recommendations.find((x) => x.id === id);
        if (!r) throw ControlPlaneError.rebalanceRecommendationNotFound(id);
        if (r.status !== PROPOSED) throw ControlPlaneError.recommendationNotProposed(id, r.status);
        r.status = DISMISSED;
        r.updatedAt = now.toISOString();
        const ep = draft.episodes.find(
          (e) => deviceKey(e.workerId, e.deviceIndex) === recordDeviceKey(r),
        );
        // No episode: nothing to suppress, and the record is still dismissed.
        if (ep) ep.dismissedRecordId = r.id;
        return structuredClone(r);
      }, now));
    } catch (error) {
      this.dropStashedNoticesIfDiscarded();
      throw error;
    }
    // This route's write can be the one that shares a dirty refusal episode (see the tick).
    if (persisted) this.flushRefusalNotices();
    recordRebalanceOutcome(result.trigger.signal, 'dismissed');
    this.publish(
      Reason.recommendation_updated,
      { recommendationId: id },
      'Rebalancing: recommendation dismissed',
      now.toISOString(),
    );
    return result;
  }

  // ---------------------------------------------------------------------------------------------

  /**
   * A discarded local copy (leadership lost, CAS conflict) takes the stash with it: the notices
   * describe `refusalNotified`/`refusalBackoff` fields that copy held, and a later write would share
   * neither. A mutation whose callback merely threw keeps the copy, so the stash survives. Called on
   * every mutation that can discard the copy: the tick, apply and dismiss.
   */
  private dropStashedNoticesIfDiscarded(): void {
    if (!this.deps.ledger.isLoaded) this.pendingRefusalNotices.clear();
  }

  /**
   * Emit the refusal notices whose episode state this leader has now persisted, and drop them. A
   * notice is dropped with its episode: the stash is keyed by device and `since`, so an episode that
   * closed (or reopened on the same device) never inherits an earlier one's notice.
   */
  private flushRefusalNotices(): void {
    if (this.pendingRefusalNotices.size === 0) return;
    const openSince = new Map<string, string>();
    for (const ep of this.deps.ledger.snapshot().episodes) {
      openSince.set(deviceKey(ep.workerId, ep.deviceIndex), ep.since);
    }
    for (const pending of this.pendingRefusalNotices.values()) {
      if (openSince.get(pending.device) === pending.since) this.notify(pending.notice);
    }
    this.pendingRefusalNotices.clear();
  }

  private notify(params: NotificationParams): void {
    const { notifications } = this.deps;
    if (!notifications) return;
    notifications.createNotification(params).catch(() => {});
  }

  private publish(
    reason: RebalanceStateChangedReason,
    data: StateData,
    message: string,
    timestamp: string,
  ): void {
    const event: ControlPlaneComponents['schemas']['ClusterEvent'] = {
      type: ClusterEventType.REBALANCE_STATE_CHANGED,
      timestamp,
      message,
      data: { reason, ...data },
    };
    try {
      void Promise.resolve(this.deps.clusterEvents?.publish(event)).catch(() => {});
    } catch {
      // Event publication is advisory.
    }
  }
}
