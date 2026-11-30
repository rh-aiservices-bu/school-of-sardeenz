// @vitest-environment node
/**
 * Worker-agent correlation coverage for #342.
 *
 * The control plane sends `x-request-id` on its worker calls; the worker echoes it and logs one
 * `[worker] … requestId=<id>` line. Requests that arrive without an id (the control plane's
 * registry polling has no client request behind it) still get a response id but log nothing, so
 * the log volume stays bounded by real client work.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { createServer } from '../server.js';
import { buildEntrypointAllowlist } from '../entrypoint-allowlist.js';
import { RunnerManager } from '../runner-manager.js';
import type { WorkerRegistration } from '../registration.js';
import type { DevWorkerConfig } from '../config.js';
import { MAX_REQUEST_ID_LENGTH, normalizeRequestId } from '../request-id.js';

function makeConfig(): DevWorkerConfig {
  return {
    redisUrl: 'redis://localhost:6379',
    redisKeyPrefix: 'sardeenz',
    workerId: 'request-id-test-worker',
    workerPort: 0,
    advertiseHost: 'localhost',
    runnerPortStart: 19700,
    maxRunners: 32,
    deviceCount: 2,
    deviceType: 'CUDA',
    deviceMemoryBytes: 24 * 1024 * 1024 * 1024,
    runnerType: 'vllm',
    startupDelayMs: 100,
    sleepDelayMs: 50,
    wakeDelayMs: 100,
    inferenceDelayMs: 50,
    heartbeatIntervalMs: 60000,
    mode: 'stub',
    apptainer: {
      apptainerBin: 'apptainer',
      modulesDir: '/modules',
      weightsDir: '/weights',
      scratchDir: '/scratch',
      binds: ['/weights', '/scratch'],
      runnerEntrypoint: ['python3', '-m', 'sardeenz_vllm_runner'],
      home: '/scratch/home',
      verifySif: true,
      healthTimeoutMs: 300000,
      healthIntervalMs: 1000,
      stopGraceMs: 15000,
      advertiseHost: 'localhost',
    },
    workerToken: '',
    catalogUrl: '',
    serviceCaPath: '',
    allowInsecureCatalog: false,
  };
}

function makeRegistration(): WorkerRegistration {
  return {
    allocateMemory: () => {},
    freeMemory: () => {},
    pushMemoryReportOnce: () => {},
    getDeviceMemoryUsed: () => 0,
    register: async () => {},
    deregister: async () => {},
    startHeartbeat: () => {},
    stopHeartbeat: () => {},
  } as unknown as WorkerRegistration;
}

function buildTestApp(token = ''): FastifyInstance {
  const runnerManager = new RunnerManager(makeConfig(), makeRegistration());
  return createServer(
    runnerManager,
    token,
    buildEntrypointAllowlist(makeConfig().apptainer.runnerEntrypoint),
  );
}

/** Collect the `[worker] …` lines the server prints. */
function captureWorkerLines(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((message?: unknown) => {
    if (typeof message === 'string' && message.startsWith('[worker] ')) lines.push(message);
  });
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
});

function requestIdOf(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['x-request-id'];
  expect(value, 'response must carry x-request-id').toBeTypeOf('string');
  return value as string;
}

describe('normalizeRequestId (#342)', () => {
  it('keeps a valid id, taking the first element of a repeated header', () => {
    expect(normalizeRequestId('rid-1')).toBe('rid-1');
    expect(normalizeRequestId(['first', 'second'])).toBe('first');
  });

  it('rejects absent, non-string and over-long values (replace, never truncate)', () => {
    expect(normalizeRequestId(undefined)).toBeUndefined();
    expect(normalizeRequestId(7)).toBeUndefined();
    expect(normalizeRequestId('a'.repeat(MAX_REQUEST_ID_LENGTH + 1))).toBeUndefined();
    expect(normalizeRequestId('has space')).toBeUndefined();
  });
});

describe('worker x-request-id correlation (#342)', () => {
  it('echoes an inbound id and logs one correlation line', async () => {
    const app = buildTestApp();
    const lines = captureWorkerLines();

    const res = await app.inject({
      method: 'GET',
      url: '/runners',
      headers: { 'x-request-id': 'cp-rid-1' },
    });

    expect(res.statusCode).toBe(200);
    expect(requestIdOf(res)).toBe('cp-rid-1');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('requestId=cp-rid-1');
    await app.close();
  });

  it('correlates a 401 (the hook runs before the auth hook)', async () => {
    const app = buildTestApp('secret-token');
    const lines = captureWorkerLines();

    const res = await app.inject({
      method: 'GET',
      url: '/runners',
      headers: { 'x-request-id': 'cp-rid-401' },
    });

    expect(res.statusCode).toBe(401);
    expect(requestIdOf(res)).toBe('cp-rid-401');
    expect(lines[0]).toContain('requestId=cp-rid-401');
    await app.close();
  });

  it('answers with a generated id but logs nothing when no id arrived', async () => {
    const app = buildTestApp();
    const lines = captureWorkerLines();

    const res = await app.inject({ method: 'GET', url: '/runners' });

    expect(requestIdOf(res)).toMatch(/^[0-9a-f-]{36}$/);
    expect(lines).toHaveLength(0);
    await app.close();
  });

  it('replaces an oversize header', async () => {
    const app = buildTestApp();
    const oversize = 'a'.repeat(MAX_REQUEST_ID_LENGTH + 1);

    const res = await app.inject({
      method: 'GET',
      url: '/runners',
      headers: { 'x-request-id': oversize },
    });

    const echoed = requestIdOf(res);
    expect(echoed).not.toBe(oversize);
    expect(echoed.length).toBeLessThanOrEqual(MAX_REQUEST_ID_LENGTH);
    await app.close();
  });
});
