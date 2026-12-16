// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { registerMetricsRoutes } from '../../routes/metrics.js';
import { authPlugin } from '../../plugins/auth.js';
import { BffError } from '../../errors.js';
import type { RouteDeps } from '../../routes/deps.js';
import type { Config } from '../../config.js';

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
  leaderRetryBudgetMs: 45_000,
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

const queryRangeFn = vi.fn();
const queryInstantFn = vi.fn();

function buildDeps(): RouteDeps {
  return {
    config: mockConfig,
    controlPlane: {
      proxyRequest: vi.fn(),
      listModels: vi.fn(),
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
      createSubscriber: vi.fn(),
      isHealthy: vi.fn(),
      keyPrefix: 'sardeenz',
      close: vi.fn(),
    } as unknown as RouteDeps['redis'],
    prometheus: {
      queryRange: queryRangeFn,
      queryInstant: queryInstantFn,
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

async function buildApp(deps: RouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof BffError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }
    return reply.code(500).send({ error: 'Internal error', code: 'INTERNAL_ERROR' });
  });
  await app.register(authPlugin, { config: mockConfig });
  registerMetricsRoutes(app, deps);
  await app.ready();
  return app;
}

describe('GET /api/metrics/memory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries sardeenz_control_plane_device_memory_bytes — not the old misnamed metric', async () => {
    queryInstantFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'vector', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/memory' });
    await app.close();

    // The query must use the control-plane-prefixed name that the control plane actually exports.
    // The old bug used 'sardeenz_device_memory_bytes' which does not exist in the control plane.
    expect(queryInstantFn).toHaveBeenCalledWith(
      'sardeenz_control_plane_device_memory_bytes',
      undefined,
      expect.any(AbortSignal),
    );
    expect(queryInstantFn).not.toHaveBeenCalledWith('sardeenz_device_memory_bytes');
  });

  it('returns the Prometheus response body to the caller', async () => {
    const promResponse = {
      status: 'success',
      data: { resultType: 'vector', result: [{ metric: {}, value: [1, '1024'] }] },
    };
    queryInstantFn.mockResolvedValue(promResponse);

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/memory' });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(promResponse);
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryInstantFn.mockRejectedValue(
      new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'),
    );

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/memory' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/latency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries sardeenz_proxy_request_duration_seconds_bucket — matching the Rust proxy export', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/latency' });
    await app.close();

    // The Rust proxy describes 'sardeenz_proxy_request_duration_seconds' as a histogram.
    // Prometheus appends _bucket/_count/_sum suffixes, so the PromQL query must reference
    // sardeenz_proxy_request_duration_seconds_bucket for histogram_quantile.
    const [query] = queryRangeFn.mock.calls[0] as [string, ...unknown[]];
    expect(query).toContain('sardeenz_proxy_request_duration_seconds_bucket');
    expect(query).toContain('histogram_quantile');
  });

  it('aggregates buckets with sum by (le) so multi-replica series merge into one quantile', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/latency' });
    await app.close();

    const queries = (queryRangeFn.mock.calls as [string, ...unknown[]][]).map(([q]) => q);
    expect(queries.every((q) => q.includes('sum by (le)'))).toBe(true);
  });

  it('passes start, end, step query params to Prometheus', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/latency?start=2026-01-01T00:00:00Z&end=2026-01-01T01:00:00Z&step=30s',
    });
    await app.close();

    const [, start, end, step] = queryRangeFn.mock.calls[0] as [string, string, string, string];
    expect(start).toBe('2026-01-01T00:00:00Z');
    expect(end).toBe('2026-01-01T01:00:00Z');
    expect(step).toBe('30s');
  });

  it('uses default time range and step when query params are absent', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/latency' });
    await app.close();

    const [, , , step] = queryRangeFn.mock.calls[0] as [string, string, string, string];
    expect(step).toBe('15s');
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryRangeFn.mockRejectedValue(new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/latency' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/throughput', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries sardeenz_proxy_requests_total — matching the Rust proxy export', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/throughput' });
    await app.close();

    // The Rust proxy exports 'sardeenz_proxy_requests_total' as a counter; the BFF wraps it in
    // rate() and aggregates by model so each served model is exactly one line.
    const [query] = queryRangeFn.mock.calls[0] as [string, ...unknown[]];
    expect(query).toContain('sardeenz_proxy_requests_total');
    expect(query).toContain('sum by (model)');
    expect(query).toContain('rate(');
  });

  it('passes start, end, step query params to Prometheus', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/throughput?start=2026-06-01T00:00:00Z&end=2026-06-01T02:00:00Z&step=60s',
    });
    await app.close();

    const [, start, end, step] = queryRangeFn.mock.calls[0] as [string, string, string, string];
    expect(start).toBe('2026-06-01T00:00:00Z');
    expect(end).toBe('2026-06-01T02:00:00Z');
    expect(step).toBe('60s');
  });

  it('returns the Prometheus response body to the caller', async () => {
    const promResponse = { status: 'success', data: { resultType: 'matrix', result: [] } };
    queryRangeFn.mockResolvedValue(promResponse);

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/throughput' });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(promResponse);
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryRangeFn.mockRejectedValue(new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/throughput' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/latency (multi-quantile)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries p50, p95, and p99 quantiles in parallel and returns combined object', async () => {
    const promResponse = { status: 'success', data: { resultType: 'matrix', result: [] } };
    queryRangeFn.mockResolvedValue(promResponse);

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/latency' });
    await app.close();

    expect(res.statusCode).toBe(200);
    // Three parallel queries should have been made
    expect(queryRangeFn).toHaveBeenCalledTimes(3);
    const queries = (queryRangeFn.mock.calls as [string, ...unknown[]][]).map(([q]) => q);
    expect(queries.some((q) => q.includes('0.50'))).toBe(true);
    expect(queries.some((q) => q.includes('0.95'))).toBe(true);
    expect(queries.some((q) => q.includes('0.99'))).toBe(true);
    // Response must be an object with p50/p95/p99 keys
    expect(res.json()).toHaveProperty('p50');
    expect(res.json()).toHaveProperty('p95');
    expect(res.json()).toHaveProperty('p99');
  });

  it('passes start, end, step to each quantile query', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/latency?start=2026-01-01T00:00:00Z&end=2026-01-01T01:00:00Z&step=30s',
    });
    await app.close();

    for (const call of queryRangeFn.mock.calls as [string, string, string, string][]) {
      const [, start, end, step] = call;
      expect(start).toBe('2026-01-01T00:00:00Z');
      expect(end).toBe('2026-01-01T01:00:00Z');
      expect(step).toBe('30s');
    }
  });

  it('returns 502 when any Prometheus query fails', async () => {
    queryRangeFn.mockRejectedValue(new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/latency' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/connections', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries sardeenz_proxy_active_connections and sardeenz_proxy_parked_connections', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/connections' });
    await app.close();

    const queries = (queryRangeFn.mock.calls as [string, ...unknown[]][]).map(([q]) => q);
    expect(queries.some((q) => q.includes('sardeenz_proxy_active_connections'))).toBe(true);
    expect(queries.some((q) => q.includes('sardeenz_proxy_parked_connections'))).toBe(true);
  });

  it('passes start, end, step query params to Prometheus', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/connections?start=2026-01-01T00:00:00Z&end=2026-01-01T01:00:00Z&step=30s',
    });
    await app.close();

    for (const call of queryRangeFn.mock.calls as [string, string, string, string][]) {
      const [, start, end, step] = call;
      expect(start).toBe('2026-01-01T00:00:00Z');
      expect(end).toBe('2026-01-01T01:00:00Z');
      expect(step).toBe('30s');
    }
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryRangeFn.mockRejectedValue(new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/connections' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/parking-duration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries sardeenz_proxy_parking_duration_seconds_bucket with histogram_quantile', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/parking-duration' });
    await app.close();

    const queries = (queryRangeFn.mock.calls as [string, ...unknown[]][]).map(([q]) => q);
    expect(queries.every((q) => q.includes('sardeenz_proxy_parking_duration_seconds_bucket'))).toBe(
      true,
    );
    expect(queries.every((q) => q.includes('histogram_quantile'))).toBe(true);
    expect(queries.some((q) => q.includes('0.50'))).toBe(true);
    expect(queries.some((q) => q.includes('0.95'))).toBe(true);
  });

  it('aggregates buckets with sum by (le) so multi-replica series merge into one quantile', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/parking-duration' });
    await app.close();

    const queries = (queryRangeFn.mock.calls as [string, ...unknown[]][]).map(([q]) => q);
    expect(queries.every((q) => q.includes('sum by (le)'))).toBe(true);
  });

  it('passes start, end, step query params to Prometheus', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/parking-duration?start=2026-01-01T00:00:00Z&end=2026-01-01T01:00:00Z&step=30s',
    });
    await app.close();

    for (const call of queryRangeFn.mock.calls as [string, string, string, string][]) {
      const [, start, end, step] = call;
      expect(start).toBe('2026-01-01T00:00:00Z');
      expect(end).toBe('2026-01-01T01:00:00Z');
      expect(step).toBe('30s');
    }
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryRangeFn.mockRejectedValue(new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/parking-duration' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/wake-triggers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries sardeenz_control_plane_wake_triggers_total with rate()', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/wake-triggers' });
    await app.close();

    const [query] = queryRangeFn.mock.calls[0] as [string];
    expect(query).toContain('sardeenz_control_plane_wake_triggers_total');
    expect(query).toContain('rate(');
  });

  it('passes start, end, step query params to Prometheus', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/wake-triggers?start=2026-01-01T00:00:00Z&end=2026-01-01T01:00:00Z&step=30s',
    });
    await app.close();

    const [, start, end, step] = queryRangeFn.mock.calls[0] as [string, string, string, string];
    expect(start).toBe('2026-01-01T00:00:00Z');
    expect(end).toBe('2026-01-01T01:00:00Z');
    expect(step).toBe('30s');
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryRangeFn.mockRejectedValue(new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/wake-triggers' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/state-transitions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries sardeenz_control_plane_state_transitions_total with rate()', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/state-transitions' });
    await app.close();

    const [query] = queryRangeFn.mock.calls[0] as [string];
    expect(query).toContain('sardeenz_control_plane_state_transitions_total');
    expect(query).toContain('rate(');
  });

  it('passes start, end, step query params to Prometheus', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/state-transitions?start=2026-01-01T00:00:00Z&end=2026-01-01T01:00:00Z&step=30s',
    });
    await app.close();

    const [, start, end, step] = queryRangeFn.mock.calls[0] as [string, string, string, string];
    expect(start).toBe('2026-01-01T00:00:00Z');
    expect(end).toBe('2026-01-01T01:00:00Z');
    expect(step).toBe('30s');
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryRangeFn.mockRejectedValue(new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/state-transitions' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/evictions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries sardeenz_control_plane_evictions_total with rate()', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/evictions' });
    await app.close();

    const [query] = queryRangeFn.mock.calls[0] as [string];
    expect(query).toContain('sardeenz_control_plane_evictions_total');
    expect(query).toContain('rate(');
  });

  it('passes start, end, step query params to Prometheus', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/evictions?start=2026-01-01T00:00:00Z&end=2026-01-01T01:00:00Z&step=30s',
    });
    await app.close();

    const [, start, end, step] = queryRangeFn.mock.calls[0] as [string, string, string, string];
    expect(start).toBe('2026-01-01T00:00:00Z');
    expect(end).toBe('2026-01-01T01:00:00Z');
    expect(step).toBe('30s');
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryRangeFn.mockRejectedValue(new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/evictions' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/memory-history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries sardeenz_control_plane_device_memory_bytes as a range query', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({ method: 'GET', url: '/api/metrics/memory-history' });
    await app.close();

    const [query] = queryRangeFn.mock.calls[0] as [string];
    expect(query).toContain('sardeenz_control_plane_device_memory_bytes');
  });

  it('passes start, end, step query params to Prometheus', async () => {
    queryRangeFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'matrix', result: [] },
    });

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/memory-history?start=2026-01-01T00:00:00Z&end=2026-01-01T01:00:00Z&step=30s',
    });
    await app.close();

    const [, start, end, step] = queryRangeFn.mock.calls[0] as [string, string, string, string];
    expect(start).toBe('2026-01-01T00:00:00Z');
    expect(end).toBe('2026-01-01T01:00:00Z');
    expect(step).toBe('30s');
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryRangeFn.mockRejectedValue(new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/memory-history' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});

describe('GET /api/metrics/operations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function instantVector(value: number): {
    status: string;
    data: { resultType: string; result: Array<{ metric: object; value: [number, string] }> };
  } {
    return {
      status: 'success',
      data: {
        resultType: 'vector',
        result: [{ metric: {}, value: [1234567890, value.toString()] }],
      },
    };
  }

  it('runs 10 instant queries (sum + count per operation) at time=end with the window derived from start/end', async () => {
    queryInstantFn.mockResolvedValue(instantVector(0));

    const app = await buildApp(buildDeps());
    const res = await app.inject({
      method: 'GET',
      url: '/api/metrics/operations?start=2026-01-01T00:00:00Z&end=2026-01-01T01:00:00Z',
    });
    await app.close();

    expect(res.statusCode).toBe(200);
    expect(queryInstantFn).toHaveBeenCalledTimes(10);

    const ops = ['deploy', 'sleep', 'wake', 'eviction', 'placement'];
    for (const op of ops) {
      expect(queryInstantFn).toHaveBeenCalledWith(
        expect.stringContaining(
          `sum(increase(sardeenz_control_plane_${op}_duration_seconds_sum[3600s]))`,
        ),
        '2026-01-01T01:00:00Z',
        expect.any(AbortSignal),
      );
      expect(queryInstantFn).toHaveBeenCalledWith(
        expect.stringContaining(
          `sum(increase(sardeenz_control_plane_${op}_duration_seconds_count[3600s]))`,
        ),
        '2026-01-01T01:00:00Z',
        expect.any(AbortSignal),
      );
    }
  });

  it('uses a minimum 60s window when the computed window is smaller', async () => {
    queryInstantFn.mockResolvedValue(instantVector(0));

    const app = await buildApp(buildDeps());
    await app.inject({
      method: 'GET',
      url: '/api/metrics/operations?start=2026-01-01T00:00:00Z&end=2026-01-01T00:00:10Z',
    });
    await app.close();

    expect(queryInstantFn).toHaveBeenCalledWith(
      expect.stringContaining('[60s]'),
      expect.any(String),
      expect.any(AbortSignal),
    );
  });

  it('returns the fixed-order response shape with averageSeconds and count per operation', async () => {
    queryInstantFn.mockImplementation((query: string) => {
      if (query.includes('deploy') && query.includes('_sum'))
        return Promise.resolve(instantVector(40));
      if (query.includes('deploy') && query.includes('_count'))
        return Promise.resolve(instantVector(4));
      return Promise.resolve(instantVector(0));
    });

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/operations' });
    await app.close();

    expect(res.statusCode).toBe(200);
    const body: { operations: Array<{ operation: string }> } = res.json();
    expect(body.operations.map((o) => o.operation)).toEqual([
      'deploy',
      'sleep',
      'wake',
      'eviction',
      'placement',
    ]);
    expect(body.operations[0]).toEqual({ operation: 'deploy', averageSeconds: 10, count: 4 });
  });

  it('rounds fractional extrapolated counts while averaging over the raw ratio', async () => {
    queryInstantFn.mockImplementation((query: string) => {
      if (query.includes('wake') && query.includes('_sum'))
        return Promise.resolve(instantVector(30));
      if (query.includes('wake') && query.includes('_count'))
        return Promise.resolve(instantVector(2.4));
      if (query.includes('sleep') && query.includes('_sum'))
        return Promise.resolve(instantVector(1));
      if (query.includes('sleep') && query.includes('_count'))
        return Promise.resolve(instantVector(0.3));
      return Promise.resolve(instantVector(0));
    });

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/operations' });
    await app.close();

    const body: {
      operations: Array<{ operation: string; averageSeconds: number | null; count: number }>;
    } = res.json();
    const wake = body.operations.find((o) => o.operation === 'wake');
    expect(wake?.count).toBe(2);
    expect(wake?.averageSeconds).toBeCloseTo(12.5);
    // A positive count below 0.5 still reports one operation rather than vanishing.
    const sleep = body.operations.find((o) => o.operation === 'sleep');
    expect(sleep?.count).toBe(1);
  });

  it('returns averageSeconds: null when count is 0', async () => {
    queryInstantFn.mockResolvedValue(instantVector(0));

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/operations' });
    await app.close();

    const body: { operations: Array<{ averageSeconds: number | null }> } = res.json();
    expect(body.operations.every((o) => o.averageSeconds === null)).toBe(true);
  });

  it('treats an absent result vector as 0', async () => {
    queryInstantFn.mockResolvedValue({
      status: 'success',
      data: { resultType: 'vector', result: [] },
    });

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/operations' });
    await app.close();

    const body: { operations: Array<{ count: number; averageSeconds: unknown }> } = res.json();
    expect(body.operations.every((o) => o.count === 0 && o.averageSeconds === null)).toBe(true);
  });

  it('returns 400 when start or end is not a valid date', async () => {
    const app = await buildApp(buildDeps());
    const res = await app.inject({
      method: 'GET',
      url: '/api/metrics/operations?start=not-a-date&end=2026-01-01T01:00:00Z',
    });
    await app.close();

    expect(res.statusCode).toBe(400);
  });

  it('returns 502 when Prometheus is unreachable', async () => {
    queryInstantFn.mockRejectedValue(
      new BffError(502, 'PROMETHEUS_ERROR', 'Prometheus unreachable'),
    );

    const app = await buildApp(buildDeps());
    const res = await app.inject({ method: 'GET', url: '/api/metrics/operations' });
    await app.close();

    expect(res.statusCode).toBe(502);
  });
});
