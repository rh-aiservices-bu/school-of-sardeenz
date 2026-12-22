// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import { ModelLifecycleState } from '@sardeenz/types';

import { registerModelLogRoutes } from '../model-logs.js';
import { ControlPlaneError } from '../../errors.js';
import type { RouteDeps } from '../deps.js';
import type { InstanceState } from '../../services/model-lifecycle.js';
import type { WorkerRecord } from '../../services/worker-pool.js';

function makeState(overrides: Partial<InstanceState> = {}): InstanceState {
  return {
    instanceId: 'inst-000000000001',
    modelName: 'test-model',
    state: ModelLifecycleState.STARTING,
    workerId: null,
    runnerHost: null,
    runnerPort: null,
    runnerId: null,
    deviceIndices: null,
    lastInferenceAt: null,
    stateChangedAt: new Date().toISOString(),
    errorMessage: null,
    ...overrides,
  };
}

function makeWorker(overrides: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    workerId: 'worker-1',
    status: 'ONLINE' as WorkerRecord['status'],
    capabilities: [],
    devices: [],
    lastHeartbeatAt: new Date().toISOString(),
    joinedAt: new Date().toISOString(),
    managementUrl: 'http://worker-1:8080',
    ...overrides,
  };
}

function makeSseBodyStream(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(encoder.encode(frames[i]));
        i++;
      } else {
        controller.close();
      }
    },
  });
}

function makeUpstreamResponse(frames: string[]): Response {
  return { ok: true, status: 200, body: makeSseBodyStream(frames) } as unknown as Response;
}

function make404Response(): Response {
  return { ok: false, status: 404, body: null } as unknown as Response;
}

interface Mocks {
  lifecycle: { getInstancesForModel: Mock; getInstance: Mock };
  modelRepository: { findByName: Mock };
  workerPool: { getWorker: Mock };
  createWorkerClient: Mock;
}

function createMocks(): Mocks {
  return {
    lifecycle: { getInstancesForModel: vi.fn(), getInstance: vi.fn() },
    modelRepository: { findByName: vi.fn() },
    workerPool: { getWorker: vi.fn() },
    createWorkerClient: vi.fn(),
  };
}

/** Mirrors what the real getInstancesForModel would return for a single-instance model. */
function oneInstance(state: InstanceState | null): InstanceState[] {
  return state ? [state] : [];
}

function toDeps(mocks: Mocks, deployTimeoutSecs = 5): RouteDeps {
  return {
    config: { deployTimeoutSecs } as unknown as RouteDeps['config'],
    modelRepository: mocks.modelRepository as unknown as RouteDeps['modelRepository'],
    instanceRepository: {} as RouteDeps['instanceRepository'],
    lifecycle: mocks.lifecycle as unknown as RouteDeps['lifecycle'],
    memoryBudget: {} as RouteDeps['memoryBudget'],
    workerPool: mocks.workerPool as unknown as RouteDeps['workerPool'],
    routingMap: {} as RouteDeps['routingMap'],
    placement: {} as RouteDeps['placement'],
    eviction: {} as RouteDeps['eviction'],
    sleepWake: {} as RouteDeps['sleepWake'],
    deployOrchestration: {} as RouteDeps['deployOrchestration'],
    moveOrchestration: {} as RouteDeps['moveOrchestration'],
    leaderElection: {} as RouteDeps['leaderElection'],
    notifications: {} as RouteDeps['notifications'],
    catalogService: {} as RouteDeps['catalogService'],
    moduleStore: {} as RouteDeps['moduleStore'],
    weightsBrowser: {} as RouteDeps['weightsBrowser'],
    weightsPolicy: {} as RouteDeps['weightsPolicy'],
    rebalancingSettings: {} as RouteDeps['rebalancingSettings'],
    rebalancer: {} as RouteDeps['rebalancer'],
    memoryProfiles: {} as RouteDeps['memoryProfiles'],
    weightsPlacement: {} as RouteDeps['weightsPlacement'],
    modelImport: {} as RouteDeps['modelImport'],
    proxyProtocols: {} as RouteDeps['proxyProtocols'],
    createRunnerClient: vi.fn(),
    createWorkerClient: mocks.createWorkerClient,
  };
}

async function buildTestApp(deps: RouteDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorate('hijackedResponses', new Set<ServerResponse>());
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ControlPlaneError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }
    return reply.code(500).send({ error: (error as Error).message, code: 'INTERNAL_ERROR' });
  });
  registerModelLogRoutes(app, deps);
  await app.ready();
  return app;
}

describe('GET /api/v1/models/:modelName/logs', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    if (app) await app.close();
  });

  it('returns 404 for an unknown model before hijacking', async () => {
    const mocks = createMocks();
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([]);
    mocks.modelRepository.findByName.mockResolvedValue(null);
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/ghost/logs' });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'MODEL_NOT_FOUND' });
  });

  it('streams worker log frames through by instance when the runner is already placed', async () => {
    const mocks = createMocks();
    // workerId is set at STARTING; runnerId is deliberately NOT required to attach — logs are
    // addressed by instance id so they're reachable during cold-start and after failure.
    mocks.lifecycle.getInstancesForModel.mockResolvedValue(
      oneInstance(makeState({ workerId: 'worker-1', state: ModelLifecycleState.ACTIVE })),
    );
    mocks.workerPool.getWorker.mockReturnValue(makeWorker());
    const streamRunnerLogsByInstance = vi
      .fn()
      .mockResolvedValue(makeUpstreamResponse(['event: log\ndata: hello world\n\n']));
    mocks.createWorkerClient.mockReturnValue({ streamRunnerLogsByInstance });
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/test-model/logs' });

    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.body).toContain('event: log\ndata: hello world');
    expect(res.body).toContain('event: end');
    expect(mocks.createWorkerClient).toHaveBeenCalledWith(
      'http://worker-1:8080',
      expect.any(String),
    );
    expect(streamRunnerLogsByInstance).toHaveBeenCalledWith(
      'inst-000000000001',
      expect.any(AbortSignal),
    );
  });

  it('registers the hijacked raw response and removes it once the stream ends', async () => {
    const mocks = createMocks();
    mocks.lifecycle.getInstancesForModel.mockResolvedValue(
      oneInstance(makeState({ workerId: 'worker-1', state: ModelLifecycleState.ACTIVE })),
    );
    mocks.workerPool.getWorker.mockReturnValue(makeWorker());
    const streamRunnerLogsByInstance = vi
      .fn()
      .mockResolvedValue(makeUpstreamResponse(['event: log\ndata: hello world\n\n']));
    mocks.createWorkerClient.mockReturnValue({ streamRunnerLogsByInstance });
    app = await buildTestApp(toDeps(mocks));

    const addSpy = vi.spyOn(app.hijackedResponses, 'add');
    const deleteSpy = vi.spyOn(app.hijackedResponses, 'delete');

    await app.inject({ method: 'GET', url: '/api/v1/models/test-model/logs' });

    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(app.hijackedResponses.size).toBe(0);
  });

  it('retries while the worker returns 404, then streams once the runner registers', async () => {
    const mocks = createMocks();
    // workerId is known throughout STARTING; the worker 404s until it receives the start command.
    mocks.lifecycle.getInstancesForModel.mockResolvedValue(
      oneInstance(makeState({ workerId: 'worker-1' })),
    );
    mocks.workerPool.getWorker.mockReturnValue(makeWorker());
    const streamRunnerLogsByInstance = vi
      .fn()
      .mockResolvedValueOnce(make404Response())
      .mockResolvedValueOnce(make404Response())
      .mockResolvedValue(makeUpstreamResponse(['event: log\ndata: late runner\n\n']));
    mocks.createWorkerClient.mockReturnValue({ streamRunnerLogsByInstance });
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/test-model/logs' });

    expect(res.body).toContain(': waiting');
    expect(res.body).toContain('event: log\ndata: late runner');
    expect(streamRunnerLogsByInstance.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(streamRunnerLogsByInstance).toHaveBeenLastCalledWith(
      'inst-000000000001',
      expect.any(AbortSignal),
    );
  }, 10_000);

  it('times out (ending the stream) when the runner never registers', async () => {
    const mocks = createMocks();
    mocks.lifecycle.getInstancesForModel.mockResolvedValue(
      oneInstance(makeState({ workerId: 'worker-1' })),
    );
    mocks.workerPool.getWorker.mockReturnValue(makeWorker());
    // Worker keeps 404-ing — runner never comes up. Short deploy timeout bounds the wait.
    const streamRunnerLogsByInstance = vi.fn().mockResolvedValue(make404Response());
    mocks.createWorkerClient.mockReturnValue({ streamRunnerLogsByInstance });
    app = await buildTestApp(toDeps(mocks, 1));

    const res = await app.inject({ method: 'GET', url: '/api/v1/models/test-model/logs' });

    expect(res.body).toContain(': waiting');
    expect(res.body).toContain('event: end');
    expect(res.body).toContain('timed out waiting for runner placement');
  }, 10_000);

  it('prefers the STARTING instance when the model has a replica already ACTIVE', async () => {
    const mocks = createMocks();
    const active = makeState({
      instanceId: 'inst-active',
      workerId: 'worker-active',
      state: ModelLifecycleState.ACTIVE,
      stateChangedAt: '2026-01-01T00:00:00.000Z',
    });
    const starting = makeState({
      instanceId: 'inst-starting',
      workerId: 'worker-1',
      state: ModelLifecycleState.STARTING,
      stateChangedAt: '2026-06-01T00:00:00.000Z',
    });
    mocks.lifecycle.getInstancesForModel.mockResolvedValue([active, starting]);
    mocks.workerPool.getWorker.mockReturnValue(makeWorker());
    const streamRunnerLogsByInstance = vi
      .fn()
      .mockResolvedValue(makeUpstreamResponse(['event: log\ndata: cold-starting replica\n\n']));
    mocks.createWorkerClient.mockReturnValue({ streamRunnerLogsByInstance });
    app = await buildTestApp(toDeps(mocks));

    await app.inject({ method: 'GET', url: '/api/v1/models/test-model/logs' });

    // The STARTING instance's worker (worker-1) is attached to, not the older ACTIVE one.
    expect(mocks.createWorkerClient).toHaveBeenCalledWith(
      'http://worker-1:8080',
      expect.any(String),
    );
    expect(streamRunnerLogsByInstance).toHaveBeenCalledWith(
      'inst-starting',
      expect.any(AbortSignal),
    );
  });
});

describe('durable instance startup logs', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    if (app) await app.close();
  });

  it('lists historical sessions even when the runtime instance is gone', async () => {
    const mocks = createMocks();
    const deps = toDeps(mocks);
    deps.startupLogRepository = {
      listByModel: vi.fn(() =>
        Promise.resolve([
          {
            instanceId: 'inst-failed-move',
            modelName: 'test-model',
            workerId: 'worker-2',
            outcome: 'FAILED',
            captureComplete: true,
            errorMessage: 'wrong CUDA version',
            startedAt: new Date('2026-09-10T00:00:00Z'),
            completedAt: new Date('2026-09-10T00:01:00Z'),
            lineCount: 2,
          },
        ]),
      ),
    } as never;
    app = await buildTestApp(deps);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/models/test-model/startup-logs',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      sessions: [{ instanceId: 'inst-failed-move', outcome: 'FAILED', lineCount: 2 }],
    });
  });

  it('replays persisted lines for the exact requested instance', async () => {
    const mocks = createMocks();
    const deps = toDeps(mocks);
    const session = {
      instanceId: 'inst-a',
      modelName: 'test-model',
      workerId: 'worker-1',
      outcome: 'SUCCEEDED' as const,
      captureComplete: true,
      errorMessage: null,
      startedAt: new Date('2026-09-10T00:00:00Z'),
      completedAt: new Date('2026-09-10T00:01:00Z'),
      lineCount: 1,
    };
    deps.startupLogRepository = {
      find: vi.fn(() => Promise.resolve(session)),
      linesAfter: vi.fn(() =>
        Promise.resolve([
          {
            id: 41,
            ts: '2026-09-10T00:00:30.000Z',
            stream: 'stdout',
            content: 'startup complete',
          },
        ]),
      ),
    } as never;
    app = await buildTestApp(deps);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/models/test-model/instances/inst-a/startup-logs',
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('startup complete');
    expect(response.body).toContain('event: end');
  });

  it('rejects a malformed instanceId with 400 before any repository lookup (#236)', async () => {
    const find = vi.fn();
    const deps = toDeps(createMocks());
    deps.startupLogRepository = { find } as never;
    app = await buildTestApp(deps);

    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/models/test-model/instances/foo%3Abar/startup-logs',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(find).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/models/:modelName/instances/:instanceId/runtime-logs (#437)', () => {
  let app: FastifyInstance;
  const url = '/api/v1/models/test-model/instances/inst-000000000001/runtime-logs';

  afterEach(async () => {
    if (app) await app.close();
  });

  function running(): Mocks {
    const mocks = createMocks();
    mocks.lifecycle.getInstance.mockResolvedValue(
      makeState({ workerId: 'worker-1', state: ModelLifecycleState.ACTIVE }),
    );
    mocks.workerPool.getWorker.mockReturnValue(makeWorker());
    return mocks;
  }

  it('rejects a malformed model name or instance id with 400 before any lookup', async () => {
    const mocks = createMocks();
    app = await buildTestApp(toDeps(mocks));

    const badInstance = await app.inject({
      method: 'GET',
      url: '/api/v1/models/test-model/instances/foo%3Abar/runtime-logs',
    });
    const badModel = await app.inject({
      method: 'GET',
      url: '/api/v1/models/bad%20name/instances/inst-1/runtime-logs',
    });

    expect(badInstance.statusCode).toBe(400);
    expect(badModel.statusCode).toBe(400);
    expect(mocks.lifecycle.getInstance).not.toHaveBeenCalled();
    expect(mocks.createWorkerClient).not.toHaveBeenCalled();
  });

  it('answers 404 MODEL_NOT_FOUND for an unknown instance without calling a worker', async () => {
    const mocks = createMocks();
    mocks.lifecycle.getInstance.mockResolvedValue(null);
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({ method: 'GET', url });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'MODEL_NOT_FOUND' });
    expect(mocks.createWorkerClient).not.toHaveBeenCalled();
  });

  it('answers 404 RUNNER_UNAVAILABLE when the instance is not placed on a worker', async () => {
    const mocks = createMocks();
    mocks.lifecycle.getInstance.mockResolvedValue(makeState({ workerId: null }));
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({ method: 'GET', url });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'RUNNER_UNAVAILABLE' });
  });

  it('maps a worker 404 to 404 and an unreachable worker to 502, before hijacking', async () => {
    const mocks = running();
    const streamRunnerRuntimeLogsByInstance = vi
      .fn()
      .mockResolvedValueOnce(make404Response())
      .mockRejectedValueOnce(new Error('ECONNREFUSED'));
    mocks.createWorkerClient.mockReturnValue({ streamRunnerRuntimeLogsByInstance });
    app = await buildTestApp(toDeps(mocks));

    const notRunning = await app.inject({ method: 'GET', url });
    const unreachable = await app.inject({ method: 'GET', url });

    expect(notRunning.statusCode).toBe(404);
    expect(notRunning.json()).toMatchObject({
      code: 'RUNNER_UNAVAILABLE',
      details: { reason: 'runner is not running' },
    });
    expect(unreachable.statusCode).toBe(502);
    expect(unreachable.json()).toMatchObject({ code: 'RUNNER_UNAVAILABLE' });
  });

  it('relays the worker runtime stream verbatim, addressed by instance id', async () => {
    const mocks = running();
    const streamRunnerRuntimeLogsByInstance = vi
      .fn()
      .mockResolvedValue(
        makeUpstreamResponse([
          'event: log\ndata: {"ts":"2026-12-14T00:00:00.000Z","stream":"stderr","content":"engine dead"}\n\n',
          'event: end\ndata: {}\n\n',
        ]),
      );
    mocks.createWorkerClient.mockReturnValue({ streamRunnerRuntimeLogsByInstance });
    app = await buildTestApp(toDeps(mocks));

    const res = await app.inject({ method: 'GET', url });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.body).toContain('"content":"engine dead"');
    expect(res.body).toContain('event: end');
    expect(mocks.createWorkerClient).toHaveBeenCalledWith(
      'http://worker-1:8080',
      expect.any(String),
    );
    expect(streamRunnerRuntimeLogsByInstance).toHaveBeenCalledWith(
      'inst-000000000001',
      expect.any(AbortSignal),
    );
  });

  it('aborts the worker connection when the client disconnects', async () => {
    const mocks = running();
    let upstreamSignal: AbortSignal | undefined;
    let upstreamCancelled = false;
    const streamRunnerRuntimeLogsByInstance = vi.fn((_id: string, signal: AbortSignal) => {
      upstreamSignal = signal;
      // A stream that never ends on its own, like a running runner's.
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': ping\n\n'));
        },
        cancel() {
          upstreamCancelled = true;
        },
      });
      return Promise.resolve({ ok: true, status: 200, body } as unknown as Response);
    });
    mocks.createWorkerClient.mockReturnValue({ streamRunnerRuntimeLogsByInstance });
    app = await buildTestApp(toDeps(mocks));
    const address = await app.listen({ port: 0, host: '127.0.0.1' });

    const client = new AbortController();
    const res = await fetch(`${address}${url}`, { signal: client.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();
    client.abort();

    await vi.waitFor(() => {
      expect(upstreamSignal?.aborted).toBe(true);
      expect(upstreamCancelled).toBe(true);
    });
    expect(app.hijackedResponses.size).toBe(0);
  });
});
