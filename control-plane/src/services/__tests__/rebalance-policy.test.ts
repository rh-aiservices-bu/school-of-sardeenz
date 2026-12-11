import { describe, it, expect, vi } from 'vitest';
import {
  DeviceType,
  ModelLifecycleState,
  ModelType,
  RebalanceSignal,
  RebalancingStatusPolicy,
  SleepLevel,
  WorkerStatus,
} from '@sardeenz/types';

import {
  PressureDetector,
  PressureReliefPolicy,
  deviceKey,
  isObservable,
  type PolicySnapshot,
  type PressureEpisode,
  type RebalancePolicyConfig,
} from '../rebalance-policy.js';
import type { DeviceBudget, InstanceMeasurement, WorkerBudget } from '../memory-budget.js';
import type { InstanceState } from '../model-lifecycle.js';
import type { ModelRecord } from '../model-repository.js';
import type { WorkerRecord } from '../worker-pool.js';

const GiB = 2 ** 30;
const NOW = new Date('2026-12-11T12:00:00Z');
const AGE_OK = new Date(NOW.getTime() - 3600 * 1000).toISOString();

const config: RebalancePolicyConfig = {
  rebalanceMemoryThresholdPercent: 80,
  rebalanceMemoryReleaseTargetPercent: 70,
  rebalancePoolThresholdPercent: 80,
  rebalancePoolReleaseTargetPercent: 70,
  rebalanceDebounceTicks: 3,
  rebalanceMinActiveSecs: 300,
  rebalanceAllowSimulatedTelemetry: false,
};

// ---------------------------------------------------------------- builders

interface DevSpec {
  used: number;
  total: number;
  kv?: { total: number; used: number };
  index?: number;
}
function budget(
  workerId: string,
  devs: DevSpec[],
  opts: {
    source?: 'nvml' | 'simulated' | undefined;
    stale?: boolean;
    measurements?: InstanceMeasurement[];
  } = {},
): WorkerBudget {
  const hasSource = 'source' in opts;
  return {
    workerId,
    devices: devs.map((d, i): DeviceBudget => ({
      deviceIndex: d.index ?? i,
      deviceType: DeviceType.CUDA,
      totalBytes: d.total,
      usedBytes: d.used,
      availableBytes: Math.max(0, d.total - d.used),
      ...(d.kv
        ? {
            kvCache: {
              totalBytes: d.kv.total,
              usedBytes: d.kv.used,
              preallocBytes: d.kv.total,
              freeBytes: d.kv.total - d.kv.used,
            },
          }
        : {}),
    })),
    lastReportAt: NOW.toISOString(),
    stale: opts.stale ?? false,
    ...(opts.measurements ? { instanceMeasurements: opts.measurements } : {}),
    ...(hasSource
      ? opts.source
        ? { measurementSource: opts.source }
        : {}
      : { measurementSource: 'nvml' as const }),
  };
}

function worker(
  workerId: string,
  runners: { runnerType: string; elastic?: boolean; maxTp?: number }[] = [
    { runnerType: 'vllm', elastic: true, maxTp: 2 },
  ],
  deviceCount = 1,
): WorkerRecord {
  return {
    workerId,
    status: WorkerStatus.ONLINE,
    capabilities: runners.map((r) => ({
      runnerType: r.runnerType,
      engineName: r.runnerType,
      supportedModelTypes: [ModelType.LLM],
      supportedDeviceTypes: [DeviceType.CUDA],
      supportedSleepLevels: [SleepLevel.L1_HOST_RAM],
      maxTensorParallelism: r.maxTp ?? 1,
      kvCacheElasticSharing: r.elastic ?? false,
    })),
    devices: Array.from({ length: deviceCount }, (_, i) => ({
      deviceIndex: i,
      deviceType: DeviceType.CUDA,
      memoryTotalBytes: 100 * GiB,
    })),
    lastHeartbeatAt: NOW.toISOString(),
    joinedAt: NOW.toISOString(),
    managementUrl: `http://${workerId}:9100`,
  };
}

function inst(id: string, modelName: string, opts: Partial<InstanceState> = {}): InstanceState {
  return {
    instanceId: id,
    modelName,
    state: ModelLifecycleState.ACTIVE,
    workerId: 'w1',
    runnerHost: null,
    runnerPort: null,
    runnerId: null,
    deviceIndices: [0],
    lastInferenceAt: null,
    stateChangedAt: AGE_OK,
    errorMessage: null,
    ...opts,
  };
}

function model(name: string, o: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: `id-${name}`,
    name,
    runnerType: 'vllm',
    modelPath: '/m',
    requiredMemory: 1 * GiB,
    deviceType: null,
    tensorParallel: 1,
    engineConfig: null,
    engineArgs: null,
    runtimeModule: null,
    servedModelName: null,
    displayName: null,
    pinned: false,
    allowCoLocation: false,
    allowUnsafeWeights: false,
    allowAutoMove: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...o,
  };
}

const rowOf = (
  instanceId: string,
  modelName: string,
  deviceIndex: number,
  gib: number,
  attribution: 'runner' | 'device' | undefined,
): InstanceMeasurement => ({
  instanceId,
  modelName,
  deviceIndex,
  measuredUsedBytes: gib * GiB,
  ...(attribution ? { attribution } : {}),
});

const noHolds = new Map<string, ReadonlySet<string>>();

function ep(o: Partial<PressureEpisode> = {}): PressureEpisode {
  return {
    workerId: 'w1',
    deviceIndex: 0,
    signal: RebalanceSignal.device_memory,
    usedBytes: 90 * GiB,
    totalBytes: 100 * GiB,
    since: '2026-12-11T11:00:00.000Z',
    ...o,
  };
}

// ---------------------------------------------------------------- detector

describe('PressureDetector', () => {
  const two = [inst('i1', 'm1'), inst('i2', 'm2')];
  const run = (
    d: PressureDetector,
    budgets: WorkerBudget[],
    o: {
      instances?: InstanceState[];
      open?: PressureEpisode[];
      holds?: Map<string, ReadonlySet<string>>;
    } = {},
  ) =>
    d.evaluate({
      budgets,
      instances: o.instances ?? two,
      holdsByDevice: o.holds ?? noHolds,
      openEpisodes: o.open ?? [],
      now: NOW,
    });
  const b = (
    used: number,
    total = 100,
    extra: Parameters<typeof budget>[2] = {},
    kv?: DevSpec['kv'],
  ) => budget('w1', [{ used, total, kv }], extra);
  const config1 = { ...config, rebalanceDebounceTicks: 1 };

  it('threshold edge: exactly 80% triggers', () => {
    const r = run(new PressureDetector(config1), [b(80)]);
    expect(r.opened).toHaveLength(1);
    expect(r.opened[0]).toMatchObject({
      signal: RebalanceSignal.device_memory,
      usedBytes: 80,
      totalBytes: 100,
      since: NOW.toISOString(),
    });
  });

  it('threshold edge: 79.99% does not trigger', () => {
    expect(run(new PressureDetector(config1), [b(7999, 10000)]).opened).toHaveLength(0);
  });

  it('debounce: opens on the Nth consecutive tick, not before', () => {
    const d = new PressureDetector(config);
    expect(run(d, [b(85)]).opened).toHaveLength(0);
    expect(run(d, [b(85)]).opened).toHaveLength(0);
    expect(run(d, [b(85)]).opened).toHaveLength(1);
  });

  it('debounce reset: a non-triggering tick resets the counter', () => {
    const d = new PressureDetector(config);
    for (const used of [85, 85, 50, 85, 85]) expect(run(d, [b(used)]).opened).toHaveLength(0);
    expect(run(d, [b(85)]).opened).toHaveLength(1);
  });

  it('hysteresis band: an open episode at 75% stays open with refreshed figures and the same since', () => {
    const open = ep({ usedBytes: 90, totalBytes: 100 });
    const r = run(new PressureDetector(config), [b(75)], { open: [open] });
    expect(r.closed).toHaveLength(0);
    expect(r.open).toEqual([{ ...open, usedBytes: 75, totalBytes: 100 }]);
  });

  it('closes released at exactly the release target (70%)', () => {
    const r = run(new PressureDetector(config), [b(70)], { open: [ep()] });
    expect(r.closed).toHaveLength(1);
    expect(r.closed[0].reason).toBe('released');
    expect(r.closed[0].episode.usedBytes).toBe(70);
    expect(r.open).toHaveLength(0);
  });

  it('stale budget: never opens, resets its counter', () => {
    const d = new PressureDetector(config);
    run(d, [b(85)]);
    run(d, [b(85)]);
    expect(run(d, [b(85, 100, { stale: true })]).opened).toHaveLength(0);
    run(d, [b(85)]);
    expect(run(d, [b(85)]).opened).toHaveLength(0);
    expect(run(d, [b(85)]).opened).toHaveLength(1);
  });

  it('simulated source: unobservable without the dev flag', () => {
    expect(
      run(new PressureDetector(config1), [b(90, 100, { source: 'simulated' })]).opened,
    ).toHaveLength(0);
  });

  it('simulated source: observable with rebalanceAllowSimulatedTelemetry', () => {
    const d = new PressureDetector({ ...config1, rebalanceAllowSimulatedTelemetry: true });
    expect(run(d, [b(90, 100, { source: 'simulated' })]).opened).toHaveLength(1);
  });

  it('absent source: unobservable without the flag', () => {
    expect(
      run(new PressureDetector(config1), [b(90, 100, { source: undefined })]).opened,
    ).toHaveLength(0);
  });

  it('solo-tenant device never opens', () => {
    expect(
      run(new PressureDetector(config1), [b(90)], { instances: [inst('i1', 'm1')] }).opened,
    ).toHaveLength(0);
  });

  it('sleeping member counts toward the group', () => {
    const instances = [inst('i1', 'm1'), inst('i2', 'm2', { state: ModelLifecycleState.SLEEPING })];
    expect(run(new PressureDetector(config1), [b(90)], { instances }).opened).toHaveLength(1);
  });

  it('ERROR member with a hold counts; without a hold it does not', () => {
    const instances = [inst('i1', 'm1'), inst('i2', 'm2', { state: ModelLifecycleState.ERROR })];
    expect(run(new PressureDetector(config1), [b(90)], { instances }).opened).toHaveLength(0);
    const holds = new Map([[deviceKey('w1', 0), new Set(['i2'])]]);
    expect(run(new PressureDetector(config1), [b(90)], { instances, holds }).opened).toHaveLength(
      1,
    );
  });

  it('pool-only trigger opens a kv-pool episode', () => {
    const r = run(new PressureDetector(config1), [b(50, 100, {}, { total: 100, used: 85 })]);
    expect(r.opened[0]).toMatchObject({
      signal: RebalanceSignal.kv_pool,
      usedBytes: 85,
      totalBytes: 100,
    });
  });

  it('kvCache absent never triggers the pool signal', () => {
    expect(run(new PressureDetector(config1), [b(50)]).opened).toHaveLength(0);
  });

  it('kvCache.totalBytes 0 is absent', () => {
    expect(
      run(new PressureDetector(config1), [b(50, 100, {}, { total: 0, used: 0 })]).opened,
    ).toHaveLength(0);
  });

  it('both signals: device-memory wins', () => {
    const r = run(new PressureDetector(config1), [b(90, 100, {}, { total: 100, used: 95 })]);
    expect(r.opened[0].signal).toBe(RebalanceSignal.device_memory);
    expect(r.opened[0].usedBytes).toBe(90);
  });

  it('device disappearing prunes its counter', () => {
    const d = new PressureDetector(config);
    run(d, [b(85)]);
    run(d, [b(85)]);
    run(d, []);
    expect(run(d, [b(85)]).opened).toHaveLength(0);
    expect(run(d, [b(85)]).opened).toHaveLength(0);
    expect(run(d, [b(85)]).opened).toHaveLength(1);
  });

  it.each([
    ['stale', (): WorkerBudget[] => [b(90, 100, { stale: true })]],
    ['simulated', (): WorkerBudget[] => [b(90, 100, { source: 'simulated' })]],
    ['worker gone', (): WorkerBudget[] => []],
    ['device gone', (): WorkerBudget[] => [budget('w1', [{ used: 90, total: 100, index: 5 }])]],
  ])('telemetry lost on an open episode closes it (%s)', (_name, mk) => {
    const open = ep();
    const r = run(new PressureDetector(config), mk(), { open: [open] });
    expect(r.closed).toEqual([{ episode: open, reason: 'telemetry-lost' }]);
    expect(r.open).toHaveLength(0);
  });

  it('kv-pool episode whose pool block disappears closes telemetry-lost', () => {
    const open = ep({ signal: RebalanceSignal.kv_pool });
    const r = run(new PressureDetector(config), [b(90)], { open: [open] });
    expect(r.closed).toEqual([{ episode: open, reason: 'telemetry-lost' }]);
  });

  it('open episode on a device that drops to one tenant closes ineligible', () => {
    const open = ep();
    const r = run(new PressureDetector(config), [b(90)], {
      open: [open],
      instances: [inst('i1', 'm1')],
    });
    expect(r.closed).toEqual([{ episode: open, reason: 'ineligible' }]);
  });

  it('seeding (decision 6): supplied open episodes keep their since; other devices re-earn debounce', () => {
    const d = new PressureDetector(config);
    const budgets = [
      budget('w1', [{ used: 90, total: 100 }]),
      budget('w2', [{ used: 90, total: 100 }]),
    ];
    const instances = [
      inst('i1', 'm1'),
      inst('i2', 'm2'),
      inst('i3', 'm3', { workerId: 'w2' }),
      inst('i4', 'm4', { workerId: 'w2' }),
    ];
    const seed = ep({ since: '2026-12-10T00:00:00.000Z', usedBytes: 90, totalBytes: 100 });
    const r1 = run(d, budgets, { instances, open: [seed] });
    expect(r1.open).toEqual([seed]);
    expect(r1.opened).toHaveLength(0);
    run(d, budgets, { instances, open: [seed] });
    const r3 = run(d, budgets, { instances, open: [seed] });
    expect(r3.opened).toHaveLength(1);
    expect(r3.opened[0].workerId).toBe('w2');
    expect(r3.open[0].since).toBe('2026-12-10T00:00:00.000Z');
  });

  describe('signal escalation (decision 12)', () => {
    const pool = { total: 100, used: 85 };
    const kvEp = (o: Partial<PressureEpisode> = {}) =>
      ep({ signal: RebalanceSignal.kv_pool, usedBytes: 85, totalBytes: 100, ...o });

    it('an open kv-pool episode escalates to device-memory at the threshold, keeping since', () => {
      const open = kvEp({ since: '2026-12-11T10:00:00.000Z' });
      const r = run(new PressureDetector(config), [b(80, 100, {}, pool)], { open: [open] });
      const expected = {
        ...open,
        signal: RebalanceSignal.device_memory,
        usedBytes: 80,
        totalBytes: 100,
      };
      expect(r.escalated).toEqual([expected]);
      expect(r.open).toEqual([expected]);
      expect(r.closed).toHaveLength(0);
      expect(r.opened).toHaveLength(0);
    });

    it('below the device-memory threshold the episode stays kv-pool (figures refreshed)', () => {
      const open = kvEp();
      const r = run(new PressureDetector(config), [b(79, 100, {}, { total: 100, used: 90 })], {
        open: [open],
      });
      expect(r.escalated).toEqual([]);
      expect(r.open).toEqual([{ ...open, usedBytes: 90, totalBytes: 100 }]);
    });

    it('escalation is checked before release: pool at 65% (below release) but device at 92% escalates', () => {
      const open = kvEp({ since: '2026-12-11T10:00:00.000Z' });
      const r = run(new PressureDetector(config), [b(92, 100, {}, { total: 100, used: 65 })], {
        open: [open],
      });
      const expected = {
        ...open,
        signal: RebalanceSignal.device_memory,
        usedBytes: 92,
        totalBytes: 100,
      };
      expect(r.closed).toEqual([]);
      expect(r.escalated).toEqual([expected]);
      expect(r.open).toEqual([expected]);
      expect(r.open[0].since).toBe(open.since);
    });

    it('a device-memory episode never downgrades to kv-pool and is not listed as escalated', () => {
      const open = ep({ signal: RebalanceSignal.device_memory, usedBytes: 85, totalBytes: 100 });
      const r = run(new PressureDetector(config), [b(75, 100, {}, { total: 100, used: 95 })], {
        open: [open],
      });
      expect(r.escalated).toEqual([]);
      expect(r.open).toEqual([{ ...open, usedBytes: 75, totalBytes: 100 }]);
    });
  });

  it('a duplicate open episode for one device goes to `duplicates`, never `closed`', () => {
    const first = ep();
    const dup = ep({ since: '2026-12-11T11:30:00.000Z' });
    const r = run(new PressureDetector(config), [b(90)], { open: [first, dup] });
    expect(r.duplicates).toEqual([dup]);
    expect(r.closed).toEqual([]);
    expect(r.open).toHaveLength(1);
    expect(r.open[0].since).toBe(first.since);
    expect(r.open[0]).toMatchObject({ workerId: first.workerId, deviceIndex: first.deviceIndex });
  });

  it('a device with an open episode never accumulates ticks; after close it re-earns debounce', () => {
    const d = new PressureDetector(config);
    run(d, [b(85)], { open: [ep()] });
    run(d, [b(85)], { open: [ep()] });
    run(d, [b(85)], { open: [ep()] });
    // Closed externally (ledger dismissed it): the device starts from zero.
    expect(run(d, [b(85)]).opened).toHaveLength(0);
    expect(run(d, [b(85)]).opened).toHaveLength(0);
    expect(run(d, [b(85)]).opened).toHaveLength(1);
  });

  it('reset() clears counters', () => {
    const d = new PressureDetector(config);
    run(d, [b(85)]);
    run(d, [b(85)]);
    d.reset();
    expect(run(d, [b(85)]).opened).toHaveLength(0);
  });

  it('isObservable requires a budget, freshness and NVML (or the flag)', () => {
    expect(isObservable(undefined, true)).toBe(false);
    expect(isObservable(b(1), false)).toBe(true);
    expect(isObservable(b(1, 100, { stale: true }), true)).toBe(false);
    expect(isObservable(b(1, 100, { source: 'simulated' }), true)).toBe(true);
  });
});

// ---------------------------------------------------------------- policy

describe('PressureReliefPolicy', () => {
  interface Cand {
    id: string;
    gib: number;
    lastInferenceAt?: string | null;
    model?: Partial<ModelRecord>;
    inst?: Partial<InstanceState>;
    attribution?: 'runner' | 'device' | undefined;
  }
  interface World {
    cands: Cand[];
    srcUsed?: number;
    srcKv?: DevSpec['kv'];
    workers?: WorkerRecord[];
    targets?: Record<string, { used: number; kv?: DevSpec['kv'] }[]>;
    targetOpts?: Record<string, { stale?: boolean; source?: 'nvml' | 'simulated' }>;
    extraRows?: InstanceMeasurement[];
    snap?: Partial<PolicySnapshot>;
    srcDevices?: DevSpec[];
  }
  function build(w: World): { snapshot: PolicySnapshot } {
    const rows: InstanceMeasurement[] = [...(w.extraRows ?? [])];
    for (const c of w.cands) {
      rows.push(
        rowOf(`i-${c.id}`, `m-${c.id}`, 0, c.gib, 'attribution' in c ? c.attribution : 'runner'),
      );
    }
    const srcDevs = w.srcDevices ?? [
      { used: (w.srcUsed ?? 90) * GiB, total: 100 * GiB, kv: w.srcKv },
    ];
    const budgets = new Map<string, WorkerBudget>([
      ['w1', budget('w1', srcDevs, { measurements: rows })],
    ]);
    const targets = w.targets ?? { w2: [{ used: 10 }], w3: [{ used: 10 }] };
    const workers = w.workers ?? [
      worker('w1', undefined, srcDevs.length),
      ...Object.keys(targets).map((id) => worker(id, undefined, targets[id].length)),
    ];
    for (const [id, devs] of Object.entries(targets)) {
      budgets.set(
        id,
        budget(
          id,
          devs.map((d) => ({ used: d.used * GiB, total: 100 * GiB, kv: d.kv })),
          w.targetOpts?.[id] ?? {},
        ),
      );
    }
    const instances = w.cands.map((c) =>
      inst(`i-${c.id}`, `m-${c.id}`, { lastInferenceAt: c.lastInferenceAt ?? null, ...c.inst }),
    );
    const models = new Map(w.cands.map((c) => [`m-${c.id}`, model(`m-${c.id}`, c.model)]));
    return {
      snapshot: {
        workers,
        budgets,
        instances,
        holdsByDevice: noHolds,
        models,
        openEpisodes: [],
        excludedModels: new Set(),
        excludedTargets: new Map(),
        isBusy: () => false,
        now: NOW,
        ...w.snap,
      },
    };
  }
  const policy = () => new PressureReliefPolicy(config);
  const decide = (w: World, e: PressureEpisode = ep()) => policy().decide(e, build(w).snapshot);
  const cands = (...gibs: number[]): Cand[] => gibs.map((g) => ({ id: String(g), gib: g }));

  it('name is pressure-relief', () => {
    expect(policy().name).toBe(RebalancingStatusPolicy.pressure_relief);
  });

  it('smallest sufficient: picks 25 over 40 and 60 when excess is 20', () => {
    const r = decide({ cands: cands(60, 25, 40) });
    expect(r).toMatchObject({
      kind: 'move',
      modelName: 'm-25',
      sourceInstanceId: 'i-25',
      footprintBytes: 25 * GiB,
      sufficient: true,
    });
  });

  it('10% tie broken by LRU, a never-used model first', () => {
    const r = decide({
      cands: [
        { id: '25', gib: 25, lastInferenceAt: '2026-12-11T10:00:00Z' },
        { id: '26', gib: 26, lastInferenceAt: null },
      ],
    });
    expect(r).toMatchObject({ kind: 'move', modelName: 'm-26' });
  });

  it('the 10% tie band is inclusive: 27.5 GiB vs 25 GiB is a tie, LRU wins', () => {
    const r = decide({
      cands: [
        { id: '25', gib: 25, lastInferenceAt: '2026-12-11T10:00:00Z' },
        { id: '27.5', gib: 27.5, lastInferenceAt: null },
      ],
    });
    expect(r).toMatchObject({ kind: 'move', modelName: 'm-27.5' });
    const over = decide({
      cands: [
        { id: '25', gib: 25, lastInferenceAt: '2026-12-11T10:00:00Z' },
        { id: '27.6', gib: 27.6, lastInferenceAt: null },
      ],
    });
    expect(over).toMatchObject({ kind: 'move', modelName: 'm-25' });
  });

  it('beyond the 10% band the smaller footprint wins despite recency', () => {
    const r = decide({
      cands: [
        { id: '25', gib: 25, lastInferenceAt: '2026-12-11T10:00:00Z' },
        { id: '28', gib: 28, lastInferenceAt: null },
      ],
    });
    expect(r).toMatchObject({ kind: 'move', modelName: 'm-25' });
  });

  it('no sufficient candidate -> largest placeable', () => {
    const r = decide({ cands: cands(10, 15) });
    expect(r).toMatchObject({ kind: 'move', modelName: 'm-15', sufficient: false });
  });

  it('allowAutoMove false is skipped; pinned is included', () => {
    expect(
      decide({ cands: [{ id: '25', gib: 25, model: { allowAutoMove: false } }] }),
    ).toMatchObject({ kind: 'no-target', reason: 'no-candidate' });
    expect(decide({ cands: [{ id: '25', gib: 25, model: { pinned: true } }] })).toMatchObject({
      kind: 'move',
      modelName: 'm-25',
    });
  });

  it.each([
    ['device-scope', 'device' as const],
    ['unknown-scope', undefined],
  ])('%s measurement skipped (not a footprint)', (_n, attribution) => {
    expect(decide({ cands: [{ id: '25', gib: 25, attribution }] })).toMatchObject({
      kind: 'no-target',
      reason: 'no-candidate',
      candidateCount: 0,
    });
  });

  it('sole-resident device-scope promotion is NOT used as a footprint', () => {
    // 'a' is the sole >0-byte row on device 0 and device-scope: sumInstanceMeasurementsByInstance would promote it.
    expect(
      decide({
        cands: [
          { id: 'a', gib: 50, attribution: 'device' },
          { id: 'b', gib: 0 },
        ],
      }),
    ).toMatchObject({ kind: 'no-target', reason: 'no-candidate' });
  });

  it.each<[string, (w: World) => void]>([
    [
      'excludedModels',
      (w) => {
        w.snap = { excludedModels: new Set(['m-25']) };
      },
    ],
    [
      'isBusy',
      (w) => {
        w.snap = { isBusy: () => true };
      },
    ],
    [
      'below min-active age',
      (w) => {
        w.cands[0].inst = { stateChangedAt: new Date(NOW.getTime() - 299_000).toISOString() };
      },
    ],
    [
      'unparseable stateChangedAt',
      (w) => {
        w.cands[0].inst = { stateChangedAt: 'garbage' };
      },
    ],
    [
      'SLEEPING',
      (w) => {
        w.cands[0].inst = { state: ModelLifecycleState.SLEEPING };
      },
    ],
    [
      'null requiredMemory',
      (w) => {
        w.cands[0].model = { requiredMemory: null };
      },
    ],
  ])('%s -> skipped', (_n, mutate) => {
    const w: World = { cands: [{ id: '25', gib: 25 }] };
    mutate(w);
    expect(decide(w)).toMatchObject({ kind: 'no-target', reason: 'no-candidate' });
  });

  it('exactly min-active age qualifies', () => {
    const r = decide({
      cands: [
        {
          id: '25',
          gib: 25,
          inst: { stateChangedAt: new Date(NOW.getTime() - 300_000).toISOString() },
        },
      ],
    });
    expect(r.kind).toBe('move');
  });

  it('isBusy is not called for an already excluded model', () => {
    const isBusy = vi.fn().mockReturnValue(false);
    decide({ cands: [{ id: '25', gib: 25 }], snap: { excludedModels: new Set(['m-25']), isBusy } });
    expect(isBusy).not.toHaveBeenCalled();
  });

  it('excludedTargets: the failed (model,target) device is avoided; other models may still use it', () => {
    const w: World = { cands: cands(25, 40), targets: { w2: [{ used: 5 }], w3: [{ used: 10 }] } };
    // w2 has the most free memory: unconstrained, m-25 goes there.
    expect(decide(w)).toMatchObject({ modelName: 'm-25', target: { workerId: 'w2' } });
    const excluded = new Map([['m-25', new Set([deviceKey('w2', 0)])]]);
    expect(decide({ ...w, snap: { excludedTargets: excluded } })).toMatchObject({
      modelName: 'm-25',
      target: { workerId: 'w3' },
    });
    // m-40 is not covered by m-25's exclusion.
    const ex40 = new Map([['m-25', new Set([deviceKey('w2', 0), deviceKey('w3', 0)])]]);
    expect(decide({ ...w, snap: { excludedTargets: ex40 } })).toMatchObject({
      modelName: 'm-40',
      target: { workerId: 'w2' },
    });
  });

  it('first candidate without target falls through to the second', () => {
    // m-25 is an mlserver model no worker supports; m-40 is placeable.
    const r = decide({
      cands: [
        { id: '25', gib: 25, model: { runnerType: 'mlserver' } },
        { id: '40', gib: 40 },
      ],
    });
    expect(r).toMatchObject({ kind: 'move', modelName: 'm-40' });
  });

  it('nobody placeable -> NoTarget no-placeable-candidate with candidateCount', () => {
    const r = decide({ cands: cands(25, 40), targets: { w2: [{ used: 60 }] } });
    expect(r).toMatchObject({
      kind: 'no-target',
      reason: 'no-placeable-candidate',
      candidateCount: 2,
    });
  });

  it('no candidate -> NoTarget no-candidate', () => {
    expect(decide({ cands: [] })).toMatchObject({
      kind: 'no-target',
      reason: 'no-candidate',
      candidateCount: 0,
    });
  });

  it('target excludes source devices', () => {
    // Only free device is the episode's own; the other device on w1 is the chosen target.
    const w: World = {
      cands: cands(25),
      srcDevices: [
        { used: 90 * GiB, total: 100 * GiB },
        { used: 10 * GiB, total: 100 * GiB },
      ],
      targets: {},
    };
    expect(decide(w)).toMatchObject({
      kind: 'move',
      target: { workerId: 'w1', deviceIndices: [1] },
    });
    const w2: World = { cands: cands(25), targets: {} };
    expect(decide(w2)).toMatchObject({ kind: 'no-target', reason: 'no-placeable-candidate' });
  });

  it('tensor-parallel source: its other device on the same worker is never a target', () => {
    // TP2 source on w1:[0,1], episode on device 0. Device 1 (30%) would be the best w1 target and
    // w1:[2] (10%) is free, but device 1 is still occupied by the source: only one eligible device
    // remains, so there is no TP2 target. Without the source-device exclusion w1:[2,1] would be chosen.
    const w: World = {
      cands: [{ id: '25', gib: 25, model: { tensorParallel: 2 }, inst: { deviceIndices: [0, 1] } }],
      srcDevices: [
        { used: 90 * GiB, total: 100 * GiB },
        { used: 30 * GiB, total: 100 * GiB },
        { used: 10 * GiB, total: 100 * GiB },
      ],
      targets: {},
    };
    expect(decide(w)).toMatchObject({ kind: 'no-target', reason: 'no-placeable-candidate' });
    // With a second worker available the move lands there, never on w1.
    expect(
      decide({
        ...w,
        targets: { w2: [{ used: 10 }, { used: 20 }] },
        workers: [worker('w1', undefined, 3), worker('w2', undefined, 2)],
      }),
    ).toMatchObject({ kind: 'move', target: { workerId: 'w2', deviceIndices: [0, 1] } });
  });

  it('target excludes pressured devices (open episodes)', () => {
    const w: World = {
      cands: cands(25),
      targets: { w2: [{ used: 5 }], w3: [{ used: 10 }] },
      snap: { openEpisodes: [ep({ workerId: 'w2', deviceIndex: 0 })] },
    };
    expect(decide(w)).toMatchObject({ target: { workerId: 'w3' } });
  });

  it('target excludes stale and simulated workers (simulated allowed with the dev flag)', () => {
    const base = { cands: cands(25), targets: { w2: [{ used: 5 }], w3: [{ used: 10 }] } };
    expect(decide({ ...base, targetOpts: { w2: { stale: true } } })).toMatchObject({
      target: { workerId: 'w3' },
    });
    expect(decide({ ...base, targetOpts: { w2: { source: 'simulated' } } })).toMatchObject({
      target: { workerId: 'w3' },
    });
    const { snapshot } = build({ ...base, targetOpts: { w2: { source: 'simulated' } } });
    const allowed = new PressureReliefPolicy({
      ...config,
      rebalanceAllowSimulatedTelemetry: true,
    }).decide(ep(), snapshot);
    expect(allowed).toMatchObject({ target: { workerId: 'w2' } });
  });

  it('target excludes a device that would exceed the release target', () => {
    // 60 + 15 = 75 > 70 on w2; 50 + 15 = 65 on w3.
    const r = decide({
      cands: cands(15),
      srcUsed: 85,
      targets: { w2: [{ used: 60 }], w3: [{ used: 50 }] },
    });
    expect(r).toMatchObject({ target: { workerId: 'w3' } });
    expect(
      decide({ cands: cands(15), srcUsed: 85, targets: { w2: [{ used: 55 }] } }),
    ).toMatchObject({ kind: 'move' });
    expect(
      decide({ cands: cands(15), srcUsed: 85, targets: { w2: [{ used: 56 }] } }),
    ).toMatchObject({ kind: 'no-target' });
  });

  it('most free memory wins', () => {
    expect(
      decide({ cands: cands(25), targets: { w2: [{ used: 30 }], w3: [{ used: 10 }] } }),
    ).toMatchObject({ target: { workerId: 'w3' } });
  });

  it('projection counts in-flight holds (decision 13): held committed bytes can fail a device that measured usage passes', () => {
    const w: World = { cands: cands(25), targets: { w2: [{ used: 10 }] } };
    // No hold: 10 + 25 = 35% <= 70%.
    expect(decide(w)).toMatchObject({ kind: 'move', target: { workerId: 'w2' } });
    // 50 GiB of reservation holds: measured used is still 10, available 40 GiB >= the 1 GiB
    // required (byte-fit passes, old formula 35% passes), committed 60 + 25 = 85% > 70%.
    const held = build(w).snapshot;
    held.budgets.get('w2')!.devices[0].availableBytes = 40 * GiB;
    expect(policy().decide(ep(), held)).toMatchObject({
      kind: 'no-target',
      reason: 'no-placeable-candidate',
    });
    // 20 GiB of holds: committed 30 + 25 = 55% <= 70%.
    const light = build(w).snapshot;
    light.budgets.get('w2')!.devices[0].availableBytes = 70 * GiB;
    expect(policy().decide(ep(), light)).toMatchObject({ kind: 'move' });
  });

  it('device order (decision 14): across workers the emptiest device wins, not the emptiest worker sum', () => {
    // w2 has two GPUs at 40% (120 GiB free in total); w3 has one GPU at 5% (95 GiB free).
    const r = decide({
      cands: cands(25),
      targets: { w2: [{ used: 40 }, { used: 40 }], w3: [{ used: 5 }] },
    });
    expect(r).toMatchObject({ kind: 'move', target: { workerId: 'w3', deviceIndices: [0] } });
  });

  it('device order (decision 14): within a worker GPU1 at 5% beats GPU0 at 40%', () => {
    const r = decide({ cands: cands(25), targets: { w2: [{ used: 40 }, { used: 5 }] } });
    expect(r).toMatchObject({ kind: 'move', target: { workerId: 'w2', deviceIndices: [1] } });
  });

  it('device order ties keep index order: equal availableBytes picks the lower device index', () => {
    const r = decide({ cands: cands(25), targets: { w2: [{ used: 20 }, { used: 20 }] } });
    expect(r).toMatchObject({ kind: 'move', target: { workerId: 'w2', deviceIndices: [0] } });
  });

  it('tensor-parallel + device order: workers rank by the sum of their 2 emptiest eligible devices', () => {
    const w: World = {
      cands: [{ id: '25', gib: 25, model: { tensorParallel: 2 }, inst: { deviceIndices: [0, 1] } }],
      srcDevices: [
        { used: 90 * GiB, total: 100 * GiB },
        { used: 40 * GiB, total: 100 * GiB },
      ],
      workers: [worker('w1', undefined, 2), worker('w2', undefined, 3), worker('w3', undefined, 2)],
      // w2: three devices at 40% (all-device sum 180, emptiest-2 sum 120); w3: 90 + 65 = 155.
      targets: { w2: [{ used: 40 }, { used: 40 }, { used: 40 }], w3: [{ used: 35 }, { used: 10 }] },
    };
    const r = decide(w);
    expect(r).toMatchObject({ kind: 'move', target: { workerId: 'w3' } });
    expect((r as { target: { deviceIndices: number[] } }).target.deviceIndices.sort()).toEqual([
      0, 1,
    ]);
  });

  it('tensor-parallel candidate: per-device share projected on each target device', () => {
    const w: World = {
      cands: [{ id: '25', gib: 25, model: { tensorParallel: 2 }, inst: { deviceIndices: [0, 1] } }],
      // Source: episode device 0 (90%) + device 1; both rows needed only for device 0.
      srcDevices: [
        { used: 90 * GiB, total: 100 * GiB },
        { used: 40 * GiB, total: 100 * GiB },
      ],
      workers: [worker('w1', undefined, 2), worker('w2', undefined, 2), worker('w3', undefined, 2)],
      targets: { w2: [{ used: 10 }, { used: 60 }], w3: [{ used: 10 }, { used: 20 }] },
    };
    const r = decide(w);
    expect(r).toMatchObject({ kind: 'move', target: { workerId: 'w3', deviceIndices: [0, 1] } });
  });

  it('mixed fleet: vLLM/kvcached and MLServer models on one device, device-memory episode considers both', () => {
    const workers = [
      worker('w1', [{ runnerType: 'vllm', elastic: true }, { runnerType: 'mlserver' }]),
      worker('w2', [{ runnerType: 'vllm', elastic: true }, { runnerType: 'mlserver' }]),
    ];
    const r = decide({
      cands: [
        { id: '25', gib: 25, model: { runnerType: 'vllm' } },
        { id: '22', gib: 22, model: { runnerType: 'mlserver' } },
      ],
      workers,
      targets: { w2: [{ used: 10 }] },
    });
    expect(r).toMatchObject({ kind: 'move', modelName: 'm-22' });
  });

  it('kv-pool episode restricted to elastic runners, LRU first then smallest, sufficient false', () => {
    const workers = [
      worker('w1', [{ runnerType: 'vllm', elastic: true }, { runnerType: 'mlserver' }]),
      worker('w2', [{ runnerType: 'vllm', elastic: true }, { runnerType: 'mlserver' }]),
    ];
    const poolEp = ep({ signal: RebalanceSignal.kv_pool, usedBytes: 85, totalBytes: 100 });
    const r = decide(
      {
        cands: [
          { id: 'ml', gib: 5, lastInferenceAt: null, model: { runnerType: 'mlserver' } },
          { id: 'recent', gib: 5, lastInferenceAt: '2026-12-11T11:59:00Z' },
          { id: 'old', gib: 30, lastInferenceAt: '2026-12-11T09:00:00Z' },
        ],
        workers,
        targets: { w2: [{ used: 10 }] },
      },
      poolEp,
    );
    expect(r).toMatchObject({ kind: 'move', modelName: 'm-old', sufficient: false });
  });

  it('kv-pool episode: footprint ties break smallest first after LRU', () => {
    const poolEp = ep({ signal: RebalanceSignal.kv_pool, usedBytes: 85, totalBytes: 100 });
    const r = decide(
      {
        cands: [
          { id: 'big', gib: 30 },
          { id: 'small', gib: 10 },
        ],
      },
      poolEp,
    );
    expect(r).toMatchObject({ modelName: 'm-small' });
  });

  it('never uses elastic headroom: a target that fits only with kvCache headroom is not chosen', () => {
    // The model requires 80 GiB; w2 has 70 GiB available (10 used + 20 GiB of holds) and a big free
    // pool. The projection passes (30 + 25 = 55% <= 70%), so only the byte-fit rejects it; elastic
    // headroom (50% of the 80 GiB pool) would admit it. Plain byte-fit must refuse.
    const w: World = {
      cands: [{ id: '25', gib: 25, model: { requiredMemory: 80 * GiB } }],
      targets: { w2: [{ used: 10, kv: { total: 80 * GiB, used: 0 } }] },
    };
    const { snapshot } = build(w);
    snapshot.budgets.get('w2')!.devices[0].availableBytes = 70 * GiB;
    expect(policy().decide(ep(), snapshot)).toMatchObject({
      kind: 'no-target',
      reason: 'no-placeable-candidate',
    });
  });

  it('trigger carries the episode signal figures and that signal thresholds', () => {
    const e = ep({ usedBytes: 90 * GiB, totalBytes: 100 * GiB });
    const r = decide({ cands: cands(25) }, e);
    expect(r.trigger).toEqual({
      signal: RebalanceSignal.device_memory,
      workerId: 'w1',
      deviceIndex: 0,
      usedBytes: 90 * GiB,
      totalBytes: 100 * GiB,
      thresholdPercent: 80,
      releaseTargetPercent: 70,
    });
    const custom = new PressureReliefPolicy({
      ...config,
      rebalancePoolThresholdPercent: 75,
      rebalancePoolReleaseTargetPercent: 60,
    });
    const { snapshot } = build({ cands: [] });
    const nt = custom.decide(ep({ signal: RebalanceSignal.kv_pool }), snapshot);
    expect(nt.trigger).toMatchObject({
      signal: RebalanceSignal.kv_pool,
      thresholdPercent: 75,
      releaseTargetPercent: 60,
    });
  });
});
