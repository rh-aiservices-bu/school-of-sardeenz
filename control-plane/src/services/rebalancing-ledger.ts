import {
  RebalanceRecommendationMode,
  RebalanceRecommendationStatus,
  RebalanceSignal,
  PressuredDeviceRemedy,
  type ControlPlaneComponents,
} from '@sardeenz/types';

import { redisKey, type Redis } from '../clients/redis.js';
import type { Config } from '../config.js';
import { ControlPlaneError } from '../errors.js';
import { REBALANCER_ACTOR } from './move-initiation.js';
import { deviceKey, type PressureEpisode } from './rebalance-policy.js';

// The shared rebalancing ledger (ADR-045 D5/D7, M29 #421): open pressure episodes plus the
// recommendation records, one Redis value `{prefix}:rebalancing:state`, written only by the leader
// and read by every replica (the replica-safety shape of `weights-placement.ts`, #406).
//
// Cooldowns and the breaker are never stored: `deriveCooldowns` / `deriveBreaker` compute them from
// the records' timestamps, so a promoted leader reconstructs them from the loaded value.
//
// Writes are compare-and-set at two layers. In the leader process every mutation runs under one
// async lock (the tick step and the apply/dismiss routes cannot both win a record). The stored
// value also carries an integer `rev`; each write is a Lua compare-and-set against the `rev` this
// process last loaded or wrote, which fences any other writer (a stale leader).

export type RebalanceRecommendation = ControlPlaneComponents['schemas']['RebalanceRecommendation'];
export type PressuredDevice = ControlPlaneComponents['schemas']['PressuredDevice'];
export type RebalancingBreaker = ControlPlaneComponents['schemas']['RebalancingStatus']['breaker'];

export type RebalancingLedgerConfig = Pick<
  Config,
  | 'rebalanceModelCooldownSecs'
  | 'rebalanceFailureCooldownSecs'
  | 'rebalanceBreakerThreshold'
  | 'rebalanceBreakerWindowSecs'
>;

export interface RebalancingLedgerLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/** A stored open episode: the detector's PressureEpisode plus four internal fields. */
export interface LedgerEpisode extends PressureEpisode {
  remedy: 'pending' | 'no-target';
  /** The once-per-episode no-target warning went out. Never served by GET. */
  noTargetNotified: boolean;
  /** Refused automatic starts for this episode; absent until the first refusal. Never served by GET. */
  refusalBackoff?: { attempts: number; retryAfter: string };
  /**
   * The once-per-episode refusal warning went out. Not cleared by a successful start (which only
   * restarts the retry delay), so a later refusal in the same episode stays silent. Never served by
   * GET.
   */
  refusalNotified?: boolean;
  /** The dismissed record suppressing this episode; cleared with the episode. Never served by GET. */
  dismissedRecordId?: string;
}
export interface RebalancingLedgerState {
  episodes: LedgerEpisode[];
  recommendations: RebalanceRecommendation[];
}

/** Terminal records the GET view serves (and retention keeps unconditionally). */
export const MAX_TERMINAL_RECOMMENDATIONS = 50;
/** Cap on a stored failure reason: the text can come from worker/runner error messages. */
export const MAX_FAILURE_REASON_LENGTH = 512;
export const LEDGER_FORMAT_VERSION = 1;

const { PROPOSED, APPLYING, APPLIED, FAILED, DISMISSED, EXPIRED } = RebalanceRecommendationStatus;

export const TERMINAL_RECOMMENDATION_STATUSES: ReadonlySet<string> = new Set([
  APPLIED,
  FAILED,
  DISMISSED,
  EXPIRED,
]);

/**
 * Compare-and-set on the stored `rev`: SET only when the current value's `rev` equals ARGV[1]
 * (absent or malformed counts as 0, and an absent key is always writable so a Redis loss does not
 * wedge the leader). Same cjson style as the move-operation scripts in model-lifecycle.ts.
 */
export const LEDGER_CAS_SCRIPT = `
local cur = redis.call('GET', KEYS[1])
if cur then
  local ok, doc = pcall(cjson.decode, cur)
  local rev = 0
  if ok and type(doc) == 'table' and type(doc['rev']) == 'number' then rev = doc['rev'] end
  if rev ~= tonumber(ARGV[1]) then return 0 end
end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

export function recordDeviceKey(r: RebalanceRecommendation): string {
  return deviceKey(r.trigger.workerId, r.trigger.deviceIndex);
}

export function isTerminal(r: RebalanceRecommendation): boolean {
  return TERMINAL_RECOMMENDATION_STATUSES.has(r.status);
}

function ms(iso: string): number {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** Newest-first order for dismissal records: `createdAt`, then `updatedAt`, then `id`. */
function byNewestDismissal(a: RebalanceRecommendation, b: RebalanceRecommendation): number {
  return (
    ms(a.createdAt) - ms(b.createdAt) ||
    ms(a.updatedAt) - ms(b.updatedAt) ||
    a.id.localeCompare(b.id)
  );
}

/** The newest `n` records of `records` by `updatedAt` (ties keep array order). */
function newestByUpdatedAt(
  records: readonly RebalanceRecommendation[],
  n: number,
): RebalanceRecommendation[] {
  return records
    .map((r, i) => ({ r, i }))
    .sort((a, b) => ms(b.r.updatedAt) - ms(a.r.updatedAt) || a.i - b.i)
    .slice(0, n)
    .map((x) => x.r);
}

/**
 * Breaker from the records alone (ADR-045 D5): the trailing run of FAILED system-initiated moves
 * (an APPLIED system move ends the run; manual moves are ignored) opens it when it reaches the
 * threshold and the newest failure is younger than the window.
 */
export function deriveBreaker(
  records: readonly RebalanceRecommendation[],
  now: Date,
  config: RebalancingLedgerConfig,
): RebalancingBreaker {
  const system = records.filter(
    (r) => r.initiatedBy === REBALANCER_ACTOR && (r.status === APPLIED || r.status === FAILED),
  );
  // Newest first; the array is newest-created first, so ties on updatedAt keep that order.
  const newestFirst = system
    .map((r, i) => ({ r, i }))
    .sort((a, b) => ms(b.r.updatedAt) - ms(a.r.updatedAt) || a.i - b.i)
    .map((x) => x.r);
  let consecutiveFailures = 0;
  for (const r of newestFirst) {
    if (r.status !== FAILED) break;
    consecutiveFailures += 1;
  }
  if (consecutiveFailures === 0) return { open: false, consecutiveFailures: 0 };
  const lastFailureMs = ms(newestFirst[0].updatedAt);
  const windowMs = config.rebalanceBreakerWindowSecs * 1000;
  const open =
    consecutiveFailures >= config.rebalanceBreakerThreshold &&
    now.getTime() - lastFailureMs < windowMs;
  return open
    ? { open, consecutiveFailures, openUntil: new Date(lastFailureMs + windowMs).toISOString() }
    : { open, consecutiveFailures };
}

/**
 * Cooldowns from the records alone (decision 3): an APPLIED move makes its model ineligible
 * model-wide; a FAILED move excludes only its (model, target device) pairs. 0 disables a branch.
 */
export function deriveCooldowns(
  records: readonly RebalanceRecommendation[],
  now: Date,
  config: RebalancingLedgerConfig,
): { excludedModels: Set<string>; excludedTargets: Map<string, Set<string>> } {
  const excludedModels = new Set<string>();
  const excludedTargets = new Map<string, Set<string>>();
  for (const r of records) {
    const age = now.getTime() - ms(r.updatedAt);
    if (r.status === APPLIED && age < config.rebalanceModelCooldownSecs * 1000) {
      excludedModels.add(r.modelName);
    } else if (r.status === FAILED && age < config.rebalanceFailureCooldownSecs * 1000) {
      let keys = excludedTargets.get(r.modelName);
      if (!keys) {
        keys = new Set();
        excludedTargets.set(r.modelName, keys);
      }
      for (const i of r.target.deviceIndices) keys.add(deviceKey(r.target.workerId, i));
    }
  }
  return { excludedModels, excludedTargets };
}

/**
 * Retention (D): keeps every non-terminal record, the 50 newest terminal ones, every APPLIED/FAILED
 * record younger than the longest cooldown/window (so EXPIRED churn can never push out cooldown or
 * breaker evidence), the `breakerThreshold` newest system-initiated APPLIED/FAILED records, and the
 * record an open episode's dismissal marker names.
 * Leaves the list newest-created first.
 */
export function applyRetention(
  state: RebalancingLedgerState,
  now: Date,
  config: RebalancingLedgerConfig,
): void {
  const horizonMs =
    Math.max(
      config.rebalanceModelCooldownSecs,
      config.rebalanceFailureCooldownSecs,
      config.rebalanceBreakerWindowSecs,
    ) * 1000;
  const terminal = state.recommendations.filter(isTerminal);
  const keep = new Set<RebalanceRecommendation>(
    newestByUpdatedAt(terminal, MAX_TERMINAL_RECOMMENDATIONS),
  );
  const outcomes = terminal.filter((r) => r.status === APPLIED || r.status === FAILED);
  for (const r of outcomes) {
    if (now.getTime() - ms(r.updatedAt) < horizonMs) keep.add(r);
  }
  const system = outcomes.filter((r) => r.initiatedBy === REBALANCER_ACTOR);
  for (const r of newestByUpdatedAt(system, config.rebalanceBreakerThreshold)) keep.add(r);
  // The record an open episode's dismissal marker names is live suppression state: churn of newer
  // terminal records must never let the proposal come back.
  const marked = new Set(
    state.episodes.map((e) => e.dismissedRecordId).filter((id): id is string => !!id),
  );
  for (const r of terminal) if (marked.has(r.id)) keep.add(r);
  state.recommendations = state.recommendations
    .filter((r) => !isTerminal(r) || keep.has(r))
    .map((r, i) => ({ r, i }))
    .sort((a, b) => ms(b.r.createdAt) - ms(a.r.createdAt) || a.i - b.i)
    .map((x) => x.r);
}

/** The contract view: every non-terminal record plus the 50 newest terminal ones, newest first. */
export function listView(records: readonly RebalanceRecommendation[]): RebalanceRecommendation[] {
  const recent = new Set(
    newestByUpdatedAt(records.filter(isTerminal), MAX_TERMINAL_RECOMMENDATIONS),
  );
  return records
    .filter((r) => !isTerminal(r) || recent.has(r))
    .map((r, i) => ({ r, i }))
    .sort((a, b) => ms(b.r.createdAt) - ms(a.r.createdAt) || a.i - b.i)
    .map((x) => x.r);
}

/**
 * The episode's live record: APPLYING over PROPOSED. `DISMISSED` is terminal and is not a live
 * record; a dismissal suppresses through the episode's `dismissedRecordId` instead.
 */
export function currentRecordFor(
  ep: PressureEpisode,
  records: readonly RebalanceRecommendation[],
): RebalanceRecommendation | undefined {
  const key = deviceKey(ep.workerId, ep.deviceIndex);
  const onDevice = records.filter(
    (r) => (r.status === APPLYING || r.status === PROPOSED) && recordDeviceKey(r) === key,
  );
  return onDevice.find((r) => r.status === APPLYING) ?? onDevice.find((r) => r.status === PROPOSED);
}

/**
 * Contract PressuredDevice: remedy comes from the device's live record first, then from the
 * episode's dismissal marker, else the stored value. The object is built explicitly, so no internal
 * episode field can reach a client.
 */
export function toPressuredDevice(
  ep: LedgerEpisode,
  records: readonly RebalanceRecommendation[],
): PressuredDevice {
  const rec = currentRecordFor(ep, records);
  let remedy: PressuredDeviceRemedy;
  let recommendationId: string | undefined;
  if (rec?.status === APPLYING) {
    remedy = PressuredDeviceRemedy.moving;
    recommendationId = rec.id;
  } else if (rec?.status === PROPOSED) {
    remedy = PressuredDeviceRemedy.recommended;
    recommendationId = rec.id;
  } else if (ep.dismissedRecordId) {
    remedy = PressuredDeviceRemedy.dismissed;
    // Retention keeps the marked record while the episode is open (applyRetention); the guard keeps
    // GET honest if that ever changes.
    if (records.some((r) => r.id === ep.dismissedRecordId)) recommendationId = ep.dismissedRecordId;
  } else {
    remedy =
      ep.remedy === 'no-target' ? PressuredDeviceRemedy.no_target : PressuredDeviceRemedy.pending;
  }
  return {
    workerId: ep.workerId,
    deviceIndex: ep.deviceIndex,
    signal: ep.signal,
    usedBytes: ep.usedBytes,
    totalBytes: ep.totalBytes,
    since: ep.since,
    remedy,
    ...(recommendationId ? { recommendationId } : {}),
  };
}

const EMPTY_STATE = (): RebalancingLedgerState => ({ episodes: [], recommendations: [] });

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}
function isIndex(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}
const SIGNALS: ReadonlySet<unknown> = new Set(Object.values(RebalanceSignal));
const STATUSES: ReadonlySet<unknown> = new Set(Object.values(RebalanceRecommendationStatus));
const MODES: ReadonlySet<unknown> = new Set(Object.values(RebalanceRecommendationMode));

function asEpisode(value: unknown): LedgerEpisode | undefined {
  if (!isObj(value)) return undefined;
  const {
    workerId,
    deviceIndex,
    signal,
    usedBytes,
    totalBytes,
    since,
    remedy,
    noTargetNotified,
    refusalBackoff,
    refusalNotified,
    dismissedRecordId,
  } = value;
  if (typeof workerId !== 'string' || !isIndex(deviceIndex) || !SIGNALS.has(signal))
    return undefined;
  if (!isFiniteNum(usedBytes) || !isFiniteNum(totalBytes)) return undefined;
  if (typeof since !== 'string' || Number.isNaN(Date.parse(since))) return undefined;
  // A malformed internal value drops the field, never the episode: the row carries pressure state.
  const attempts = isObj(refusalBackoff) ? refusalBackoff['attempts'] : undefined;
  const retryAfter = isObj(refusalBackoff) ? refusalBackoff['retryAfter'] : undefined;
  const backoff =
    isFiniteNum(attempts) &&
    Number.isInteger(attempts) &&
    attempts >= 1 &&
    typeof retryAfter === 'string' &&
    !Number.isNaN(Date.parse(retryAfter))
      ? { attempts, retryAfter }
      : undefined;
  return {
    workerId,
    deviceIndex,
    signal: signal as RebalanceSignal,
    usedBytes,
    totalBytes,
    since,
    remedy: remedy === 'no-target' ? 'no-target' : 'pending',
    noTargetNotified: noTargetNotified === true,
    ...(backoff ? { refusalBackoff: backoff } : {}),
    ...(refusalNotified === true ? { refusalNotified: true } : {}),
    ...(typeof dismissedRecordId === 'string' ? { dismissedRecordId } : {}),
  };
}

/**
 * Upgrade path (2026-12-16, #429): a ledger written before the episode marker existed holds a
 * `DISMISSED` record and an open episode with no marker, so load-time derivation keeps that
 * dismissal in force without touching the record. A proposal only exists during its own episode, so
 * the dismissal that belongs to the open episode is the newest `DISMISSED` record on the same device
 * whose `createdAt` is at or after the episode's `since` ("newest" = greatest `createdAt`, then
 * `updatedAt`, then `id`, so equal timestamps never depend on array order); a retained dismissal
 * from an earlier episode (`createdAt` before `since`) derives nothing and the fresh episode may
 * still propose. Pure and idempotent: an episode that already carries a marker is returned
 * unchanged, and the next mutation writes the derived marker back.
 */
export function deriveDismissalMarkers(
  episodes: readonly LedgerEpisode[],
  records: readonly RebalanceRecommendation[],
): LedgerEpisode[] {
  const newestDismissal = new Map<string, RebalanceRecommendation>();
  for (const r of records) {
    if (r.status !== DISMISSED) continue;
    const k = recordDeviceKey(r);
    const current = newestDismissal.get(k);
    if (!current || byNewestDismissal(r, current) > 0) newestDismissal.set(k, r);
  }
  return episodes.map((ep) => {
    if (ep.dismissedRecordId) return ep;
    const r = newestDismissal.get(deviceKey(ep.workerId, ep.deviceIndex));
    return r && ms(r.createdAt) >= ms(ep.since) ? { ...ep, dismissedRecordId: r.id } : ep;
  });
}

function asRecommendation(value: unknown): RebalanceRecommendation | undefined {
  if (!isObj(value)) return undefined;
  const { id, status, createdAt, updatedAt, mode, trigger, modelName, sourceInstanceId, target } =
    value;
  if (typeof id !== 'string' || !STATUSES.has(status)) return undefined;
  if (typeof createdAt !== 'string' || typeof updatedAt !== 'string' || !MODES.has(mode))
    return undefined;
  if (
    !isObj(trigger) ||
    typeof trigger['workerId'] !== 'string' ||
    !isIndex(trigger['deviceIndex'])
  ) {
    return undefined;
  }
  if (!SIGNALS.has(trigger['signal'])) return undefined;
  if (typeof modelName !== 'string' || typeof sourceInstanceId !== 'string') return undefined;
  if (!isFiniteNum(value['footprintBytes']) || typeof value['sufficient'] !== 'boolean')
    return undefined;
  if (!isObj(target) || typeof target['workerId'] !== 'string') return undefined;
  const indices = target['deviceIndices'];
  if (!Array.isArray(indices) || indices.length === 0 || !indices.every(isIndex)) return undefined;
  // Optional initiatedBy / dismissedBy / replacementInstanceId / failureReason pass through
  // untouched.
  return value as unknown as RebalanceRecommendation;
}

/** One stored value: anything malformed reads as empty (rev 0); invalid rows are dropped. */
export function parseLedger(raw: string): { rev: number; state: RebalancingLedgerState } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { rev: 0, state: EMPTY_STATE() };
  }
  if (!isObj(parsed)) return { rev: 0, state: EMPTY_STATE() };
  const rev =
    typeof parsed['rev'] === 'number' && Number.isFinite(parsed['rev']) ? parsed['rev'] : 0;
  const episodes = Array.isArray(parsed['episodes'])
    ? parsed['episodes'].map(asEpisode).filter((e): e is LedgerEpisode => e !== undefined)
    : [];
  const recommendations = Array.isArray(parsed['recommendations'])
    ? parsed['recommendations']
        .map(asRecommendation)
        .filter((r): r is RebalanceRecommendation => r !== undefined)
    : [];
  // A value written before the episode marker existed keeps its dismissal in force.
  return {
    rev,
    state: { episodes: deriveDismissalMarkers(episodes, recommendations), recommendations },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RebalancingLedger {
  /** `{prefix}:rebalancing:state`: the shared value every replica reads. */
  private readonly key: string;
  private local: RebalancingLedgerState = EMPTY_STATE();
  private persistedRev = 0;
  private loaded = false;
  /** The committed local copy could not be persisted (Redis error); the next mutation re-persists. */
  private dirty = false;
  private lock: Promise<unknown> = Promise.resolve();
  /**
   * Leadership epoch. `invalidate()` bumps it; a mutation captures it when it starts and refuses to
   * publish when it changed (see `runMutation`).
   */
  private generation = 0;
  /**
   * The generation `local` was loaded or last written under, or -1 when there is no local copy. A
   * mutation reloads first when it disagrees with `generation`, so a dirty draft reinstalled by a
   * write that failed after a reset can never seed a later mutation of the new epoch.
   */
  private loadedGeneration = -1;

  constructor(
    private readonly redis: Redis,
    keyPrefix: string,
    private readonly isLeader: () => boolean,
    private readonly config: RebalancingLedgerConfig,
    private readonly logger: RebalancingLedgerLogger,
  ) {
    this.key = redisKey(keyPrefix, 'rebalancing', 'state');
  }

  /** Any replica. Absent or malformed reads as empty; a Redis error propagates. */
  async readShared(): Promise<RebalancingLedgerState> {
    const raw = await this.redis.get(this.key);
    return raw === null ? EMPTY_STATE() : parseLedger(raw).state;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  /** The current leadership epoch; a staged notice records it so a later epoch cannot adopt it. */
  get epoch(): number {
    return this.generation;
  }

  /**
   * End this instance's leadership epoch: bump the generation and drop the local copy (the next
   * mutation reloads). A mutation already in flight refuses to publish once its epoch is gone — it
   * discards the draft and throws NOT_LEADER — and one whose CAS reply arrives after the change is
   * converted to NOT_LEADER as well (the write itself cannot be retracted). Synchronous to call; the
   * local drop takes effect once the in-flight mutation has settled.
   */
  invalidate(): void {
    // The epoch changes now, not when the deferred drop runs: a mutation already inside its callback
    // must see it before it publishes.
    this.generation += 1;
    this.lock = this.lock.then(() => this.dropLocal());
  }

  /** Drop the local copy immediately. Only for code already running under the lock. */
  private dropLocal(): void {
    this.loaded = false;
    this.dirty = false;
    this.local = EMPTY_STATE();
    this.persistedRev = 0;
    this.loadedGeneration = -1;
  }

  /** A copy of the committed local copy (empty when not loaded). */
  snapshot(): RebalancingLedgerState {
    return structuredClone(this.local);
  }

  /**
   * Run `fn` over a draft of the ledger under the leader lock and persist it when it changed.
   * Leader-only: a follower (or a leader demoted mid-flight) gets NOT_LEADER and nothing is
   * written. A throwing `fn` discards the draft.
   *
   * `persisted` is false only when a write was due and Redis rejected it: the draft stays
   * authoritative in this process and the next mutation re-persists it. A mutation that needed no
   * write reports `true` (the state it describes is already shared), so a caller can announce a
   * shared-state change exactly when the value that carries it reached Redis.
   */
  mutate<T>(
    fn: (draft: RebalancingLedgerState) => T | Promise<T>,
    now: Date,
  ): Promise<{ result: T; changed: boolean; persisted: boolean }> {
    const run = this.lock.then(() => this.runMutation(fn, now));
    this.lock = run.catch(() => {});
    return run;
  }

  private async load(): Promise<void> {
    const raw = await this.redis.get(this.key);
    const parsed = raw === null ? { rev: 0, state: EMPTY_STATE() } : parseLedger(raw);
    this.local = parsed.state;
    this.persistedRev = parsed.rev;
    this.loaded = true;
    this.dirty = false;
    this.loadedGeneration = this.generation;
  }

  private async runMutation<T>(
    fn: (draft: RebalancingLedgerState) => T | Promise<T>,
    now: Date,
  ): Promise<{ result: T; changed: boolean; persisted: boolean }> {
    if (!this.isLeader()) {
      // A lost verdict means the local copy is no longer this leader's to publish: drop it, so
      // `isLoaded` tells every caller that nothing it holds may reach the shared ledger.
      this.dropLocal();
      throw ControlPlaneError.notLeader();
    }
    // The copy a mutation starts from must belong to the current epoch: a dirty draft reinstalled by
    // a write that failed after a reset (the failed-before-apply arm below) would otherwise seed a
    // mutation that captured the new generation and publish the old epoch's state.
    if (!this.loaded || this.loadedGeneration !== this.generation) await this.load();
    const generation = this.generation;

    const draft = structuredClone(this.local);
    const result = await fn(draft);
    // The epoch this mutation belongs to must still be this instance's: a leadership change while
    // `fn` ran discards the draft — and the result built from it — instead of publishing anything
    // from a superseded epoch, whether or not it changed the draft.
    if (this.generation !== generation) {
      this.dropLocal();
      throw ControlPlaneError.notLeader();
    }

    const changed = JSON.stringify(draft) !== JSON.stringify(this.local);
    if (changed) applyRetention(draft, now, this.config);

    if (changed || this.dirty) {
      // The live verdict gates the write itself: a lease lost while `fn` ran must not land, and the
      // dirty draft it produced must not stay publishable by a later mutation on this instance.
      if (!this.isLeader()) {
        this.dropLocal();
        throw ControlPlaneError.notLeader();
      }
      const payload = {
        v: LEDGER_FORMAT_VERSION,
        rev: this.persistedRev + 1,
        episodes: draft.episodes,
        recommendations: draft.recommendations,
      };
      let reply: unknown;
      try {
        reply = await this.redis.eval(
          LEDGER_CAS_SCRIPT,
          1,
          this.key,
          String(this.persistedRev),
          JSON.stringify(payload),
        );
      } catch (error) {
        // The move/proposal this mutation records already happened: keep it authoritative locally
        // and re-persist on the next mutation (weights-placement `persistOrWarn` posture).
        this.local = draft;
        this.dirty = true;
        this.loadedGeneration = generation;
        this.logger.warn(
          { err: errorMessage(error) },
          'Failed to write the shared rebalancing ledger; will retry on the next change or tick',
        );
        return { result, changed, persisted: false };
      }
      // A write already issued cannot be retracted, but this instance must stop acting on a
      // superseded epoch: convert the acknowledged reply to NOT_LEADER, discard the copy, and let the
      // next read reload the shared value (which may or may not include this write).
      if (this.generation !== generation) {
        this.dropLocal();
        throw ControlPlaneError.notLeader();
      }
      if (reply === 1) {
        this.local = draft;
        this.persistedRev += 1;
        this.dirty = false;
        this.loadedGeneration = generation;
      } else {
        this.dropLocal();
        this.logger.error(
          { key: this.key },
          'Shared rebalancing ledger was changed by another writer; discarded the mutation and reloading',
        );
        throw ControlPlaneError.rebalancingLedgerConflict();
      }
    }
    return { result, changed, persisted: true };
  }
}
