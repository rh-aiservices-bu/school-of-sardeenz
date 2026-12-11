// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

import { ControlPlaneError } from '../../errors.js';
import type { RebalancingSettingsService } from '../../services/rebalancing-settings.js';
import type { RouteDeps } from '../deps.js';
import { DEFAULT_REBALANCE_THRESHOLDS, registerRebalancingRoutes } from '../rebalancing.js';

const STORED = {
  mode: 'advisory',
  source: 'stored',
  updatedAt: '2026-12-11T10:00:00.000Z',
  updatedBy: 'service',
};

interface Harness {
  app: FastifyInstance;
  getSettings: ReturnType<typeof vi.fn>;
  setMode: ReturnType<typeof vi.fn>;
  publish: ReturnType<typeof vi.fn>;
  createNotification: ReturnType<typeof vi.fn>;
}

async function build(
  options: { isLeader?: boolean; clusterEvents?: boolean } = {},
): Promise<Harness> {
  const getSettings = vi.fn(() => Promise.resolve({ mode: 'off', source: 'default' }));
  const setMode = vi.fn(() => Promise.resolve(STORED));
  const publish = vi.fn();
  const createNotification = vi.fn(() => Promise.resolve({}));
  const deps = {
    leaderElection: { isLeader: options.isLeader ?? true },
    notifications: { createNotification },
    ...(options.clusterEvents === false ? {} : { clusterEvents: { publish } }),
  } as unknown as RouteDeps;

  const app = Fastify({ logger: false });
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
  return { app, getSettings, setMode, publish, createNotification };
}

describe('rebalancing routes', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.app.close();
    h = undefined;
  });

  describe('GET /api/v1/rebalancing', () => {
    it('returns the full status body', async () => {
      h = await build();
      const res = await h.app.inject({ method: 'GET', url: '/api/v1/rebalancing' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        settings: { mode: 'off', source: 'default' },
        policy: 'pressure-relief',
        thresholds: DEFAULT_REBALANCE_THRESHOLDS,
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
