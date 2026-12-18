// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  RebalanceRecommendationMode,
  RebalanceRecommendationStatus as S,
  RebalanceSignal,
} from '@sardeenz/types';

import type { Redis } from '../../clients/redis.js';
import {
  applyRetention,
  currentRecordFor,
  deriveBreaker,
  deriveCooldowns,
  deriveDismissalMarkers,
  listView,
  parseLedger,
  RebalancingLedger,
  toPressuredDevice,
  type LedgerEpisode,
  type RebalanceRecommendation,
  type RebalancingLedgerConfig,
} from '../rebalancing-ledger.js';

const CONFIG: RebalancingLedgerConfig = {
  rebalanceModelCooldownSecs: 900,
  rebalanceFailureCooldownSecs: 1800,
  rebalanceBreakerThreshold: 3,
  rebalanceBreakerWindowSecs: 1800,
};
const KEY = 'p:rebalancing:state';
const NOW = new Date('2026-12-11T12:00:00.000Z');
const ago = (secs: number): string => new Date(NOW.getTime() - secs * 1000).toISOString();

let seq = 0;
function rec(over: Partial<RebalanceRecommendation> = {}): RebalanceRecommendation {
  seq += 1;
  const t = over.createdAt ?? ago(100 - seq);
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    status: S.PROPOSED,
    createdAt: t,
    updatedAt: t,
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
    modelName: 'm',
    sourceInstanceId: 'i1',
    footprintBytes: 1,
    sufficient: true,
    target: { workerId: 'w2', deviceIndices: [0] },
    ...over,
  };
}
const episode = (over: Partial<LedgerEpisode> = {}): LedgerEpisode => ({
  workerId: 'w1',
  deviceIndex: 0,
  signal: RebalanceSignal.device_memory,
  usedBytes: 9,
  totalBytes: 10,
  since: ago(500),
  remedy: 'pending',
  noTargetNotified: false,
  ...over,
});

/** Fake ioredis with the CAS semantics of LEDGER_CAS_SCRIPT. */
function fakeRedis() {
  const store = new Map<string, string>();
  const state = { failSet: false, failGet: false };
  const get = vi.fn((k: string) => {
    if (state.failGet) return Promise.reject(new Error('get down'));
    return Promise.resolve(store.get(k) ?? null);
  });
  const evalFn = vi.fn(
    (_script: string, _n: number, k: string, expected: string, value: string) => {
      if (state.failSet) return Promise.reject(new Error('set down'));
      const cur = store.get(k);
      if (cur !== undefined) {
        let rev = 0;
        try {
          const doc = JSON.parse(cur) as { rev?: unknown };
          if (typeof doc.rev === 'number') rev = doc.rev;
        } catch {
          rev = 0;
        }
        if (rev !== Number(expected)) return Promise.resolve(0);
      }
      store.set(k, value);
      return Promise.resolve(1);
    },
  );
  return { redis: { get, eval: evalFn } as unknown as Redis, store, state, get, evalFn };
}

function build(isLeader: () => boolean = () => true) {
  const f = fakeRedis();
  const logger = { warn: vi.fn(), error: vi.fn() };
  const ledger = new RebalancingLedger(f.redis, 'p', isLeader, CONFIG, logger);
  return { ...f, ledger, logger };
}

describe('readShared', () => {
  it('absent key reads empty; malformed JSON reads empty; invalid rows dropped, valid kept', async () => {
    const { ledger, store } = build();
    expect(await ledger.readShared()).toEqual({ episodes: [], recommendations: [] });
    store.set(KEY, '{not json');
    expect(await ledger.readShared()).toEqual({ episodes: [], recommendations: [] });
    const good = rec();
    store.set(
      KEY,
      JSON.stringify({
        v: 1,
        rev: 4,
        episodes: [episode(), { workerId: 'w', deviceIndex: -1 }, 'x'],
        recommendations: [
          good,
          { id: 'x' },
          { ...good, target: { workerId: 'w', deviceIndices: [] } },
        ],
      }),
    );
    const s = await ledger.readShared();
    expect(s.episodes).toHaveLength(1);
    expect(s.recommendations).toEqual([good]);
  });

  it('a Redis error propagates', async () => {
    const { ledger, state } = build();
    state.failGet = true;
    await expect(ledger.readShared()).rejects.toThrow('get down');
  });
});

describe('mutate', () => {
  it('a follower throws NOT_LEADER and never touches Redis writes', async () => {
    const { ledger, evalFn } = build(() => false);
    await expect(ledger.mutate((d) => d.episodes.push(episode()), NOW)).rejects.toMatchObject({
      code: 'NOT_LEADER',
    });
    expect(evalFn).not.toHaveBeenCalled();
  });

  it('loads once per epoch then serves from the local copy', async () => {
    const { ledger, get } = build();
    await ledger.mutate(() => undefined, NOW);
    await ledger.mutate(() => undefined, NOW);
    expect(get).toHaveBeenCalledTimes(1);
    ledger.invalidate();
    await ledger.mutate(() => undefined, NOW);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('invalidate() mid-mutation discards that mutation instead of publishing a dead epoch', async () => {
    const { ledger, store, evalFn } = build();
    await ledger.mutate((d) => d.episodes.push(episode()), NOW); // rev 1 stored
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const inFlight = ledger.mutate(async (d) => {
      await held;
      d.episodes.push(episode({ workerId: 'w2' }));
    }, NOW);
    await new Promise((r) => setImmediate(r));
    ledger.invalidate(); // the epoch changes while the callback is running
    release();
    await expect(inFlight).rejects.toMatchObject({ code: 'NOT_LEADER' });
    expect(evalFn).toHaveBeenCalledTimes(1); // only the first mutation wrote
    expect((JSON.parse(store.get(KEY) as string) as { rev: number }).rev).toBe(1);
    expect(ledger.isLoaded).toBe(false);
  });

  it('no change -> no eval (zero writes)', async () => {
    const { ledger, evalFn } = build();
    const r = await ledger.mutate(() => 7, NOW);
    // Nothing to write: the state it describes is already shared.
    expect(r).toEqual({ result: 7, changed: false, persisted: true });
    expect(evalFn).not.toHaveBeenCalled();
  });

  it('change -> one eval with the expected rev; rev increments', async () => {
    const { ledger, evalFn, store } = build();
    await ledger.mutate((d) => d.recommendations.push(rec()), NOW);
    expect(evalFn).toHaveBeenCalledTimes(1);
    expect(evalFn.mock.calls[0]?.[3]).toBe('0');
    expect(JSON.parse(store.get(KEY) as string)).toMatchObject({ v: 1, rev: 1 });
    await ledger.mutate((d) => d.episodes.push(episode()), NOW);
    expect(evalFn.mock.calls[1]?.[3]).toBe('1');
    expect(JSON.parse(store.get(KEY) as string)).toMatchObject({ rev: 2 });
  });

  it('the internal episode fields survive invalidate() and reach the shared value unchanged', async () => {
    const { ledger } = build();
    const retryAfter = new Date(NOW.getTime() + 30_000).toISOString();
    await ledger.mutate((d) => {
      d.episodes.push(
        episode({ refusalBackoff: { attempts: 1, retryAfter }, refusalNotified: true }),
      );
      d.episodes.push(episode({ deviceIndex: 1, dismissedRecordId: 'r-1' }));
    }, NOW);
    ledger.invalidate(); // the next mutation loads the stored value back
    const { result } = await ledger.mutate((d) => structuredClone(d.episodes), NOW);
    expect(result).toMatchObject([
      { refusalBackoff: { attempts: 1, retryAfter }, refusalNotified: true },
      { deviceIndex: 1, dismissedRecordId: 'r-1' },
    ]);
    const shared = await ledger.readShared();
    expect(shared.episodes).toMatchObject(result ?? []);
    expect(shared.episodes[0]?.refusalBackoff).toEqual({ attempts: 1, retryAfter });
    expect(shared.episodes[0]?.refusalNotified).toBe(true);
    expect(shared.episodes[1]?.dismissedRecordId).toBe('r-1');
    expect(shared.episodes[1]).not.toHaveProperty('refusalNotified');
  });

  it('a throwing callback discards the draft and rethrows', async () => {
    const { ledger, evalFn } = build();
    await expect(
      ledger.mutate((d) => {
        d.episodes.push(episode());
        throw new Error('boom');
      }, NOW),
    ).rejects.toThrow('boom');
    expect(evalFn).not.toHaveBeenCalled();
    expect(ledger.snapshot().episodes).toEqual([]);
  });

  it('CAS mismatch (another writer bumped rev) -> INTERNAL_ERROR, invalidated, next mutate reloads', async () => {
    const { ledger, store, get, logger } = build();
    await ledger.mutate((d) => d.episodes.push(episode()), NOW);
    const other = { v: 1, rev: 9, episodes: [], recommendations: [rec()] };
    store.set(KEY, JSON.stringify(other));
    await expect(
      ledger.mutate((d) => d.episodes.push(episode({ deviceIndex: 1 })), NOW),
    ).rejects.toMatchObject({
      statusCode: 500,
      code: 'INTERNAL_ERROR',
    });
    expect(logger.error).toHaveBeenCalled();
    expect(ledger.isLoaded).toBe(false);
    expect((JSON.parse(store.get(KEY) as string) as { rev: number }).rev).toBe(9);
    const before = get.mock.calls.length;
    await ledger.mutate((d) => d.episodes.push(episode({ deviceIndex: 2 })), NOW);
    expect(get.mock.calls.length).toBe(before + 1);
    expect((JSON.parse(store.get(KEY) as string) as { rev: number }).rev).toBe(10);
  });

  it('an absent key after a write (Redis flushed) is writable from the local copy', async () => {
    const { ledger, store } = build();
    await ledger.mutate((d) => d.episodes.push(episode()), NOW);
    store.clear();
    await ledger.mutate((d) => d.episodes.push(episode({ deviceIndex: 1 })), NOW);
    const stored = JSON.parse(store.get(KEY) as string) as { episodes: unknown[] };
    expect(stored.episodes).toHaveLength(2);
  });

  it('a Redis error on write keeps the local copy, marks dirty, and the next mutate re-persists', async () => {
    const { ledger, state, store, evalFn, logger } = build();
    state.failSet = true;
    // The only path that reports `persisted: false`: the state is not shared yet.
    await expect(ledger.mutate((d) => d.episodes.push(episode()), NOW)).resolves.toMatchObject({
      changed: true,
      persisted: false,
    });
    expect(logger.warn).toHaveBeenCalled();
    expect(ledger.snapshot().episodes).toHaveLength(1);
    expect(store.has(KEY)).toBe(false);
    state.failSet = false;
    await expect(ledger.mutate(() => undefined, NOW)).resolves.toMatchObject({
      changed: false,
      persisted: true,
    }); // no change, but dirty
    expect(evalFn).toHaveBeenCalledTimes(2);
    expect((JSON.parse(store.get(KEY) as string) as { episodes: unknown[] }).episodes).toHaveLength(
      1,
    );
  });

  it('serialises concurrent callers (the second sees the first commit)', async () => {
    const { ledger } = build();
    const seen: number[] = [];
    const a = ledger.mutate(async (d) => {
      await new Promise((r) => setTimeout(r, 10));
      d.episodes.push(episode());
    }, NOW);
    const b = ledger.mutate((d) => {
      seen.push(d.episodes.length);
    }, NOW);
    await Promise.all([a, b]);
    expect(seen).toEqual([1]);
  });

  it('leadership lost between the callback and SET -> NOT_LEADER, nothing written', async () => {
    let leader = true;
    const { ledger, evalFn } = build(() => leader);
    await expect(
      ledger.mutate((d) => {
        d.episodes.push(episode());
        leader = false;
      }, NOW),
    ).rejects.toMatchObject({ code: 'NOT_LEADER' });
    expect(evalFn).not.toHaveBeenCalled();
    expect(ledger.snapshot().episodes).toEqual([]);
  });
});

describe('retention', () => {
  const state = (recommendations: RebalanceRecommendation[]) => ({ episodes: [], recommendations });

  it('keeps non-terminal, 50 newest terminal, in-window APPLIED/FAILED and the threshold newest system records', () => {
    const live = rec({ status: S.PROPOSED });
    const expired = Array.from({ length: 60 }, (_, i) =>
      rec({ status: S.EXPIRED, createdAt: ago(100000 + i), updatedAt: ago(100000 + i) }),
    );
    // Old (outside every window) system outcomes: only the newest `threshold` (3) survive.
    const oldSystem = Array.from({ length: 5 }, (_, i) =>
      rec({
        status: S.FAILED,
        initiatedBy: 'system:rebalancer',
        createdAt: ago(200000 + i),
        updatedAt: ago(200000 + i),
      }),
    );
    // A recent APPLIED (in the cooldown window) must survive EXPIRED churn.
    const recent = rec({
      status: S.APPLIED,
      createdAt: ago(60),
      updatedAt: ago(30),
      initiatedBy: 'alice',
    });
    const s = state([live, recent, ...expired, ...oldSystem]);
    applyRetention(s, NOW, CONFIG);
    const ids = new Set(s.recommendations.map((r) => r.id));
    expect(ids.has(live.id)).toBe(true);
    expect(ids.has(recent.id)).toBe(true);
    // 50 newest terminal by updatedAt = the recent APPLIED + the 49 newest EXPIRED.
    expect(expired.filter((r) => ids.has(r.id))).toHaveLength(49);
    expect(oldSystem.filter((r) => ids.has(r.id))).toHaveLength(3);
    // Newest first by createdAt.
    const created = s.recommendations.map((r) => Date.parse(r.createdAt));
    expect([...created].sort((a, b) => b - a)).toEqual(created);
  });

  it('keeps an in-horizon APPLIED that is not among the 50 newest terminal records (cooldown evidence survives churn)', () => {
    // Human-initiated, so neither the breaker rule nor "newest" keeps it: only the horizon rule can.
    const applied = rec({
      status: S.APPLIED,
      initiatedBy: 'alice',
      createdAt: ago(700),
      updatedAt: ago(600),
    });
    const failed = rec({
      status: S.FAILED,
      initiatedBy: 'alice',
      createdAt: ago(701),
      updatedAt: ago(601),
    });
    const stale = rec({
      status: S.APPLIED,
      initiatedBy: 'alice',
      createdAt: ago(9000),
      updatedAt: ago(8000), // outside every window
    });
    const churn = Array.from({ length: 60 }, (_, i) =>
      rec({ status: S.EXPIRED, createdAt: ago(1 + i), updatedAt: ago(1 + i) }),
    );
    const s = state([applied, failed, stale, ...churn]);
    applyRetention(s, NOW, CONFIG);
    const ids = new Set(s.recommendations.map((r) => r.id));
    expect(ids.has(applied.id)).toBe(true);
    expect(ids.has(failed.id)).toBe(true);
    expect(ids.has(stale.id)).toBe(false);
    expect(churn.filter((r) => ids.has(r.id))).toHaveLength(50);
  });

  it('keeps the record an open episode marks, and only that, however much terminal churn', () => {
    const dismissed = rec({ status: S.DISMISSED, createdAt: ago(900000), updatedAt: ago(900000) });
    const churn = Array.from({ length: 60 }, (_, i) =>
      rec({ status: S.EXPIRED, createdAt: ago(1000 + i), updatedAt: ago(1000 + i) }),
    );
    const marked = episode({ dismissedRecordId: dismissed.id });
    const open = { episodes: [marked], recommendations: [dismissed, ...churn] };
    applyRetention(open, NOW, CONFIG);
    expect(open.recommendations.some((r) => r.id === dismissed.id)).toBe(true);
    // The marker went with its episode: the row is an ordinary terminal row again.
    const closed = { episodes: [], recommendations: [dismissed, ...churn] };
    applyRetention(closed, NOW, CONFIG);
    expect(closed.recommendations.some((r) => r.id === dismissed.id)).toBe(false);
    // An unmarked dismissal on the same open device is not pinned either.
    const unmarked = { episodes: [episode()], recommendations: [dismissed, ...churn] };
    applyRetention(unmarked, NOW, CONFIG);
    expect(unmarked.recommendations.some((r) => r.id === dismissed.id)).toBe(false);
  });

  it('is not applied when the callback changed nothing', async () => {
    const f = fakeRedis();
    const many = Array.from({ length: 70 }, (_, i) =>
      rec({ status: S.EXPIRED, createdAt: ago(1000 + i), updatedAt: ago(1000 + i) }),
    );
    f.store.set(KEY, JSON.stringify({ v: 1, rev: 3, episodes: [], recommendations: many }));
    const ledger = new RebalancingLedger(f.redis, 'p', () => true, CONFIG, {
      warn: vi.fn(),
      error: vi.fn(),
    });
    await ledger.mutate(() => undefined, NOW);
    expect(f.evalFn).not.toHaveBeenCalled();
    expect(ledger.snapshot().recommendations).toHaveLength(70);
  });
});

describe('deriveBreaker', () => {
  const sys = (status: S, secsAgo: number) =>
    rec({
      status,
      initiatedBy: 'system:rebalancer',
      createdAt: ago(secsAgo),
      updatedAt: ago(secsAgo),
    });

  it('trailing system FAILED run >= threshold within the window opens with openUntil', () => {
    const b = deriveBreaker([sys(S.FAILED, 10), sys(S.FAILED, 20), sys(S.FAILED, 30)], NOW, CONFIG);
    expect(b).toEqual({
      open: true,
      consecutiveFailures: 3,
      openUntil: new Date(NOW.getTime() - 10_000 + 1_800_000).toISOString(),
    });
  });

  it('closes after the window; a later failure reopens immediately', () => {
    const old = [sys(S.FAILED, 2000), sys(S.FAILED, 2100), sys(S.FAILED, 2200)];
    expect(deriveBreaker(old, NOW, CONFIG)).toEqual({ open: false, consecutiveFailures: 3 });
    expect(deriveBreaker([sys(S.FAILED, 1), ...old], NOW, CONFIG).open).toBe(true);
  });

  it('an APPLIED system move resets the run; manual records are ignored', () => {
    const manual = rec({
      status: S.FAILED,
      initiatedBy: 'alice',
      updatedAt: ago(5),
      createdAt: ago(5),
    });
    const b = deriveBreaker(
      [sys(S.FAILED, 10), sys(S.APPLIED, 20), sys(S.FAILED, 30), sys(S.FAILED, 40), manual],
      NOW,
      CONFIG,
    );
    expect(b).toEqual({ open: false, consecutiveFailures: 1 });
    expect(deriveBreaker([manual], NOW, CONFIG)).toEqual({ open: false, consecutiveFailures: 0 });
  });
});

describe('deriveCooldowns', () => {
  it('APPLIED is model-wide within the window; FAILED covers (model, each target device); 0 disables', () => {
    const records = [
      rec({ status: S.APPLIED, modelName: 'a', updatedAt: ago(100) }),
      rec({ status: S.APPLIED, modelName: 'old', updatedAt: ago(1000) }),
      rec({
        status: S.FAILED,
        modelName: 'b',
        updatedAt: ago(100),
        target: { workerId: 'w2', deviceIndices: [0, 1] },
      }),
    ];
    const c = deriveCooldowns(records, NOW, CONFIG);
    expect([...c.excludedModels]).toEqual(['a']);
    expect([...(c.excludedTargets.get('b') ?? [])].sort()).toEqual(['w2:0', 'w2:1']);
    const off = deriveCooldowns(records, NOW, {
      ...CONFIG,
      rebalanceModelCooldownSecs: 0,
      rebalanceFailureCooldownSecs: 0,
    });
    expect(off.excludedModels.size).toBe(0);
    expect(off.excludedTargets.size).toBe(0);
  });
});

describe('listView / toPressuredDevice / parse', () => {
  it('listView: non-terminal plus the 50 newest terminal, newest-created first', () => {
    const live = rec({ status: S.PROPOSED, createdAt: ago(5) });
    const terminal = Array.from({ length: 55 }, (_, i) =>
      rec({ status: S.EXPIRED, createdAt: ago(1000 + i), updatedAt: ago(1000 + i) }),
    );
    const v = listView([...terminal, live]);
    expect(v).toHaveLength(51);
    expect(v[0]).toBe(live);
  });

  it('toPressuredDevice reads the dismissal marker, not the record status; no internal fields', () => {
    const ep = episode({ remedy: 'no-target', noTargetNotified: true });
    const none = toPressuredDevice(ep, []);
    expect(none.remedy).toBe('no-target');
    expect(none).not.toHaveProperty('recommendationId');
    expect(none).not.toHaveProperty('noTargetNotified');
    expect(toPressuredDevice({ ...ep, remedy: 'pending' }, []).remedy).toBe('pending');
    const dismissed = rec({ status: S.DISMISSED });
    const proposed = rec({ status: S.PROPOSED });
    const applying = rec({ status: S.APPLYING });
    // A DISMISSED record alone no longer means "dismissed": the episode marker does.
    expect(toPressuredDevice({ ...ep, remedy: 'pending' }, [dismissed]).remedy).toBe('pending');

    const marked = episode({ remedy: 'pending', dismissedRecordId: dismissed.id });
    expect(toPressuredDevice(marked, [dismissed])).toMatchObject({
      remedy: 'dismissed',
      recommendationId: dismissed.id,
    });
    // Marker present, marked record evicted: still dismissed, but no id to name.
    const orphan = toPressuredDevice(marked, []);
    expect(orphan.remedy).toBe('dismissed');
    expect(orphan).not.toHaveProperty('recommendationId');
    expect(orphan).not.toHaveProperty('dismissedRecordId');
    expect(orphan).not.toHaveProperty('refusalBackoff');
    expect(orphan).not.toHaveProperty('noTargetNotified');

    // A live record still wins over the marker.
    expect(toPressuredDevice(marked, [dismissed, proposed])).toMatchObject({
      remedy: 'recommended',
      recommendationId: proposed.id,
    });
    expect(toPressuredDevice(marked, [dismissed, proposed, applying])).toMatchObject({
      remedy: 'moving',
      recommendationId: applying.id,
    });
    // A record on another device is not this episode's.
    const other = rec({ trigger: { ...proposed.trigger, deviceIndex: 3 } });
    expect(toPressuredDevice(ep, [other]).remedy).toBe('no-target');
  });

  it('currentRecordFor ignores DISMISSED and prefers APPLYING', () => {
    const ep = episode();
    const dismissed = rec({ status: S.DISMISSED });
    const proposed = rec({ status: S.PROPOSED });
    const applying = rec({ status: S.APPLYING });
    expect(currentRecordFor(ep, [proposed, dismissed])?.id).toBe(proposed.id);
    expect(currentRecordFor(ep, [proposed, applying])?.id).toBe(applying.id);
    expect(currentRecordFor(ep, [dismissed])).toBeUndefined();
  });

  it('parseLedger keeps refusalBackoff, refusalNotified and dismissedRecordId', () => {
    const retryAfter = new Date(NOW.getTime() + 30_000).toISOString();
    const { state } = parseLedger(
      JSON.stringify({
        rev: 2,
        episodes: [
          {
            ...episode(),
            refusalBackoff: { attempts: 2, retryAfter },
            refusalNotified: true,
            dismissedRecordId: 'r-1',
          },
        ],
        recommendations: [],
      }),
    );
    expect(state.episodes[0]).toMatchObject({
      refusalBackoff: { attempts: 2, retryAfter },
      refusalNotified: true,
      dismissedRecordId: 'r-1',
    });
  });

  it('parseLedger keeps a dismissed record dismissedBy in the stored state and the GET view', () => {
    const dismissed = rec({ status: S.DISMISSED, dismissedBy: 'alice' });
    const { state } = parseLedger(
      JSON.stringify({ rev: 2, episodes: [], recommendations: [dismissed] }),
    );
    expect(state.recommendations[0]?.dismissedBy).toBe('alice');
    expect(listView(state.recommendations)[0]?.dismissedBy).toBe('alice');
  });

  it('malformed internal values drop the field, not the episode', () => {
    const retryAfter = new Date(NOW.getTime() + 30_000).toISOString();
    const rows = [
      { ...episode({ deviceIndex: 0 }), refusalBackoff: { attempts: 0, retryAfter } },
      { ...episode({ deviceIndex: 1 }), refusalBackoff: { attempts: '2', retryAfter } },
      { ...episode({ deviceIndex: 2 }), refusalBackoff: { attempts: 1, retryAfter: 'nope' } },
      { ...episode({ deviceIndex: 3 }), dismissedRecordId: 42 },
      { ...episode({ deviceIndex: 4 }), refusalNotified: 'yes' },
      { ...episode({ deviceIndex: 5 }), refusalNotified: 1 },
    ];
    const { state } = parseLedger(JSON.stringify({ rev: 1, episodes: rows, recommendations: [] }));
    expect(state.episodes).toHaveLength(6);
    for (const e of state.episodes) {
      expect(e.refusalBackoff).toBeUndefined();
      expect(e.refusalNotified).toBeUndefined();
      expect(e.dismissedRecordId).toBeUndefined();
    }
  });

  it('parseLedger defaults the internal episode fields', () => {
    const bare: Partial<LedgerEpisode> = episode();
    delete bare.remedy;
    delete bare.noTargetNotified;
    const { state } = parseLedger(
      JSON.stringify({ rev: 2, episodes: [bare], recommendations: [] }),
    );
    expect(state.episodes[0]).toMatchObject({ remedy: 'pending', noTargetNotified: false });
  });
});

describe('upgraded ledger (#429 round 3)', () => {
  it('derives the marker from a dismissal made during the open episode and leaves a stale one alone', () => {
    // A value written before the episode marker existed: both records are `DISMISSED`, neither
    // episode carries a marker.
    const during = rec({ status: S.DISMISSED, createdAt: ago(400), updatedAt: ago(400) });
    const earlier = rec({
      status: S.DISMISSED,
      createdAt: ago(1000),
      updatedAt: ago(1000),
      trigger: {
        signal: RebalanceSignal.device_memory,
        workerId: 'w1',
        deviceIndex: 1,
        usedBytes: 9,
        totalBytes: 10,
        thresholdPercent: 80,
        releaseTargetPercent: 70,
      },
    });
    const { state } = parseLedger(
      JSON.stringify({
        v: 1,
        rev: 1,
        episodes: [episode({ deviceIndex: 0 }), episode({ deviceIndex: 1 })],
        recommendations: [during, earlier],
      }),
    );
    // The dismissal made during the episode suppresses it again...
    expect(state.episodes[0]?.dismissedRecordId).toBe(during.id);
    // ...and GET serves it exactly as a marker written by this code would.
    expect(toPressuredDevice(state.episodes[0], state.recommendations)).toMatchObject({
      remedy: 'dismissed',
      recommendationId: during.id,
    });
    // A retained dismissal from an earlier episode is not the current one: the device may propose.
    expect(state.episodes[1]?.dismissedRecordId).toBeUndefined();
    expect(toPressuredDevice(state.episodes[1], state.recommendations).remedy).toBe('pending');
  });

  it('breaks a `createdAt` tie deterministically, newest first, whatever the array order', () => {
    const at = ago(400);
    // `rec` bumps `id` monotonically, so `second` is newer on both ties.
    const first = rec({ status: S.DISMISSED, createdAt: at, updatedAt: ago(300) });
    const second = rec({ status: S.DISMISSED, createdAt: at, updatedAt: ago(200) });
    for (const records of [
      [first, second],
      [second, first],
    ]) {
      expect(deriveDismissalMarkers([episode()], records)[0]?.dismissedRecordId).toBe(second.id);
    }
    const tieA = rec({ status: S.DISMISSED, createdAt: at, updatedAt: at });
    const tieB = rec({ status: S.DISMISSED, createdAt: at, updatedAt: at });
    expect(deriveDismissalMarkers([episode()], [tieB, tieA])[0]?.dismissedRecordId).toBe(tieB.id);
  });

  it('is idempotent and never rewrites a marked episode', () => {
    const r = rec({ status: S.DISMISSED, createdAt: ago(400), updatedAt: ago(400) });
    const marked = episode({ dismissedRecordId: 'written-by-this-code' });
    const unmarked = episode();
    const out = deriveDismissalMarkers([marked, unmarked], [r]);
    expect(out[0]).toBe(marked);
    expect(out[0]?.dismissedRecordId).toBe('written-by-this-code');
    expect(out[1]?.dismissedRecordId).toBe(r.id);
    expect(deriveDismissalMarkers(out, [r]).map((e) => e.dismissedRecordId)).toEqual(
      out.map((e) => e.dismissedRecordId),
    );
    // Pure: neither argument was mutated.
    expect(unmarked.dismissedRecordId).toBeUndefined();
    expect(r.status).toBe(S.DISMISSED);
  });
});
