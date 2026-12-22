// @vitest-environment node
/**
 * BFF adoption and echo of `x-request-id` (#342).
 *
 * The BFF is the first backend the browser's header reaches, so it is the untrusted adoption
 * edge: a valid id is adopted (and forwarded downstream), anything else is replaced by a Uuid —
 * never truncated, never reflected verbatim. Every reply echoes the id, including the SPA
 * fallback 404 that never touches a route handler.
 */
import { describe, it, expect, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildServer } from '../server.js';
import { MAX_REQUEST_ID_LENGTH, normalizeRequestId } from '../request-context.js';
import type { RouteDeps } from '../routes/deps.js';
import type { Config } from '../config.js';

const mockConfig: Config = {
  listenAddr: '0.0.0.0',
  listenPort: 4000,
  logLevel: 'silent',
  controlPlaneUrl: 'http://cp.test',
  serviceCaPath: '',
  redisUrl: 'redis://localhost:6379',
  redisKeyPrefix: 'sardeenz',
  prometheusUrl: 'http://prom.test',
  prometheusBearerTokenPath: '',
  prometheusCaPath: '',
  prometheusTenantNamespace: '',
  inferenceUrl: 'http://inference.test',
  maxConcurrentInferenceRequestsPerUser: 4,
  upstreamTimeoutMs: 15_000,
  leaderRetryBudgetMs: 50_000,
  authMode: 'none',
  adminUsername: 'admin',
  adminPassword: '',
  jwtSecret: '',
  jwtExpirationHours: 8,
  oauthClientId: 'sardeenz',
  oauthClientSecret: '',
  oauthIssuerUrl: '',
  k8sApiUrl: '',
  namespace: 'sardeenz',
  controlPlaneApiToken: '',
  weightsApiToken: '',
  publicUrl: '',
  repoStatsUrl: '',
};

function buildDeps(config: Config = mockConfig): RouteDeps {
  return {
    config,
    controlPlane: {
      proxyRequest: vi.fn(),
      listModels: vi.fn(() => Promise.resolve({ status: 200, data: { models: [] } })),
      getModel: vi.fn(),
      deployModel: vi.fn(),
      deleteModel: vi.fn(),
      sleepModel: vi.fn(),
      wakeModel: vi.fn(),
      listWorkers: vi.fn(),
      getWorker: vi.fn(),
      getClusterStatus: vi.fn(),
      getClusterMemory: vi.fn(),
      isHealthy: vi.fn(),
    } as unknown as RouteDeps['controlPlane'],
    redis: {
      listModels: vi.fn(),
      getModel: vi.fn(),
      getModelNames: vi.fn(),
      listWorkers: vi.fn(),
      getClusterStatus: vi.fn(),
      getClusterMemory: vi.fn(),
      getWorkerDetail: vi.fn(),
      createSubscriber: vi.fn(),
      isHealthy: vi.fn(),
      keyPrefix: 'sardeenz',
      close: vi.fn(),
    } as unknown as RouteDeps['redis'],
    prometheus: {
      queryRange: vi.fn(),
      queryInstant: vi.fn(),
      isHealthy: vi.fn(),
    } as unknown as RouteDeps['prometheus'],
    inference: {
      chatCompletions: vi.fn(),
      isHealthy: vi.fn(),
    } as unknown as RouteDeps['inference'],
    githubRepoStats: {
      getStats: () => Promise.resolve({ stars: null, forks: null, fetchedAt: null }),
      setLogger: () => {},
    } as unknown as RouteDeps['githubRepoStats'],
  };
}

async function buildApp(): Promise<FastifyInstance> {
  const app = await buildServer({ config: mockConfig, routes: buildDeps() });
  await app.ready();
  return app;
}

function requestIdOf(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['x-request-id'];
  expect(value, 'response must carry x-request-id').toBeTypeOf('string');
  return value as string;
}

describe('normalizeRequestId (#342)', () => {
  it('keeps a valid id and takes the first element of a repeated header', () => {
    expect(normalizeRequestId('abc-123.A_b:C')).toBe('abc-123.A_b:C');
    expect(normalizeRequestId(['first-rid', 'second-rid'])).toBe('first-rid');
  });

  it('rejects absent, non-string and over-long values (replace, never truncate)', () => {
    expect(normalizeRequestId(undefined)).toBeUndefined();
    expect(normalizeRequestId(42)).toBeUndefined();
    expect(normalizeRequestId('a'.repeat(MAX_REQUEST_ID_LENGTH + 1))).toBeUndefined();
  });

  it('rejects an illegal character set', () => {
    expect(normalizeRequestId('')).toBeUndefined();
    expect(normalizeRequestId('has space')).toBeUndefined();
    expect(normalizeRequestId('<img src=x>')).toBeUndefined();
  });
});

describe('BFF x-request-id echo (#342)', () => {
  it('adopts a valid inbound id on a route and echoes it', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/models',
      headers: { 'x-request-id': 'browser-rid-1' },
    });

    expect(res.statusCode).toBe(200);
    expect(requestIdOf(res)).toBe('browser-rid-1');
    await app.close();
  });

  it('generates one when the browser sends none', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/api/models' });

    expect(requestIdOf(res)).toMatch(/^[0-9a-f-]{36}$/);
    await app.close();
  });

  it('replaces an over-long inbound id', async () => {
    const app = await buildApp();
    const oversize = 'b'.repeat(MAX_REQUEST_ID_LENGTH + 1);
    const res = await app.inject({
      method: 'GET',
      url: '/api/models',
      headers: { 'x-request-id': oversize },
    });

    const echoed = requestIdOf(res);
    expect(echoed).not.toBe(oversize);
    expect(echoed.length).toBeLessThanOrEqual(MAX_REQUEST_ID_LENGTH);
    await app.close();
  });

  it('echoes the id on a 404 that no route handler sees', async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: 'GET',
      url: '/api/does-not-exist',
      headers: { 'x-request-id': 'err-rid-404' },
    });

    expect(res.statusCode).toBe(404);
    expect(requestIdOf(res)).toBe('err-rid-404');
    await app.close();
  });
});
