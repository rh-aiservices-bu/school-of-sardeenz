import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { ClusterEventType, RebalancingMode } from '@sardeenz/types';
import type { ControlPlaneComponents } from '@sardeenz/types';

import { ClusterEventPublisher } from '../../services/cluster-events.js';
import { RebalancingSettingsService } from '../../services/rebalancing-settings.js';
import { SettingsRepository } from '../../services/settings-repository.js';
import type { RouteDeps } from '../../routes/deps.js';
import { buildApiApp, canConnect, createHarness, createReplicaHarness } from './helpers/harness.js';
import type { TestHarness } from './helpers/harness.js';

const AVAILABLE = await canConnect();

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

// Service token for the attribution test: x-sardeenz-actor is honoured only on a
// service-token-authenticated request (utils/audit-log.ts, ADR-035).
const API_TOKEN = 'integration-test-service-token';
const AUTH = { authorization: `Bearer ${API_TOKEN}` };

const silentLogger = { warn: () => undefined, error: () => undefined };

async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('waitFor timed out');
}

describe.skipIf(!AVAILABLE)(
  'Rebalancing settings integration (#417: runtime settings store)',
  () => {
    let harness: TestHarness;

    beforeEach(async () => {
      harness = createHarness();
      await harness.setup();
    });

    afterEach(async () => {
      await harness?.teardown();
    });

    const get = async (app: FastifyInstance): Promise<{ status: number; body: unknown }> => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/rebalancing', headers: AUTH });
      return { status: res.statusCode, body: res.json() };
    };

    it('fresh database: GET reads off/default and nothing is written at boot', async () => {
      const app = await buildApiApp(harness);
      try {
        const { status, body } = await get(app);
        expect(status).toBe(200);
        expect((body as { settings: unknown }).settings).toEqual({
          mode: 'off',
          source: 'default',
        });
        const count = await harness.db.query('SELECT count(*)::int AS n FROM settings');
        expect((count.rows[0] as { n: number }).n).toBe(0);
      } finally {
        await app.close();
      }
    });

    it('SARDEENZ_REBALANCE_DEFAULT_MODE=advisory is the default until a row is stored', async () => {
      const service = new RebalancingSettingsService(
        new SettingsRepository(harness.db),
        RebalancingMode.advisory,
        silentLogger,
      );
      const app = await buildApiApp(harness, { rebalancingSettings: service });
      try {
        const { status, body } = await get(app);
        expect(status).toBe(200);
        expect((body as { settings: unknown }).settings).toEqual({
          mode: 'advisory',
          source: 'default',
        });
      } finally {
        await app.close();
      }
    });

    it('a PUT on one replica graph is read back on the other, with its actor, and emits events', async () => {
      const replica = await createReplicaHarness(harness);
      const events: ClusterEvent[] = [];
      const unsubscribe = await harness.subscribeClusterEvents((event) => events.push(event));
      const publisherA = new ClusterEventPublisher(harness.redis, harness.keyPrefix);
      const publisherB = new ClusterEventPublisher(replica.redis, harness.keyPrefix);
      const createNotification = vi.fn(() => Promise.resolve());
      const appA = await buildApiApp(
        harness,
        {
          clusterEvents: publisherA,
          notifications: { createNotification } as unknown as RouteDeps['notifications'],
        },
        { apiToken: API_TOKEN },
      );
      const appB = await buildApiApp(
        replica,
        {
          clusterEvents: publisherB,
          leaderElection: {
            isLeader: false,
            consecutiveLeaseFailures: 0,
          } as unknown as RouteDeps['leaderElection'],
        },
        { apiToken: API_TOKEN },
      );
      try {
        const put = await appA.inject({
          method: 'PUT',
          url: '/api/v1/rebalancing/mode',
          headers: { ...AUTH, 'x-sardeenz-actor': 'alice' },
          payload: { mode: 'automatic' },
        });
        expect(put.statusCode).toBe(200);

        const onB = (await get(appB)).body as {
          settings: { mode: string; source: string; updatedBy: string; updatedAt: string };
        };
        expect(onB.settings.mode).toBe('automatic');
        expect(onB.settings.source).toBe('stored');
        expect(onB.settings.updatedBy).toBe('alice');
        expect(Number.isNaN(Date.parse(onB.settings.updatedAt))).toBe(false);

        // A follower serves the write too (not leader-gated), and the leader sees it.
        const putB = await appB.inject({
          method: 'PUT',
          url: '/api/v1/rebalancing/mode',
          headers: AUTH,
          payload: { mode: 'off' },
        });
        expect(putB.statusCode).toBe(200);
        const onA = (await get(appA)).body as { settings: { mode: string; source: string } };
        expect(onA.settings).toMatchObject({ mode: 'off', source: 'stored' });

        await waitFor(
          () =>
            events.filter((e) => e.type === ClusterEventType.REBALANCE_STATE_CHANGED).length >= 2,
        );
        const changed = events.filter((e) => e.type === ClusterEventType.REBALANCE_STATE_CHANGED);
        expect(changed).toHaveLength(2);
        for (const event of changed) {
          expect((event.data as { reason?: string } | undefined)?.reason).toBe('mode-changed');
        }
        // One notification for the PUT served by app A (app B uses the harness default).
        expect(createNotification).toHaveBeenCalledTimes(1);
      } finally {
        await unsubscribe();
        await appB.close();
        await appA.close();
        await replica.teardown();
      }
    });

    it('an invalid stored row reads as the default without failing the request', async () => {
      await harness.db.query(
        `INSERT INTO settings (key, value) VALUES ('rebalancing.mode', '{"mode":"sideways"}')`,
      );
      const app = await buildApiApp(harness);
      try {
        const { status, body } = await get(app);
        expect(status).toBe(200);
        expect((body as { settings: unknown }).settings).toEqual({
          mode: 'off',
          source: 'default',
        });
      } finally {
        await app.close();
      }
    });

    it('Postgres unreachable: the tick read rejects (the tick freezes) and the API answers 503 DATABASE_ERROR', async () => {
      const deadPool = new pg.Pool({
        connectionString: 'postgresql://x:x@127.0.0.1:1/x',
        connectionTimeoutMillis: 500,
      });
      deadPool.on('error', () => undefined);
      const service = new RebalancingSettingsService(
        new SettingsRepository(deadPool),
        RebalancingMode.automatic,
        silentLogger,
      );
      const app = await buildApiApp(harness, { rebalancingSettings: service });
      try {
        await expect(service.getEffectiveMode()).rejects.toMatchObject({
          code: 'DATABASE_ERROR',
        });
        const { status, body } = await get(app);
        expect(status).toBe(503);
        expect(body).toMatchObject({ code: 'DATABASE_ERROR' });
      } finally {
        await app.close();
        await deadPool.end();
      }
    });
  },
);
