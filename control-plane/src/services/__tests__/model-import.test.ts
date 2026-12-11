/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/unbound-method -- the executor/notifier fakes are `async` to match the Promise-returning contracts while resolving literals, and the assertions reference those `vi.fn()` methods directly */
// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';

import {
  ModelImportExistingPolicy,
  ModelImportMode,
  ModelImportState,
  ModelLifecycleState,
} from '@sardeenz/types';
import type { ImportBlocker } from '../../errors.js';
import type { NormalizedImportEntry } from '../model-import-document.js';
import {
  EXISTING_REMOVAL_FAILED,
  LEADER_CHANGE_ERROR,
  MAX_TERMINAL_IMPORTS,
  ModelImportService,
  UNEXPECTED_FAILURE,
  type ModelImportExecutor,
} from '../model-import.js';
import { createFakeRedis, type FakeRedis } from './fake-redis.js';

const KEY_PREFIX = 'sardeenz';
const KEY = `${KEY_PREFIX}:model-imports`;

function entry(name: string): NormalizedImportEntry {
  return {
    modelName: name,
    runnerType: 'vllm',
    modelPath: `/weights/${name}`,
    requiredMemory: 1024,
    tensorParallel: 1,
    pinned: false,
    allowCoLocation: false,
    allowUnsafeWeights: false,
    allowAutoMove: true,
  };
}

function makeExecutor(over: Partial<ModelImportExecutor> = {}): ModelImportExecutor {
  return {
    inventory: over.inventory ?? vi.fn(async () => []),
    preflightBlockers: over.preflightBlockers ?? vi.fn(async () => []),
    destroy: over.destroy ?? vi.fn(async () => ({ ok: true as const })),
    create:
      over.create ??
      vi.fn(async () => ({
        ok: true as const,
        instanceId: 'inst-1',
        state: ModelLifecycleState.STARTING,
      })),
    audit: over.audit ?? vi.fn(),
  };
}

interface Harness {
  fake: FakeRedis;
  service: ModelImportService;
  notifications: { createNotification: ReturnType<typeof vi.fn> };
  logger: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
}

function makeService(
  options: {
    fake?: FakeRedis;
    isLeader?: () => boolean;
    client?: unknown;
  } = {},
): Harness {
  const fake = options.fake ?? createFakeRedis();
  const notifications = { createNotification: vi.fn(async () => ({ id: 'n1' })) };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new ModelImportService(
    (options.client ?? fake.client) as never,
    KEY_PREFIX,
    logger,
    options.isLeader ?? (() => true),
    { maxModels: 50 },
    notifications,
  );
  return { fake, service, notifications, logger };
}

function seedRow(fake: FakeRedis, row: Record<string, unknown>): void {
  fake.raw.set(KEY, { value: JSON.stringify([row]) });
}

function runningRow(): Record<string, unknown> {
  return {
    importId: 'import-seeded',
    state: ModelImportState.RUNNING,
    mode: ModelImportMode.MERGE,
    onExisting: ModelImportExistingPolicy.KEEP,
    startedAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    operations: [{ modelName: 'a', action: 'CREATE', state: 'RUNNING' }],
    summary: {
      delete: { planned: 0, succeeded: 0, failed: 0 },
      create: { planned: 1, succeeded: 0, failed: 0 },
      skip: 0,
    },
  };
}

function sharedRows(fake: FakeRedis): Record<string, unknown>[] {
  const raw = fake.raw.get(KEY)?.value;
  return raw ? (JSON.parse(raw) as Record<string, unknown>[]) : [];
}

describe('ModelImportService — planning', () => {
  it('plans merge/keep as CREATEs then SKIPs', async () => {
    const create = vi.fn<
      (
        entry: NormalizedImportEntry,
      ) => Promise<{ ok: true; instanceId: string; state: ModelLifecycleState }>
    >(async () => ({
      ok: true,
      instanceId: 'inst-1',
      state: ModelLifecycleState.STARTING,
    }));
    const executor = makeExecutor({ inventory: vi.fn(async () => ['a']), create });
    const { service } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a'), entry('b')],
      },
      executor,
    );
    // start() returns a submission-time snapshot (run mutates its own copy); the plan shape is
    // CREATEs in document order first, then SKIPs in document order (spec §2).
    expect(status.operations.map((op) => ({ modelName: op.modelName, action: op.action }))).toEqual(
      [
        { modelName: 'b', action: 'CREATE' },
        { modelName: 'a', action: 'SKIP' },
      ],
    );
    await service.settled(status.importId);
    expect(executor.destroy).not.toHaveBeenCalled();
    expect(executor.create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ modelName: 'b' });
  });

  it('plans merge/replace as DELETE+CREATE', async () => {
    const executor = makeExecutor({ inventory: vi.fn(async () => ['a', 'x']) });
    const { service } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.REPLACE,
        entries: [entry('a'), entry('b')],
      },
      executor,
    );
    expect(status.operations.map((op) => `${op.action}:${op.modelName}`)).toEqual([
      'DELETE:a',
      'CREATE:a',
      'CREATE:b',
    ]);
    await service.settled(status.importId);
    expect(executor.destroy).toHaveBeenCalledTimes(1);
    expect(executor.create).toHaveBeenCalledTimes(2);
  });

  it('plans replace-all as DELETE-for-every-inventory-name then CREATE-for-every-entry', async () => {
    const executor = makeExecutor({ inventory: vi.fn(async () => ['x', 'y']) });
    const { service } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.REPLACE_ALL,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a')],
      },
      executor,
    );
    expect(status.operations.map((op) => `${op.action}:${op.modelName}`)).toEqual([
      'DELETE:x',
      'DELETE:y',
      'CREATE:a',
    ]);
    await service.settled(status.importId);
  });

  it('refuses a second start while one is RUNNING', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const executor = makeExecutor({
      inventory: vi.fn(async () => ['a']),
      destroy: vi.fn(async () => {
        await gate;
        return { ok: true as const };
      }),
    });
    const { service } = makeService();
    const first = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.REPLACE,
        entries: [entry('a')],
      },
      executor,
    );

    await expect(
      service.start(
        {
          mode: ModelImportMode.MERGE,
          onExisting: ModelImportExistingPolicy.KEEP,
          entries: [entry('b')],
        },
        executor,
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'INVALID_STATE',
      details: { reason: 'import-in-progress', importId: first.importId },
    });
    expect(executor.inventory).toHaveBeenCalledTimes(1);

    release();
    await service.settled(first.importId);
  });

  it('admits only one of two concurrent starts (the second gets the first real importId)', async () => {
    // Both calls are in flight before the first leaves its awaited inventory: the serialized
    // admission is what makes the check meaningful, not the check alone.
    let releaseInventory!: () => void;
    const inventoryGate = new Promise<void>((resolve) => {
      releaseInventory = resolve;
    });
    const inventory = vi.fn(async () => {
      await inventoryGate;
      return [] as string[];
    });
    const create = vi.fn<
      (
        entry: NormalizedImportEntry,
      ) => Promise<{ ok: true; instanceId: string; state: ModelLifecycleState }>
    >(async () => ({
      ok: true,
      instanceId: 'inst-1',
      state: ModelLifecycleState.STARTING,
    }));
    const executor = makeExecutor({ inventory, create });
    const { service } = makeService();

    const first = service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a')],
      },
      executor,
    );
    const second = service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('b')],
      },
      executor,
    );
    releaseInventory();

    const firstStatus = await first;
    await expect(second).rejects.toMatchObject({
      statusCode: 409,
      code: 'INVALID_STATE',
      details: { reason: 'import-in-progress', importId: firstStatus.importId },
    });
    // One admission, one registration, one job: the second never reached inventory or dispatch.
    expect(inventory).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ modelName: 'a' });
    await service.settled(firstStatus.importId);
  });

  it('releases admission when a start is refused, so the next concurrent start proceeds', async () => {
    const blockers: ImportBlocker[] = [
      { modelName: 'a', reason: 'transient-state', state: 'DRAINING', instanceId: 'inst-1' },
    ];
    let releaseInventory!: () => void;
    const inventoryGate = new Promise<void>((resolve) => {
      releaseInventory = resolve;
    });
    const firstExecutor = makeExecutor({
      inventory: vi.fn(async () => {
        await inventoryGate;
        return ['a'];
      }),
      preflightBlockers: vi.fn(async () => blockers),
    });
    const create = vi.fn<
      (
        entry: NormalizedImportEntry,
      ) => Promise<{ ok: true; instanceId: string; state: ModelLifecycleState }>
    >(async () => ({
      ok: true,
      instanceId: 'inst-2',
      state: ModelLifecycleState.STARTING,
    }));
    const secondExecutor = makeExecutor({ inventory: vi.fn(async () => [] as string[]), create });
    const { service } = makeService();

    const first = service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.REPLACE,
        entries: [entry('a')],
      },
      firstExecutor,
    );
    const second = service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('b')],
      },
      secondExecutor,
    );
    releaseInventory();

    await expect(first).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'import-blocked', blockers },
    });
    // The refused admission left `activeId` null and released the gate.
    const secondStatus = await second;
    expect(secondStatus.operations).toEqual([
      { modelName: 'b', action: 'CREATE', state: 'PENDING' },
    ]);
    await service.settled(secondStatus.importId);
    expect(create).toHaveBeenCalledTimes(1);
    expect((await service.get(secondStatus.importId))?.state).toBe(ModelImportState.SUCCEEDED);
  });

  it('refuses on preflight blockers and never dispatches', async () => {
    const blockers: ImportBlocker[] = [
      { modelName: 'a', reason: 'transient-state', state: 'DRAINING', instanceId: 'inst-1' },
    ];
    const executor = makeExecutor({
      inventory: vi.fn(async () => ['a']),
      preflightBlockers: vi.fn(async () => blockers),
    });
    const { service } = makeService();
    await expect(
      service.start(
        {
          mode: ModelImportMode.MERGE,
          onExisting: ModelImportExistingPolicy.REPLACE,
          entries: [entry('a')],
        },
        executor,
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'import-blocked', blockers },
    });
    expect(executor.destroy).not.toHaveBeenCalled();
    expect(executor.create).not.toHaveBeenCalled();
    expect(await service.list()).toEqual([]);
  });
});

describe('ModelImportService — execution', () => {
  it('runs ops in order and updates the shared value after each', async () => {
    const executor = makeExecutor({ inventory: vi.fn(async () => []) });
    const { service, fake } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a'), entry('b')],
      },
      executor,
    );
    await service.settled(status.importId);
    const rows = sharedRows(fake);
    expect(rows[0]).toMatchObject({ state: ModelImportState.SUCCEEDED });
    expect(rows[0]?.['operations']).toMatchObject([
      { modelName: 'a', state: 'SUCCEEDED' },
      { modelName: 'b', state: 'SUCCEEDED' },
    ]);
    expect(executor.create).toHaveBeenCalledTimes(2);
  });

  it('marks a create FAILED when its delete failed', async () => {
    const executor = makeExecutor({
      inventory: vi.fn(async () => ['a']),
      destroy: vi.fn(async () => ({ ok: false as const, message: 'teardown failed' })),
    });
    const { service } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.REPLACE,
        entries: [entry('a')],
      },
      executor,
    );
    await service.settled(status.importId);

    const result = await service.get(status.importId);
    expect(result?.state).toBe(ModelImportState.PARTIAL);
    expect(result?.operations).toEqual([
      { modelName: 'a', action: 'DELETE', state: 'FAILED', message: 'teardown failed' },
      { modelName: 'a', action: 'CREATE', state: 'FAILED', message: EXISTING_REMOVAL_FAILED },
    ]);
    expect(executor.create).not.toHaveBeenCalled();
  });

  it('settles SUCCEEDED when every operation succeeds', async () => {
    const { service } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a')],
      },
      makeExecutor(),
    );
    await service.settled(status.importId);
    const result = await service.get(status.importId);
    expect(result?.state).toBe(ModelImportState.SUCCEEDED);
    expect(result?.summary.create).toEqual({ planned: 1, succeeded: 1, failed: 0 });
    expect(result?.finishedAt).toBeDefined();
  });

  it('settles PARTIAL when a delete fails', async () => {
    const { service } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.REPLACE_ALL,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [],
      },
      makeExecutor({
        inventory: vi.fn(async () => ['x']),
        destroy: vi.fn(async () => ({ ok: false as const, message: 'nope' })),
      }),
    );
    await service.settled(status.importId);
    const result = await service.get(status.importId);
    expect(result?.state).toBe(ModelImportState.PARTIAL);
    expect(result?.summary.delete).toEqual({ planned: 1, succeeded: 0, failed: 1 });
  });

  it('settles FAILED and persists the row when an executor throws unexpectedly', async () => {
    // The executor contract is never-throw (destroy/create return {ok:false}), so a thrown error
    // is a bug or an infrastructure failure while this process still owns the ledger: the job is
    // FAILED and written, with the raw error in the log only (the ledger is admin-readonly-visible).
    const boom = new Error('connect ECONNREFUSED 10.0.0.9:5432');
    const { service, fake, logger } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a')],
      },
      makeExecutor({
        create: vi.fn(async () => {
          throw boom;
        }),
      }),
    );
    await service.settled(status.importId);

    const [row] = sharedRows(fake);
    expect(row?.state).toBe(ModelImportState.FAILED);
    expect(row?.message).toBe(UNEXPECTED_FAILURE);
    expect(typeof row?.finishedAt).toBe('string');
    expect((row?.['operations'] as { state: string; message?: string }[])[0]).toMatchObject({
      state: 'FAILED',
      message: UNEXPECTED_FAILURE,
    });
    expect(JSON.stringify(row)).not.toContain('10.0.0.9');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ importId: status.importId, err: boom.message }),
      expect.any(String),
    );
  });

  it('resolves a ModelImportLeaderChanged locally without writing the ledger', async () => {
    // A demoted process must not write a terminal row: the new leader adopted the shared ledger
    // (and resolved the RUNNING row to INTERRUPTED itself), so this process writes nothing.
    let leader = true;
    const fake = createFakeRedis();
    let setsAtDemotion = 0;
    const executor = makeExecutor({
      inventory: vi.fn(async () => ['x']),
      destroy: vi.fn(async () => {
        leader = false;
        setsAtDemotion = fake.commands.filter((command) => command.startsWith('set:')).length;
        return { ok: true as const };
      }),
    });
    const { service } = makeService({ fake, isLeader: () => leader });
    const status = await service.start(
      {
        mode: ModelImportMode.REPLACE_ALL,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a')],
      },
      executor,
    );
    await service.settled(status.importId);

    expect(fake.commands.filter((command) => command.startsWith('set:')).length).toBe(
      setsAtDemotion,
    );
    // The shared value is the last row this process wrote before demotion — never INTERRUPTED
    // or FAILED from the abort.
    expect(sharedRows(fake)[0]).toMatchObject({ state: ModelImportState.RUNNING });
  });

  it('returns a submission-time snapshot that the background run does not mutate', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a')],
      },
      makeExecutor({
        create: vi.fn(async () => {
          await gate;
          return { ok: true as const, instanceId: 'inst-1', state: ModelLifecycleState.STARTING };
        }),
      }),
    );

    // `run()` has already moved the live operation to RUNNING by the time start() returns; the
    // 202 body must still be the submission-time view.
    expect(status.operations).toEqual([{ modelName: 'a', action: 'CREATE', state: 'PENDING' }]);
    const submitted = JSON.stringify(status);

    release();
    await service.settled(status.importId);
    expect(JSON.stringify(status)).toBe(submitted);
    expect((await service.get(status.importId))?.operations[0]?.state).toBe('SUCCEEDED');
  });

  it('rejects the start with MODEL_IMPORT_FAILED when the ledger write throws', async () => {
    const fake = createFakeRedis();
    const failingClient = {
      ...fake.client,
      set: vi.fn(async () => Promise.reject(new Error('redis down'))),
    };
    const { service, logger } = makeService({ fake, client: failingClient });
    const rejection = await service
      .start(
        {
          mode: ModelImportMode.MERGE,
          onExisting: ModelImportExistingPolicy.KEEP,
          entries: [entry('a')],
        },
        makeExecutor(),
      )
      .catch((error: unknown) => error as { statusCode: number; code: string; message: string });
    expect(rejection).toMatchObject({ statusCode: 503, code: 'MODEL_IMPORT_FAILED' });
    // The submitting admin gets a fixed message; the raw Redis error stays in the log line.
    expect(rejection.message).toContain('see control-plane logs');
    expect(rejection.message).not.toContain('redis down');
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'redis down' }),
      'Model import registration failed',
    );
    expect(await service.list()).toEqual([]);
    // The local registration was rolled back: a second start is not "in progress".
    expect(sharedRows(fake)).toEqual([]);
  });

  it('stops the loop when the write gate closes and writes nothing after demotion', async () => {
    let leader = true;
    const fake = createFakeRedis();
    let setsAtDemotion = 0;
    const executor = makeExecutor({
      inventory: vi.fn(async () => ['a']),
      destroy: vi.fn(async () => {
        leader = false;
        setsAtDemotion = fake.commands.filter((c) => c.startsWith('set:')).length;
        return { ok: true as const };
      }),
    });
    const { service } = makeService({ fake, isLeader: () => leader });
    const status = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.REPLACE,
        entries: [entry('a')],
      },
      executor,
    );
    await service.settled(status.importId);
    await service.syncLeadership(false);

    expect(fake.commands.filter((c) => c.startsWith('set:')).length).toBe(setsAtDemotion);
    expect(executor.create).not.toHaveBeenCalled();
  });

  it('fences the executor call when leadership is lost during the RUNNING progress write', async () => {
    let leader = true;
    const fake = createFakeRedis();
    const realSet = fake.client.set.bind(fake.client) as unknown as (
      key: string,
      value: string,
      ...args: unknown[]
    ) => Promise<unknown>;
    let sets = 0;
    const client = {
      ...fake.client,
      // SET #1 registers the job; SET #2 is the DELETE op's RUNNING progress write. The verdict
      // flips while that write is in flight, so the step boundary after the await is the fence.
      set: vi.fn((key: string, value: string, ...args: unknown[]) => {
        sets += 1;
        if (sets === 2) leader = false;
        return realSet(key, value, ...args);
      }),
    };
    const executor = makeExecutor({ inventory: vi.fn(async () => ['x']) });
    const { service, notifications } = makeService({ fake, client, isLeader: () => leader });

    const status = await service.start(
      {
        mode: ModelImportMode.REPLACE_ALL,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [],
      },
      executor,
    );
    await service.settled(status.importId);

    // The DELETE was never dispatched, and the demotion did not let this process write again.
    expect(executor.destroy).not.toHaveBeenCalled();
    expect(executor.create).not.toHaveBeenCalled();
    expect(notifications.createNotification).not.toHaveBeenCalled();
    expect(sets).toBe(2);
    expect(sharedRows(fake)[0]).toMatchObject({ state: ModelImportState.RUNNING });
  });

  it('writes the terminal notification', async () => {
    const { service, notifications } = makeService();
    const status = await service.start(
      {
        mode: ModelImportMode.MERGE,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a')],
      },
      makeExecutor({ create: vi.fn(async () => ({ ok: false as const, message: 'no capacity' })) }),
    );
    await service.settled(status.importId);
    const notification = notifications.createNotification.mock.calls[0]?.[0] as
      | {
          title?: string;
          variant?: string;
          source?: { type: string };
          description?: string;
        }
      | undefined;
    expect(notification?.title).toBe('Model import finished');
    expect(notification?.variant).toBe('warning');
    expect(notification?.source).toEqual({ type: 'system' });
    expect(notification?.description).toContain('1 failed');
  });

  it('audits the start plan and the terminal counts through the executor sink', async () => {
    const { service } = makeService();
    const audit = vi.fn();
    const status = await service.start(
      {
        mode: ModelImportMode.REPLACE_ALL,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a')],
        actor: 'alice',
      },
      makeExecutor({ inventory: vi.fn(async () => ['a', 'gone']), audit }),
    );
    await service.settled(status.importId);

    // The sink is the route's `app.log.info` (pino); the service's console logger is not used for
    // audit lines. Both phases arrive on the same sink with `audit: true`.
    const lines = audit.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((line) => line['audit'] === true);
    expect(lines).toHaveLength(2);
    expect(audit.mock.calls.every((call) => call[1] === 'audit')).toBe(true);
    expect(lines[0]).toMatchObject({
      action: 'startModelImport',
      phase: 'start',
      actor: 'alice',
      importId: status.importId,
      mode: ModelImportMode.REPLACE_ALL,
      onExisting: ModelImportExistingPolicy.KEEP,
      plan: { delete: ['a', 'gone'], create: ['a'], skip: [] },
    });
    expect(lines[1]).toMatchObject({
      action: 'startModelImport',
      phase: 'terminal',
      actor: 'alice',
      importId: status.importId,
      state: ModelImportState.SUCCEEDED,
      counts: { deleted: 2, deletedFailed: 0, created: 1, createdFailed: 0, skipped: 0 },
    });
  });
});

describe('ModelImportService — leadership', () => {
  it('resolves a RUNNING record to INTERRUPTED on promotion and rewrites the RUNNING op to FAILED', async () => {
    const { service, fake } = makeService();
    seedRow(fake, runningRow());
    await service.syncLeadership(true);

    const [row] = sharedRows(fake);
    expect(row).toMatchObject({
      state: ModelImportState.INTERRUPTED,
      message: LEADER_CHANGE_ERROR,
    });
    expect((row?.operations as { state: string; message?: string }[])[0]).toMatchObject({
      state: 'FAILED',
      message: LEADER_CHANGE_ERROR,
    });
    expect(row?.finishedAt).toEqual(expect.any(String));
  });

  it('does not resurrect a job a peer resolved while this replica was demoted (A→B→A)', async () => {
    let aLeader = true;
    const fake = createFakeRedis();
    let releaseDestroy!: () => void;
    const destroyGate = new Promise<void>((resolve) => {
      releaseDestroy = resolve;
    });
    // The DELETE is deliberately not abortable: it parks until the test releases it, exactly as a
    // slow teardown does while the leadership handoff happens underneath it.
    const destroy = vi.fn(async () => {
      await destroyGate;
      return { ok: true as const };
    });
    const executor = makeExecutor({ inventory: vi.fn(async () => ['a']), destroy });
    const a = makeService({ fake, isLeader: () => aLeader });

    // A leads and starts a REPLACE_ALL (DELETE a, then CREATE a); the DELETE parks mid-flight.
    const status = await a.service.start(
      {
        mode: ModelImportMode.REPLACE_ALL,
        onExisting: ModelImportExistingPolicy.KEEP,
        entries: [entry('a')],
      },
      executor,
    );
    await vi.waitFor(() => {
      expect(destroy).toHaveBeenCalledTimes(1);
    });
    // A observes its demotion; the parked job cannot be aborted mid-operation.
    await a.service.syncLeadership(false);

    // B adopts the shared ledger, resolves A's RUNNING row to INTERRUPTED, then loses the lease.
    const b = makeService({ fake, isLeader: () => true });
    await b.service.syncLeadership(true);
    expect(sharedRows(fake)[0]).toMatchObject({
      state: ModelImportState.INTERRUPTED,
      message: LEADER_CHANGE_ERROR,
    });
    await b.service.syncLeadership(false);

    // A regains the lease *before* its DELETE returns: adoption must keep B's terminal row.
    aLeader = true;
    await a.service.syncLeadership(true);
    expect(sharedRows(fake)[0]).toMatchObject({
      state: ModelImportState.INTERRUPTED,
      message: LEADER_CHANGE_ERROR,
    });

    // The DELETE settles; the superseded job aborts instead of dispatching the paired CREATE.
    releaseDestroy();
    await a.service.settled(status.importId);

    expect(executor.destroy).toHaveBeenCalledTimes(1);
    expect(executor.create).not.toHaveBeenCalled();
    expect(sharedRows(fake)).toHaveLength(1);
    expect(sharedRows(fake)[0]).toMatchObject({
      state: ModelImportState.INTERRUPTED,
      message: LEADER_CHANGE_ERROR,
    });
    expect((await a.service.get(status.importId))?.state).toBe(ModelImportState.INTERRUPTED);
  });

  it('retries adoption on the next tick after a Redis read failure', async () => {
    const fake = createFakeRedis();
    seedRow(fake, runningRow());
    const realGet = fake.client.get.bind(fake.client);
    const flaky = { ...fake.client, get: vi.fn().mockRejectedValueOnce(new Error('down')) };
    flaky.get.mockImplementation(realGet);
    const { service } = makeService({ fake, client: flaky });

    await service.syncLeadership(true);
    expect(sharedRows(fake)[0]).toMatchObject({ state: ModelImportState.RUNNING });

    await service.syncLeadership(true);
    expect(sharedRows(fake)[0]).toMatchObject({ state: ModelImportState.INTERRUPTED });
  });

  it(`caps the ledger at ${MAX_TERMINAL_IMPORTS} terminal records`, async () => {
    const { service, fake } = makeService();
    for (let i = 0; i < MAX_TERMINAL_IMPORTS + 1; i++) {
      const status = await service.start(
        {
          mode: ModelImportMode.MERGE,
          onExisting: ModelImportExistingPolicy.KEEP,
          entries: [entry(`m${i}`)],
        },
        makeExecutor(),
      );
      await service.settled(status.importId);
    }
    expect(sharedRows(fake)).toHaveLength(MAX_TERMINAL_IMPORTS);
  });
});
