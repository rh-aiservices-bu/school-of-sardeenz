// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import type * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Response } from 'undici';

import { ControlPlaneError } from '../../errors.js';
import type { Redis } from '../../clients/redis.js';
import { redisKey } from '../../clients/redis.js';
import type { ClusterEvent } from '../cluster-events.js';
import { ClusterEventType, WeightsPlacementState } from '@sardeenz/types';
import { RegistryClient, type FetchFn } from '../oci-registry.js';
import { WeightsArtifactService } from '../weights-artifact.js';
import {
  LEADER_CHANGE_ERROR,
  MAX_ERROR_LENGTH,
  PLACEMENTS_TTL_SECS,
  SIDECAR,
  STAGING_DIR,
  WeightsPlacementService,
  type WeightsPlacementConfig,
  type WeightsPlacementHooks,
  type WeightsPlacementLogger,
  type WeightsPlacementStatus,
} from '../weights-placement.js';
import type { PlaceWeightsArtifactOptions, WeightsArtifactPlacer } from '../weights-artifact.js';

// `failReaddirFor`/`failRealpathFor` make the recording wrappers reject for exactly one path, so
// the unreadable-directory fallbacks are exercised without chmod (unreliable as root).
const fsCalls = vi.hoisted(() => ({
  failReaddirFor: null as string | null,
  failRealpathFor: null as string | null,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  const denied = (operation: string, path: string): Error =>
    Object.assign(new Error(`EACCES: permission denied, ${operation} '${path}'`), {
      code: 'EACCES',
    });
  return {
    ...actual,
    readdir: (async (
      path: Parameters<typeof actual.readdir>[0],
      options?: Parameters<typeof actual.readdir>[1],
    ) => {
      if (fsCalls.failReaddirFor !== null && String(path) === fsCalls.failReaddirFor) {
        throw denied('scandir', String(path));
      }
      return actual.readdir(path, options as never);
    }) as typeof actual.readdir,
    realpath: (async (path: Parameters<typeof actual.realpath>[0]) => {
      if (fsCalls.failRealpathFor !== null && String(path) === fsCalls.failRealpathFor) {
        throw denied('realpath', String(path));
      }
      return actual.realpath(path);
    }) as typeof actual.realpath,
  };
});

const DIGEST = `sha256:${'a'.repeat(64)}`;
const REFERENCE = `oras://registry.example/org/repo:tag@sha256:${'b'.repeat(64)}`;
const PROVENANCE = {
  reference: REFERENCE,
  digest: DIGEST,
  actor: 'alice',
  placedAt: new Date().toISOString(),
};

/** Shared-value key prefix: the service's key is `<prefix>:weights:placements`. */
const KEY_PREFIX = 'test';

/**
 * The two Redis commands the service uses. A fresh store per test is what lets services built in
 * one `it` act as replicas over one shared value — and a fresh map simulate a never-seen placement.
 */
const fakeRedis = (store: Map<string, string>): Redis =>
  ({
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    set: (key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve('OK');
    },
  }) as unknown as Redis;

interface Harness {
  service: WeightsPlacementService;
  weightsDir: string;
  events: ClusterEvent[];
  logger: { [K in keyof WeightsPlacementLogger]: Mock };
  placer: WeightsArtifactPlacer;
}

describe('WeightsPlacementService', () => {
  let root: string;
  let weightsDir: string;
  let events: ClusterEvent[];
  let logger: { [K in keyof WeightsPlacementLogger]: Mock };
  /** The shared placements value every service in one test reads and writes. */
  let store: Map<string, string>;
  /** This replica's live leadership verdict; `syncLeadership` transitions are driven explicitly. */
  let leaderValue: boolean;
  const isLeader = (): boolean => leaderValue;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sardeenz-weights-placement-'));
    weightsDir = join(root, 'weights');
    await mkdir(weightsDir);
    events = [];
    logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    store = new Map<string, string>();
    leaderValue = true;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  let seq = 0;
  const nextName = (): string => {
    seq += 1;
    return `model-${seq}`;
  };

  /** A placer that writes one file into staging, reports progress, and succeeds. */
  const succeedingPlacer = (): WeightsArtifactPlacer => ({
    place: vi.fn(async (opts: PlaceWeightsArtifactOptions) => {
      opts.onProgress(1);
      opts.onProgress(40);
      await writeFile(join(opts.stagingDir, 'config.json'), '{}');
      opts.onProgress(85);
      return { digest: DIGEST, entries: 1, bytes: 2 };
    }),
  });

  /**
   * A placer that never finishes on its own: it settles only when the job aborts, like a real
   * pull blocked on a slow registry. An already-aborted signal must reject immediately — an
   * `abort` listener added after the fact would never fire.
   */
  const hangingPlacer = (): WeightsArtifactPlacer => ({
    place: (opts) =>
      new Promise((_resolve, reject) => {
        const fail = (): void =>
          reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error('cancelled'));
        if (opts.signal.aborted) {
          fail();
          return;
        }
        opts.signal.addEventListener('abort', fail, { once: true });
      }),
  });

  const build = (
    placer: WeightsArtifactPlacer = succeedingPlacer(),
    config: Partial<WeightsPlacementConfig> = {},
    hooks?: WeightsPlacementHooks,
  ): Harness => ({
    service: new WeightsPlacementService(
      { weightsDir, timeoutSecs: 60, ...config },
      placer,
      (event) => events.push(event),
      logger,
      fakeRedis(store),
      KEY_PREFIX,
      isLeader,
      hooks,
    ),
    weightsDir,
    events,
    logger,
    placer,
  });

  /** A service over an arbitrary store/verdict, for replica and leadership scenarios. */
  const buildWith = (
    redis: Redis,
    verdict: () => boolean,
    placer: WeightsArtifactPlacer = succeedingPlacer(),
  ): WeightsPlacementService =>
    new WeightsPlacementService(
      { weightsDir, timeoutSecs: 60 },
      placer,
      (event) => events.push(event),
      logger,
      redis,
      KEY_PREFIX,
      verdict,
    );

  const sharedKey = (): string => redisKey(KEY_PREFIX, 'weights', 'placements');
  const sharedRows = (): WeightsPlacementStatus[] =>
    JSON.parse(store.get(sharedKey()) ?? '[]') as WeightsPlacementStatus[];

  const eventsOfType = (type: ClusterEventType, id?: string): ClusterEvent[] =>
    events.filter(
      (event) =>
        event.type === type &&
        (id === undefined || (event.data as { id?: string } | undefined)?.id === id),
    );

  it('start-rejects-mutable-tag refuses a tag reference before any filesystem change', async () => {
    const { service } = build();

    await expect(
      service.start({
        reference: 'oras://registry.example/org/repo:latest',
        name: 'm',
        actor: 'a',
      }),
    ).rejects.toThrow(ControlPlaneError);
    expect(await readdir(weightsDir)).toEqual([]);
  });

  it.each(['.hidden', '..', 'nested/name', 'a'.repeat(129)])(
    'start-rejects-bad-name refuses %s',
    async (name) => {
      const { service } = build();

      await expect(service.start({ reference: REFERENCE, name, actor: 'a' })).rejects.toThrow(
        /name must match/,
      );
      expect(await readdir(weightsDir)).toEqual([]);
    },
  );

  it('start-rejects-oversize-reference refuses a reference past the contract maxLength', async () => {
    const { service } = build();
    const oversize = `oras://registry.example/${'a'.repeat(2048)}@sha256:${'b'.repeat(64)}`;

    await expect(
      service.start({ reference: oversize, name: 'model-oversize-ref', actor: 'a' }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'reference must be at most 2048 characters',
    });
    expect(await readdir(weightsDir)).toEqual([]);
  });

  it('start-bad-reference-wording names the weights reference, not the catalog', async () => {
    const { service } = build();

    await expect(
      service.start({
        reference: 'oras://registry.example/org/repo:latest',
        name: 'm',
        actor: 'a',
      }),
    ).rejects.toThrow(/^Weights reference is not a digest-pinned ORAS reference/);
  });

  it('stage-then-rename promotes the staging directory with one rename', async () => {
    const { service } = build();
    const name = nextName();

    const status = await service.start({ reference: REFERENCE, name, actor: 'alice' });
    await service.settled(status.id);

    expect(status.state).toBe(WeightsPlacementState.PLACED);
    expect(status.percentComplete).toBe(100);
    expect(status.digest).toBe(DIGEST);
    expect(status.path).toBe(join(weightsDir, name));
    expect(await readFile(join(weightsDir, name, 'config.json'), 'utf8')).toBe('{}');
    expect(await readFile(join(weightsDir, name, SIDECAR), 'utf8')).toContain(DIGEST);
    expect(await readdir(join(weightsDir, STAGING_DIR))).toEqual([]);
  });

  it('sidecar-written-before-rename records the four fields inside staging', async () => {
    let observed: string | undefined;
    const hooks: WeightsPlacementHooks = {
      beforeRename: async (stagingDir, destDir) => {
        expect(stagingDir).not.toBe(destDir);
        observed = await readFile(join(stagingDir, SIDECAR), 'utf8');
      },
    };
    const { service } = build(succeedingPlacer(), {}, hooks);
    const name = nextName();

    const status = await service.start({ reference: REFERENCE, name, actor: 'alice' });
    await service.settled(status.id);

    expect(status.state).toBe(WeightsPlacementState.PLACED);
    const sidecar = JSON.parse(observed ?? '{}') as Record<string, unknown>;
    expect(Object.keys(sidecar).sort()).toEqual(['actor', 'digest', 'placedAt', 'reference']);
    expect(sidecar).toMatchObject({ reference: REFERENCE, digest: DIGEST, actor: 'alice' });
  });

  it('existing-name-409 refuses a name whose directory already exists', async () => {
    const { service } = build();
    const name = nextName();
    await mkdir(join(weightsDir, name));

    await expect(service.start({ reference: REFERENCE, name, actor: 'a' })).rejects.toMatchObject({
      statusCode: 409,
      details: { name, reason: 'directory-exists' },
    });
  });

  it('in-flight-same-name-409 refuses a second placement of the same name', async () => {
    const { service } = build(hangingPlacer());
    const name = nextName();

    const status = await service.start({ reference: REFERENCE, name, actor: 'a' });
    await expect(service.start({ reference: REFERENCE, name, actor: 'a' })).rejects.toMatchObject({
      statusCode: 409,
      details: { name, reason: 'placement-in-progress' },
    });

    await service.cancel(status.id);
    await service.settled(status.id);
  });

  it('concurrent-same-name-admits-one answers one 202 and one 409 for simultaneous submits', async () => {
    const { service } = build(hangingPlacer());
    const name = nextName();

    const settled = await Promise.all(
      [0, 1].map(() =>
        service
          .start({ reference: REFERENCE, name, actor: 'a' })
          .catch((error: unknown) => error as Error),
      ),
    );
    const accepted = settled.filter((value) => !(value instanceof Error));
    const refused = settled.filter((value) => value instanceof ControlPlaneError);

    // Check-and-claim is one synchronous block after the two FS awaits, so a single replica can
    // admit exactly one job per name; the cross-replica window is closed by the rename re-check.
    expect(accepted).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      statusCode: 409,
      details: { name, reason: 'placement-in-progress' },
    });

    const status = accepted[0] as WeightsPlacementStatus;
    await service.cancel(status.id);
    await service.settled(status.id);
  });

  it('rename-EEXIST-kept keeps a destination that appeared during the pull', async () => {
    const name = nextName();
    const hooks: WeightsPlacementHooks = {
      beforeRename: async (_stagingDir, destDir) => {
        await mkdir(destDir);
        await writeFile(join(destDir, 'preexisting.txt'), 'operator data');
      },
    };
    const { service } = build(succeedingPlacer(), {}, hooks);

    const status = await service.start({ reference: REFERENCE, name, actor: 'a' });
    await service.settled(status.id);

    expect(status.state).toBe(WeightsPlacementState.FAILED);
    expect(status.error).toMatch(/already exists/);
    expect(await readFile(join(weightsDir, name, 'preexisting.txt'), 'utf8')).toBe('operator data');
    expect(await readdir(join(weightsDir, STAGING_DIR))).toEqual([]);
  });

  it('rename-failure-removes-staging leaves no visible directory', async () => {
    const name = nextName();
    const hooks: WeightsPlacementHooks = {
      beforeRename: async (stagingDir) => {
        // Make the rename fail (ENOENT): the promotion must not fall back to a copy.
        await rm(stagingDir, { recursive: true, force: true });
      },
    };
    const { service } = build(succeedingPlacer(), {}, hooks);

    const status = await service.start({ reference: REFERENCE, name, actor: 'a' });
    await service.settled(status.id);

    expect(status.state).toBe(WeightsPlacementState.FAILED);
    expect(await readdir(weightsDir)).toEqual([STAGING_DIR]);
    expect(await readdir(join(weightsDir, STAGING_DIR))).toEqual([]);
  });

  it('cancel-removes-staging marks CANCELLED and cleans the staging directory', async () => {
    const { service } = build(hangingPlacer());
    const name = nextName();
    const status = await service.start({ reference: REFERENCE, name, actor: 'a' });

    const cancelled = await service.cancel(status.id);
    expect(cancelled.state).toBe(WeightsPlacementState.CANCELLED);
    await service.settled(status.id);

    expect(status.state).toBe(WeightsPlacementState.CANCELLED);
    expect(await readdir(weightsDir)).toEqual([STAGING_DIR]);
    expect(await readdir(join(weightsDir, STAGING_DIR))).toEqual([]);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_CANCELLED, status.id)).toHaveLength(1);
  });

  it('cancel-terminal-409 refuses to cancel a finished placement', async () => {
    const { service } = build();
    const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await service.settled(status.id);

    await expect(service.cancel(status.id)).rejects.toThrow(/placement-terminal/);
    await expect(service.cancel('missing-id')).rejects.toThrow(/not found/);
  });

  it('cancel-before-write stops a cooperative placer from promoting behind the held write', async () => {
    // A placer that ignores the abort signal and settles only when told — the last byte of a pull
    // arriving just as the cancel is queued. If cancel() awaited its write before aborting, that
    // completion would promote the directory under a row the cancel already marked CANCELLED.
    let finishPull: (() => void) | undefined;
    const placer: WeightsArtifactPlacer = {
      place: async (opts) => {
        await new Promise<void>((resolve) => {
          finishPull = resolve;
        });
        await writeFile(join(opts.stagingDir, 'config.json'), '{}');
        return { digest: DIGEST, entries: 1, bytes: 2 };
      },
    };
    let releaseWrite: () => void = () => {};
    const writeGate = new Promise<void>((resolveGate) => {
      releaseWrite = resolveGate;
    });
    let holding = false;
    let heldWriteStarted = false;
    const gatedRedis = {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: async (key: string, value: string) => {
        if (holding) {
          heldWriteStarted = true;
          await writeGate;
        }
        store.set(key, value);
        return 'OK';
      },
    } as unknown as Redis;
    const service = buildWith(gatedRedis, isLeader, placer);

    const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await vi.waitFor(() => expect(finishPull).toBeDefined());

    // Hold every write, then cancel without awaiting: the CANCELLED write parks on the gate.
    holding = true;
    const cancelling = service.cancel(status.id);
    await vi.waitFor(() => expect(heldWriteStarted).toBe(true));

    // The pull completes during the hold — exactly the window the old order lost. Regression
    // sensitivity: on the pre-fix order the promotion lands (PLACED) while the CANCELLED write is
    // still held, so wait for it before releasing. With the fix the job has already unwound on the
    // abort and the wait simply expires — nothing signals run() between its abort check and the
    // rename, hence the poll.
    finishPull?.();
    await vi
      .waitFor(() => expect(status.state).toBe(WeightsPlacementState.PLACED), {
        timeout: 100,
        interval: 10,
      })
      .catch(() => undefined);

    releaseWrite();
    await cancelling;
    await service.settled(status.id);

    expect(status.state).toBe(WeightsPlacementState.CANCELLED);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED, status.id)).toEqual([]);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_CANCELLED, status.id)).toHaveLength(1);
    expect(sharedRows().find((row) => row.id === status.id)).toMatchObject({
      state: WeightsPlacementState.CANCELLED,
    });
    // The promotion never happened, so the staging tree (and only it) was removed.
    expect(await readdir(weightsDir)).toEqual([STAGING_DIR]);
    expect(await readdir(join(weightsDir, STAGING_DIR))).toEqual([]);
  });

  it('timeout-maps-to-FAILED reports the deadline as FAILED, not CANCELLED', async () => {
    const hangingFetch = vi.fn(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const reason: unknown = init.signal?.reason;
              reject(reason instanceof Error ? reason : new Error('aborted'));
            },
            { once: true },
          );
        }),
    ) as unknown as FetchFn;
    const { service } = build(
      new WeightsArtifactService(new RegistryClient(undefined, hangingFetch)),
      { timeoutSecs: 0.01 },
    );
    const name = nextName();

    const status = await service.start({
      reference: `oras://registry.example/org/repo@sha256:${'c'.repeat(64)}`,
      name,
      actor: 'a',
    });
    await service.settled(status.id);

    expect(status.state).toBe(WeightsPlacementState.FAILED);
    expect(status.error).toMatch(/timed out after 10ms/);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, status.id)).toHaveLength(1);
    expect(await readdir(weightsDir)).toEqual([STAGING_DIR]);
  });

  it('restart-sweep-removes-stale-staging deletes only entries older than twice the timeout', async () => {
    const { service } = build();
    const staging = join(weightsDir, STAGING_DIR);
    const stale = join(staging, `dead.${'0'.repeat(8)}`);
    const fresh = join(staging, `live.${'1'.repeat(8)}`);
    await mkdir(stale, { recursive: true });
    await mkdir(fresh, { recursive: true });
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await utimes(stale, old, old);

    await service.sweepStaging();

    expect(await readdir(staging)).toEqual([`live.${'1'.repeat(8)}`]);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('restart-sweep-keeps-fresh-staging is a no-op when the staging root is absent', async () => {
    const { service } = build();
    await expect(service.sweepStaging()).resolves.toBeUndefined();
  });

  it('restart-sweep-unreadable-staging warns and skips instead of failing the boot', async () => {
    const { service } = build();
    const staging = join(weightsDir, STAGING_DIR);
    await mkdir(staging);
    fsCalls.failReaddirFor = staging;
    try {
      await expect(service.sweepStaging()).resolves.toBeUndefined();
    } finally {
      fsCalls.failReaddirFor = null;
    }

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ path: staging }),
      expect.stringMatching(/staging directory/),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('provenance-read-happy returns the recorded sidecar', async () => {
    const { service } = build();
    const name = nextName();
    await mkdir(join(weightsDir, name));
    await writeFile(join(weightsDir, name, SIDECAR), JSON.stringify(PROVENANCE));

    await expect(service.readProvenance(name)).resolves.toEqual(PROVENANCE);
  });

  it('provenance-404-missing reports no sidecar as not found', async () => {
    const { service } = build();
    await mkdir(join(weightsDir, 'operator-placed'));

    await expect(service.readProvenance('operator-placed')).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('provenance-404-unparsable never 500s on a hand-edited sidecar', async () => {
    const { service } = build();
    await mkdir(join(weightsDir, 'broken'));
    await writeFile(join(weightsDir, 'broken', SIDECAR), '{not json');

    await expect(service.readProvenance('broken')).rejects.toMatchObject({ statusCode: 404 });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('provenance-404-missing-field refuses an incomplete record', async () => {
    const { service } = build();
    await mkdir(join(weightsDir, 'partial'));
    await writeFile(
      join(weightsDir, 'partial', SIDECAR),
      JSON.stringify({ reference: REFERENCE, digest: DIGEST }),
    );

    await expect(service.readProvenance('partial')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('provenance-400-escapes-root refuses a path outside the weights root', async () => {
    const { service } = build();

    await expect(service.readProvenance('../etc')).rejects.toMatchObject({ statusCode: 400 });
    await expect(service.readProvenance('/etc')).rejects.toMatchObject({ statusCode: 400 });
  });

  it('provenance-404-on-unreadable-path reports a resolution failure as no provenance', async () => {
    const { service } = build();
    const name = 'locked';
    await mkdir(join(weightsDir, name));
    fsCalls.failRealpathFor = join(weightsDir, name);
    try {
      await expect(service.readProvenance(name)).rejects.toMatchObject({
        statusCode: 404,
        code: 'WEIGHTS_PROVENANCE_NOT_FOUND',
      });
    } finally {
      fsCalls.failRealpathFor = null;
    }

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ path: name }),
      expect.stringMatching(/provenance path/),
    );
  });

  it('list-inflight-plus-last-20-terminal returns newest first and keeps 20 terminal entries', async () => {
    const { service } = build();
    for (let index = 0; index < 22; index++) {
      const status = await service.start({
        reference: REFERENCE,
        name: nextName(),
        actor: 'a',
      });
      await service.settled(status.id);
    }

    const terminal = await service.list();
    expect(terminal).toHaveLength(20);
    expect(terminal[0]?.name).toBe(`model-${seq}`);

    const hanging = build(hangingPlacer());
    const inflight = await hanging.service.start({
      reference: REFERENCE,
      name: nextName(),
      actor: 'a',
    });
    expect((await hanging.service.list())[0]?.id).toBe(inflight.id);
    await hanging.service.cancel(inflight.id);
    await hanging.service.settled(inflight.id);
  });

  it('list-newest-first-across-states puts an older in-flight job below later terminal ones', async () => {
    const succeeding = succeedingPlacer();
    // The hang is keyed on the staging directory, which is `<name>.<uuid>`: only `slow` blocks.
    const placer: WeightsArtifactPlacer = {
      place: (opts) =>
        opts.stagingDir.includes('/slow.')
          ? new Promise((_resolve, reject) => {
              const fail = (): void =>
                reject(
                  opts.signal.reason instanceof Error ? opts.signal.reason : new Error('cancelled'),
                );
              if (opts.signal.aborted) {
                fail();
                return;
              }
              opts.signal.addEventListener('abort', fail, { once: true });
            })
          : succeeding.place(opts),
    };
    const { service } = build(placer);

    const slow = await service.start({ reference: REFERENCE, name: 'slow', actor: 'a' });
    const first = await service.start({ reference: REFERENCE, name: 'first', actor: 'a' });
    await service.settled(first.id);
    const second = await service.start({ reference: REFERENCE, name: 'second', actor: 'a' });
    await service.settled(second.id);

    // Contract: "in-flight placements plus the last 20 terminal ones, newest first" — a single
    // newest-first order, not a partition.
    expect((await service.list()).map((status) => status.name)).toEqual([
      'second',
      'first',
      'slow',
    ]);

    await service.cancel(slow.id);
    await service.settled(slow.id);
  });

  it('error-message-capped truncates a registry-authored failure before it is stored', async () => {
    const failing = build({
      place: () =>
        Promise.reject(new Error(`OCI layer media type is not accepted: ${'x'.repeat(4096)}`)),
    });
    const status = await failing.service.start({
      reference: REFERENCE,
      name: nextName(),
      actor: 'a',
    });
    await failing.service.settled(status.id);

    expect(status.state).toBe(WeightsPlacementState.FAILED);
    expect(status.error).toHaveLength(MAX_ERROR_LENGTH);
    expect(status.error?.endsWith('…')).toBe(true);
    const failed = eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, status.id)[0];
    expect((failed?.data as { error?: string } | undefined)?.error).toHaveLength(MAX_ERROR_LENGTH);
  });

  it('events-per-state emits STARTED/PROGRESS/COMPLETED and FAILED/CANCELLED exactly once', async () => {
    const { service } = build();
    const placed = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await service.settled(placed.id);

    const failing = build({
      place: () => Promise.reject(new Error('registry said no')),
    });
    const failed = await failing.service.start({
      reference: REFERENCE,
      name: nextName(),
      actor: 'a',
    });
    await failing.service.settled(failed.id);

    const hanging = build(hangingPlacer());
    const cancelled = await hanging.service.start({
      reference: REFERENCE,
      name: nextName(),
      actor: 'a',
    });
    await hanging.service.cancel(cancelled.id);
    await hanging.service.settled(cancelled.id);

    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, placed.id)).toHaveLength(1);
    expect(
      eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS, placed.id).length,
    ).toBeGreaterThan(0);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED, placed.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, failed.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, failed.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED, failed.id)).toHaveLength(0);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, cancelled.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_CANCELLED, cancelled.id)).toHaveLength(
      1,
    );
    // A capability event carries the documented data shape.
    const started = eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, placed.id)[0];
    expect(started?.data).toMatchObject({
      id: placed.id,
      name: placed.name,
      reference: REFERENCE,
      state: 'PULLING',
      percentComplete: 1,
    });
  });

  it('shared-list-visible-to-second-instance serves one value to every replica', async () => {
    const first = build();
    const placed = await first.service.start({
      reference: REFERENCE,
      name: nextName(),
      actor: 'a',
    });
    await first.service.settled(placed.id);

    const second = build();
    expect(await second.service.get(placed.id)).toEqual(placed);
    expect(await second.service.list()).toEqual(await first.service.list());
    expect((await second.service.list())[0]?.id).toBe(placed.id);

    // A replica that has never seen a placement answers empty — never another pod's boot copy.
    const cold = new Map<string, string>();
    const neverSeen = buildWith(fakeRedis(cold), isLeader);
    expect(await neverSeen.list()).toEqual([]);
    expect(await neverSeen.get(placed.id)).toBeUndefined();
    expect(cold.size).toBe(0);
  });

  it('progress-writes-never-block-and-converge reports synchronously, then lands the latest percent', async () => {
    let reportedSynchronously = false;
    const placer: WeightsArtifactPlacer = {
      place: (opts) =>
        new Promise((_resolve, reject) => {
          for (const percent of [10, 40, 60, 85]) opts.onProgress(percent);
          // Reaching this line proves no progress callback awaited Redis (the write is queued).
          reportedSynchronously = true;
          const fail = (): void =>
            reject(
              opts.signal.reason instanceof Error ? opts.signal.reason : new Error('cancelled'),
            );
          if (opts.signal.aborted) {
            fail();
            return;
          }
          opts.signal.addEventListener('abort', fail, { once: true });
        }),
    };
    const service = buildWith(fakeRedis(store), isLeader, placer);

    const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    // The queued writes converge on the last reported percent: every snapshot serializes the live
    // map when its chain task runs, so the coalesced writes all carry the newest value.
    await vi.waitFor(() =>
      expect(sharedRows().find((row) => row.id === status.id)?.percentComplete).toBe(85),
    );
    await service.cancel(status.id);
    await service.settled(status.id);

    expect(reportedSynchronously).toBe(true);
    // Ordering under a blocked chain (a queued write that must not land after a demotion) is
    // pinned by `demotion-blocks-queued-writes`; this test owns the non-blocking half.
    expect(sharedRows().find((row) => row.id === status.id)).toMatchObject({
      state: WeightsPlacementState.CANCELLED,
      percentComplete: 85,
    });
  });

  it('progress-events-follow-their-write emits after the SET, without blocking the placer', async () => {
    // Emit-time snapshots of the shared store: the re-fetch a PROGRESS event triggers must already
    // see the percent the event announces.
    const snapshots: {
      type: ClusterEventType;
      percent?: number;
      rows: WeightsPlacementStatus[];
    }[] = [];
    let releaseWrite: () => void = () => {};
    const writeGate = new Promise<void>((resolveGate) => {
      releaseWrite = resolveGate;
    });
    let holding = false;
    let heldWriteStarted = false;
    const gatedRedis = {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: async (key: string, value: string) => {
        if (holding) {
          heldWriteStarted = true;
          await writeGate;
        }
        store.set(key, value);
        return 'OK';
      },
    } as unknown as Redis;

    let reportProgress: (() => void) | undefined;
    let callbackReturned = false;
    const placer: WeightsArtifactPlacer = {
      place: (opts) =>
        new Promise((_resolve, reject) => {
          reportProgress = () => {
            opts.onProgress(40);
            // Reaching this line synchronously proves the callback did not await the held SET.
            callbackReturned = true;
          };
          const fail = (): void =>
            reject(
              opts.signal.reason instanceof Error ? opts.signal.reason : new Error('cancelled'),
            );
          if (opts.signal.aborted) {
            fail();
            return;
          }
          opts.signal.addEventListener('abort', fail, { once: true });
        }),
    };
    const service = new WeightsPlacementService(
      { weightsDir, timeoutSecs: 60 },
      placer,
      (event) => {
        events.push(event);
        snapshots.push({
          type: event.type,
          percent: (event.data as { percentComplete?: number } | undefined)?.percentComplete,
          rows: sharedRows(),
        });
      },
      logger,
      gatedRedis,
      KEY_PREFIX,
      isLeader,
    );

    const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await vi.waitFor(() => expect(reportProgress).toBeDefined());

    // Hold the write, then report: the event must wait for its own SET.
    holding = true;
    reportProgress?.();
    await vi.waitFor(() => expect(heldWriteStarted).toBe(true));
    expect(callbackReturned).toBe(true);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS, status.id)).toEqual([]);

    releaseWrite();
    await vi.waitFor(() =>
      expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS, status.id)).toHaveLength(1),
    );
    const progress = snapshots.find(
      (snapshot) => snapshot.type === ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS,
    );
    expect(progress?.percent).toBe(40);
    expect(progress?.rows.find((row) => row.id === status.id)?.percentComplete).toBe(40);

    await service.cancel(status.id);
    await service.settled(status.id);
  });

  it('progress-event-survives-a-failed-write still emits when its SET rejects', async () => {
    let failWrites = false;
    const flakyRedis = {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: (key: string, value: string) => {
        if (failWrites) return Promise.reject(new Error('redis down'));
        store.set(key, value);
        return Promise.resolve('OK');
      },
    } as unknown as Redis;
    let reportProgress: (() => void) | undefined;
    const placer: WeightsArtifactPlacer = {
      place: (opts) =>
        new Promise((_resolve, reject) => {
          reportProgress = () => opts.onProgress(70);
          const fail = (): void =>
            reject(
              opts.signal.reason instanceof Error ? opts.signal.reason : new Error('cancelled'),
            );
          if (opts.signal.aborted) {
            fail();
            return;
          }
          opts.signal.addEventListener('abort', fail, { once: true });
        }),
    };
    const service = buildWith(flakyRedis, isLeader, placer);
    const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await vi.waitFor(() => expect(reportProgress).toBeDefined());

    failWrites = true;
    reportProgress?.();
    // A Redis outage must not silence progress: the event still announces the reported percent.
    await vi.waitFor(() =>
      expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS, status.id)).toHaveLength(1),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ what: 'progress', err: 'redis down' }),
      expect.stringMatching(/Failed to write the shared weights placement status/),
    );

    failWrites = false;
    await service.cancel(status.id);
    await service.settled(status.id);
  });

  it('progress-event-payload keeps its own progress state when the placement completes at once', async () => {
    const payloads: { state?: string; percentComplete?: number }[] = [];
    const placer: WeightsArtifactPlacer = {
      place: (opts) => {
        opts.onProgress(40);
        opts.onProgress(85);
        return Promise.resolve({ digest: DIGEST, entries: 1, bytes: 2 });
      },
    };
    const service = new WeightsPlacementService(
      { weightsDir, timeoutSecs: 60 },
      placer,
      (event) => {
        events.push(event);
        if (event.type === ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS) {
          payloads.push(event.data as { state?: string; percentComplete?: number });
        }
      },
      logger,
      fakeRedis(store),
      KEY_PREFIX,
      isLeader,
    );

    const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await service.settled(status.id);

    // The placement is PLACED/100 by the time the deferred events land, yet each event still names
    // the progress step it was reported for.
    expect(status.state).toBe(WeightsPlacementState.PLACED);
    expect(payloads.map((payload) => [payload.state, payload.percentComplete])).toEqual([
      [WeightsPlacementState.PULLING, 40],
      [WeightsPlacementState.EXTRACTING, 85],
    ]);
  });

  it('write-before-publish stores the new state before its event', async () => {
    // Every event synchronously snapshots the shared store: the re-fetch an event triggers must
    // already see the state it announces.
    const snapshots: { type: ClusterEventType; id: string; rows: WeightsPlacementStatus[] }[] = [];
    const succeeding = succeedingPlacer();
    const placer: WeightsArtifactPlacer = {
      place: (opts) => {
        if (opts.stagingDir.includes('/hang.')) {
          return new Promise((_resolve, reject) => {
            // One report, then hang: a live row for the cancel path to resolve.
            opts.onProgress(55);
            const fail = (): void =>
              reject(
                opts.signal.reason instanceof Error ? opts.signal.reason : new Error('cancelled'),
              );
            if (opts.signal.aborted) {
              fail();
              return;
            }
            opts.signal.addEventListener('abort', fail, { once: true });
          });
        }
        if (opts.stagingDir.includes('/boom.'))
          return Promise.reject(new Error('registry said no'));
        return succeeding.place(opts);
      },
    };
    const service = new WeightsPlacementService(
      { weightsDir, timeoutSecs: 60 },
      placer,
      (event) => {
        events.push(event);
        snapshots.push({
          type: event.type,
          id: (event.data as { id?: string } | undefined)?.id ?? '',
          rows: sharedRows(),
        });
      },
      logger,
      fakeRedis(store),
      KEY_PREFIX,
      isLeader,
    );
    const snapshotFor = (
      type: ClusterEventType,
      id: string,
    ): WeightsPlacementStatus[] | undefined =>
      snapshots.find((snapshot) => snapshot.type === type && snapshot.id === id)?.rows;

    const placed = await service.start({ reference: REFERENCE, name: 'placed-model', actor: 'a' });
    await service.settled(placed.id);
    expect(
      snapshotFor(ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED, placed.id)?.find(
        (row) => row.id === placed.id,
      ),
    ).toMatchObject({ state: WeightsPlacementState.PLACED, percentComplete: 100 });

    const cancelled = await service.start({ reference: REFERENCE, name: 'hang', actor: 'a' });
    // PROGRESS is fire-and-forget so the placer never blocks on Redis; the converged value is all
    // this test needs (`progress-events-follow-their-write` pins the event/ SET ordering).
    await vi.waitFor(() =>
      expect(sharedRows().find((row) => row.id === cancelled.id)?.percentComplete).toBe(55),
    );
    await service.cancel(cancelled.id);
    await service.settled(cancelled.id);
    expect(
      snapshotFor(ClusterEventType.WEIGHTS_PLACEMENT_CANCELLED, cancelled.id)?.find(
        (row) => row.id === cancelled.id,
      )?.state,
    ).toBe(WeightsPlacementState.CANCELLED);

    const failed = await service.start({ reference: REFERENCE, name: 'boom', actor: 'a' });
    await service.settled(failed.id);
    expect(
      snapshotFor(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, failed.id)?.find(
        (row) => row.id === failed.id,
      ),
    ).toMatchObject({ state: WeightsPlacementState.FAILED, error: 'registry said no' });
  });

  it('start-write-failure-rolls-back leaks no status and leaves no job running', async () => {
    let failNext = true;
    const flakyRedis = {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: (key: string, value: string) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error('redis down'));
        }
        store.set(key, value);
        return Promise.resolve('OK');
      },
    } as unknown as Redis;
    const service = buildWith(flakyRedis, isLeader);
    const name = nextName();

    await expect(service.start({ reference: REFERENCE, name, actor: 'a' })).rejects.toMatchObject({
      statusCode: 503,
      code: 'PLACEMENT_FAILED',
    });

    expect(await service.list()).toEqual([]);
    expect(await readdir(join(weightsDir, STAGING_DIR))).toEqual([]);
    // No STARTED event: the failed attempt published nothing, so the dashboard never saw a job.
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED)).toHaveLength(0);

    // The name is free again — no leaked in-flight entry refused the retry.
    const retried = await service.start({ reference: REFERENCE, name, actor: 'a' });
    await service.settled(retried.id);
    expect(retried.state).toBe(WeightsPlacementState.PLACED);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, retried.id)).toHaveLength(1);
  });

  it('start-gate-closed-mid-flight answers the retryable NOT_LEADER', async () => {
    // The Lease flips between the route's check and the chained SET: the SET observes the flip.
    const closingRedis = {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: () => {
        leaderValue = false;
        return Promise.reject(new Error('not the leader'));
      },
    } as unknown as Redis;
    const service = buildWith(closingRedis, isLeader);

    await expect(
      service.start({ reference: REFERENCE, name: nextName(), actor: 'a' }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'NOT_LEADER' });

    // Nothing registered, shared or published: the placement never ran, so the dashboard retries
    // it against the new leader instead of showing a permanent-looking failure.
    expect(store.size).toBe(0);
    expect(await service.list()).toEqual([]);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED)).toHaveLength(0);
    expect(await readdir(join(weightsDir, STAGING_DIR))).toEqual([]);
  });

  it('start-on-follower-503 refuses before touching the weights claim', async () => {
    leaderValue = false;
    const { service } = build();

    await expect(
      service.start({ reference: REFERENCE, name: nextName(), actor: 'a' }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'NOT_LEADER' });
    expect(await readdir(weightsDir)).toEqual([]);
    expect(store.size).toBe(0);
  });

  it('completed-write-failure-keeps-PLACED warns instead of relabelling the result FAILED', async () => {
    const placedWriteFails = {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: (key: string, value: string) => {
        const rows = JSON.parse(value) as WeightsPlacementStatus[];
        // Only the terminal PLACED write fails; STARTED and PROGRESS land normally.
        if (rows.some((row) => row.state === WeightsPlacementState.PLACED)) {
          return Promise.reject(new Error('redis down'));
        }
        store.set(key, value);
        return Promise.resolve('OK');
      },
    } as unknown as Redis;
    const service = buildWith(placedWriteFails, isLeader);
    const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await service.settled(status.id);

    // The promotion happened on disk: a failed status write is logged, never thrown — a throw would
    // fall into run()'s catch and publish a FAILED for a directory that is actually placed.
    expect(status.state).toBe(WeightsPlacementState.PLACED);
    expect(status.percentComplete).toBe(100);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED, status.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, status.id)).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ what: 'completed', err: 'redis down' }),
      expect.stringMatching(/Failed to write the shared weights placement status/),
    );
  });

  it('retention-keeps-in-flight-rows trims only terminal rows', async () => {
    const succeeding = succeedingPlacer();
    const placer: WeightsArtifactPlacer = {
      place: (opts) =>
        opts.stagingDir.includes('/slow-')
          ? new Promise((_resolve, reject) => {
              const fail = (): void =>
                reject(
                  opts.signal.reason instanceof Error ? opts.signal.reason : new Error('cancelled'),
                );
              if (opts.signal.aborted) {
                fail();
                return;
              }
              opts.signal.addEventListener('abort', fail, { once: true });
            })
          : succeeding.place(opts),
    };
    const { service } = build(placer);
    for (let index = 0; index < 22; index++) {
      const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
      await service.settled(status.id);
    }

    const slowA = await service.start({ reference: REFERENCE, name: 'slow-a', actor: 'a' });
    const slowB = await service.start({ reference: REFERENCE, name: 'slow-b', actor: 'a' });

    const rows = await service.list();
    expect(rows).toHaveLength(22);
    expect(rows.slice(0, 2).map((status) => status.name)).toEqual(['slow-b', 'slow-a']);
    expect(rows.filter((status) => status.state === WeightsPlacementState.PLACED)).toHaveLength(20);
    expect(sharedRows()).toHaveLength(22);

    await service.cancel(slowA.id);
    await service.cancel(slowB.id);
    await service.settled(slowA.id);
    await service.settled(slowB.id);
  });

  it('malformed-shared-value-reads-empty never 500s and is rewritten by the next write', async () => {
    const { service } = build();
    for (const raw of ['{not json', '{}', '[{"id":1}]']) {
      store.set(sharedKey(), raw);
      await expect(service.list()).resolves.toEqual([]);
      await expect(service.get('anything')).resolves.toBeUndefined();
    }

    const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await service.settled(status.id);

    expect(sharedRows()).toEqual([status]);
  });

  it('shared-read-failure-propagates surfaces a Redis outage instead of an empty list', async () => {
    const downRedis = {
      get: () => Promise.reject(new Error('redis down')),
      set: () => Promise.reject(new Error('redis down')),
    } as unknown as Redis;
    const service = buildWith(downRedis, isLeader);

    // An outage must never read as "no placements": that would show an empty table and a vanished
    // history, so the error propagates and the route answers a loud 500.
    await expect(service.list()).rejects.toThrow(/redis down/);
    await expect(service.get('anything')).rejects.toThrow(/redis down/);
  });

  it('promotion-resolves-non-terminal resolves interrupted rows and keeps live local jobs', async () => {
    const stale: WeightsPlacementStatus = {
      id: 'interrupted-1',
      name: 'stale',
      reference: REFERENCE,
      state: WeightsPlacementState.PULLING,
      percentComplete: 42,
      startedAt: '2026-12-01T00:00:00.000Z',
    };
    store.set(sharedKey(), JSON.stringify([stale]));

    const promoted = build();
    await promoted.service.syncLeadership(true);

    expect(await promoted.service.get('interrupted-1')).toMatchObject({
      state: WeightsPlacementState.FAILED,
      error: LEADER_CHANGE_ERROR,
      percentComplete: 42,
    });
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, 'interrupted-1')).toHaveLength(
      1,
    );
    const rewritten = sharedRows();
    expect(rewritten[0]).toMatchObject({
      id: 'interrupted-1',
      state: WeightsPlacementState.FAILED,
      error: LEADER_CHANGE_ERROR,
    });
    expect(rewritten[0]?.finishedAt).toEqual(expect.any(String));
    // The resolution is shared: any replica reads FAILED afterwards.
    const replica = build();
    expect(await replica.service.list()).toEqual(rewritten);

    // Promotion over an empty value: nothing to resolve, nothing published, not a throw.
    store.clear();
    const beforeEmpty = events.length;
    const empty = build();
    await expect(empty.service.syncLeadership(true)).resolves.toBeUndefined();
    expect(events.slice(beforeEmpty)).toEqual([]);
    expect(await empty.service.list()).toEqual([]);

    // Terminal history is adopted verbatim (it survives a restart / leader change).
    const done: WeightsPlacementStatus = {
      id: 'done-1',
      name: 'done',
      reference: REFERENCE,
      state: WeightsPlacementState.PLACED,
      percentComplete: 100,
      startedAt: '2026-12-01T00:00:00.000Z',
      finishedAt: '2026-12-01T00:01:00.000Z',
    };
    store.set(sharedKey(), JSON.stringify([done]));
    const terminalOnly = build();
    await terminalOnly.service.syncLeadership(true);
    expect(await terminalOnly.service.get('done-1')).toEqual(done);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, 'done-1')).toHaveLength(0);

    // A job this leader itself started is never resolved by its own adoption.
    store.clear();
    const leader = build(hangingPlacer());
    const live = await leader.service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    const beforeAdoption = events.length;
    await leader.service.syncLeadership(true);
    expect(await leader.service.get(live.id)).toMatchObject({
      id: live.id,
      state: WeightsPlacementState.PULLING,
    });
    expect(events.slice(beforeAdoption)).toEqual([]);

    await leader.service.cancel(live.id);
    await leader.service.settled(live.id);
  });

  it('promotion-read-failure-keeps-the-write-gate-closed retries instead of clobbering', async () => {
    // Production boot shape: the election has not started, so the verdict is false at build time.
    let verdict = false;
    const failingGet = {
      get: () => Promise.reject(new Error('redis down')),
      set: (key: string, value: string) => {
        store.set(key, value);
        return Promise.resolve('OK');
      },
    } as unknown as Redis;
    const service = buildWith(failingGet, () => verdict);

    // The Lease is won, but adoption cannot read the shared ledger: the gate must stay shut.
    verdict = true;
    await expect(service.syncLeadership(true)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'redis down' }),
      expect.stringMatching(/will retry/),
    );

    // Verdict-true, epoch-unadopted: opening the gate here would let this process persist its
    // local-only ledger over the shared history the new leader is about to own.
    await expect(
      service.start({ reference: REFERENCE, name: nextName(), actor: 'a' }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'NOT_LEADER' });
    expect(store.size).toBe(0);
    expect(await readdir(weightsDir)).toEqual([]);
  });

  it('adopted-leader-repairs-a-clobbered-shared-row without republishing', async () => {
    const clobbered: WeightsPlacementStatus = {
      id: 'interrupted-2',
      name: 'stale',
      reference: REFERENCE,
      state: WeightsPlacementState.PULLING,
      percentComplete: 42,
      startedAt: '2026-12-01T00:00:00.000Z',
    };
    store.set(sharedKey(), JSON.stringify([clobbered]));

    const leader = build();
    await leader.service.syncLeadership(true);
    expect(sharedRows()[0]).toMatchObject({
      id: 'interrupted-2',
      state: WeightsPlacementState.FAILED,
      error: LEADER_CHANGE_ERROR,
    });
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, 'interrupted-2')).toHaveLength(
      1,
    );

    // A stale leader's in-flight SET lands after the adoption (its lease-renew blindness window).
    store.set(sharedKey(), JSON.stringify([clobbered]));
    await leader.service.syncLeadership(true);

    expect(sharedRows()).toEqual([
      expect.objectContaining({
        id: 'interrupted-2',
        state: WeightsPlacementState.FAILED,
        error: LEADER_CHANGE_ERROR,
        finishedAt: expect.any(String) as string,
      }),
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ what: 'reconcile' }),
      expect.stringMatching(/diverged from the leader ledger; repairing/),
    );
    // Resolved and published at adoption: the repair must not duplicate that FAILED event.
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, 'interrupted-2')).toHaveLength(
      1,
    );
  });

  it('adopted-leader-reconcile-read-failure-warns instead of throwing', async () => {
    let readsFail = false;
    const flakyRedis = {
      get: (key: string) =>
        readsFail
          ? Promise.reject(new Error('redis down'))
          : Promise.resolve(store.get(key) ?? null),
      set: (key: string, value: string) => {
        store.set(key, value);
        return Promise.resolve('OK');
      },
    } as unknown as Redis;
    const service = buildWith(flakyRedis, isLeader);
    await service.syncLeadership(true); // adopts the empty ledger

    readsFail = true;
    await expect(service.syncLeadership(true)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: 'redis down' }),
      expect.stringMatching(/will retry/),
    );

    // The outage healed: the next tick compares again and leaves the converged value untouched.
    readsFail = false;
    const before = store.get(sharedKey());
    await expect(service.syncLeadership(true)).resolves.toBeUndefined();
    expect(store.get(sharedKey())).toBe(before);
  });

  it('reconcile-leaves-an-expired-ledger-alone instead of resurrecting it', async () => {
    let setCalls = 0;
    const recordingRedis = {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: (key: string, value: string) => {
        setCalls += 1;
        store.set(key, value);
        return Promise.resolve('OK');
      },
    } as unknown as Redis;
    const service = buildWith(recordingRedis, isLeader);
    const placed = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await service.settled(placed.id);
    await service.syncLeadership(true); // adopts the shared ledger; local history is the truth
    expect(sharedRows()).toHaveLength(1);

    // The 24 h TTL fires while the leader still holds its retained history.
    store.delete(sharedKey());
    const before = setCalls;
    await service.syncLeadership(true);

    // An absent key is "expired", never a stale-leader clobber (a clobber always SETs): repairing
    // it would bring the retained history back to life with a fresh TTL.
    expect(setCalls).toBe(before);
    expect(store.has(sharedKey())).toBe(false);

    // The next write restores the value and the service keeps working.
    const next = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await service.settled(next.id);
    expect(store.has(sharedKey())).toBe(true);
  });

  it('demotion-blocks-queued-writes aborts local jobs without writing or publishing', async () => {
    let reportProgress: ((percent: number) => void) | undefined;
    const placer: WeightsArtifactPlacer = {
      place: (opts) =>
        new Promise((_resolve, reject) => {
          reportProgress = (percent) => opts.onProgress(percent);
          const fail = (): void =>
            reject(
              opts.signal.reason instanceof Error ? opts.signal.reason : new Error('cancelled'),
            );
          if (opts.signal.aborted) {
            fail();
            return;
          }
          opts.signal.addEventListener('abort', fail, { once: true });
        }),
    };
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolveGate) => {
      releaseGate = resolveGate;
    });
    let holding = false;
    const setValues: string[] = [];
    const gatedRedis = {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: async (key: string, value: string) => {
        setValues.push(value);
        if (holding) await gate;
        store.set(key, value);
        return 'OK';
      },
    } as unknown as Redis;
    const service = buildWith(gatedRedis, isLeader, placer);

    const status = await service.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await vi.waitFor(() => expect(reportProgress).toBeDefined());

    // Park a progress write on the fake's gate and queue another behind it.
    holding = true;
    reportProgress?.(10);
    reportProgress?.(40);
    await vi.waitFor(() => expect(setValues).toHaveLength(2));
    const setsBeforeDemotion = setValues.length;

    leaderValue = false;
    const sync = service.syncLeadership(false);
    releaseGate();
    await sync;
    await service.settled(status.id);

    // The queued write observed the flipped gate: nothing reached Redis after the demotion.
    expect(setValues).toHaveLength(setsBeforeDemotion);
    expect(status).toMatchObject({
      state: WeightsPlacementState.FAILED,
      error: LEADER_CHANGE_ERROR,
    });
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, status.id)).toEqual([]);
    // The shared row keeps whatever the new leader owns: this process never wrote its FAILED view.
    expect(sharedRows()[0]).toMatchObject({
      id: status.id,
      state: WeightsPlacementState.PULLING,
    });
  });

  it('shared-payload-matches-contract-shape stores the contract objects with the 24 h TTL', async () => {
    const setCalls: { key: string; value: string; args: unknown[] }[] = [];
    const recordingRedis = {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: (key: string, value: string, ...args: unknown[]) => {
        store.set(key, value);
        setCalls.push({ key, value, args });
        return Promise.resolve('OK');
      },
    } as unknown as Redis;

    // An in-flight row carries exactly the six required fields; optionals appear only when set.
    const hanging = buildWith(recordingRedis, isLeader, hangingPlacer());
    const inflight = await hanging.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    const inflightRows = sharedRows();
    expect(inflightRows).toEqual([inflight]);
    expect(Object.keys(inflightRows[0] ?? {}).sort()).toEqual([
      'id',
      'name',
      'percentComplete',
      'reference',
      'startedAt',
      'state',
    ]);
    await hanging.cancel(inflight.id);
    await hanging.settled(inflight.id);

    const placing = buildWith(recordingRedis, isLeader);
    const placed = await placing.start({ reference: REFERENCE, name: nextName(), actor: 'a' });
    await placing.settled(placed.id);
    expect(sharedRows()).toEqual([placed]);

    expect(setCalls.length).toBeGreaterThan(0);
    for (const call of setCalls) {
      expect(call.key).toBe(sharedKey());
      expect(call.args).toEqual(['EX', PLACEMENTS_TTL_SECS]);
    }
  });
});
