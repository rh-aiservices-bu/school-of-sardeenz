/**
 * Automatic GPU rebalancing policy (ADR-045 Decisions 1-4, M29 #420): pressure detection with
 * hysteresis and debounce, candidate selection, target selection.
 *
 * Pure: every input is an argument; no Redis, Postgres, Fastify or client import (the only runtime
 * imports are the single derivations below and generated enums). The ledger, cooldowns, tick and
 * moves are #421's. The detector is stateful only in its per-device debounce counters.
 *
 * Single derivations are imported, never re-derived: `coLocationGroup` (who shares a device),
 * `PlacementPipeline` (target placement), `isMeasured` (is telemetry a real measurement) and
 * `runnerScopeBytesOnDevice` (a candidate's footprint, runner-scope rows only).
 *
 * This module never stops, sleeps or evicts anything (ADR-045 D6 trap). `PlacementPipeline.place`
 * observes the `placementDuration` histogram - an in-process metric, not I/O.
 */
import {
  ModelLifecycleState,
  RebalanceSignal,
  RebalancingStatusPolicy,
  type ControlPlaneComponents,
} from '@sardeenz/types';

import type { Config } from '../config.js';
import { isMeasured, runnerScopeBytesOnDevice } from './memory-budget.js';
import type { DeviceBudget, WorkerBudget } from './memory-budget.js';
import type { InstanceState } from './model-lifecycle.js';
import type { ModelRecord } from './model-repository.js';
import { coLocationGroup, PlacementPipeline } from './placement.js';
import type { WorkerRecord } from './worker-pool.js';

export type RebalanceTrigger = ControlPlaneComponents['schemas']['RebalanceTrigger'];
export type RebalanceTarget =
  ControlPlaneComponents['schemas']['RebalanceRecommendation']['target'];

/** Pass `config` itself (#421): every field is a boot-validated Config field. */
export type RebalancePolicyConfig = Pick<
  Config,
  | 'rebalanceMemoryThresholdPercent'
  | 'rebalanceMemoryReleaseTargetPercent'
  | 'rebalancePoolThresholdPercent'
  | 'rebalancePoolReleaseTargetPercent'
  | 'rebalanceDebounceTicks'
  | 'rebalanceMinActiveSecs'
  | 'rebalanceAllowSimulatedTelemetry'
>;

/** One open pressure episode; shape = contract PressuredDevice minus remedy/recommendationId. */
export interface PressureEpisode {
  workerId: string;
  deviceIndex: number;
  signal: RebalanceSignal;
  /** Latest used/total bytes of the episode's signal (device or pool). */
  usedBytes: number;
  totalBytes: number;
  /** ISO-8601, when the episode opened. Never rewritten by the detector. */
  since: string;
}
export type EpisodeCloseReason = 'released' | 'telemetry-lost' | 'ineligible';
export interface ClosedEpisode {
  episode: PressureEpisode;
  reason: EpisodeCloseReason;
}

export interface DetectorInput {
  budgets: WorkerBudget[];
  /** One getAllInstances() snapshot, every state (coLocationGroup filters). */
  instances: InstanceState[];
  /** deviceKey -> instanceIds retaining a reservation hold there (MemoryBudgetService.getReservationHolders);
   *  same shape as CoLocationContext.holdsByDevice. Missing key = no holders. */
  holdsByDevice: ReadonlyMap<string, ReadonlySet<string>>;
  /** Episodes currently open (the ledger's, #421). After a failover this IS the seed (decision 6).
   *  Precondition: at most one per device. An extra row for a device is reported in
   *  `DetectorResult.duplicates` (never dropped silently, never in `closed`). */
  openEpisodes: readonly PressureEpisode[];
  now: Date;
}
export interface DetectorResult {
  opened: PressureEpisode[];
  closed: ClosedEpisode[];
  /** Extra ledger rows for a device that already has an open episode: the FIRST row per device in
   *  input order survives, later rows are duplicates. Drop only the duplicate rows; do not touch
   *  recommendation records. The surviving episode is normally in `open`, but it may instead be in
   *  `closed` on the same tick (then no row for that device remains open). Rebuild the stored list
   *  from `open` rather than deleting rows by match. */
  duplicates: PressureEpisode[];
  /** Still-open input episodes (figures refreshed, `since` kept) followed by `opened`. A still-open
   *  episode may carry a different `signal` than its input row (see `escalated`). */
  open: PressureEpisode[];
  /** Decision 12: open `kv-pool` episodes whose device reached the device-memory threshold. Each
   *  entry is the post-escalation episode (signal `device-memory`, device figures, original `since`)
   *  and is also present in `open`; #421 updates that ledger row's signal and figures from it. */
  escalated: PressureEpisode[];
}

export interface PolicySnapshot {
  workers: WorkerRecord[];
  /** workerId -> budget (PlacementPipeline's shape). */
  budgets: Map<string, WorkerBudget>;
  /** lastInferenceAt enriched by the caller (as reconciliation.ts does). */
  instances: InstanceState[];
  holdsByDevice: ReadonlyMap<string, ReadonlySet<string>>;
  /** name -> record (ModelRepository.findAll). */
  models: ReadonlyMap<string, ModelRecord>;
  /** Every open episode (DetectorResult.open): their devices are never targets. */
  openEpisodes: readonly PressureEpisode[];
  /** Model-wide exclusions: durable MoveOperation, APPLIED-move cooldown (#421). */
  excludedModels: ReadonlySet<string>;
  /** Decision 3: FAILED-move (model, target) cooldown - modelName -> deviceKeys never to target. */
  excludedTargets: ReadonlyMap<string, ReadonlySet<string>>;
  /** Decision 4: MoveInitiationService.isBusy (in-flight claims). Not caught here. */
  isBusy: (modelName: string) => boolean;
  now: Date;
}

export interface RebalanceDecision {
  kind: 'move';
  modelName: string;
  sourceInstanceId: string;
  footprintBytes: number;
  sufficient: boolean;
  target: RebalanceTarget;
  trigger: RebalanceTrigger;
}
export interface NoTarget {
  kind: 'no-target';
  /** `no-candidate`: nobody passed the candidate filters; `no-placeable-candidate`: candidates exist, none has a target. */
  reason: 'no-candidate' | 'no-placeable-candidate';
  candidateCount: number;
  trigger: RebalanceTrigger;
}

/** ADR-045 D2: named so later operator-selectable policies are additions. */
export interface RebalancePolicy {
  readonly name: RebalancingStatusPolicy;
  decide(episode: PressureEpisode, snapshot: PolicySnapshot): RebalanceDecision | NoTarget;
}

export function deviceKey(workerId: string, deviceIndex: number): string {
  return `${workerId}:${deviceIndex}`;
}

/** Fresh AND (NVML-measured OR dev opt-in). isMeasured ignores staleness, so both checks are required. */
export function isObservable(
  budget: WorkerBudget | undefined,
  allowSimulatedTelemetry: boolean,
): boolean {
  return !!budget && !budget.stale && (isMeasured(budget) || allowSimulatedTelemetry);
}

// Integer math (bytes <= ~1e12, x100 stays < 2^53): no float edge errors at the threshold.
function atOrAbove(used: number, total: number, pct: number): boolean {
  return total > 0 && used * 100 >= pct * total;
}
function atOrBelow(used: number, total: number, pct: number): boolean {
  return total > 0 && used * 100 <= pct * total;
}

interface Figures {
  usedBytes: number;
  totalBytes: number;
}

function signalFigures(device: DeviceBudget, signal: RebalanceSignal): Figures | undefined {
  if (signal === RebalanceSignal.device_memory) {
    return device.totalBytes > 0
      ? { usedBytes: device.usedBytes, totalBytes: device.totalBytes }
      : undefined;
  }
  // Absent means absent, not zero.
  return device.kvCache && device.kvCache.totalBytes > 0
    ? { usedBytes: device.kvCache.usedBytes, totalBytes: device.kvCache.totalBytes }
    : undefined;
}

function thresholdFor(config: RebalancePolicyConfig, signal: RebalanceSignal): number {
  return signal === RebalanceSignal.device_memory
    ? config.rebalanceMemoryThresholdPercent
    : config.rebalancePoolThresholdPercent;
}
function releaseTargetFor(config: RebalancePolicyConfig, signal: RebalanceSignal): number {
  return signal === RebalanceSignal.device_memory
    ? config.rebalanceMemoryReleaseTargetPercent
    : config.rebalancePoolReleaseTargetPercent;
}

/** Same ordering as LruEvictionStrategy (eviction.ts): never-used first, then oldest. */
function lruCompare(a: InstanceState, b: InstanceState): number {
  if (!a.lastInferenceAt && !b.lastInferenceAt) return 0;
  if (!a.lastInferenceAt) return -1;
  if (!b.lastInferenceAt) return 1;
  return a.lastInferenceAt.localeCompare(b.lastInferenceAt);
}

export class PressureDetector {
  /** deviceKey -> consecutive triggering ticks. */
  private readonly ticks = new Map<string, number>();

  constructor(private readonly config: RebalancePolicyConfig) {}

  evaluate(input: DetectorInput): DetectorResult {
    const allow = this.config.rebalanceAllowSimulatedTelemetry;
    const budgetByWorker = new Map(input.budgets.map((b) => [b.workerId, b]));
    const openByKey = new Map<string, PressureEpisode>();
    const duplicates: PressureEpisode[] = [];
    for (const ep of input.openEpisodes) {
      const key = deviceKey(ep.workerId, ep.deviceIndex);
      if (!openByKey.has(key)) openByKey.set(key, ep);
      else duplicates.push(ep);
    }
    const isEligible = (workerId: string, deviceIndex: number): boolean =>
      coLocationGroup(
        workerId,
        deviceIndex,
        input.instances,
        input.holdsByDevice.get(deviceKey(workerId, deviceIndex)),
      ).length >= 2;

    const opened: PressureEpisode[] = [];
    const closed: ClosedEpisode[] = [];
    const stillOpen: PressureEpisode[] = [];
    const escalated: PressureEpisode[] = [];

    // 1. Open episodes: close or refresh.
    for (const [key, ep] of openByKey) {
      this.ticks.delete(key);
      const budget = budgetByWorker.get(ep.workerId);
      const device = budget?.devices.find((d) => d.deviceIndex === ep.deviceIndex);
      if (!isObservable(budget, allow) || !device) {
        closed.push({ episode: ep, reason: 'telemetry-lost' });
        continue;
      }
      if (!isEligible(ep.workerId, ep.deviceIndex)) {
        closed.push({ episode: ep, reason: 'ineligible' });
        continue;
      }
      const fig = signalFigures(device, ep.signal);
      if (!fig) {
        closed.push({ episode: ep, reason: 'telemetry-lost' });
        continue;
      }
      let refreshed: PressureEpisode = { ...ep, ...fig };
      if (ep.signal === RebalanceSignal.kv_pool) {
        // Decision 12: device-memory wins on open episodes too; `since` is kept.
        const mem = signalFigures(device, RebalanceSignal.device_memory);
        if (
          mem &&
          atOrAbove(mem.usedBytes, mem.totalBytes, this.config.rebalanceMemoryThresholdPercent)
        ) {
          refreshed = { ...ep, ...mem, signal: RebalanceSignal.device_memory };
          escalated.push(refreshed);
          stillOpen.push(refreshed);
          continue;
        }
      }
      if (atOrBelow(fig.usedBytes, fig.totalBytes, releaseTargetFor(this.config, ep.signal))) {
        closed.push({ episode: refreshed, reason: 'released' });
      } else {
        stillOpen.push(refreshed);
      }
    }

    // 2. Sweep every other device for debounce.
    const observed = new Set<string>();
    for (const budget of input.budgets) {
      const observable = isObservable(budget, allow);
      for (const device of budget.devices) {
        const key = deviceKey(budget.workerId, device.deviceIndex);
        if (openByKey.has(key)) {
          if (observable) observed.add(key);
          continue;
        }
        if (!observable) {
          this.ticks.delete(key);
          continue;
        }
        observed.add(key);
        if (!isEligible(budget.workerId, device.deviceIndex)) {
          this.ticks.delete(key);
          continue;
        }
        const mem = signalFigures(device, RebalanceSignal.device_memory);
        const pool = signalFigures(device, RebalanceSignal.kv_pool);
        const memTrig =
          !!mem &&
          atOrAbove(mem.usedBytes, mem.totalBytes, this.config.rebalanceMemoryThresholdPercent);
        const poolTrig =
          !!pool &&
          atOrAbove(pool.usedBytes, pool.totalBytes, this.config.rebalancePoolThresholdPercent);
        if (!memTrig && !poolTrig) {
          this.ticks.delete(key);
          continue;
        }
        const n = (this.ticks.get(key) ?? 0) + 1;
        if (n >= this.config.rebalanceDebounceTicks) {
          const signal = memTrig ? RebalanceSignal.device_memory : RebalanceSignal.kv_pool;
          const fig = (memTrig ? mem : pool) as Figures;
          opened.push({
            workerId: budget.workerId,
            deviceIndex: device.deviceIndex,
            signal,
            usedBytes: fig.usedBytes,
            totalBytes: fig.totalBytes,
            since: input.now.toISOString(),
          });
          this.ticks.delete(key);
        } else {
          this.ticks.set(key, n);
        }
      }
    }

    // 3. Prune counters of devices absent from the sweep.
    for (const key of [...this.ticks.keys()]) {
      if (!observed.has(key)) this.ticks.delete(key);
    }

    return { opened, closed, duplicates, open: [...stillOpen, ...opened], escalated };
  }

  /** Drop every counter (#421 calls it on leadership loss/gain). Open episodes are not state here. */
  reset(): void {
    this.ticks.clear();
  }
}

interface Candidate {
  instance: InstanceState;
  model: ModelRecord;
  footprint: number;
  sufficient: boolean;
}

export class PressureReliefPolicy implements RebalancePolicy {
  readonly name = RebalancingStatusPolicy.pressure_relief;

  constructor(
    private readonly config: RebalancePolicyConfig,
    private readonly placement: PlacementPipeline = new PlacementPipeline(),
  ) {}

  decide(episode: PressureEpisode, snapshot: PolicySnapshot): RebalanceDecision | NoTarget {
    const trigger: RebalanceTrigger = {
      signal: episode.signal,
      workerId: episode.workerId,
      deviceIndex: episode.deviceIndex,
      usedBytes: episode.usedBytes,
      totalBytes: episode.totalBytes,
      thresholdPercent: thresholdFor(this.config, episode.signal),
      releaseTargetPercent: releaseTargetFor(this.config, episode.signal),
    };

    const candidates = this.candidates(episode, snapshot);
    if (candidates.length === 0) {
      return { kind: 'no-target', reason: 'no-candidate', candidateCount: 0, trigger };
    }

    for (const c of this.order(episode, candidates)) {
      const target = this.findTarget(episode, snapshot, c);
      if (target) {
        return {
          kind: 'move',
          modelName: c.model.name,
          sourceInstanceId: c.instance.instanceId,
          footprintBytes: c.footprint,
          sufficient: c.sufficient,
          target,
          trigger,
        };
      }
    }
    return {
      kind: 'no-target',
      reason: 'no-placeable-candidate',
      candidateCount: candidates.length,
      trigger,
    };
  }

  private candidates(ep: PressureEpisode, snapshot: PolicySnapshot): Candidate[] {
    const key = deviceKey(ep.workerId, ep.deviceIndex);
    const group = coLocationGroup(
      ep.workerId,
      ep.deviceIndex,
      snapshot.instances,
      snapshot.holdsByDevice.get(key),
    );
    const budget = snapshot.budgets.get(ep.workerId);
    const sourceWorker = snapshot.workers.find((w) => w.workerId === ep.workerId);
    const excess =
      ep.usedBytes -
      Math.floor((ep.totalBytes * this.config.rebalanceMemoryReleaseTargetPercent) / 100);
    const out: Candidate[] = [];
    for (const m of group) {
      if (m.state !== ModelLifecycleState.ACTIVE) continue;
      const model = snapshot.models.get(m.modelName);
      if (!model || model.allowAutoMove !== true) continue;
      if (model.requiredMemory === null || !(model.requiredMemory > 0)) continue;
      if (snapshot.excludedModels.has(m.modelName) || snapshot.isBusy(m.modelName)) continue;
      const t = Date.parse(m.stateChangedAt);
      if (
        !Number.isFinite(t) ||
        snapshot.now.getTime() - t < this.config.rebalanceMinActiveSecs * 1000
      ) {
        continue;
      }
      const footprint = runnerScopeBytesOnDevice(
        budget?.instanceMeasurements,
        m.instanceId,
        ep.deviceIndex,
      );
      if (footprint === undefined) continue;
      if (ep.signal === RebalanceSignal.kv_pool) {
        const elastic = sourceWorker?.capabilities.find(
          (c) => c.runnerType === model.runnerType,
        )?.kvCacheElasticSharing;
        if (elastic !== true) continue;
      }
      out.push({
        instance: m,
        model,
        footprint,
        sufficient: ep.signal === RebalanceSignal.device_memory && footprint >= excess,
      });
    }
    return out;
  }

  private order(ep: PressureEpisode, candidates: Candidate[]): Candidate[] {
    const byId = (a: Candidate, b: Candidate): number =>
      a.instance.instanceId < b.instance.instanceId
        ? -1
        : a.instance.instanceId > b.instance.instanceId
          ? 1
          : 0;
    const lruThenFootprintAsc = (a: Candidate, b: Candidate): number =>
      lruCompare(a.instance, b.instance) || a.footprint - b.footprint || byId(a, b);
    const footprintAscThenLru = (a: Candidate, b: Candidate): number =>
      a.footprint - b.footprint || lruCompare(a.instance, b.instance) || byId(a, b);
    const footprintDescThenLru = (a: Candidate, b: Candidate): number =>
      b.footprint - a.footprint || lruCompare(a.instance, b.instance) || byId(a, b);

    if (ep.signal === RebalanceSignal.kv_pool) {
      return [...candidates].sort(lruThenFootprintAsc);
    }
    const sufficient = candidates.filter((c) => c.sufficient);
    const insufficient = candidates.filter((c) => !c.sufficient).sort(footprintDescThenLru);
    if (sufficient.length === 0) return insufficient;
    const smallest = Math.min(...sufficient.map((c) => c.footprint));
    const tied = sufficient
      .filter((c) => c.footprint * 10 <= smallest * 11)
      .sort(lruThenFootprintAsc);
    const rest = sufficient
      .filter((c) => c.footprint * 10 > smallest * 11)
      .sort(footprintAscThenLru);
    return [...tied, ...rest, ...insufficient];
  }

  private findTarget(
    ep: PressureEpisode,
    snapshot: PolicySnapshot,
    c: Candidate,
  ): RebalanceTarget | undefined {
    const allow = this.config.rebalanceAllowSimulatedTelemetry;
    // ADR-045 D4: the projection always uses the memory release target, also on kv-pool episodes.
    const memRelease = this.config.rebalanceMemoryReleaseTargetPercent;
    const openKeys = new Set(
      snapshot.openEpisodes.map((e) => deviceKey(e.workerId, e.deviceIndex)),
    );
    const episodeKey = deviceKey(ep.workerId, ep.deviceIndex);
    const excluded = snapshot.excludedTargets.get(c.model.name);
    const m = c.instance;
    const deviceFilter = (workerId: string, d: DeviceBudget): boolean => {
      const key = deviceKey(workerId, d.deviceIndex);
      if (workerId === m.workerId && (m.deviceIndices ?? []).includes(d.deviceIndex)) return false;
      if (!isObservable(snapshot.budgets.get(workerId), allow)) return false;
      if (openKeys.has(key) || key === episodeKey) return false;
      if (excluded?.has(key)) return false;
      // Decision 13: committed bytes (measured use plus in-flight reservation holds) + footprint.
      return (
        d.totalBytes > 0 &&
        (d.totalBytes - d.availableBytes + c.footprint) * 100 <= memRelease * d.totalBytes
      );
    };
    // Decision 14: emptiest device first (stable: ties keep index order).
    const deviceOrder = (a: DeviceBudget, b: DeviceBudget): number =>
      b.availableBytes - a.availableBytes;
    const result = this.placement.place(
      {
        modelName: c.model.name,
        runnerType: c.model.runnerType,
        requiredMemory: c.model.requiredMemory as number,
        deviceType: c.model.deviceType ?? undefined,
        tensorParallel: c.model.tensorParallel,
      },
      snapshot.workers,
      snapshot.budgets,
      undefined,
      { deviceFilter, deviceOrder },
    );
    if (!result) return undefined;
    return {
      workerId: result.workerId,
      deviceIndices: result.devices.map((d) => d.deviceIndex),
    };
  }
}
