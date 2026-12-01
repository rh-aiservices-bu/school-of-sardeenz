// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Response } from 'undici';

import { ControlPlaneError } from '../../errors.js';
import type { ClusterEvent } from '../cluster-events.js';
import { ClusterEventType, WeightsPlacementState } from '@sardeenz/types';
import { RegistryClient, type FetchFn } from '../oci-registry.js';
import { WeightsArtifactService } from '../weights-artifact.js';
import {
  SIDECAR,
  STAGING_DIR,
  WeightsPlacementService,
  type WeightsPlacementConfig,
  type WeightsPlacementHooks,
  type WeightsPlacementLogger,
} from '../weights-placement.js';
import type { PlaceWeightsArtifactOptions, WeightsArtifactPlacer } from '../weights-artifact.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const REFERENCE = `oras://registry.example/org/repo:tag@sha256:${'b'.repeat(64)}`;
const PROVENANCE = { reference: REFERENCE, digest: DIGEST, actor: 'alice', placedAt: new Date().toISOString() };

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

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sardeenz-weights-placement-'));
    weightsDir = join(root, 'weights');
    await mkdir(weightsDir);
    events = [];
    logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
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
      hooks,
    ),
    weightsDir,
    events,
    logger,
    placer,
  });

  const eventsOfType = (type: ClusterEventType, id?: string): ClusterEvent[] =>
    events.filter(
      (event) =>
        event.type === type &&
        (id === undefined || (event.data as { id?: string } | undefined)?.id === id),
    );

  it('start-rejects-mutable-tag refuses a tag reference before any filesystem change', async () => {
    const { service } = build();

    await expect(
      service.start({ reference: 'oras://registry.example/org/repo:latest', name: 'm', actor: 'a' }),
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

    service.cancel(status.id);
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

    const cancelled = service.cancel(status.id);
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

    expect(() => service.cancel(status.id)).toThrow(/placement-terminal/);
    expect(() => service.cancel('missing-id')).toThrow(/not found/);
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

    const terminal = service.list();
    expect(terminal).toHaveLength(20);
    expect(terminal[0]?.name).toBe(`model-${seq}`);

    const hanging = build(hangingPlacer());
    const inflight = await hanging.service.start({
      reference: REFERENCE,
      name: nextName(),
      actor: 'a',
    });
    expect(hanging.service.list()[0]?.id).toBe(inflight.id);
    hanging.service.cancel(inflight.id);
    await hanging.service.settled(inflight.id);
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
    hanging.service.cancel(cancelled.id);
    await hanging.service.settled(cancelled.id);

    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, placed.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS, placed.id).length).toBeGreaterThan(0);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED, placed.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, failed.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_FAILED, failed.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED, failed.id)).toHaveLength(0);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_STARTED, cancelled.id)).toHaveLength(1);
    expect(eventsOfType(ClusterEventType.WEIGHTS_PLACEMENT_CANCELLED, cancelled.id)).toHaveLength(1);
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
});
