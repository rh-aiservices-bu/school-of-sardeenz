// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { LeaderElectionService, toKubernetesMicroTime } from '../leader-election.js';
import type { LeaderElectionOptions } from '../leader-election.js';

type LoggerFn = (obj: Record<string, unknown>, msg: string) => void;

interface MockLogger {
  info: ReturnType<typeof vi.fn<LoggerFn>>;
  warn: ReturnType<typeof vi.fn<LoggerFn>>;
  error: ReturnType<typeof vi.fn<LoggerFn>>;
  debug: ReturnType<typeof vi.fn<LoggerFn>>;
}

function makeLogger(): MockLogger {
  return {
    info: vi.fn<LoggerFn>(),
    warn: vi.fn<LoggerFn>(),
    error: vi.fn<LoggerFn>(),
    debug: vi.fn<LoggerFn>(),
  };
}

function makeOptions(
  logger: MockLogger,
  overrides: Partial<LeaderElectionOptions> = {},
): LeaderElectionOptions {
  return {
    leaseName: 'sardeenz-control-plane',
    leaseNamespace: 'sardeenz',
    renewIntervalMs: 10_000,
    leaseDurationMs: 30_000,
    logger,
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
  } as Response;
}

/**
 * Polls `predicate` until it holds, so handover assertions never depend on a fixed sleep.
 * Real timers are intentional: the election service drives itself with `setInterval` and judges
 * lease expiry against `Date.now()`, so faking the clock would only test the fake.
 */
async function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`condition not met within ${timeoutMs} ms`);
}

const originalKubeHost = process.env['KUBERNETES_SERVICE_HOST'];
const originalSingleInstance = process.env['SARDEENZ_SINGLE_INSTANCE'];

beforeEach(() => {
  delete process.env['KUBERNETES_SERVICE_HOST'];
  delete process.env['SARDEENZ_SINGLE_INSTANCE'];
});

afterEach(() => {
  if (originalKubeHost === undefined) delete process.env['KUBERNETES_SERVICE_HOST'];
  else process.env['KUBERNETES_SERVICE_HOST'] = originalKubeHost;
  if (originalSingleInstance === undefined) delete process.env['SARDEENZ_SINGLE_INSTANCE'];
  else process.env['SARDEENZ_SINGLE_INSTANCE'] = originalSingleInstance;
  vi.restoreAllMocks();
});

describe('LeaderElectionService — single-instance mode', () => {
  it('throws on start() outside Kubernetes without SARDEENZ_SINGLE_INSTANCE', async () => {
    const logger = makeLogger();
    const svc = new LeaderElectionService(makeOptions(logger));

    await expect(svc.start()).rejects.toThrow(/SARDEENZ_SINGLE_INSTANCE/);
    expect(svc.isLeader).toBe(false);
  });

  it('self-elects as leader when SARDEENZ_SINGLE_INSTANCE=true', async () => {
    process.env['SARDEENZ_SINGLE_INSTANCE'] = 'true';
    const logger = makeLogger();
    const svc = new LeaderElectionService(makeOptions(logger));

    await svc.start();

    expect(svc.isLeader).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith({}, expect.stringContaining('single-instance mode'));
  });

  it('self-elects as leader when SARDEENZ_SINGLE_INSTANCE=1', async () => {
    process.env['SARDEENZ_SINGLE_INSTANCE'] = '1';
    const svc = new LeaderElectionService(makeOptions(makeLogger()));

    await svc.start();

    expect(svc.isLeader).toBe(true);
  });
});

describe('LeaderElectionService — leadershipMode', () => {
  it('reports single-instance when Kubernetes is not detected', () => {
    const svc = new LeaderElectionService(makeOptions(makeLogger()));
    expect(svc.leadershipMode).toBe('single-instance');
  });

  it('reports kubernetes-lease when running on Kubernetes', () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const svc = new LeaderElectionService(makeOptions(makeLogger()));
    expect(svc.leadershipMode).toBe('kubernetes-lease');
  });
});

describe('toKubernetesMicroTime', () => {
  it('formats JavaScript milliseconds as Kubernetes six-digit MicroTime precision', () => {
    expect(toKubernetesMicroTime(new Date('2026-09-08T12:34:56.789Z'))).toBe(
      '2026-09-08T12:34:56.789000Z',
    );
  });
});

describe('LeaderElectionService — lease failure logging', () => {
  it('sends Kubernetes MicroTime values when creating a Lease', async () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(404, {}))
      .mockResolvedValueOnce(jsonResponse(201, {}));
    const svc = new LeaderElectionService(makeOptions(makeLogger(), { fetchImpl: fetchMock }));

    const svcInternal = svc as unknown as { tryAcquire: () => Promise<void> };
    await svcInternal.tryAcquire();

    const createInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(typeof createInit.body).toBe('string');
    if (typeof createInit.body !== 'string') throw new Error('expected a serialized Lease body');
    expect(createInit.body).toMatch(/"acquireTime":"[^"]+\.\d{6}Z"/);
    expect(createInit.body).toMatch(/"renewTime":"[^"]+\.\d{6}Z"/);
  });

  it('includes the Kubernetes API response body in lease failure logs', async () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const logger = makeLogger();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(404, {}))
      .mockResolvedValueOnce(jsonResponse(400, 'invalid MicroTime value'));
    const svc = new LeaderElectionService(makeOptions(logger, { fetchImpl: fetchMock }));

    const svcInternal = svc as unknown as { tryAcquire: () => Promise<void> };
    await svcInternal.tryAcquire();

    const loggedError = logger.warn.mock.calls[0]?.[0]['error'];
    expect(loggedError).toContain('invalid MicroTime value');
  });

  it('logs the first failure and every FAILURE_LOG_INTERVAL-th failure after that', async () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const logger = makeLogger();
    const svc = new LeaderElectionService(
      makeOptions(logger, { fetchImpl: vi.fn().mockResolvedValue(jsonResponse(500, {})) }),
    );

    const svcInternal = svc as unknown as { tryAcquire: () => Promise<void> };
    for (let i = 0; i < 10; i++) {
      await svcInternal.tryAcquire();
    }

    expect(svc.consecutiveLeaseFailures).toBe(10);
    // Called on failure #1 and failure #10 — not on #2-9.
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('logs conflicting (409) lease operations at debug, not warn', async () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const logger = makeLogger();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          spec: {
            holderIdentity: 'pod-a',
            leaseDurationSeconds: 30,
            renewTime: new Date().toISOString(),
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse(409, {}));
    const svc = new LeaderElectionService(
      makeOptions(logger, { identity: 'pod-a', fetchImpl: fetchMock }),
    );
    (svc as unknown as { _isLeader: boolean })._isLeader = true;

    const svcInternal = svc as unknown as { tryRenew: () => Promise<void> };
    await svcInternal.tryRenew();

    expect(svc.consecutiveLeaseFailures).toBe(1);
    expect(logger.debug).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('resets the failure counter on a successful acquire', async () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const logger = makeLogger();
    const queued: Response[] = [];
    const svc = new LeaderElectionService(
      makeOptions(logger, {
        fetchImpl: () => Promise.resolve(queued.shift() ?? jsonResponse(500, {})),
      }),
    );

    const svcInternal = svc as unknown as { tryAcquire: () => Promise<void> };
    await svcInternal.tryAcquire();
    await svcInternal.tryAcquire();
    expect(svc.consecutiveLeaseFailures).toBe(2);

    queued.push(
      jsonResponse(404, {}), // GET: no existing lease
      jsonResponse(201, {}), // POST: acquire succeeds
    );
    await svcInternal.tryAcquire();
    expect(svc.consecutiveLeaseFailures).toBe(0);
  });
});

describe('LeaderElectionService — two instances, one fake Lease store', () => {
  interface StoredLease {
    metadata: { name: string; namespace: string; resourceVersion: string };
    spec: {
      holderIdentity: string;
      leaseDurationSeconds: number;
      acquireTime: string;
      renewTime: string;
    };
  }

  const collectionPath = '/apis/coordination.k8s.io/v1/namespaces/sardeenz/leases';
  const itemPath = `${collectionPath}/sardeenz-control-plane`;

  interface FakeLeaseStore {
    fetchImpl: typeof fetch;
    failingHolders: Set<string>;
    state: { conflictNextPut: boolean };
    holder: () => string | null;
  }

  /**
   * In-memory stand-in for the Kubernetes Lease API: GET/POST/PUT/DELETE on one namespaced
   * Lease, `resourceVersion` conflict semantics (409 on a stale PUT) and a switch to make a
   * given holder's writes fail — the two conditions a real failover goes through.
   */
  function createFakeLeaseStore(): FakeLeaseStore {
    let lease: StoredLease | null = null;
    let nextVersion = 1;
    const failingHolders = new Set<string>();
    const state = { conflictNextPut: false };

    /** Synchronous reply sites, wrapped once so the fake stays free of `async` with no `await`. */
    const respond = (status: number, body: unknown): Promise<Response> =>
      Promise.resolve(jsonResponse(status, body));

    const fetchImpl: typeof fetch = (input, init) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(raw).pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as StoredLease) : undefined;

      if (method === 'GET' && path === itemPath) {
        return respond(lease ? 200 : 404, lease ? structuredClone(lease) : {});
      }

      if (method === 'POST' && path === collectionPath) {
        if (lease) return respond(409, {});
        if (!body) return respond(400, {});
        lease = { ...body, metadata: { ...body.metadata, resourceVersion: String(nextVersion++) } };
        return respond(201, structuredClone(lease));
      }

      if (method === 'PUT' && path === itemPath) {
        if (!body) return respond(400, {});
        if (state.conflictNextPut) {
          state.conflictNextPut = false;
          return respond(409, {});
        }
        if (failingHolders.has(body.spec.holderIdentity)) return respond(500, {});
        if (!lease) return respond(404, {});
        if (body.metadata.resourceVersion !== lease.metadata.resourceVersion) {
          return respond(409, {});
        }
        lease = { ...body, metadata: { ...body.metadata, resourceVersion: String(nextVersion++) } };
        return respond(200, structuredClone(lease));
      }

      if (method === 'DELETE' && path === itemPath) {
        lease = null;
        return respond(200, {});
      }

      return respond(405, {});
    };

    return {
      fetchImpl,
      failingHolders,
      state,
      holder: (): string | null => lease?.spec.holderIdentity ?? null,
    };
  }

  /**
   * A 1 s lease clock (the API stores whole seconds) with a 50 ms renew interval: B can judge A's
   * lease expired well inside the 2 s ceiling the assertions allow, without faking clocks.
   */
  function makeInstance(store: FakeLeaseStore, identity: string, logger: MockLogger) {
    return new LeaderElectionService({
      leaseName: 'sardeenz-control-plane',
      leaseNamespace: 'sardeenz',
      renewIntervalMs: 50,
      leaseDurationMs: 1000,
      logger,
      baseUrl: 'https://fake.kube',
      identity,
      fetchImpl: store.fetchImpl,
    });
  }

  it('(a) a second instance sees a valid lease and stays a follower', async () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const store = createFakeLeaseStore();
    const a = makeInstance(store, 'pod-a', makeLogger());
    const b = makeInstance(store, 'pod-b', makeLogger());
    try {
      await a.start();
      expect(a.isLeader).toBe(true);

      await b.start();

      expect(b.isLeader).toBe(false);
      expect(b.consecutiveLeaseFailures).toBe(0);
      expect(store.holder()).toBe('pod-a');
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it("(b) a leader whose renewals fail steps down and the standby takes the lease", async () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const store = createFakeLeaseStore();
    const a = makeInstance(store, 'pod-a', makeLogger());
    const b = makeInstance(store, 'pod-b', makeLogger());
    try {
      await a.start();
      await b.start();
      expect(a.isLeader).toBe(true);
      expect(b.isLeader).toBe(false);

      // A's writes start failing: its lease is no longer renewed, so it expires and B wins it.
      store.failingHolders.add('pod-a');

      await until(() => !a.isLeader);
      await until(() => b.isLeader);
      expect(store.holder()).toBe('pod-b');
      expect(a.isLeader).toBe(false);
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it('(c) a released lease is acquired by the standby on its next tick, without waiting for expiry', async () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const store = createFakeLeaseStore();
    const a = makeInstance(store, 'pod-a', makeLogger());
    const b = makeInstance(store, 'pod-b', makeLogger());
    try {
      await a.start();
      await b.start();
      expect(b.isLeader).toBe(false);

      await a.stop();

      // Well inside the 1 s lease duration: the DELETE released the lease, expiry did not.
      await until(() => b.isLeader, 400);
      expect(store.holder()).toBe('pod-b');
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it('(d) a conflicting (409) renewal is logged at debug and steps the leader down', async () => {
    process.env['KUBERNETES_SERVICE_HOST'] = '10.0.0.1';
    const store = createFakeLeaseStore();
    const logger = makeLogger();
    const a = makeInstance(store, 'pod-a', logger);
    try {
      await a.start();
      expect(a.isLeader).toBe(true);

      // Another writer bumped the resourceVersion between A's GET and its PUT.
      store.state.conflictNextPut = true;

      await until(() => logger.debug.mock.calls.length > 0);
      // A 409 means another instance holds the lease, so stepping down is correct — the
      // distinguishing behaviour is the debug-level log instead of a warn (alert fatigue).
      await until(() => !a.isLeader);
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      await a.stop();
    }
  });
});

describe('LeaderElectionService — stop()', () => {
  it('resets leader status and the failure counter', async () => {
    const svc = new LeaderElectionService(makeOptions(makeLogger()));
    (svc as unknown as { _isLeader: boolean })._isLeader = true;
    (svc as unknown as { _consecutiveLeaseFailures: number })._consecutiveLeaseFailures = 5;

    await svc.stop();

    expect(svc.isLeader).toBe(false);
    expect(svc.consecutiveLeaseFailures).toBe(0);
  });
});
