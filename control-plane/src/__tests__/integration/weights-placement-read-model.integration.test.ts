// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ClusterEventType, WeightsPlacementState } from '@sardeenz/types';
import type { ControlPlaneComponents } from '@sardeenz/types';

import { redisKey } from '../../clients/redis.js';
import {
  LEADER_CHANGE_ERROR,
  PLACEMENTS_TTL_SECS,
  WeightsPlacementService,
  type WeightsPlacementLogger,
} from '../../services/weights-placement.js';
import type {
  PlacedWeightsArtifact,
  WeightsArtifactPlacer,
} from '../../services/weights-artifact.js';
import {
  canConnect,
  createHarness,
  createReplicaHarness,
  type LeaderCell,
  type TestHarness,
} from './helpers/harness.js';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

const AVAILABLE = await canConnect();

const DIGEST = `sha256:${'c'.repeat(64)}`;
const REFERENCE = `oras://registry.example/org/repo:tag@sha256:${'d'.repeat(64)}`;

const silentLogger: WeightsPlacementLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * A placer that behaves like a fast registry pull — one file into staging, one progress report —
 * except for `hang-model`, which stays PULLING until the job is aborted (a live row to hand over).
 */
const placer = (): WeightsArtifactPlacer => ({
  place: (opts) => {
    if (opts.stagingDir.includes('/hang-model.')) {
      return new Promise<PlacedWeightsArtifact>((_resolve, reject) => {
        const fail = (): void =>
          reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error('cancelled'));
        if (opts.signal.aborted) {
          fail();
          return;
        }
        opts.signal.addEventListener('abort', fail, { once: true });
      });
    }
    const work = async (): Promise<PlacedWeightsArtifact> => {
      opts.onProgress(50);
      await writeFile(join(opts.stagingDir, 'blob.bin'), 'weights');
      return { digest: DIGEST, entries: 1, bytes: 7 };
    };
    return work();
  },
});

/**
 * #406: the placements status store is one shared Redis value. Two live replicas sharing one
 * Redis (the #329 standby shape: independent connections, one key prefix) must serve identical
 * rows, and a leader change must resolve the old leader's in-flight row instead of losing it.
 */
describe.skipIf(!AVAILABLE)('Weights placement — shared read model integration (#406)', () => {
  let harness: TestHarness;
  /** The second replica: its own connections, its own leader cell, the same key prefix. */
  let replica: TestHarness;
  let weightsDir: string;
  let eventsA: ClusterEvent[];
  let eventsB: ClusterEvent[];

  const key = (): string => redisKey(harness.keyPrefix, 'weights', 'placements');

  const buildService = (
    redis: TestHarness['redis'],
    cell: LeaderCell,
    events: ClusterEvent[],
  ): WeightsPlacementService =>
    new WeightsPlacementService(
      { weightsDir, timeoutSecs: 60 },
      placer(),
      (event) => events.push(event),
      silentLogger,
      redis,
      harness.keyPrefix,
      () => cell.value,
    );

  beforeEach(async () => {
    harness = createHarness();
    await harness.setup();
    replica = await createReplicaHarness(harness, { value: false });
    weightsDir = await mkdtemp(join(tmpdir(), 'sardeenz-weights-shared-'));
    eventsA = [];
    eventsB = [];
  });

  afterEach(async () => {
    await replica.teardown();
    await harness.teardown();
    await rm(weightsDir, { recursive: true, force: true });
  });

  it('A-start-and-completion-visible-on-B', async () => {
    const serviceA = buildService(harness.redis, harness.leader, eventsA);
    const serviceB = buildService(replica.redis, replica.leader, eventsB);
    await serviceA.syncLeadership(true);

    const status = await serviceA.start({
      reference: REFERENCE,
      name: 'replica-model',
      actor: 'a',
    });
    await serviceA.settled(status.id);

    // Row-for-row identical, order included: one value, two readers.
    expect(await serviceB.list()).toEqual(await serviceA.list());
    expect(await serviceB.get(status.id)).toEqual(status);
    expect((await serviceB.get(status.id))?.state).toBe(WeightsPlacementState.PLACED);
    // The follower wrote nothing: its own verdict never let it.
    expect(eventsB).toEqual([]);
  });

  it('retention-on-shared-value', async () => {
    const serviceA = buildService(harness.redis, harness.leader, eventsA);
    const serviceB = buildService(replica.redis, replica.leader, eventsB);
    await serviceA.syncLeadership(true);

    for (let index = 0; index < 22; index++) {
      const status = await serviceA.start({ reference: REFERENCE, name: `m-${index}`, actor: 'a' });
      await serviceA.settled(status.id);
    }

    const rowsA = await serviceA.list();
    const rowsB = await serviceB.list();
    expect(rowsA).toHaveLength(20);
    expect(rowsB).toEqual(rowsA);
    expect(rowsB[0]?.name).toBe('m-21');
  });

  it('promotion-resolves-interrupted', async () => {
    const serviceA = buildService(harness.redis, harness.leader, eventsA);
    const serviceB = buildService(replica.redis, replica.leader, eventsB);
    await serviceA.syncLeadership(true);

    const interrupted = await serviceA.start({
      reference: REFERENCE,
      name: 'hang-model',
      actor: 'a',
    });
    expect((await serviceB.get(interrupted.id))?.state).toBe(WeightsPlacementState.PULLING);

    // A dies (its process, not its Redis row); B wins the Lease and adopts the shared ledger.
    replica.leader.value = true;
    await serviceB.syncLeadership(true);

    const resolved = await serviceB.get(interrupted.id);
    expect(resolved).toMatchObject({
      id: interrupted.id,
      state: WeightsPlacementState.FAILED,
      error: LEADER_CHANGE_ERROR,
    });
    expect(resolved?.finishedAt).toEqual(expect.any(String));
    expect((await serviceB.list()).some((row) => row.state === WeightsPlacementState.PULLING)).toBe(
      false,
    );
    // Exactly one FAILED event for the resolved row, published by the new leader.
    expect(
      eventsB.filter(
        (event) =>
          event.type === ClusterEventType.WEIGHTS_PLACEMENT_FAILED &&
          (event.data as { id?: string } | undefined)?.id === interrupted.id,
      ),
    ).toHaveLength(1);
    // A is a simulated death: nothing aborts its job here, so its leader cell stays true and its
    // placer promise stays pending (a real death ends the process). Case 5 is the write-suppression
    // proof: it flips A's cell false and shows the demoted process leaves B's value untouched.
    // The dead leader wrote nothing new: its own abort is local-only (asserted in the next case).
    expect(eventsA.map((event) => event.type)).toEqual([
      ClusterEventType.WEIGHTS_PLACEMENT_STARTED,
    ]);
  });

  it('ttl-refreshed-and-expiry-reads-absent', async () => {
    const serviceA = buildService(harness.redis, harness.leader, eventsA);
    const serviceB = buildService(replica.redis, replica.leader, eventsB);
    await serviceA.syncLeadership(true);

    const status = await serviceA.start({ reference: REFERENCE, name: 'ttl-model', actor: 'a' });
    await serviceA.settled(status.id);

    const ttl = await harness.redis.ttl(key());
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(PLACEMENTS_TTL_SECS);

    // An expired value reads as absent on every replica — never an error, never PULLING forever.
    await harness.redis.pexpire(key(), 1);
    await delay(20);
    expect(await harness.redis.exists(key())).toBe(0);
    await expect(serviceA.list()).resolves.toEqual([]);
    await expect(serviceB.list()).resolves.toEqual([]);
    expect(await serviceB.get(status.id)).toBeUndefined();
  });

  it('demoted-instance-does-not-overwrite', async () => {
    const serviceA = buildService(harness.redis, harness.leader, eventsA);
    const serviceB = buildService(replica.redis, replica.leader, eventsB);
    await serviceA.syncLeadership(true);

    const interrupted = await serviceA.start({
      reference: REFERENCE,
      name: 'hang-model',
      actor: 'a',
    });
    replica.leader.value = true;
    await serviceB.syncLeadership(true);
    const rawBefore = await harness.redis.get(key());
    expect(rawBefore).toContain(LEADER_CHANGE_ERROR);

    // The old leader notices it lost the Lease: it resolves its job locally and writes nothing.
    // This is case 3's simulated death actually resolved, and the write-suppression proof.
    harness.leader.value = false;
    await serviceA.syncLeadership(false);
    await serviceA.settled(interrupted.id);

    expect(await harness.redis.get(key())).toBe(rawBefore);
    expect(interrupted).toMatchObject({
      state: WeightsPlacementState.FAILED,
      error: LEADER_CHANGE_ERROR,
    });
    expect(
      eventsA.filter((event) => event.type === ClusterEventType.WEIGHTS_PLACEMENT_FAILED),
    ).toEqual([]);
  });
});
