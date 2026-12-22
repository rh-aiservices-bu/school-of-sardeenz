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
//
// A refused automatic start backs off per episode and raises at most one notice per eligible refusal
// run: the notice is held until the backoff it describes is in the shared ledger, describes that
// backoff exactly, and is superseded by a successful start (which also refunds an unemitted notice's
// one-per-episode quota) or by the episode closing.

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
/**
 * One staged refusal notice: the leadership epoch whose callback produced it, the device and episode it
 * belongs to, and the refusal it describes (`attempts`/`retryAfter` are the episode's backoff fields,
 * so emission can require an exact match).
 */
type StashEntry = {
  generation: number;
  device: string;
  since: string;
  attempts: number;
  retryAfter: string;
  notice: NotificationParams;
};

/** One pending notice per device and episode. */
function refusalNoticeKey(device: string, since: string): string {
  return `${device}|${since}`;
}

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
   * Refusal notices whose backoff has not reached the shared ledger yet, keyed by
   * `${device}|${since}`. At most one per episode, always describing that episode's newest
   * unannounced refusal, and emitted only when the shared episode carries exactly that
   * `refusalBackoff` (`commitStaged`). Cleared on a leadership change — safe because the ledger
   * refuses to publish a mutation from a superseded epoch — and whenever a mutation discards this
   * leader's local copy, never for a route's own 404/409, which leaves the dirty draft (and the flag
   * that spends the quota) publishable.
   */
  private readonly pendingRefusalNotices = new Map<string, StashEntry>();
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
    // Safe because the two halves ship together: `invalidate()` bumps the ledger's generation, so a
    // mutation still inside its callback refuses to publish the draft a reset would strip of its
    // notice. Without the generation check this clear could lose a warning (round 9); without this
    // clear a stale entry from a previous epoch could announce an identical backoff twice.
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
    /** Refusal notices this tick observed; adopted only if its mutation returns normally. */
    const staged: StashEntry[] = [];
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
          // The backoff as it stood before this attempt: only an entry describing exactly it
          // belongs to this leader's own continuing run (see the refresh test below).
          const previous = ep.refusalBackoff;
          const attempts = (previous?.attempts ?? 0) + 1;
          const delayMs = refusalDelayMs(attempts);
          const retryAfter = new Date(now.getTime() + delayMs).toISOString();
          ep.refusalBackoff = { attempts, retryAfter };
          // One notice per episode, by whoever announced it: a first refusal stages the notice and
          // sets the flag; a refusal that continues this leader's own unannounced run refreshes that
          // entry's facts (only while the entry still describes the backoff this attempt replaced).
          // A stale entry from another epoch or replica is left untouched, so it can neither be
          // refreshed into a match nor announce anything. Staged apart from `effects` because the
          // notice describes shared episode state, not a local event.
          const device = deviceKey(ep.workerId, ep.deviceIndex);
          const pending = this.pendingRefusalNotices.get(refusalNoticeKey(device, ep.since));
          const entry: StashEntry = {
            generation: this.deps.ledger.epoch,
            device,
            since: ep.since,
            attempts,
            retryAfter,
            notice: {
              title: 'Automatic move refused',
              description: `Move ${rec.modelName} → ${rec.target.workerId} GPU ${rec.target.deviceIndices.join(', ')} was refused (${code}: ${String(reason)}); the next attempt is due after ${Math.round(delayMs / 1000)} s`,
              variant: 'warning',
              source: { type: 'model', name: rec.modelName },
            },
          };
          if (!ep.refusalNotified) {
            ep.refusalNotified = true;
            staged.push(entry);
          } else if (
            pending &&
            previous &&
            pending.attempts === previous.attempts &&
            pending.retryAfter === previous.retryAfter
          ) {
            staged.push(entry); // this leader's own run continues: keep its one entry current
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
              this.refundSupersededNotice(ep, k);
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
          this.refundSupersededNotice(ep, k); // see 5b: the start supersedes the episode's backoff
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
      // Only a discarded epoch takes the stash with it: a rejection from inside the callback leaves
      // the dirty draft — and the `refusalNotified`/`refusalBackoff` the notice describes — for the
      // next mutation to publish and announce.
      this.dropStashIfDiscarded();
      throw error;
    }

    // After the (single) write: adopt this tick's notices, then announce those now shared.
    this.commitStaged(staged, persisted);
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
    const staged: StashEntry[] = [];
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
      this.dropStashIfDiscarded();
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
    this.commitStaged(staged, persisted);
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
   * open episode, so it ends exactly when that episode closes. `actor` is the request's asserted
   * actor (ADR-035) and is recorded on the record; nothing is logged here - the route's audit line
   * carries the attribution.
   */
  async dismissRecommendation(id: string, actor: string): Promise<RebalanceRecommendation> {
    const now = this.now();
    let result: RebalanceRecommendation;
    let persisted: boolean;
    const staged: StashEntry[] = [];
    try {
      ({ result, persisted } = await this.deps.ledger.mutate((draft) => {
        const r = draft.recommendations.find((x) => x.id === id);
        if (!r) throw ControlPlaneError.rebalanceRecommendationNotFound(id);
        if (r.status !== PROPOSED) throw ControlPlaneError.recommendationNotProposed(id, r.status);
        r.status = DISMISSED;
        r.updatedAt = now.toISOString();
        r.dismissedBy = actor;
        const ep = draft.episodes.find(
          (e) => deviceKey(e.workerId, e.deviceIndex) === recordDeviceKey(r),
        );
        // No episode: nothing to suppress, and the record is still dismissed.
        if (ep) ep.dismissedRecordId = r.id;
        return structuredClone(r);
      }, now));
    } catch (error) {
      this.dropStashIfDiscarded();
      throw error;
    }
    // This route's write can be the one that shares a dirty refusal episode (see the tick).
    this.commitStaged(staged, persisted);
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
   * Adopt the notices one mutation staged (replacing any earlier entry for the same device and
   * episode) and, when that write persisted, announce the ones the shared episode still carries.
   * The stash is per-epoch by construction: an entry is staged under epoch N, adopted only while N is
   * still the ledger's epoch, and cleared on any leadership change — a superseded epoch's notice is
   * discarded here, never merged. Called only after a mutation returns normally; a throw discards the
   * staged entries, and the stash itself is dropped when the ledger's local copy was discarded.
   */
  private commitStaged(staged: readonly StashEntry[], persisted: boolean): void {
    const epoch = this.deps.ledger.epoch;
    for (const entry of staged) {
      if (entry.generation !== epoch) continue; // staged by an epoch this instance no longer holds
      this.pendingRefusalNotices.set(refusalNoticeKey(entry.device, entry.since), entry);
    }
    // Prune on every normal return, persisted or not: an entry whose episode no longer carries the
    // exact backoff it describes (closed, superseded by a start, replaced by a newer refusal) can
    // never be announced, and keeping it would let failed-write close/reopen cycles accumulate keys.
    const matching = this.matchingNotices();
    for (const key of this.pendingRefusalNotices.keys()) {
      if (!matching.has(key)) this.pendingRefusalNotices.delete(key);
    }
    if (!persisted) return;
    // Emission is one shot, and only for a refusal the shared ledger now holds.
    for (const pending of matching.values()) this.notify(pending.notice);
    this.pendingRefusalNotices.clear();
  }

  /**
   * A successful start supersedes the episode's backoff: drop the pending notice for the episode, and
   * refund the episode's one notice only when that entry describes exactly the backoff being cleared
   * (the emitter's match). A stale entry from another epoch or replica — a different `attempts` or
   * `retryAfter` — is dropped without refunding a quota another leader already spent, and it can
   * never announce a backoff the shared ledger does not carry.
   */
  private refundSupersededNotice(ep: LedgerEpisode, device: string): void {
    const key = refusalNoticeKey(device, ep.since);
    const pending = this.pendingRefusalNotices.get(key);
    this.pendingRefusalNotices.delete(key);
    const superseded = ep.refusalBackoff;
    if (
      pending &&
      superseded &&
      pending.attempts === superseded.attempts &&
      pending.retryAfter === superseded.retryAfter
    ) {
      ep.refusalNotified = false;
    }
  }

  /**
   * Drop the stash when the ledger discarded its local copy — a lost leader verdict (the ledger drops
   * it before throwing `NOT_LEADER`), a CAS conflict, or an epoch already dropped — since the
   * `refusalNotified`/`refusalBackoff` fields a pending notice describes went with it. A callback
   * rejection (a route's 404/409) rejects only the new draft: the earlier dirty copy, and the quota
   * it spends, remain publishable, so its notice must survive.
   */
  private dropStashIfDiscarded(): void {
    if (!this.deps.ledger.isLoaded) this.pendingRefusalNotices.clear();
  }

  /**
   * The pending notices the current episodes carry exactly — the same open episode (device and
   * `since`) whose `refusalBackoff` has the entry's `attempts` and `retryAfter` — keyed as in the
   * stash. Everything else is moot: a continuing refusal run refreshed its entry in this mutation, a
   * successful start deleted its key, and a closed or superseded episode can never match again.
   * Guarantee: at most one notice per eligible refusal run and episode, always describing the
   * backoff the shared ledger holds; a successful start that supersedes an unannounced notice re-arms
   * the episode's one notice; a close drops it.
   */
  private matchingNotices(): Map<string, StashEntry> {
    const matching = new Map<string, StashEntry>();
    if (this.pendingRefusalNotices.size === 0) return matching;
    const open = new Map<string, LedgerEpisode>();
    for (const ep of this.deps.ledger.snapshot().episodes) {
      open.set(deviceKey(ep.workerId, ep.deviceIndex), ep);
    }
    for (const [key, pending] of this.pendingRefusalNotices) {
      const ep = open.get(pending.device);
      const backoff = ep?.refusalBackoff;
      if (ep?.since !== pending.since || !backoff) continue;
      if (backoff.attempts !== pending.attempts || backoff.retryAfter !== pending.retryAfter) {
        continue;
      }
      matching.set(key, pending);
    }
    return matching;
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
