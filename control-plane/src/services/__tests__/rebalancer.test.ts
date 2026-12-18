// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  ClusterEventType,
  ModelLifecycleState,
  RebalanceRecommendationMode,
  RebalanceRecommendationStatus as S,
  RebalanceSignal,
  RebalancingMode,
} from '@sardeenz/types';

import type { Redis } from '../../clients/redis.js';
import { ControlPlaneError } from '../../errors.js';
import { registry } from '../../health/metrics.js';
import { REBALANCER_ACTOR } from '../move-initiation.js';
import type {
  NoTarget,
  PolicySnapshot,
  PressureDetector,
  PressureEpisode,
  RebalanceDecision,
  RebalancePolicy,
} from '../rebalance-policy.js';
import {
  RebalancingLedger,
  toPressuredDevice,
  type RebalanceRecommendation,
} from '../rebalancing-ledger.js';
import { Rebalancer, type RebalancerConfig, type RebalancerDeps } from '../rebalancer.js';

const CONFIG = {
  rebalanceMemoryThresholdPercent: 80,
  rebalanceMemoryReleaseTargetPercent: 70,
  rebalancePoolThresholdPercent: 80,
  rebalancePoolReleaseTargetPercent: 70,
  rebalanceDebounceTicks: 3,
  rebalanceMinActiveSecs: 300,
  rebalanceAllowSimulatedTelemetry: false,
  rebalanceModelCooldownSecs: 900,
  rebalanceFailureCooldownSecs: 1800,
  rebalanceBreakerThreshold: 3,
  rebalanceBreakerWindowSecs: 1800,
} as RebalancerConfig;

const { off, advisory, automatic } = RebalancingMode;
const KEY = 'p:rebalancing:state';
let clock = new Date('2026-12-11T12:00:00.000Z');
const tick = (secs: number): void => {
  clock = new Date(clock.getTime() + secs * 1000);
};
const dk = (w: string, i: number): string => `${w}:${i}`;

/** A deterministic refusal from `moveInitiation.start` (the shape `move-initiation.ts` throws). */
const EXISTING_REFUSAL = new ControlPlaneError(409, 'INVALID_STATE', 'busy', {
  reason: 'move-in-progress',
});

function fakeRedis() {
  const store = new Map<string, string>();
  const get = vi.fn((k: string) => Promise.resolve(store.get(k) ?? null));
  const evalFn = vi.fn((_s: string, _n: number, k: string, expected: string, value: string) => {
    const cur = store.get(k);
    if (cur !== undefined && (JSON.parse(cur) as { rev: number }).rev !== Number(expected)) {
      return Promise.resolve(0);
    }
    store.set(k, value);
    return Promise.resolve(1);
  });
  return { redis: { get, eval: evalFn } as unknown as Redis, store, get, evalFn };
}

const ep = (w: string, i: number, sinceSecsAgo = 600): PressureEpisode => ({
  workerId: w,
  deviceIndex: i,
  signal: RebalanceSignal.device_memory,
  usedBytes: 9,
  totalBytes: 10,
  since: new Date(clock.getTime() - sinceSecsAgo * 1000).toISOString(),
});

function move(
  modelName: string,
  w: string,
  i: number,
  target = { workerId: 'w9', deviceIndices: [0] },
): RebalanceDecision {
  return {
    kind: 'move',
    modelName,
    sourceInstanceId: `${modelName}-i`,
    footprintBytes: 5,
    sufficient: true,
    target,
    trigger: {
      signal: RebalanceSignal.device_memory,
      workerId: w,
      deviceIndex: i,
      usedBytes: 9,
      totalBytes: 10,
      thresholdPercent: 80,
      releaseTargetPercent: 70,
    },
  };
}
function noTarget(w: string, i: number): NoTarget {
  const d = move('x', w, i);
  return { kind: 'no-target', reason: 'no-candidate', candidateCount: 0, trigger: d.trigger };
}

function setup(opts: { leader?: () => boolean; deps?: Partial<RebalancerDeps> } = {}) {
  const f = fakeRedis();
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ledger = new RebalancingLedger(f.redis, 'p', opts.leader ?? (() => true), CONFIG, logger);

  /** What the stub detector reports as pressured; everything else closes. */
  const truth: PressureEpisode[] = [];
  const detEvaluate = vi.fn((input: { openEpisodes: readonly PressureEpisode[] }) => {
    const byKey = new Map<string, PressureEpisode>();
    for (const e of input.openEpisodes) {
      const k = dk(e.workerId, e.deviceIndex);
      if (!byKey.has(k)) byKey.set(k, e);
    }
    const open: PressureEpisode[] = [];
    const opened: PressureEpisode[] = [];
    const closed: Array<{ episode: PressureEpisode; reason: 'released' }> = [];
    for (const t of truth) {
      const prior = byKey.get(dk(t.workerId, t.deviceIndex));
      if (prior)
        open.push({ ...prior, usedBytes: t.usedBytes, totalBytes: t.totalBytes, signal: t.signal });
      else {
        opened.push(t);
        open.push(t);
      }
    }
    for (const [k, e] of byKey) {
      if (!truth.some((t) => dk(t.workerId, t.deviceIndex) === k))
        closed.push({ episode: e, reason: 'released' });
    }
    return { opened, closed, duplicates: [], open, escalated: [] };
  });
  const detReset = vi.fn();
  const detector = { evaluate: detEvaluate, reset: detReset } as unknown as PressureDetector;

  /** Decisions per device key; default: no-target. */
  const decisions = new Map<string, RebalanceDecision | NoTarget>();
  const snapshots: Array<{ key: string; snap: PolicySnapshot }> = [];
  const decide = vi.fn((e: PressureEpisode, snap: PolicySnapshot) => {
    const k = dk(e.workerId, e.deviceIndex);
    snapshots.push({ key: k, snap });
    return decisions.get(k) ?? noTarget(e.workerId, e.deviceIndex);
  });
  const policy = { name: 'pressure-relief', decide } as unknown as RebalancePolicy;

  const moveOps: Array<{ modelName: string; replacementInstanceId: string }> = [];
  const instances = new Map<string, { state: ModelLifecycleState; errorMessage: string | null }>();
  let started = 0;
  const start = vi.fn((input: { modelName: string }) => {
    started += 1;
    const replacementInstanceId = `repl-${started}`;
    moveOps.push({ modelName: input.modelName, replacementInstanceId });
    return Promise.resolve({
      operationId: `op-${started}`,
      sourceInstanceId: 's',
      replacementInstanceId,
    });
  });
  const isBusy = vi.fn(() => false);
  const createNotification = vi.fn((...args: unknown[]) => {
    void args;
    return Promise.resolve({});
  });
  const publish = vi.fn();
  const lifecycle = {
    getAllInstances: vi.fn(() => Promise.resolve([])),
    getInstance: vi.fn((_m: string, id: string) => Promise.resolve(instances.get(id) ?? null)),
    getMoveOperation: vi.fn((m: string) =>
      Promise.resolve(moveOps.find((o) => o.modelName === m) ?? null),
    ),
    getAllMoveOperations: vi.fn(() => Promise.resolve(moveOps)),
    getLastInferenceTimestamps: vi.fn(() => Promise.resolve(new Map())),
  };
  const deps = {
    config: CONFIG,
    ledger,
    lifecycle,
    memoryBudget: { getAllBudgets: vi.fn(() => []), getReservationHolders: vi.fn(() => new Map()) },
    workerPool: { getAllWorkers: vi.fn(() => []) },
    modelRepository: { findAll: vi.fn(() => Promise.resolve([])) },
    moveInitiation: { start, isBusy },
    notifications: { createNotification },
    clusterEvents: { publish },
    logger,
    policy,
    detector,
    now: () => clock,
    ...opts.deps,
  } as unknown as RebalancerDeps;
  const rebalancer = new Rebalancer(deps);

  const recs = async (): Promise<RebalanceRecommendation[]> =>
    (await rebalancer.readShared()).recommendations;
  const finishMove = (modelName: string, active: boolean): void => {
    const op = moveOps.splice(
      moveOps.findIndex((o) => o.modelName === modelName),
      1,
    )[0];
    if (op)
      instances.set(op.replacementInstanceId, {
        state: active ? ModelLifecycleState.ACTIVE : ModelLifecycleState.ERROR,
        errorMessage: active ? null : 'inst err',
      });
  };
  const events = (reason: string) =>
    publish.mock.calls.filter((c) => (c[0] as { data: { reason: string } }).data.reason === reason);
  const titles = () => createNotification.mock.calls.map((c) => (c[0] as { title: string }).title);
  return {
    ...f,
    rebalancer,
    truth,
    decisions,
    decide,
    snapshots,
    start,
    isBusy,
    createNotification,
    publish,
    lifecycle,
    detector,
    detEvaluate,
    detReset,
    moveOps,
    instances,
    recs,
    finishMove,
    events,
    titles,
    logger,
    ledger,
    deps,
  };
}

const counter = async (signal: string, outcome: string): Promise<number> => {
  const m = (await registry.getMetricsAsJSON()).find(
    (x) => x.name === 'sardeenz_control_plane_rebalance_recommendations_total',
  );
  const v = (m?.values as Array<{ labels: Record<string, string>; value: number }>).find(
    (x) => x.labels['signal'] === signal && x.labels['outcome'] === outcome,
  );
  return v?.value ?? 0;
};
const gauge = async (name: string): Promise<number> => {
  const m = (await registry.getMetricsAsJSON()).find((x) => x.name === name);
  return (m?.values as Array<{ value: number }>)[0]?.value ?? NaN;
};

describe('mode off', () => {
  it('no key, no episodes: zero writes, start never called (upgrade changes nothing)', async () => {
    const s = setup();
    await s.rebalancer.evaluate(off);
    await s.rebalancer.evaluate(off);
    expect(s.evalFn).not.toHaveBeenCalled();
    expect(s.start).not.toHaveBeenCalled();
    expect(s.detEvaluate).not.toHaveBeenCalled();
    expect(s.store.has(KEY)).toBe(false);
  });

  it('off expires open proposals and leaves a dismissal terminal: one write, then none', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0), ep('w1', 1));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.decisions.set('w1:1', move('b', 'w1', 1));
    await s.rebalancer.evaluate(advisory);
    const dismissed = await s.rebalancer.dismissRecommendation(
      (await s.recs()).find((r) => r.modelName === 'b')!.id,
      'service',
    );
    const expiredBefore = await counter('device-memory', 'expired');
    s.evalFn.mockClear();
    await s.rebalancer.evaluate(off);
    expect(s.evalFn).toHaveBeenCalledTimes(1);
    const state = await s.rebalancer.readShared();
    expect(state.episodes).toEqual([]);
    expect(state.recommendations.find((r) => r.modelName === 'a')?.status).toBe(S.EXPIRED);
    expect(state.recommendations.find((r) => r.id === dismissed.id)?.status).toBe(S.DISMISSED);
    // Only the proposal was expired: a dismissed row is never counted as `expired`.
    expect(await counter('device-memory', 'expired')).toBe(expiredBefore + 1);
    await s.rebalancer.evaluate(off);
    expect(s.evalFn).toHaveBeenCalledTimes(1);
    expect(await gauge('sardeenz_control_plane_rebalance_pressured_devices')).toBe(0);
  });

  it('an APPLYING record is still settled to APPLIED when its operation is gone and the replacement is ACTIVE', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(automatic);
    expect((await s.recs())[0]?.status).toBe(S.APPLYING);
    s.finishMove('a', true);
    tick(30);
    await s.rebalancer.evaluate(off);
    const r = (await s.recs())[0];
    expect(r?.status).toBe(S.APPLIED);
  });
});

describe('step 2 settle', () => {
  async function applying() {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(automatic);
    return s;
  }

  it('operation still present with the same replacement id: stays APPLYING', async () => {
    const s = await applying();
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect((await s.recs())[0]?.status).toBe(S.APPLYING);
  });

  it('gone + ACTIVE -> APPLIED (metric, one recommendation-updated event, no moved/failed notification)', async () => {
    const s = await applying();
    s.finishMove('a', true);
    s.publish.mockClear();
    s.createNotification.mockClear();
    const before = await counter('device-memory', 'applied');
    s.truth.length = 0; // pressure relieved (the stub policy ignores cooldowns)
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect((await s.recs())[0]?.status).toBe(S.APPLIED);
    expect(await counter('device-memory', 'applied')).toBe(before + 1);
    expect(s.events('recommendation-updated')).toHaveLength(1);
    expect(s.titles().some((t) => /Model move/.test(t))).toBe(false);
  });

  it('gone + not ACTIVE -> FAILED with the cached finish message, else instance error, else default; capped', async () => {
    let s = await applying();
    s.rebalancer.recordMoveFinish({
      operation: { replacementInstanceId: 'repl-1' } as never,
      success: false,
      failureMessage: 'x'.repeat(900),
    });
    s.finishMove('a', false);
    tick(30);
    await s.rebalancer.evaluate(automatic);
    let r = (await s.recs()).find((x) => x.status === S.FAILED);
    expect(r?.failureReason).toHaveLength(512);

    s = await applying();
    s.finishMove('a', false);
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect((await s.recs()).find((x) => x.status === S.FAILED)?.failureReason).toBe('inst err');

    s = await applying();
    s.moveOps.length = 0; // gone, replacement never existed
    tick(30);
    await s.rebalancer.evaluate(automatic);
    r = (await s.recs()).find((x) => x.status === S.FAILED);
    expect(r?.failureReason).toBe('move did not complete');
  });

  it('a cached success verdict wins over the replacement state at tick time (success + replacement no longer ACTIVE -> APPLIED)', async () => {
    const s = await applying();
    s.rebalancer.recordMoveFinish({
      operation: { replacementInstanceId: 'repl-1' } as never,
      success: true,
    });
    s.finishMove('a', false); // the replacement has since errored / gone to sleep
    s.truth.length = 0; // pressure relieved: no fresh record on top
    tick(30);
    await s.rebalancer.evaluate(automatic);
    const r = (await s.recs()).find((x) => x.modelName === 'a');
    expect(r?.status).toBe(S.APPLIED);
    expect(r?.failureReason).toBeUndefined();
  });

  it('an operation whose replacement id differs from the record does not keep it APPLYING', async () => {
    const s = await applying();
    const op = s.moveOps[0];
    if (op) op.replacementInstanceId = 'some-other-move'; // a different (e.g. manual) move on the model
    s.truth.length = 0; // pressure relieved: no fresh record on top
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect((await s.recs()).find((x) => x.modelName === 'a')?.status).toBe(S.FAILED);
  });

  it('recordMoveFinish bounds its cache at 64 entries (oldest dropped)', () => {
    const s = setup();
    for (let i = 0; i < 70; i += 1) {
      s.rebalancer.recordMoveFinish({
        operation: { replacementInstanceId: `r${i}` } as never,
        success: false,
        failureMessage: `m${i}`,
      });
    }
    s.rebalancer.recordMoveFinish({
      operation: { replacementInstanceId: 'ok' } as never,
      success: true,
    });
    const cache = (s.rebalancer as unknown as { finishes: Map<string, unknown> }).finishes;
    expect(cache.size).toBe(64);
    expect(cache.has('r0')).toBe(false);
    expect(cache.has('r69')).toBe(true);
    expect(cache.has('ok')).toBe(true);
  });
});

describe('step 3 detect', () => {
  it('an episode close expires its PROPOSED record and leaves the dismissal terminal', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0), ep('w1', 1));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.decisions.set('w1:1', move('b', 'w1', 1));
    await s.rebalancer.evaluate(advisory);
    const dismissed = await s.rebalancer.dismissRecommendation(
      (await s.recs()).find((r) => r.modelName === 'b')!.id,
      'service',
    );
    const expiredBefore = await counter('device-memory', 'expired');
    const dismissedBefore = await counter('device-memory', 'dismissed');
    s.truth.length = 0;
    s.publish.mockClear();
    tick(30);
    await s.rebalancer.evaluate(advisory);
    const state = await s.rebalancer.readShared();
    expect(state.episodes).toEqual([]);
    expect(state.recommendations.find((r) => r.modelName === 'a')?.status).toBe(S.EXPIRED);
    expect(state.recommendations.find((r) => r.id === dismissed.id)?.status).toBe(S.DISMISSED);
    expect(await counter('device-memory', 'expired')).toBe(expiredBefore + 1);
    expect(await counter('device-memory', 'dismissed')).toBe(dismissedBefore);
    expect(s.events('episode-closed')).toHaveLength(1);
  });

  it('passes the ledger episodes oldest-first; a promoted leader seeds the detector and keeps the dismissal marker', async () => {
    const f = setup();
    f.truth.push(ep('w1', 0, 100), ep('w1', 1, 900));
    f.decisions.set('w1:0', move('a', 'w1', 0));
    f.decisions.set('w1:1', move('b', 'w1', 1));
    await f.rebalancer.evaluate(advisory);
    const dismissedId = (await f.recs()).find((r) => r.modelName === 'a')!.id;
    await f.rebalancer.dismissRecommendation(dismissedId, 'service');

    // New leader process over the same store.
    const g = setup({
      deps: { ledger: new RebalancingLedger(f.redis, 'p', () => true, CONFIG, f.logger) },
    });
    g.truth.push(ep('w1', 0, 100), ep('w1', 1, 900));
    g.decisions.set('w1:0', move('a', 'w1', 0));
    g.decisions.set('w1:1', move('b', 'w1', 1));
    g.rebalancer.resetForLeadershipChange();
    tick(30);
    await g.rebalancer.evaluate(advisory);
    const input = g.detEvaluate.mock.calls[0][0].openEpisodes;
    expect(input.map((e) => e.deviceIndex)).toEqual([1, 0]); // oldest first
    const state = await g.rebalancer.readShared();
    const marked = state.episodes.find((e) => e.deviceIndex === 0);
    expect(marked?.dismissedRecordId).toBe(dismissedId);
    expect(toPressuredDevice(marked!, state.recommendations)).toMatchObject({
      deviceIndex: 0,
      remedy: 'dismissed',
      recommendationId: dismissedId,
    });
    const recs = state.recommendations;
    expect(recs.filter((r) => r.status === S.PROPOSED)).toHaveLength(1);
    expect(recs.find((r) => r.id === dismissedId)?.status).toBe(S.DISMISSED);
    expect(recs).toHaveLength(2);
  });

  it('escalation keeps since, remedy and a DISMISSED record (O2)', async () => {
    const s = setup();
    const e0 = { ...ep('w1', 0), signal: RebalanceSignal.kv_pool };
    s.truth.push(e0);
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;
    await s.rebalancer.dismissRecommendation(id, 'service');
    s.truth[0] = { ...e0, signal: RebalanceSignal.device_memory };
    tick(30);
    await s.rebalancer.evaluate(advisory);
    const state = await s.rebalancer.readShared();
    expect(state.episodes[0]).toMatchObject({ signal: 'device-memory', since: e0.since });
    expect(state.recommendations.find((r) => r.id === id)?.status).toBe(S.DISMISSED);
  });
});

describe('step 4 revalidate', () => {
  it('keeps a PROPOSED record when the decision still matches', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;
    tick(30);
    await s.rebalancer.evaluate(advisory);
    const recs = await s.recs();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ id, status: S.PROPOSED });
  });

  it('expires and re-proposes in the same tick when the target changed', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    s.decisions.set('w1:0', move('a', 'w1', 0, { workerId: 'w8', deviceIndices: [1] }));
    tick(30);
    await s.rebalancer.evaluate(advisory);
    const recs = await s.recs();
    expect(recs.map((r) => r.status).sort()).toEqual([S.EXPIRED, S.PROPOSED]);
    expect(recs.find((r) => r.status === S.PROPOSED)?.target.workerId).toBe('w8');
  });

  it('expires the record when the decision becomes no-target (and flags the episode)', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    s.decisions.delete('w1:0');
    tick(30);
    await s.rebalancer.evaluate(advisory);
    const state = await s.rebalancer.readShared();
    expect(state.recommendations[0]?.status).toBe(S.EXPIRED);
    expect(state.episodes[0]?.remedy).toBe('no-target');
  });
});

describe('step 5 advisory / no-target', () => {
  it('sustained pressure yields exactly one PROPOSED record and one info notification across N ticks', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    const before = await counter('device-memory', 'proposed');
    for (let i = 0; i < 5; i += 1) {
      await s.rebalancer.evaluate(advisory);
      tick(30);
    }
    const recs = await s.recs();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      status: S.PROPOSED,
      mode: RebalanceRecommendationMode.advisory,
    });
    expect(recs[0]?.initiatedBy).toBeUndefined();
    expect(s.titles().filter((t) => t === 'Rebalancing recommendation')).toHaveLength(1);
    expect(await counter('device-memory', 'proposed')).toBe(before + 1);
    expect(s.start).not.toHaveBeenCalled();
    expect(s.events('recommendation-updated')).toHaveLength(1);
    expect(s.events('episode-opened')).toHaveLength(1);
  });

  it('no-target: warning, event and metric exactly once per episode; silent re-evaluation; a later decision proposes', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    const before = await counter('device-memory', 'no_target');
    await s.rebalancer.evaluate(advisory);
    await s.rebalancer.evaluate(advisory);
    await s.rebalancer.evaluate(advisory);
    expect(s.titles().filter((t) => /no model could be relocated/.test(t))).toHaveLength(1);
    expect(s.createNotification.mock.calls[0]?.[0]).toMatchObject({
      variant: 'warning',
      source: { type: 'worker', name: 'w1' },
    });
    expect(s.events('no-target')).toHaveLength(1);
    expect(await counter('device-memory', 'no_target')).toBe(before + 1);
    expect(s.decide).toHaveBeenCalledTimes(3);
    expect((await s.rebalancer.readShared()).episodes[0]?.remedy).toBe('no-target');
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    expect((await s.recs())[0]?.status).toBe(S.PROPOSED);
    expect((await s.rebalancer.readShared()).episodes[0]?.remedy).toBe('pending');
  });
});

describe('step 5 automatic', () => {
  it('starts with actor system:rebalancer and requestId = record id; APPLYING with replacementInstanceId', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(automatic);
    expect(s.start).toHaveBeenCalledTimes(1);
    const rec = (await s.recs())[0];
    expect(s.start).toHaveBeenCalledWith({
      modelName: 'a',
      instanceId: 'a-i',
      targetWorkerId: 'w9',
      targetDeviceIndices: [0],
      actor: REBALANCER_ACTOR,
      requestId: rec.id,
    });
    expect(rec).toMatchObject({
      status: S.APPLYING,
      initiatedBy: REBALANCER_ACTOR,
      replacementInstanceId: 'repl-1',
      mode: 'automatic',
    });
    expect(s.titles()).toContain('Automatic move started: a → w9');
    // proposed counted for automatic too, and no separate proposal notification
    expect(s.titles()).not.toContain('Rebalancing recommendation');
  });

  it('a refused start backs off: no attempt inside the window, doubling delay, one line per attempt', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    const refusal = new ControlPlaneError(409, 'INVALID_STATE', 'busy', {
      reason: 'move-in-progress',
    });
    s.start.mockRejectedValue(refusal);

    const t0 = clock.getTime();
    await s.rebalancer.evaluate(automatic); // attempt 1 at t0
    expect(await s.recs()).toEqual([]);
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.logger.info).toHaveBeenCalledTimes(1);
    expect(s.logger.info.mock.calls[0]?.[0]).toMatchObject({ attempts: 1, retryAfterMs: 30_000 });
    expect(s.logger.info.mock.calls[0]?.[1]).toBe('Automatic move refused; backing off');
    expect((await s.rebalancer.readShared()).episodes[0]?.refusalBackoff).toEqual({
      attempts: 1,
      retryAfter: new Date(t0 + 30_000).toISOString(),
    });

    tick(29); // inside the window: neither attempt nor record
    await s.rebalancer.evaluate(automatic);
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.logger.info).toHaveBeenCalledTimes(1);
    expect(await s.recs()).toEqual([]);

    tick(1); // t0 + 30: attempt 2, refused -> attempts 2, retry at +60 s
    await s.rebalancer.evaluate(automatic);
    expect(s.start).toHaveBeenCalledTimes(2);
    expect(s.logger.info).toHaveBeenCalledTimes(2);
    expect(s.logger.info.mock.calls[1]?.[0]).toMatchObject({ attempts: 2, retryAfterMs: 60_000 });
    expect((await s.rebalancer.readShared()).episodes[0]?.refusalBackoff).toEqual({
      attempts: 2,
      retryAfter: new Date(t0 + 90_000).toISOString(),
    });

    tick(59);
    await s.rebalancer.evaluate(automatic);
    expect(s.start).toHaveBeenCalledTimes(2);
    tick(1);
    await s.rebalancer.evaluate(automatic);
    expect(s.start).toHaveBeenCalledTimes(3);
  });

  it('one refusal notifies once per episode and publishes no new reason', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.start.mockRejectedValue(
      new ControlPlaneError(409, 'INVALID_STATE', 'busy', { reason: 'move-in-progress' }),
    );
    for (let i = 0; i < 3; i += 1) {
      await s.rebalancer.evaluate(automatic);
      tick(30);
    }
    // Three ticks, two attempts: the backoff swallowed the third, and still one notice.
    expect(s.start).toHaveBeenCalledTimes(2);
    expect(s.logger.info).toHaveBeenCalledTimes(2);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
    const refusalNotice = s.createNotification.mock.calls[0]?.[0];
    expect(refusalNotice).toMatchObject({
      variant: 'warning',
      source: { type: 'model', name: 'a' },
    });
    expect(JSON.stringify(refusalNotice)).toContain(
      'was refused (INVALID_STATE: move-in-progress)',
    );
    // The refusal is a notification only: no REBALANCE_STATE_CHANGED reason is invented for it,
    // and the tick publishes nothing else either.
    expect(s.events('breaker-changed')).toHaveLength(0);
    expect(s.events('episode-opened')).toHaveLength(1);
    expect(s.publish).toHaveBeenCalledTimes(1);
  });

  it('the refusal backoff survives a leadership change: the new leader neither attempts nor re-notifies', async () => {
    const f = setup();
    f.truth.push(ep('w1', 0));
    f.decisions.set('w1:0', move('a', 'w1', 0));
    f.start.mockRejectedValue(
      new ControlPlaneError(409, 'INVALID_STATE', 'busy', { reason: 'move-in-progress' }),
    );
    await f.rebalancer.evaluate(automatic); // attempt 1, refusal, retry due in 30 s
    expect(f.start).toHaveBeenCalledTimes(1);

    // New leader process over the same store, promoted 10 s into the window.
    tick(10);
    const g = setup({
      deps: { ledger: new RebalancingLedger(f.redis, 'p', () => true, CONFIG, f.logger) },
    });
    g.truth.push(ep('w1', 0));
    g.decisions.set('w1:0', move('a', 'w1', 0));
    g.rebalancer.resetForLeadershipChange();
    await g.rebalancer.evaluate(automatic);
    expect(g.start).not.toHaveBeenCalled();
    expect(g.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    expect((await g.rebalancer.readShared()).episodes[0]?.refusalBackoff).toMatchObject({
      attempts: 1,
    });

    tick(20); // the window has passed: the new leader gets its attempt
    await g.rebalancer.evaluate(automatic);
    expect(g.start).toHaveBeenCalledTimes(1);
    expect((await g.rebalancer.readShared()).episodes[0]?.refusalBackoff).toBeUndefined();
  });

  it('one at a time: two pressured devices, one start; the second episode is PROPOSED', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0, 900), ep('w2', 0, 600));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.decisions.set('w2:0', move('b', 'w2', 0));
    await s.rebalancer.evaluate(automatic);
    expect(s.start).toHaveBeenCalledTimes(1);
    const recs = await s.recs();
    expect(recs.find((r) => r.modelName === 'a')?.status).toBe(S.APPLYING); // oldest first
    expect(recs.find((r) => r.modelName === 'b')?.status).toBe(S.PROPOSED);
    // Still one in flight on later ticks.
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.start).toHaveBeenCalledTimes(1);
  });

  it('another record APPLYING (incl. a manual apply) keeps automatic at PROPOSED', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0, 900), ep('w2', 0, 600));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.decisions.set('w2:0', move('b', 'w2', 0));
    await s.rebalancer.evaluate(advisory);
    const a = (await s.recs()).find((r) => r.modelName === 'a')!;
    await s.rebalancer.applyRecommendation(a.id, 'alice', 'req-1');
    s.start.mockClear();
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.start).not.toHaveBeenCalled();
    expect((await s.recs()).find((r) => r.modelName === 'b')?.status).toBe(S.PROPOSED);
  });
});

describe('mode switches', () => {
  it('advisory -> automatic: the standing PROPOSED is executed next tick (initiatedBy system:rebalancer, mode stays advisory)', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;
    tick(30);
    await s.rebalancer.evaluate(automatic);
    const r = (await s.recs())[0];
    expect(r).toMatchObject({
      id,
      status: S.APPLYING,
      initiatedBy: REBALANCER_ACTOR,
      mode: 'advisory',
    });
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.titles()).toContain('Automatic move started: a → w9');
  });

  it('advisory -> automatic: a DISMISSED record is not executed', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    await s.rebalancer.dismissRecommendation((await s.recs())[0].id, 'service');
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.start).not.toHaveBeenCalled();
    expect((await s.recs())[0]?.status).toBe(S.DISMISSED);
  });

  it('automatic -> off: proposals expire, the in-flight move is still settled', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0, 900), ep('w2', 0, 600));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.decisions.set('w2:0', move('b', 'w2', 0));
    await s.rebalancer.evaluate(automatic);
    s.finishMove('a', true);
    tick(30);
    await s.rebalancer.evaluate(off);
    const recs = await s.recs();
    expect(recs.find((r) => r.modelName === 'a')?.status).toBe(S.APPLIED);
    expect(recs.find((r) => r.modelName === 'b')?.status).toBe(S.EXPIRED);
  });
});

describe('breaker', () => {
  function failedSystem(s: ReturnType<typeof setup>, n: number, secsAgo: number) {
    return s.ledger.mutate((d) => {
      for (let i = 0; i < n; i += 1) {
        const t = new Date(clock.getTime() - (secsAgo + i) * 1000).toISOString();
        const base = move(`f${i}`, 'wx', 0);
        d.recommendations.push({
          id: `00000000-0000-4000-8000-0000000000${10 + i}`,
          status: S.FAILED,
          createdAt: t,
          updatedAt: t,
          mode: RebalanceRecommendationMode.automatic,
          trigger: base.trigger,
          modelName: `f${i}`,
          sourceInstanceId: 'x',
          footprintBytes: 1,
          sufficient: true,
          target: { workerId: 'wz', deviceIndices: [0] },
          initiatedBy: REBALANCER_ACTOR,
          failureReason: 'boom',
        });
      }
    }, clock);
  }

  it('threshold FAILED system moves open it: danger notification + event once; automatic creates PROPOSED only; closes after the window with info + event', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // derive baseline: closed
    await s.rebalancer.readShared();
    await failedSystem(s, 3, 10);
    tick(1);
    await s.rebalancer.evaluate(automatic);
    expect(s.start).not.toHaveBeenCalled();
    expect((await s.recs()).find((r) => r.modelName === 'a')?.status).toBe(S.PROPOSED);
    expect(s.titles().filter((t) => t === 'Automatic rebalancing paused')).toHaveLength(1);
    expect(s.events('breaker-changed')).toHaveLength(1);
    expect(await gauge('sardeenz_control_plane_rebalance_breaker_open')).toBe(1);
    await s.rebalancer.evaluate(automatic);
    expect(s.titles().filter((t) => t === 'Automatic rebalancing paused')).toHaveLength(1);

    tick(1900);
    s.truth.length = 0;
    s.truth.push(ep('w1', 0));
    await s.rebalancer.evaluate(automatic);
    expect(s.titles()).toContain('Automatic rebalancing resumed');
    expect(s.events('breaker-changed')).toHaveLength(2);
    expect(await gauge('sardeenz_control_plane_rebalance_breaker_open')).toBe(0);
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.start).toHaveBeenCalledTimes(1);
  });

  it('an APPLIED system move resets the run (breaker stays closed)', async () => {
    const s = setup();
    await s.rebalancer.evaluate(advisory);
    await failedSystem(s, 3, 100);
    await s.ledger.mutate((d) => {
      const t = new Date(clock.getTime() - 5000).toISOString();
      d.recommendations.unshift({
        ...d.recommendations[0],
        id: '00000000-0000-4000-8000-000000000099',
        status: S.APPLIED,
        createdAt: t,
        updatedAt: t,
      });
    }, clock);
    s.createNotification.mockClear();
    await s.rebalancer.evaluate(automatic);
    expect(s.titles()).not.toContain('Automatic rebalancing paused');
  });

  it('mode off suppresses the breaker notification but keeps the gauge', async () => {
    const s = setup();
    await s.rebalancer.evaluate(advisory);
    await failedSystem(s, 3, 10);
    s.createNotification.mockClear();
    s.publish.mockClear();
    await s.rebalancer.evaluate(off);
    expect(s.createNotification).not.toHaveBeenCalled();
    expect(s.events('breaker-changed')).toHaveLength(0);
    expect(await gauge('sardeenz_control_plane_rebalance_breaker_open')).toBe(1);
  });

  it('a frozen tick neither announces nor consumes a breaker edge', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // baseline: breaker closed
    await failedSystem(s, 2, 10); // two failures: the third arrives from the running move
    tick(1);
    await s.rebalancer.evaluate(automatic); // starts the move for `a`
    s.finishMove('a', false);
    s.createNotification.mockClear();
    s.publish.mockClear();
    const pressuredBefore = await gauge('sardeenz_control_plane_rebalance_pressured_devices');

    tick(30);
    await s.rebalancer.evaluate('frozen'); // settles APPLYING -> FAILED: the run reaches 3
    expect(s.titles()).not.toContain('Automatic rebalancing paused');
    expect(s.events('breaker-changed')).toHaveLength(0);
    expect(await gauge('sardeenz_control_plane_rebalance_breaker_open')).toBe(0);
    expect(await gauge('sardeenz_control_plane_rebalance_pressured_devices')).toBe(pressuredBefore);

    // The edge was deferred, not consumed: the first non-frozen tick announces it once.
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.titles().filter((t) => t === 'Automatic rebalancing paused')).toHaveLength(1);
    expect(s.events('breaker-changed')).toHaveLength(1);
    expect(await gauge('sardeenz_control_plane_rebalance_breaker_open')).toBe(1);
  });

  it('a breaker that closes during a freeze is announced once at unfreeze, not during it', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // baseline: closed
    await failedSystem(s, 3, 10);
    tick(1);
    await s.rebalancer.evaluate(automatic); // opens: one "paused", gauge 1
    expect(s.titles().filter((t) => t === 'Automatic rebalancing paused')).toHaveLength(1);
    expect(await gauge('sardeenz_control_plane_rebalance_breaker_open')).toBe(1);

    tick(1900); // the window elapses while frozen
    s.createNotification.mockClear();
    s.publish.mockClear();
    await s.rebalancer.evaluate('frozen');
    expect(s.titles()).not.toContain('Automatic rebalancing resumed');
    expect(s.events('breaker-changed')).toHaveLength(0);
    expect(await gauge('sardeenz_control_plane_rebalance_breaker_open')).toBe(1);

    tick(30);
    await s.rebalancer.evaluate(advisory);
    expect(s.titles().filter((t) => t === 'Automatic rebalancing resumed')).toHaveLength(1);
    expect(s.events('breaker-changed')).toHaveLength(1);
    expect(await gauge('sardeenz_control_plane_rebalance_breaker_open')).toBe(0);
  });
});

describe('cooldowns and exclusions', () => {
  it('feeds cooldown-derived exclusions into the policy snapshot (APPLIED model-wide, FAILED (model,target) pair)', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    await s.ledger.mutate((d) => {
      const base = move('a', 'wq', 0);
      const mk = (status: S, modelName: string, id: string) => ({
        id,
        status,
        createdAt: clock.toISOString(),
        updatedAt: new Date(clock.getTime() - 10_000).toISOString(),
        mode: RebalanceRecommendationMode.advisory,
        trigger: base.trigger,
        modelName,
        sourceInstanceId: 'x',
        footprintBytes: 1,
        sufficient: true,
        target: { workerId: 'w7', deviceIndices: [2] },
      });
      d.recommendations.push(
        mk(S.APPLIED, 'applied', '00000000-0000-4000-8000-000000000001'),
        mk(S.FAILED, 'failed', '00000000-0000-4000-8000-000000000002'),
      );
    }, clock);
    await s.rebalancer.evaluate(advisory);
    const snap = s.snapshots[0].snap;
    expect(snap.excludedModels.has('applied')).toBe(true);
    expect(snap.excludedModels.has('failed')).toBe(false);
    expect([...(snap.excludedTargets.get('failed') ?? [])]).toEqual(['w7:2']);
  });

  it('excludes models with a durable MoveOperation; an isBusy that throws counts as busy', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.moveOps.push({ modelName: 'moving', replacementInstanceId: 'r' });
    await s.rebalancer.evaluate(advisory);
    const snap = s.snapshots[0].snap;
    expect(snap.excludedModels.has('moving')).toBe(true);
    s.isBusy.mockImplementation(() => {
      throw new Error('unbound');
    });
    expect(snap.isBusy('anything')).toBe(true);
  });

  it('a model PROPOSED for device A is excluded from device B in the same tick', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0, 900), ep('w2', 0, 600));
    s.decisions.set('w1:0', move('shared', 'w1', 0));
    s.decisions.set('w2:0', move('other', 'w2', 0));
    await s.rebalancer.evaluate(advisory);
    const forB = s.snapshots.find((x) => x.key === 'w2:0')!.snap;
    expect(forB.excludedModels.has('shared')).toBe(true);
    const forA = s.snapshots.find((x) => x.key === 'w1:0')!.snap;
    expect(forA.excludedModels.has('shared')).toBe(false);
  });
});

describe('dismiss / apply', () => {
  it('dismiss suppresses while the episode is open, and the record stays DISMISSED after it closes', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const before = await counter('device-memory', 'dismissed');
    const expiredBefore = await counter('device-memory', 'expired');
    const dismissed = await s.rebalancer.dismissRecommendation((await s.recs())[0].id, 'service');
    expect(dismissed.status).toBe(S.DISMISSED);
    expect(await counter('device-memory', 'dismissed')).toBe(before + 1);
    for (let i = 0; i < 3; i += 1) {
      tick(30);
      await s.rebalancer.evaluate(advisory);
    }
    expect(await s.recs()).toHaveLength(1);
    // The episode closes: the dismissal stays terminal, and its suppression ended with the episode.
    s.truth.length = 0;
    tick(30);
    await s.rebalancer.evaluate(advisory);
    const closed = await s.rebalancer.readShared();
    expect(closed.episodes).toEqual([]);
    expect(closed.recommendations.find((r) => r.id === dismissed.id)?.status).toBe(S.DISMISSED);
    expect(await counter('device-memory', 'expired')).toBe(expiredBefore);
    // A fresh episode on the same device is not suppressed and proposes again.
    s.truth.push(ep('w1', 0, 1));
    tick(30);
    await s.rebalancer.evaluate(advisory);
    const state = await s.rebalancer.readShared();
    const fresh = state.recommendations.filter((r) => r.status === S.PROPOSED);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]?.id).not.toBe(dismissed.id);
    expect(state.episodes[0]?.dismissedRecordId).toBeUndefined();
  });

  it('records the asserted actor as dismissedBy on the stored record', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;

    const out = await s.rebalancer.dismissRecommendation(id, 'alice');
    expect(out).toMatchObject({ status: S.DISMISSED, dismissedBy: 'alice' });
    // The stored value, not only the returned clone.
    expect((await s.recs()).find((r) => r.id === id)).toMatchObject({
      status: S.DISMISSED,
      dismissedBy: 'alice',
    });
  });

  it('records `service` when the asserted actor fell back to it', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;

    await s.rebalancer.dismissRecommendation(id, 'service');
    expect((await s.recs()).find((r) => r.id === id)).toMatchObject({
      status: S.DISMISSED,
      dismissedBy: 'service',
    });
  });

  it('apply: start without actor, requestId passed, APPLYING with initiatedBy = actor; event published', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;
    s.publish.mockClear();
    const out = await s.rebalancer.applyRecommendation(id, 'alice', 'req-7');
    expect(s.start).toHaveBeenCalledWith({
      modelName: 'a',
      instanceId: 'a-i',
      targetWorkerId: 'w9',
      targetDeviceIndices: [0],
      requestId: 'req-7',
    });
    expect(s.start.mock.calls[0][0]).not.toHaveProperty('actor');
    expect(out).toMatchObject({
      status: S.APPLYING,
      initiatedBy: 'alice',
      replacementInstanceId: 'repl-1',
    });
    expect(s.events('recommendation-updated')).toHaveLength(1);
    expect((s.publish.mock.calls[0][0] as { type: string }).type).toBe(
      ClusterEventType.REBALANCE_STATE_CHANGED,
    );
    expect(s.publish.mock.calls[0][0]).not.toHaveProperty('workerId');
  });

  it('apply: 404 for an unknown id; 409 recommendation-not-proposed for APPLYING/DISMISSED/EXPIRED', async () => {
    const s = setup();
    await expect(
      s.rebalancer.applyRecommendation('00000000-0000-4000-8000-0000000000aa', 'a', 'r'),
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'REBALANCE_RECOMMENDATION_NOT_FOUND',
    });
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;
    await s.rebalancer.dismissRecommendation(id, 'service');
    await expect(s.rebalancer.applyRecommendation(id, 'a', 'r')).rejects.toMatchObject({
      statusCode: 409,
      code: 'INVALID_STATE',
      details: { reason: 'recommendation-not-proposed', status: 'DISMISSED' },
    });
    await expect(s.rebalancer.dismissRecommendation(id, 'service')).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it('apply: a start refusal passes through unchanged and the record stays PROPOSED', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;
    const err = ControlPlaneError.placementFailed('a', 'no capacity');
    s.start.mockRejectedValueOnce(err);
    await expect(s.rebalancer.applyRecommendation(id, 'a', 'r')).rejects.toBe(err);
    expect((await s.recs())[0]?.status).toBe(S.PROPOSED);
  });

  it('apply/tick race: a tick queued behind an apply sees APPLYING and starts nothing; an apply queued behind a tick that expired the record answers 409', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;
    // Apply then a concurrent automatic tick.
    await Promise.all([
      s.rebalancer.applyRecommendation(id, 'alice', 'r1'),
      s.rebalancer.evaluate(automatic),
    ]);
    expect(s.start).toHaveBeenCalledTimes(1);
    // Fresh: a tick that expires the record wins over a queued apply.
    const t = setup();
    t.truth.push(ep('w1', 0));
    t.decisions.set('w1:0', move('a', 'w1', 0));
    await t.rebalancer.evaluate(advisory);
    const id2 = (await t.recs())[0].id;
    t.truth.length = 0;
    tick(30);
    const results = await Promise.allSettled([
      t.rebalancer.evaluate(advisory),
      t.rebalancer.applyRecommendation(id2, 'alice', 'r2'),
    ]);
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
    expect(t.start).not.toHaveBeenCalled();
  });

  it('dismiss/apply race: the second caller gets 409', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;
    const res = await Promise.allSettled([
      s.rebalancer.dismissRecommendation(id, 'alice'),
      s.rebalancer.applyRecommendation(id, 'alice', 'r'),
    ]);
    expect(res[0].status).toBe('fulfilled');
    expect(res[1]).toMatchObject({ status: 'rejected', reason: { statusCode: 409 } });
    expect(s.start).not.toHaveBeenCalled();
  });
});

describe('follower / reset / gauges / source guard', () => {
  it('a follower never writes: mutate refuses and evaluate throws NOT_LEADER', async () => {
    const s = setup({ leader: () => false });
    await expect(s.rebalancer.evaluate(advisory)).rejects.toMatchObject({ code: 'NOT_LEADER' });
    await expect(
      s.rebalancer.applyRecommendation('00000000-0000-4000-8000-0000000000aa', 'a', 'r'),
    ).rejects.toMatchObject({ code: 'NOT_LEADER' });
    expect(s.evalFn).not.toHaveBeenCalled();
    expect(s.start).not.toHaveBeenCalled();
  });

  it('gauges: pressured_devices = episode count (0 in off and after reset); recommendations_total zero-initialised', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0), ep('w2', 0));
    await s.rebalancer.evaluate(advisory);
    expect(await gauge('sardeenz_control_plane_rebalance_pressured_devices')).toBe(2);
    s.rebalancer.resetForLeadershipChange();
    expect(await gauge('sardeenz_control_plane_rebalance_pressured_devices')).toBe(0);
    expect(await gauge('sardeenz_control_plane_rebalance_breaker_open')).toBe(0);
    expect(s.detReset).toHaveBeenCalled();
    // The ledger drop is serialised behind the lock: it lands once the queue has drained.
    await new Promise((r) => setImmediate(r));
    expect(s.ledger.isLoaded).toBe(false);
    for (const signal of Object.values(RebalanceSignal)) {
      for (const o of ['proposed', 'applied', 'failed', 'dismissed', 'expired', 'no_target']) {
        expect(await counter(signal, o)).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('never stops, sleeps or removes a model: no such deps, no such source references', () => {
    const s = setup();
    expect(Object.keys(s.deps)).not.toEqual(expect.arrayContaining(['sleepWake', 'eviction']));
    for (const file of ['../rebalancer.ts', '../rebalancing-ledger.ts']) {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(src).not.toMatch(
        /stopModel|sleepModel|EvictionEngine|sleep-wake|evaluatePoolPressure/,
      );
    }
  });
});

describe('round-1 review fixes (#421)', () => {
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((r) => {
      release = r;
    });
    return { promise, release };
  };

  async function proposed(modelName = 'a') {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move(modelName, 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;
    return { s, id };
  }

  describe('a leadership change discards an in-flight mutation', () => {
    it('a reset during an apply inside start() publishes nothing and answers the non-retryable 500', async () => {
      const { s, id } = await proposed();
      const g = gate();
      s.start.mockImplementationOnce(async () => {
        await g.promise;
        return { operationId: 'op-x', sourceInstanceId: 's', replacementInstanceId: 'repl-x' };
      });
      const applying = s.rebalancer.applyRecommendation(id, 'alice', 'req-1');
      await vi.waitFor(() => expect(s.start).toHaveBeenCalledTimes(1));
      s.rebalancer.resetForLeadershipChange(); // promotion tick lands mid-apply
      g.release();
      // The epoch this mutation belongs to is gone: the record it would have published is not
      // written, and the move it started is reported as unrecorded (do not retry).
      await expect(applying).rejects.toMatchObject({ statusCode: 500, code: 'INTERNAL_ERROR' });
      expect(
        (JSON.parse(s.store.get(KEY) as string) as { recommendations: Array<{ status: string }> })
          .recommendations[0]?.status,
      ).toBe(S.PROPOSED);
      expect(s.ledger.isLoaded).toBe(false);
      expect((await s.recs())[0]?.status).toBe(S.PROPOSED);
    });
  });

  describe('apply after start() resolved', () => {
    it('NOT_LEADER after start becomes a non-retryable 500 naming the replacement, with a warning', async () => {
      let leader = true;
      const s = setup({ leader: () => leader });
      s.truth.push(ep('w1', 0));
      s.decisions.set('w1:0', move('a', 'w1', 0));
      await s.rebalancer.evaluate(advisory);
      const id = (await s.recs())[0].id;
      s.start.mockImplementationOnce(() => {
        leader = false; // the lease lapses while the move is being admitted
        return Promise.resolve({
          operationId: 'op-x',
          sourceInstanceId: 's',
          replacementInstanceId: 'repl-x',
        });
      });
      const err: unknown = await s.rebalancer
        .applyRecommendation(id, 'alice', 'req-1')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ControlPlaneError);
      expect(err).toMatchObject({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        details: { replacementInstanceId: 'repl-x' },
      });
      expect((err as Error).message).toContain('repl-x');
      expect(s.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          recommendationId: id,
          modelName: 'a',
          replacementInstanceId: 'repl-x',
        }),
        expect.stringContaining('could not be updated'),
      );
    });

    it('a CAS conflict after start becomes the same 500', async () => {
      const { s, id } = await proposed();
      s.start.mockImplementationOnce(() => {
        s.store.set(KEY, JSON.stringify({ v: 1, rev: 99, episodes: [], recommendations: [] }));
        return Promise.resolve({
          operationId: 'op-x',
          sourceInstanceId: 's',
          replacementInstanceId: 'repl-y',
        });
      });
      await expect(s.rebalancer.applyRecommendation(id, 'alice', 'r')).rejects.toMatchObject({
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        details: { replacementInstanceId: 'repl-y' },
      });
    });

    it('a refusal from start() still passes through unchanged (nothing moved)', async () => {
      const { s, id } = await proposed();
      const err = ControlPlaneError.notLeader();
      s.start.mockRejectedValueOnce(err);
      await expect(s.rebalancer.applyRecommendation(id, 'alice', 'r')).rejects.toBe(err);
    });

    it('logs one structured info line naming recommendation, model, instance, target and actor', async () => {
      const { s, id } = await proposed();
      await s.rebalancer.applyRecommendation(id, 'alice', 'req-9');
      const call = s.logger.info.mock.calls.find(
        (c) => (c[0] as { recommendationId?: string } | undefined)?.recommendationId === id,
      );
      expect(call?.[0]).toMatchObject({
        recommendationId: id,
        modelName: 'a',
        sourceInstanceId: 'a-i',
        target: { workerId: 'w9', deviceIndices: [0] },
        replacementInstanceId: 'repl-1',
        actor: 'alice',
        requestId: 'req-9',
      });
    });
  });

  describe('step 5 does not reuse a stale step-4 decision', () => {
    it('two devices whose decisions both switch to the same model: it is proposed once', async () => {
      const s = setup();
      s.truth.push(ep('w1', 0, 900), ep('w1', 1, 600));
      s.decisions.set('w1:0', move('a', 'w1', 0));
      s.decisions.set('w1:1', move('b', 'w1', 1));
      await s.rebalancer.evaluate(advisory);
      expect((await s.recs()).map((r) => r.modelName).sort()).toEqual(['a', 'b']);

      // Both devices now want model C; like the real policy, honour the exclusion set.
      s.decisions.set('w1:0', move('c', 'w1', 0));
      s.decisions.set('w1:1', move('c', 'w1', 1));
      s.decide.mockImplementation((e: PressureEpisode, snap: PolicySnapshot) => {
        const d = s.decisions.get(dk(e.workerId, e.deviceIndex));
        if (!d || (d.kind === 'move' && snap.excludedModels.has(d.modelName))) {
          return noTarget(e.workerId, e.deviceIndex);
        }
        return d;
      });
      tick(30);
      await s.rebalancer.evaluate(advisory);
      const live = (await s.recs()).filter((r) => r.status === S.PROPOSED);
      expect(live.map((r) => r.modelName)).toEqual(['c']);
    });

    it('a no-target decided under an exclusion the same tick lifted is not reused, and burns no notice', async () => {
      const s = setup();
      // w1:1 is older, so its record is created first and step 4 next tick reaches w1:0 first.
      s.truth.push(ep('w1', 1, 900), ep('w1', 0, 600));
      s.decisions.set('w1:1', move('b', 'w1', 1));
      s.decisions.set('w1:0', move('a', 'w1', 0));
      const noTargetBefore = await counter('device-memory', 'no_target');
      await s.rebalancer.evaluate(advisory);
      expect((await s.recs()).map((r) => r.modelName).sort()).toEqual(['a', 'b']);

      // w1:1 now wants c; w1:0 would want b, which w1:1's live proposal excludes for this tick only.
      s.decisions.set('w1:1', move('c', 'w1', 1));
      s.decide.mockImplementation((e: PressureEpisode, snap: PolicySnapshot) => {
        const k = dk(e.workerId, e.deviceIndex);
        if (k === 'w1:0') {
          return snap.excludedModels.has('b') ? noTarget('w1', 0) : move('b', 'w1', 0);
        }
        return s.decisions.get(k) ?? noTarget(e.workerId, e.deviceIndex);
      });
      tick(30);
      await s.rebalancer.evaluate(advisory);
      // The exclusion was lifted by step 4's own expiry: no false warning, no false metric, and a
      // real proposal for the model that was only *temporarily* excluded.
      expect(s.titles().filter((t) => /no model could be relocated/.test(t))).toHaveLength(0);
      expect(await counter('device-memory', 'no_target')).toBe(noTargetBefore);
      const live = (await s.recs()).filter((r) => r.status === S.PROPOSED);
      expect(live.map((r) => `${r.trigger.deviceIndex}:${r.modelName}`).sort()).toEqual([
        '0:b',
        '1:c',
      ]);

      // The next tick's no-target is genuine: it raises the episode's one notice and one metric.
      s.decide.mockImplementation((e: PressureEpisode) =>
        dk(e.workerId, e.deviceIndex) === 'w1:0'
          ? noTarget('w1', 0)
          : (s.decisions.get(dk(e.workerId, e.deviceIndex)) ?? noTarget(e.workerId, e.deviceIndex)),
      );
      tick(30);
      await s.rebalancer.evaluate(advisory);
      expect(s.titles().filter((t) => /no model could be relocated/.test(t))).toHaveLength(1);
      expect(await counter('device-memory', 'no_target')).toBe(noTargetBefore + 1);
    });

    it('decide runs once per open episode per tick, plus once more for a proposal it expired', async () => {
      const s = setup();
      s.truth.push(ep('w1', 0, 900), ep('w2', 0, 600));
      s.decisions.set('w1:0', move('a', 'w1', 0));
      s.decisions.set('w2:0', move('b', 'w2', 0));
      await s.rebalancer.evaluate(advisory); // two proposals
      expect(s.decide).toHaveBeenCalledTimes(2);

      tick(30);
      s.decide.mockClear();
      await s.rebalancer.evaluate(advisory); // step 4 re-validates both, step 5 sees live records
      expect(s.decide).toHaveBeenCalledTimes(2);

      // w1:0's decision changes: step 4 expires it (1) and step 5 decides again (2); w2:0 is kept.
      s.decisions.set('w1:0', move('a', 'w1', 0, { workerId: 'w8', deviceIndices: [1] }));
      tick(30);
      s.decide.mockClear();
      await s.rebalancer.evaluate(advisory);
      expect(s.decide).toHaveBeenCalledTimes(3);
    });
  });

  describe('frozen mode (settings store unreadable, O27)', () => {
    async function withDismissedAndEpisode() {
      const s = setup();
      s.truth.push(ep('w1', 0), ep('w1', 1));
      s.decisions.set('w1:0', move('a', 'w1', 0));
      s.decisions.set('w1:1', move('b', 'w1', 1));
      await s.rebalancer.evaluate(advisory);
      const b = (await s.recs()).find((r) => r.modelName === 'b')!;
      await s.rebalancer.dismissRecommendation(b.id, 'service');
      return s;
    }

    it('keeps PROPOSED/DISMISSED records and episodes, does not reset the detector, writes nothing', async () => {
      const s = await withDismissedAndEpisode();
      const before = JSON.stringify(await s.rebalancer.readShared());
      s.evalFn.mockClear();
      s.detEvaluate.mockClear();
      s.detReset.mockClear();
      tick(30);
      await s.rebalancer.evaluate('frozen');
      expect(JSON.stringify(await s.rebalancer.readShared())).toBe(before);
      const recs = await s.recs();
      expect(recs.find((r) => r.modelName === 'b')?.status).toBe(S.DISMISSED);
      expect(recs.find((r) => r.modelName === 'a')?.status).toBe(S.PROPOSED);
      expect((await s.rebalancer.readShared()).episodes).toHaveLength(2);
      expect(s.evalFn).not.toHaveBeenCalled();
      expect(s.detEvaluate).not.toHaveBeenCalled();
      expect(s.detReset).not.toHaveBeenCalled();
      expect(s.start).not.toHaveBeenCalled();
    });

    it('proposes and starts nothing new, but still settles an in-flight move', async () => {
      const s = setup();
      s.truth.push(ep('w1', 0, 900));
      s.decisions.set('w1:0', move('a', 'w1', 0));
      await s.rebalancer.evaluate(automatic);
      s.finishMove('a', true);
      s.truth.push(ep('w2', 0)); // a brand new pressured device
      s.decisions.set('w2:0', move('b', 'w2', 0));
      s.start.mockClear();
      tick(30);
      await s.rebalancer.evaluate('frozen');
      const recs = await s.recs();
      expect(recs).toHaveLength(1);
      expect(recs[0]?.status).toBe(S.APPLIED);
      expect(s.start).not.toHaveBeenCalled();
    });

    it('two frozen ticks write nothing and leave the dismissal marker intact', async () => {
      const s = await withDismissedAndEpisode();
      const before = JSON.stringify(await s.rebalancer.readShared());
      s.evalFn.mockClear();
      tick(30);
      await s.rebalancer.evaluate('frozen');
      tick(30);
      await s.rebalancer.evaluate('frozen');
      expect(JSON.stringify(await s.rebalancer.readShared())).toBe(before);
      expect(s.evalFn).not.toHaveBeenCalled();
      const state = await s.rebalancer.readShared();
      expect(state.episodes.find((e) => e.deviceIndex === 1)?.dismissedRecordId).toBeDefined();
      const dismissedId = state.episodes.find((e) => e.deviceIndex === 1)?.dismissedRecordId;

      // The first non-frozen tick still proposes nothing for the dismissed device.
      tick(30);
      await s.rebalancer.evaluate(advisory);
      const after = await s.rebalancer.readShared();
      expect(after.recommendations.find((r) => r.id === dismissedId)?.status).toBe(S.DISMISSED);
      expect(after.recommendations.filter((r) => r.status === S.PROPOSED)).toHaveLength(1);
    });

    it('an explicitly stored off still expires open proposals and keeps the dismissal terminal', async () => {
      const s = await withDismissedAndEpisode();
      const dismissedId = (await s.recs()).find((r) => r.modelName === 'b')!.id;
      const expiredBefore = await counter('device-memory', 'expired');
      tick(30);
      await s.rebalancer.evaluate(off);
      const state = await s.rebalancer.readShared();
      expect(state.episodes).toEqual([]);
      expect(state.recommendations.find((r) => r.modelName === 'a')?.status).toBe(S.EXPIRED);
      expect(state.recommendations.find((r) => r.id === dismissedId)?.status).toBe(S.DISMISSED);
      expect(await counter('device-memory', 'expired')).toBe(expiredBefore + 1);
    });
  });

  describe('automatic start waits for any MoveOperation (O29)', () => {
    it('a move operation on another model (e.g. manual, or whose record was lost) blocks the start', async () => {
      const s = setup();
      s.moveOps.push({ modelName: 'unrelated', replacementInstanceId: 'repl-zzz' });
      s.truth.push(ep('w1', 0));
      s.decisions.set('w1:0', move('a', 'w1', 0));
      await s.rebalancer.evaluate(automatic);
      expect(s.start).not.toHaveBeenCalled();
      expect((await s.recs())[0]?.status).toBe(S.PROPOSED);
      // Once it is gone the standing proposal executes (5b).
      s.moveOps.length = 0;
      tick(30);
      await s.rebalancer.evaluate(automatic);
      expect(s.start).toHaveBeenCalledTimes(1);
      expect((await s.recs())[0]?.status).toBe(S.APPLYING);
    });
  });
});

describe('acceptance round 3 (#429)', () => {
  const dismissedRecord = (id: string, createdAt: string): RebalanceRecommendation => ({
    id,
    status: S.DISMISSED,
    createdAt,
    updatedAt: createdAt,
    mode: RebalanceRecommendationMode.advisory,
    trigger: {
      signal: RebalanceSignal.device_memory,
      workerId: 'w1',
      deviceIndex: 0,
      usedBytes: 9,
      totalBytes: 10,
      thresholdPercent: 80,
      releaseTargetPercent: 70,
    },
    modelName: 'a',
    sourceInstanceId: 'a-i',
    footprintBytes: 5,
    sufficient: true,
    target: { workerId: 'w9', deviceIndices: [0] },
  });

  it('a refusal after a successful start in the same episode warns once and restarts the delay at 30 s', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.start.mockRejectedValueOnce(EXISTING_REFUSAL);

    const t0 = clock.getTime();
    await s.rebalancer.evaluate(automatic); // attempt 1: refused -> one notice, retry due at +30 s
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
    expect((await s.rebalancer.readShared()).episodes[0]).toMatchObject({
      refusalBackoff: { attempts: 1, retryAfter: new Date(t0 + 30_000).toISOString() },
      refusalNotified: true,
    });

    tick(30);
    await s.rebalancer.evaluate(automatic); // attempt 2: starts, which clears the delay only
    expect(s.start).toHaveBeenCalledTimes(2);
    const started = (await s.rebalancer.readShared()).episodes[0];
    expect(started?.refusalBackoff).toBeUndefined();
    expect(started?.refusalNotified).toBe(true);
    expect((await s.recs())[0]?.status).toBe(S.APPLYING);

    // The started move fails while the source keeps serving: the same episode is refused again.
    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.finishMove('a', false);
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.start).toHaveBeenCalledTimes(3);
    // The retry delay restarts from the base, and the episode's one notice is not repeated.
    expect(s.logger.info).toHaveBeenCalledTimes(2);
    expect(s.logger.info.mock.calls[1]?.[0]).toMatchObject({ attempts: 1, retryAfterMs: 30_000 });
    expect((await s.rebalancer.readShared()).episodes[0]).toMatchObject({
      refusalBackoff: { attempts: 1, retryAfter: new Date(clock.getTime() + 30_000).toISOString() },
      refusalNotified: true,
    });
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
  });

  it("a pre-#429 ledger's dismissal is in force on the first tick after the upgrade", async () => {
    const s = setup();
    const at = new Date(clock.getTime() - 400_000).toISOString();
    const dismissed = dismissedRecord('00000000-0000-4000-8000-0000000000aa', at);
    // The previous version wrote the record status, not the episode marker (the field did not exist).
    s.store.set(
      KEY,
      JSON.stringify({ v: 1, rev: 1, episodes: [ep('w1', 0, 500)], recommendations: [dismissed] }),
    );
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const state = await s.rebalancer.readShared();
    expect(state.recommendations).toHaveLength(1); // nothing proposed on top of the dismissal
    expect(state.recommendations[0]?.status).toBe(S.DISMISSED);
    expect(state.episodes).toHaveLength(1);
    expect(state.episodes[0]?.dismissedRecordId).toBe(dismissed.id);
    expect(toPressuredDevice(state.episodes[0], state.recommendations)).toMatchObject({
      remedy: 'dismissed',
      recommendationId: dismissed.id,
    });
    // Deriving the marker never rewrites the record or needs a write of its own.
    expect(s.evalFn).not.toHaveBeenCalled();
  });

  it('a retained dismissal from an earlier episode derives nothing, so a fresh episode proposes', async () => {
    const s = setup();
    const stale = dismissedRecord(
      '00000000-0000-4000-8000-0000000000bb',
      new Date(clock.getTime() - 400_000).toISOString(),
    );
    // The open episode began after that dismissal was made; the row is a retained terminal record.
    s.store.set(
      KEY,
      JSON.stringify({ v: 1, rev: 1, episodes: [ep('w1', 0, 300)], recommendations: [stale] }),
    );
    s.truth.push(ep('w1', 0, 300));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const state = await s.rebalancer.readShared();
    expect(state.episodes[0]?.dismissedRecordId).toBeUndefined();
    expect(state.recommendations.some((r) => r.status === S.PROPOSED)).toBe(true);
  });

  it('a continuing refusal run keeps its pending notice current and emits it once, with the shared facts', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));

    await s.rebalancer.evaluate(automatic); // attempt 1: the write fails, so the notice is held
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.logger.info).toHaveBeenCalledTimes(1);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    tick(30);
    await s.rebalancer.evaluate(automatic); // attempt 2 is refused and this write lands
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
    // The notice describes the refusal whose backoff reached the ledger: attempt 2, 60 s.
    const notice = s.createNotification.mock.calls.find(
      (c) => (c[0] as { title: string }).title === 'Automatic move refused',
    );
    expect(JSON.stringify(notice?.[0])).toContain('after 60 s');
    expect(s.logger.info).toHaveBeenCalledTimes(2);
    expect(s.logger.info.mock.calls[1]?.[0]).toMatchObject({ attempts: 2, retryAfterMs: 60_000 });
    expect((await s.rebalancer.readShared()).episodes[0]?.refusalBackoff).toMatchObject({
      attempts: 2,
    });
  });

  it('a stashed refusal notice is never replayed by a promoted leader', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    // The new leader never observed that attempt: the stashed notice dies with the old epoch.
    s.rebalancer.resetForLeadershipChange();
    s.truth.length = 0;
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
  });

  it('a route mutation that persists the dirty episode emits the stashed notice in the same call', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // a standing PROPOSED record on the device
    const id = (await s.recs())[0].id;

    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // 5b refused; the write fails, so the notice is stashed
    expect(s.start).toHaveBeenCalledTimes(1);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    // The dismissal route's write is the first that reaches Redis: it shares `refusalNotified`, so
    // it must emit the notice in the same call rather than leave it to a later tick.
    await s.rebalancer.dismissRecommendation(id, 'service');
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
    const notice = s.createNotification.mock.calls.find(
      (c) => (c[0] as { title: string }).title === 'Automatic move refused',
    );
    expect(JSON.stringify(notice?.[0])).toContain('after 30 s');
    const state = await s.rebalancer.readShared();
    expect(state.episodes[0]).toMatchObject({ refusalNotified: true, dismissedRecordId: id });
    expect(state.recommendations.find((r) => r.id === id)?.status).toBe(S.DISMISSED);

    // Nothing is left to replay, by this leader or a promoted one.
    s.rebalancer.resetForLeadershipChange();
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
  });

  it('a notice is not carried into a reopened episode on the same device', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // refused; the write fails -> stashed for this episode
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    s.truth.length = 0;
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    tick(30);
    await s.rebalancer.evaluate(automatic); // the episode closes, still unshared

    // A fresh episode on the same device with a different `since` reaches no start, and the tick
    // persists: the stale notice belongs to the closed episode and must not surface now.
    s.decisions.set('w1:0', noTarget('w1', 0));
    const fresh = ep('w1', 0, 60);
    s.truth.push(fresh);
    tick(30);
    await s.rebalancer.evaluate(automatic);
    const state = await s.rebalancer.readShared();
    expect(state.episodes[0]?.since).toBe(fresh.since);
    expect(s.evalFn).toHaveBeenCalledTimes(3); // the reopen tick's write landed
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
  });

  it('a discarded mutation (CAS conflict) drops a stashed refusal notice with the draft', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // the write failed: the notice is stashed
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    s.evalFn.mockResolvedValueOnce(0); // another writer bumped rev: the draft is discarded
    await expect(s.rebalancer.evaluate(automatic)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });

    tick(30);
    await s.rebalancer.evaluate(automatic); // a fresh first refusal, on shared state
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
  });
});

describe('acceptance round 5 (#429)', () => {
  async function staged(): Promise<ReturnType<typeof setup> & { id: string }> {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // a standing PROPOSED record and its episode, persisted
    const id = (await s.recs())[0].id;
    s.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // 5b refused; the write fails, so the notice is stashed
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    return { ...s, id };
  }

  it('a dismissal whose CAS fails drops the stashed notice with the discarded draft', async () => {
    const s = await staged();
    s.evalFn.mockResolvedValueOnce(0); // another writer bumped rev: the draft is discarded
    await expect(s.rebalancer.dismissRecommendation(s.id, 'service')).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });

    // The stash described `refusalNotified`/`refusalBackoff` on a copy that no longer exists: the
    // next write that persists emits no notice, because the shared episode never got the flag.
    await s.rebalancer.dismissRecommendation(s.id, 'service');
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    const state = await s.rebalancer.readShared();
    expect(state.recommendations.find((r) => r.id === s.id)?.status).toBe(S.DISMISSED);
    expect(state.episodes[0]?.refusalNotified).toBeUndefined();
  });

  it('an apply whose CAS fails drops the stashed notice with the discarded draft', async () => {
    const s = await staged();
    s.evalFn.mockResolvedValueOnce(0); // CAS conflict after `start()` resolved
    await expect(s.rebalancer.applyRecommendation(s.id, 'alice', 'req-1')).rejects.toMatchObject({
      statusCode: 500,
      code: 'INTERNAL_ERROR',
    });

    await s.rebalancer.applyRecommendation(s.id, 'alice', 'req-2'); // the next write that persists
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    const state = await s.rebalancer.readShared();
    expect(state.recommendations.find((r) => r.id === s.id)?.status).toBe(S.APPLYING);
    expect(state.episodes[0]?.refusalNotified).toBeUndefined();
  });
});

describe('acceptance round 6 (#429)', () => {
  it('a start after an unannounced refusal supersedes it and refunds the notice quota', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // attempt 1 refused; the write fails, so it is held
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    tick(30);
    await s.rebalancer.evaluate(automatic); // the start succeeds and this write lands
    expect(s.start).toHaveBeenCalledTimes(2);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    expect(s.titles()).toContain('Automatic move started: a → w9');
    const episode = (await s.rebalancer.readShared()).episodes[0];
    expect(episode?.refusalBackoff).toBeUndefined(); // the held notice describes no shared backoff
    expect(episode?.refusalNotified).toBeUndefined(); // refunded in the same draft
    const stash = (s.rebalancer as unknown as { pendingRefusalNotices: Map<string, unknown> })
      .pendingRefusalNotices;
    expect(stash.size).toBe(0); // superseded by the start, so nothing is left to emit

    // The started move fails while the pressure holds: the later refusal may warn after all.
    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.finishMove('a', false);
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
  });

  it('an unannounced refusal is moot once its episode closes', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // refused; the write fails, so the notice is held
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    s.truth.length = 0;
    tick(30);
    await s.rebalancer.evaluate(automatic); // the episode closes and this write lands
    expect(s.evalFn).toHaveBeenCalledTimes(2);
    expect((await s.rebalancer.readShared()).episodes).toEqual([]);
    const stash = (s.rebalancer as unknown as { pendingRefusalNotices: Map<string, unknown> })
      .pendingRefusalNotices;
    expect(stash.size).toBe(0); // dropped, not merely suppressed
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
  });

  it('a refusal whose write loses leadership leaves nothing that a later epoch can replay', async () => {
    let leader = true;
    const s = setup({ leader: () => leader });
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // the episode and its PROPOSED record are shared

    s.start.mockImplementationOnce(() => {
      leader = false; // the write's live leader check fails after the refusal was observed
      return Promise.reject(EXISTING_REFUSAL);
    });
    await expect(s.rebalancer.evaluate(automatic)).rejects.toMatchObject({ code: 'NOT_LEADER' });
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    // A later epoch persists a mutation of its own: the orphaned notice must not surface.
    leader = true;
    s.moveOps.push({ modelName: 'unrelated', replacementInstanceId: 'repl-zzz' });
    tick(30);
    await s.rebalancer.evaluate(automatic);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    expect((await s.rebalancer.readShared()).episodes[0]?.refusalBackoff).toBeUndefined();
  });
});

describe('acceptance round 7 (#429)', () => {
  it('a rejected route keeps the pending notice for the mutation that publishes its backoff', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // a standing PROPOSED record on the device
    const id = (await s.recs())[0].id;

    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // 5b refused; the write fails, so the notice is held
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    // A routine rejection (404) discards only the route's own clone: the dirty draft — and the
    // `refusalNotified` flag that spends the quota — stays publishable.
    await expect(s.rebalancer.dismissRecommendation('no-such-id', 'service')).rejects.toMatchObject(
      {
        statusCode: 404,
      },
    );
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    // The next mutation publishes the same attempt-1 backoff, so the notice goes out with it.
    await s.rebalancer.dismissRecommendation(id, 'service');
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
    const notice = s.createNotification.mock.calls.find(
      (c) => (c[0] as { title: string }).title === 'Automatic move refused',
    );
    expect(JSON.stringify(notice?.[0])).toContain('after 30 s');
  });
});

describe('acceptance round 8 (#429)', () => {
  it('a NOT_LEADER verdict drops the dirty copy, so its spent quota is never published silently', async () => {
    let leader = true;
    const s = setup({ leader: () => leader });
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // the episode and its PROPOSED record are shared
    const id = (await s.recs())[0].id;

    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // refused; the write fails -> dirty copy + held notice
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    // A mutation observes NOT_LEADER: the dirty copy it would have published goes with the epoch.
    leader = false;
    await expect(s.rebalancer.dismissRecommendation(id, 'service')).rejects.toMatchObject({
      code: 'NOT_LEADER',
    });

    // The same instance reacquires leadership with no leadership-change reset sampled in between.
    leader = true;
    await s.rebalancer.dismissRecommendation(id, 'service');
    const state = await s.rebalancer.readShared();
    expect(state.recommendations.find((r) => r.id === id)?.status).toBe(S.DISMISSED);
    expect(state.episodes[0]?.refusalNotified).toBeUndefined();
    expect(state.episodes[0]?.refusalBackoff).toBeUndefined();
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
  });

  it('a failed-write close prunes the held notice, and repeated cycles do not accumulate', async () => {
    const s = setup();
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.start.mockRejectedValue(EXISTING_REFUSAL);
    const stash = (s.rebalancer as unknown as { pendingRefusalNotices: Map<string, unknown> })
      .pendingRefusalNotices;

    for (let cycle = 0; cycle < 3; cycle += 1) {
      s.truth.push(ep('w1', 0, 60));
      s.evalFn.mockRejectedValueOnce(new Error('set down'));
      await s.rebalancer.evaluate(automatic); // refused; the write fails, so the notice is held
      expect(stash.size).toBe(1);

      s.truth.length = 0;
      s.evalFn.mockRejectedValueOnce(new Error('set down'));
      tick(30);
      await s.rebalancer.evaluate(automatic); // the episode closes; this write fails too
      expect(stash.size).toBe(0); // pruned with its episode, never left for a later write
      tick(30);
    }
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
  });
});

describe('acceptance round 9 (#429)', () => {
  it('a mutation that spans a leadership change publishes nothing', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // the episode and its PROPOSED record are shared
    const id = (await s.recs())[0].id;

    s.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // refused; the write fails -> dirty copy + held notice

    // The apply's `start()` is in flight when the leader changes: the callback has not returned, so
    // the ledger can still refuse to publish it.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.start.mockImplementationOnce(async () => {
      await held;
      return { operationId: 'op-x', sourceInstanceId: 's', replacementInstanceId: 'repl-x' };
    });
    const applying = s.rebalancer.applyRecommendation(id, 'alice', 'req-1');
    await new Promise((resolve) => setImmediate(resolve));
    s.rebalancer.resetForLeadershipChange();
    release();
    // The move had started, so the route answers the non-retryable 500 — and the ledger published
    // nothing from the superseded epoch.
    await expect(applying).rejects.toMatchObject({ statusCode: 500 });

    const state = await s.rebalancer.readShared();
    expect(state.recommendations.find((r) => r.id === id)?.status).toBe(S.PROPOSED); // prior values
    expect(state.episodes[0]?.refusalNotified).toBeUndefined();
    const stash = (s.rebalancer as unknown as { pendingRefusalNotices: Map<string, unknown> })
      .pendingRefusalNotices;
    expect(stash.size).toBe(0);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
  });

  it('a leadership change emits nothing when the shared episode has no matching backoff', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);
    const id = (await s.recs())[0].id;

    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // refused; the write fails, so the notice is held
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    s.rebalancer.resetForLeadershipChange(); // the epoch (and its stash) ends here
    await s.rebalancer.dismissRecommendation(id, 'service'); // persists; the shared episode carries no backoff
    const state = await s.rebalancer.readShared();
    expect(state.episodes).toHaveLength(1);
    expect(state.episodes[0]?.refusalBackoff).toBeUndefined();
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
  });
});

describe('acceptance round 10 (#429)', () => {
  it('a stale notice from an earlier epoch neither refunds a spent quota nor warns again (A to B to A)', async () => {
    const a = setup();
    a.truth.push(ep('w1', 0));
    a.decisions.set('w1:0', move('a', 'w1', 0));
    await a.rebalancer.evaluate(advisory); // the episode and its PROPOSED record are shared

    a.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    a.evalFn.mockRejectedValueOnce(new Error('set down'));
    await a.rebalancer.evaluate(automatic); // A refused; the write fails, so A's stash holds it
    expect(a.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    a.ledger.invalidate(); // A's local copy is dropped; its stash survives, so the refund match is
    // exercised directly (a real leadership change also clears the stash, round 12)

    // B continues the same episode and announces its own refusal, on its own retry clock.
    tick(10);
    const b = setup({
      deps: { ledger: new RebalancingLedger(a.redis, 'p', () => true, CONFIG, a.logger) },
    });
    b.truth.push(ep('w1', 0));
    b.decisions.set('w1:0', move('a', 'w1', 0));
    b.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    await b.rebalancer.evaluate(automatic);
    expect(b.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
    const afterB = await b.rebalancer.readShared();
    expect(afterB.episodes[0]).toMatchObject({ refusalNotified: true });
    expect(afterB.episodes[0]?.refusalBackoff?.retryAfter).toBe(
      new Date(clock.getTime() + 30_000).toISOString(),
    );

    // A is re-promoted. Its stale entry names a different `retryAfter`, so the start it now runs
    // must not refund the quota B already spent.
    a.ledger.invalidate();
    tick(30); // B's backoff is due
    await a.rebalancer.evaluate(automatic);
    expect(a.start).toHaveBeenCalledTimes(2); // A's refused attempt, then this successful start
    expect(a.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    const afterA = await a.rebalancer.readShared();
    expect(afterA.episodes[0]?.refusalNotified).toBe(true); // B's quota stays spent
    expect(afterA.episodes[0]?.refusalBackoff).toBeUndefined();
    expect(afterA.recommendations.find((r) => r.modelName === 'a')?.status).toBe(S.APPLYING);

    // A later refusal in the same episode stays silent: the notice was already announced by B.
    a.start.mockRejectedValue(EXISTING_REFUSAL);
    a.finishMove('a', false);
    tick(30);
    await a.rebalancer.evaluate(automatic);
    expect(a.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
  });
});

describe('acceptance round 11 (#429)', () => {
  it('a re-promoted leader cannot refresh a stale notice into a second warning', async () => {
    const a = setup();
    a.truth.push(ep('w1', 0));
    a.decisions.set('w1:0', move('a', 'w1', 0));
    await a.rebalancer.evaluate(advisory); // the episode and its PROPOSED record are shared

    a.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    a.evalFn.mockRejectedValueOnce(new Error('set down'));
    await a.rebalancer.evaluate(automatic); // A refused; the write fails, so A's stash holds it
    expect(a.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    a.rebalancer.resetForLeadershipChange();

    tick(10);
    const b = setup({
      deps: { ledger: new RebalancingLedger(a.redis, 'p', () => true, CONFIG, a.logger) },
    });
    b.truth.push(ep('w1', 0));
    b.decisions.set('w1:0', move('a', 'w1', 0));
    b.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    await b.rebalancer.evaluate(automatic); // B announces the episode's one refusal
    expect(b.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);

    // A reloads and refuses again while B's spent quota is shared and A's stale entry lives.
    a.ledger.invalidate();
    tick(30); // B's backoff is due
    a.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    await a.rebalancer.evaluate(automatic);
    expect(a.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    const state = await a.rebalancer.readShared();
    expect(state.episodes[0]?.refusalNotified).toBe(true); // B's quota stays spent
    expect(state.episodes[0]?.refusalBackoff).toMatchObject({ attempts: 2 }); // A's attempt, shared
    const stash = (a.rebalancer as unknown as { pendingRefusalNotices: Map<string, unknown> })
      .pendingRefusalNotices;
    expect(stash.size).toBe(0); // pruned, never refreshed into a match
  });
});

describe('acceptance round 11b (#429)', () => {
  /** Replace the shared value's episode with one carrying `attempts` and the given `retryAfter`. */
  function seedSharedRefusal(
    s: { store: Map<string, string> },
    attempts: number,
    retryAfter: string,
  ): void {
    const doc = JSON.parse(s.store.get(KEY) as string) as {
      episodes: Array<Record<string, unknown>>;
      recommendations: unknown[];
    };
    doc.episodes = doc.episodes.map((e) => ({
      ...e,
      refusalNotified: true,
      refusalBackoff: { attempts, retryAfter },
    }));
    s.store.set(KEY, JSON.stringify(doc));
  }

  it('the notice match compares `attempts`, not only `retryAfter`', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // the episode and its PROPOSED record are shared

    s.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // A refused; the write fails, so A's stash holds attempt 1
    const stagedRetryAfter = new Date(clock.getTime() + 30_000).toISOString();

    // Another replica's refusal carries the same instant but a different attempt count.
    seedSharedRefusal(s, 2, stagedRetryAfter);
    s.ledger.invalidate();
    await s.rebalancer.evaluate(automatic); // nothing is due; the tick still persists and flushes

    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    const state = await s.rebalancer.readShared();
    expect(state.episodes[0]?.refusalBackoff).toEqual({
      attempts: 2,
      retryAfter: stagedRetryAfter,
    });
    const stash = (s.rebalancer as unknown as { pendingRefusalNotices: Map<string, unknown> })
      .pendingRefusalNotices;
    expect(stash.size).toBe(0);
  });

  it('the notice refresh compares `attempts`, not only `retryAfter`', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory);

    s.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic); // A's stash holds attempt 1
    const stagedRetryAfter = new Date(clock.getTime() + 30_000).toISOString();

    seedSharedRefusal(s, 2, stagedRetryAfter); // same instant, different attempt count
    s.ledger.invalidate();
    tick(30); // the seeded backoff is due
    s.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    await s.rebalancer.evaluate(automatic); // attempt 3, refused: the stale entry must not refresh

    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    const state = await s.rebalancer.readShared();
    expect(state.episodes[0]?.refusalBackoff).toMatchObject({ attempts: 3 });
    const stash = (s.rebalancer as unknown as { pendingRefusalNotices: Map<string, unknown> })
      .pendingRefusalNotices;
    expect(stash.size).toBe(0);
  });
});

describe('acceptance round 12 (#429)', () => {
  it('two replicas computing the same backoff still yield one notice per episode', async () => {
    const a = setup();
    a.truth.push(ep('w1', 0));
    a.decisions.set('w1:0', move('a', 'w1', 0));
    await a.rebalancer.evaluate(advisory); // the episode and its PROPOSED record are shared

    a.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    a.evalFn.mockRejectedValueOnce(new Error('set down'));
    await a.rebalancer.evaluate(automatic); // A refused; the write fails, so A's notice is held
    a.rebalancer.resetForLeadershipChange(); // A's epoch ends: its stash goes with it

    // B refuses at the same instant, so it computes the identical attempts/retryAfter pair.
    const b = setup({
      deps: { ledger: new RebalancingLedger(a.redis, 'p', () => true, CONFIG, a.logger) },
    });
    b.truth.push(ep('w1', 0));
    b.decisions.set('w1:0', move('a', 'w1', 0));
    b.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    await b.rebalancer.evaluate(automatic);
    expect(b.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(1);
    const afterB = await b.rebalancer.readShared();
    expect(afterB.episodes[0]).toMatchObject({
      refusalNotified: true,
      refusalBackoff: { attempts: 1 },
    });

    // A is re-promoted: nothing from its earlier epoch may announce that identical backoff again.
    a.rebalancer.resetForLeadershipChange();
    await a.rebalancer.evaluate(automatic);
    expect(a.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    const afterA = await a.rebalancer.readShared();
    expect(afterA.episodes[0]?.refusalNotified).toBe(true);
    expect(afterA.episodes[0]?.refusalBackoff).toEqual(afterB.episodes[0]?.refusalBackoff);
  });
});

describe('acceptance round 13 (#429)', () => {
  it("a queued mutation reloads instead of publishing a discarded epoch's dirty state", async () => {
    const s = setup();
    s.truth.push(ep('w1', 0, 900), ep('w1', 1, 600));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    s.decisions.set('w1:1', move('b', 'w1', 1));
    await s.rebalancer.evaluate(advisory); // two standing PROPOSED records, shared
    const recs = await s.recs();
    const idA = recs.find((r) => r.modelName === 'a')?.id ?? '';
    const idB = recs.find((r) => r.modelName === 'b')?.id ?? '';

    // An automatic tick refuses both devices and its write fails: the dirty copy holds the refusal
    // quota and the stashed notices; the shared value is untouched.
    s.start.mockRejectedValue(EXISTING_REFUSAL);
    s.evalFn.mockRejectedValueOnce(new Error('set down'));
    await s.rebalancer.evaluate(automatic);
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);

    // One dismissal is held inside its CAS; a second queues behind it; then the leader changes and
    // the held write fails without applying.
    let reject!: () => void;
    const held = new Promise<void>((_resolve, rejectHeld) => {
      reject = () => rejectHeld(new Error('set down'));
    });
    s.evalFn.mockImplementationOnce(async () => {
      await held;
      throw new Error('set down');
    });
    const first = s.rebalancer.dismissRecommendation(idA, 'service');
    await new Promise((resolve) => setImmediate(resolve));
    const second = s.rebalancer.dismissRecommendation(idB, 'service'); // queued behind the held write
    s.rebalancer.resetForLeadershipChange(); // new epoch, while the queue still holds the stale copy
    reject();
    await first; // the failed write reinstalls its draft locally, under the dead epoch
    await second; // must reload instead of publishing that draft

    const state = await s.rebalancer.readShared();
    expect(state.recommendations.find((r) => r.id === idA)?.status).toBe(S.PROPOSED); // never applied
    expect(state.recommendations.find((r) => r.id === idB)?.status).toBe(S.DISMISSED);
    for (const e of state.episodes) {
      expect(e.refusalNotified).toBeUndefined();
      expect(e.refusalBackoff).toBeUndefined();
    }
    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
  });

  it('a CAS reply that arrives after the leader changes is converted to NOT_LEADER', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // one standing PROPOSED record, shared
    const id = (await s.recs())[0]?.id ?? '';

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realEval = s.evalFn.getMockImplementation();
    if (!realEval) throw new Error('the fake Redis eval has no implementation');
    s.evalFn.mockImplementationOnce(
      async (_s: string, _n: number, k: string, expected: string, value: string) => {
        await held;
        return realEval(_s, _n, k, expected, value);
      },
    );
    const dismissal = s.rebalancer.dismissRecommendation(id, 'service');
    await new Promise((resolve) => setImmediate(resolve));
    s.rebalancer.resetForLeadershipChange();
    release();
    // The write may have landed, but this instance stops acting on the dead epoch.
    await expect(dismissal).rejects.toMatchObject({ code: 'NOT_LEADER' });
    expect(s.ledger.isLoaded).toBe(false);

    const state = await s.rebalancer.readShared();
    expect(state.recommendations.find((r) => r.id === id)?.status).toBe(S.DISMISSED);
    const readsBefore = s.get.mock.calls.length;
    await s.rebalancer.evaluate(automatic); // the next mutation re-reads the shared value
    expect(s.get.mock.calls.length).toBe(readsBefore + 1);
    expect(s.ledger.isLoaded).toBe(true);
  });
});

describe('acceptance round 14 (#429)', () => {
  it('a notice staged by a superseded epoch is never adopted, even when the failed write returns normally', async () => {
    const s = setup();
    s.truth.push(ep('w1', 0));
    s.decisions.set('w1:0', move('a', 'w1', 0));
    await s.rebalancer.evaluate(advisory); // the episode and its PROPOSED record are shared

    // The refusal's write hangs; the leader changes; only then does the write fail. The mutation
    // returns normally (dirty reinstall), but the epoch that staged its notice is gone.
    let failEval!: () => void;
    const held = new Promise<void>((_resolve, rejectHeld) => {
      failEval = () => rejectHeld(new Error('set down'));
    });
    s.start.mockRejectedValueOnce(EXISTING_REFUSAL);
    s.evalFn.mockImplementationOnce(async () => {
      await held;
      throw new Error('set down');
    });
    const refusedTick = s.rebalancer.evaluate(automatic);
    await new Promise((resolve) => setImmediate(resolve));
    s.rebalancer.resetForLeadershipChange(); // clears the still-unadopted stash and bumps the epoch
    failEval();
    await refusedTick;

    const stash = (s.rebalancer as unknown as { pendingRefusalNotices: Map<string, unknown> })
      .pendingRefusalNotices;
    expect(stash.size).toBe(0); // nothing of the dead epoch was adopted

    // Another leader announces the identical backoff (same attempts, same instant). A later persisted
    // mutation here must stay silent: this instance's epoch has no notice of its own to deliver.
    const retryAfter = new Date(clock.getTime() + 30_000).toISOString();
    const doc = JSON.parse(s.store.get(KEY) as string) as {
      episodes: Array<Record<string, unknown>>;
      recommendations: unknown[];
    };
    doc.episodes = doc.episodes.map((e) => ({
      ...e,
      refusalNotified: true,
      refusalBackoff: { attempts: 1, retryAfter },
    }));
    s.store.set(KEY, JSON.stringify(doc));
    await s.rebalancer.evaluate(automatic);

    expect(s.titles().filter((t) => t === 'Automatic move refused')).toHaveLength(0);
    const state = await s.rebalancer.readShared();
    expect(state.episodes[0]?.refusalNotified).toBe(true);
    expect(state.episodes[0]?.refusalBackoff).toEqual({ attempts: 1, retryAfter });
  });
});
