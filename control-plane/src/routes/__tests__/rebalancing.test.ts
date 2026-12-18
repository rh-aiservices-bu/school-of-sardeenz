// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

import { ControlPlaneError } from '../../errors.js';
import type { RebalancingSettingsService } from '../../services/rebalancing-settings.js';
import type { RouteDeps } from '../deps.js';
import { registerApiTokenHooks } from '../../utils/api-token-hook.js';
import { registerAuditHooks } from '../../utils/audit-log.js';
import { registerRebalancingRoutes } from '../rebalancing.js';

const STORED = {
  mode: 'advisory',
  source: 'stored',
  updatedAt: '2026-12-11T10:00:00.000Z',
  updatedBy: 'service',
};

const CONFIG = {
  rebalanceMemoryThresholdPercent: 85,
  rebalanceMemoryReleaseTargetPercent: 65,
  rebalancePoolThresholdPercent: 90,
  rebalancePoolReleaseTargetPercent: 60,
  rebalanceDebounceTicks: 5,
  rebalanceModelCooldownSecs: 900,
  rebalanceFailureCooldownSecs: 1800,
  rebalanceBreakerThreshold: 3,
  rebalanceBreakerWindowSecs: 1800,
};
const THRESHOLDS = {
  memoryThresholdPercent: 85,
  memoryReleaseTargetPercent: 65,
  poolThresholdPercent: 90,
  poolReleaseTargetPercent: 60,
  debounceTicks: 5,
};
const ID = '11111111-2222-4333-8444-555555555555';
const RECORD = { id: ID, status: 'APPLYING', initiatedBy: 'service' };

interface Harness {
  app: FastifyInstance;
  readShared: ReturnType<typeof vi.fn>;
  applyRecommendation: ReturnType<typeof vi.fn>;
  dismissRecommendation: ReturnType<typeof vi.fn>;
  getSettings: ReturnType<typeof vi.fn>;
  setMode: ReturnType<typeof vi.fn>;
  publish: ReturnType<typeof vi.fn>;
  createNotification: ReturnType<typeof vi.fn>;
}

async function build(
  options: { isLeader?: boolean; clusterEvents?: boolean; apiToken?: string } = {},
): Promise<Harness> {
  const getSettings = vi.fn(() => Promise.resolve({ mode: 'off', source: 'default' }));
  const setMode = vi.fn(() => Promise.resolve(STORED));
  const publish = vi.fn();
  const createNotification = vi.fn(() => Promise.resolve({}));
  const readShared = vi.fn(
    () => Promise.resolve({ episodes: [], recommendations: [] }) as Promise<unknown>,
  );
  const applyRecommendation = vi.fn(() => Promise.resolve(RECORD));
  const dismissRecommendation = vi.fn(() => Promise.resolve({ ...RECORD, status: 'DISMISSED' }));
  const deps = {
    config: CONFIG,
    rebalancer: { readShared, applyRecommendation, dismissRecommendation },
    leaderElection: { isLeader: options.isLeader ?? true },
    notifications: { createNotification },
    ...(options.clusterEvents === false ? {} : { clusterEvents: { publish } }),
  } as unknown as RouteDeps;

  const app = Fastify({ logger: false });
  if (options.apiToken) {
    registerAuditHooks(app);
    registerApiTokenHooks(app, { apiToken: options.apiToken } as never);
  }
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ControlPlaneError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }
    const message = error instanceof Error ? error.message : String(error);
    return reply.code(500).send({ error: message, code: 'INTERNAL_ERROR' });
  });
  registerRebalancingRoutes(app, deps, {
    getSettings,
    setMode,
  } as unknown as RebalancingSettingsService);
  await app.ready();
  return {
    app,
    readShared,
    applyRecommendation,
    dismissRecommendation,
    getSettings,
    setMode,
    publish,
    createNotification,
  };
}

describe('rebalancing routes', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.app.close();
    h = undefined;
  });

  describe('GET /api/v1/rebalancing', () => {
    it('returns thresholds from config and an empty ledger view', async () => {
      h = await build();
      const res = await h.app.inject({ method: 'GET', url: '/api/v1/rebalancing' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        settings: { mode: 'off', source: 'default' },
        policy: 'pressure-relief',
        thresholds: THRESHOLDS,
        breaker: { open: false, consecutiveFailures: 0 },
        pressuredDevices: [],
        recommendations: [],
      });
    });

    it('is served by a follower', async () => {
      h = await build({ isLeader: false });
      const res = await h.app.inject({ method: 'GET', url: '/api/v1/rebalancing' });
      expect(res.statusCode).toBe(200);
    });

    it('answers 503 DATABASE_ERROR when the settings store is down', async () => {
      h = await build();
      h.getSettings.mockRejectedValue(ControlPlaneError.settingsStoreUnavailable());
      const res = await h.app.inject({ method: 'GET', url: '/api/v1/rebalancing' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'DATABASE_ERROR' });
    });
  });

  describe('GET /api/v1/rebalancing (ledger)', () => {
    it('serves breaker, pressuredDevices and recommendations from the ledger (contract fields only)', async () => {
      h = await build({ isLeader: false });
      const rec = (id: string, status: string, over: Record<string, unknown> = {}) => ({
        id,
        status,
        createdAt: '2026-12-11T10:00:00.000Z',
        updatedAt: '2026-12-11T10:00:00.000Z',
        mode: 'automatic',
        trigger: { signal: 'device-memory', workerId: 'w1', deviceIndex: 0 },
        modelName: 'm',
        sourceInstanceId: 'i1',
        footprintBytes: 1,
        sufficient: true,
        target: { workerId: 'w2', deviceIndices: [0] },
        ...over,
      });
      const now = Date.now();
      const failed = (n: number) =>
        rec(`00000000-0000-4000-8000-00000000000${n}`, 'FAILED', {
          initiatedBy: 'system:rebalancer',
          updatedAt: new Date(now - n * 1000).toISOString(),
          createdAt: new Date(now - n * 1000).toISOString(),
        });
      h.readShared.mockResolvedValue({
        episodes: [
          {
            workerId: 'w1',
            deviceIndex: 0,
            signal: 'device-memory',
            usedBytes: 9,
            totalBytes: 10,
            since: '2026-12-11T10:00:00.000Z',
            remedy: 'pending',
            noTargetNotified: true,
          },
        ],
        recommendations: [rec(ID, 'PROPOSED'), failed(1), failed(2), failed(3)],
      });
      const res = await h.app.inject({ method: 'GET', url: '/api/v1/rebalancing' });
      expect(res.statusCode).toBe(200);
      const body = res.json<{
        pressuredDevices: unknown;
        breaker: { open: boolean; consecutiveFailures: number; openUntil?: string };
        recommendations: unknown[];
      }>();
      expect(body.pressuredDevices).toEqual([
        {
          workerId: 'w1',
          deviceIndex: 0,
          signal: 'device-memory',
          usedBytes: 9,
          totalBytes: 10,
          since: '2026-12-11T10:00:00.000Z',
          remedy: 'recommended',
          recommendationId: ID,
        },
      ]);
      expect(body.breaker.open).toBe(true);
      expect(body.breaker.consecutiveFailures).toBe(3);
      expect(typeof body.breaker.openUntil).toBe('string');
      expect(body.recommendations).toHaveLength(4);
    });

    it('answers 500 when the ledger read fails', async () => {
      h = await build();
      h.readShared.mockRejectedValue(new Error('redis down'));
      const res = await h.app.inject({ method: 'GET', url: '/api/v1/rebalancing' });
      expect(res.statusCode).toBe(500);
    });
  });

  describe.each(['apply', 'dismiss'] as const)('POST recommendations/:id/%s', (action) => {
    const url = (id: string) => `/api/v1/rebalancing/recommendations/${id}/${action}`;
    const call = (h: Harness) =>
      action === 'apply' ? h.applyRecommendation : h.dismissRecommendation;

    it('answers 503 NOT_LEADER before validating the id or touching the rebalancer', async () => {
      h = await build({ isLeader: false });
      const res = await h.app.inject({ method: 'POST', url: url('not-a-uuid') });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'NOT_LEADER' });
      expect(call(h)).not.toHaveBeenCalled();
      expect(h.readShared).not.toHaveBeenCalled();
    });

    it('answers 400 for a non-UUID id with no rebalancer call', async () => {
      h = await build();
      const res = await h.app.inject({ method: 'POST', url: url('abc') });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'INVALID_REQUEST' });
      expect(call(h)).not.toHaveBeenCalled();
    });

    it(`answers ${action === 'apply' ? 202 : 200} with the record`, async () => {
      h = await build();
      const res = await h.app.inject({
        method: 'POST',
        url: url(ID),
        headers: { 'x-sardeenz-actor': 'alice' },
      });
      expect(res.statusCode).toBe(action === 'apply' ? 202 : 200);
      expect(res.json()).toMatchObject({ id: ID });
      expect(call(h)).toHaveBeenCalledTimes(1);
      if (action === 'apply') {
        // No token configured on this bare app: the bare fallback re-reads the sanitised header
        // (see the token-configured attribution tests below), and the request id is threaded through.
        const args = h.applyRecommendation.mock.calls[0] as unknown[];
        expect(args[0]).toBe(ID);
        expect(args[1]).toBe('alice');
        expect(typeof args[2]).toBe('string');
      } else {
        expect(h.dismissRecommendation).toHaveBeenCalledWith(ID, 'alice');
      }
    });

    if (action === 'apply') {
      it('with an API token configured, the asserted x-sardeenz-actor becomes the initiator', async () => {
        h = await build({ apiToken: 'secret' });
        const res = await h.app.inject({
          method: 'POST',
          url: url(ID),
          headers: { authorization: 'Bearer secret', 'x-sardeenz-actor': 'alice' },
        });
        expect(res.statusCode).toBe(202);
        expect(h.applyRecommendation.mock.calls[0]?.[1]).toBe('alice');
      });

      it('with an API token configured, a system: actor is never passed on (falls back to service)', async () => {
        h = await build({ apiToken: 'secret' });
        for (const asserted of ['system:rebalancer', 'SYSTEM:rebalancer', ' system:rebalancer']) {
          const res = await h.app.inject({
            method: 'POST',
            url: url(ID),
            headers: { authorization: 'Bearer secret', 'x-sardeenz-actor': asserted },
          });
          expect(res.statusCode).toBe(202);
          expect(h.applyRecommendation.mock.lastCall?.[1]).toBe('service');
        }
      });
    }

    if (action === 'dismiss') {
      it('takes the dismisser from the asserted header, never from the body', async () => {
        h = await build();
        const res = await h.app.inject({
          method: 'POST',
          url: url(ID),
          headers: { 'x-sardeenz-actor': 'alice' },
          payload: { actor: 'mallory' },
        });
        expect(res.statusCode).toBe(200);
        expect(h.dismissRecommendation.mock.calls[0]?.[1]).toBe('alice');
      });
    }

    it('passes 404, 409 and move refusals through unchanged', async () => {
      h = await build();
      for (const err of [
        ControlPlaneError.rebalanceRecommendationNotFound(ID),
        ControlPlaneError.recommendationNotProposed(ID, 'DISMISSED'),
        ControlPlaneError.placementFailed('m', 'no capacity'),
      ]) {
        call(h).mockRejectedValueOnce(err);
        const res = await h.app.inject({ method: 'POST', url: url(ID) });
        expect(res.statusCode).toBe(err.statusCode);
        expect(res.json()).toMatchObject({ code: err.code });
      }
    });
  });

  describe('PUT /api/v1/rebalancing/mode', () => {
    const put = (app: FastifyInstance, payload?: unknown, headers: Record<string, string> = {}) =>
      app.inject({
        method: 'PUT',
        url: '/api/v1/rebalancing/mode',
        headers,
        ...(payload === undefined ? {} : { payload: payload as object }),
      });

    it('sets the mode, publishes one event and creates one notification', async () => {
      h = await build();
      const res = await put(h.app, { mode: 'advisory' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(STORED);
      expect(h.setMode).toHaveBeenCalledWith('advisory', 'service');

      expect(h.publish).toHaveBeenCalledTimes(1);
      const event = h.publish.mock.calls[0]?.[0] as {
        type: string;
        message: string;
        data: unknown;
      };
      expect(event.type).toBe('REBALANCE_STATE_CHANGED');
      expect(event.data).toEqual({ reason: 'mode-changed' });
      expect(event.message).toContain('advisory');

      expect(h.createNotification).toHaveBeenCalledTimes(1);
      expect(h.createNotification.mock.calls[0]?.[0]).toMatchObject({
        variant: 'info',
        title: 'Rebalancing mode changed to advisory',
      });
    });

    it('passes the asserted actor, and drops a system: actor to service', async () => {
      h = await build();
      await put(h.app, { mode: 'off' }, { 'x-sardeenz-actor': 'alice' });
      expect(h.setMode).toHaveBeenLastCalledWith('off', 'alice');
      await put(h.app, { mode: 'off' }, { 'x-sardeenz-actor': 'system:rebalancer' });
      expect(h.setMode).toHaveBeenLastCalledWith('off', 'service');
    });

    it('is served by a follower', async () => {
      h = await build({ isLeader: false });
      const res = await put(h.app, { mode: 'automatic' });
      expect(res.statusCode).toBe(200);
    });

    it.each([
      ['no payload', undefined],
      ['empty object', {}],
      ['unknown mode', { mode: 'on' }],
      ['non-string mode', { mode: 1 }],
      ['array', []],
      ['wrong case', { mode: 'OFF' }],
    ])('rejects %s with 400 and does nothing', async (_label, payload) => {
      h = await build();
      const res = await put(h.app, payload);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'INVALID_REQUEST' });
      expect(h.setMode).not.toHaveBeenCalled();
      expect(h.publish).not.toHaveBeenCalled();
      expect(h.createNotification).not.toHaveBeenCalled();
    });

    it('answers 503 and emits nothing when the store fails', async () => {
      h = await build();
      h.setMode.mockRejectedValue(ControlPlaneError.settingsStoreUnavailable());
      const res = await put(h.app, { mode: 'advisory' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ code: 'DATABASE_ERROR' });
      expect(h.publish).not.toHaveBeenCalled();
      expect(h.createNotification).not.toHaveBeenCalled();
    });

    it('still returns 200 when the notification fails', async () => {
      h = await build();
      h.createNotification.mockRejectedValue(new Error('redis down'));
      const res = await put(h.app, { mode: 'advisory' });
      expect(res.statusCode).toBe(200);
    });

    it('still returns 200 when no cluster event sink is wired', async () => {
      h = await build({ clusterEvents: false });
      const res = await put(h.app, { mode: 'advisory' });
      expect(res.statusCode).toBe(200);
    });
  });
});
