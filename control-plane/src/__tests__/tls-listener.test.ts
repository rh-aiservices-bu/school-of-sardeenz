// @vitest-environment node
// Fixtures: tests/fixtures/tls/ — test-only PKI, never referenced by a manifest (ADR-041).
// Regenerate with `python3 tests/fixtures/tls/generate.py`. No test pins a fingerprint: ECDSA
// signatures are randomised, so the PEM bytes differ per regeneration.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Agent } from 'undici';
import { describe, it, expect, vi } from 'vitest';

import { buildServer, buildAdminServer } from '../server.js';
import type { Config } from '../config.js';
import type { RouteDeps } from '../routes/deps.js';
import { RebalancingMode } from '@sardeenz/types';

const FIXTURES = resolve(import.meta.dirname, '../../../tests/fixtures/tls');
const CERT = resolve(FIXTURES, 'server.crt');
const KEY = resolve(FIXTURES, 'server.key');
const CA = readFileSync(resolve(FIXTURES, 'ca.crt'), 'utf8');
const WRONG_CA = readFileSync(resolve(FIXTURES, 'unrelated-ca.crt'), 'utf8');

// Same server-assembly fidelity as admin-listener.test.ts: the real factories over mocked deps,
// so the assertions cover the actual Fastify instance the entrypoint builds.
function makeConfig(): Config {
  return {
    listenAddr: '0.0.0.0',
    listenPort: 3000,
    adminListenAddr: '0.0.0.0',
    adminListenPort: 3001,
    logLevel: 'silent',
    redisUrl: 'redis://localhost:6379',
    databaseUrl: 'postgresql://sardeenz:sardeenz@localhost:5432/sardeenz',
    redisKeyPrefix: 'sardeenz',
    leaseName: 'sardeenz-control-plane',
    leaseNamespace: 'default',
    workerHeartbeatTimeoutSecs: 30,
    evictionMaxPerCycle: 3,
    colocationMaxPoolHeadroomPercent: 50,
    poolPressureEnabled: false,
    poolPressureThresholdPercent: 90,
    poolPressureReleaseTargetPercent: 75,
    poolPressureDebounceTicks: 3,
    rebalanceDefaultMode: RebalancingMode.off,
    rebalanceMemoryThresholdPercent: 80,
    rebalanceMemoryReleaseTargetPercent: 70,
    rebalancePoolThresholdPercent: 80,
    rebalancePoolReleaseTargetPercent: 70,
    rebalanceDebounceTicks: 3,
    rebalanceMinActiveSecs: 300,
    rebalanceAllowSimulatedTelemetry: false,
    rebalanceModelCooldownSecs: 900,
    rebalanceFailureCooldownSecs: 1800,
    rebalanceBreakerThreshold: 3,
    rebalanceBreakerWindowSecs: 1800,
    sleepTimeoutSecs: 300,
    wakeTimeoutSecs: 300,
    healthCheckIntervalSecs: 10,
    deployTimeoutSecs: 900,
    reconciliationIntervalSecs: 30,
    recoveryStalledAfterTicks: 10,
    workerVanishedAfterTicks: 3,
    modelImportMaxModels: 50,
    modelImportMaxDocumentBytes: 1048576,
    runnerCatalogUrl: 'http://catalog.test/runners.yaml',
    modulesDir: '/modules',
    weightsDir: '/weights',
    weightsApiToken: '',
    weightsPlacementTimeoutSecs: 3600,
    sifImporter: 'stub',
    apptainerBin: 'apptainer',
    verifySif: false,
    allowInsecureCatalog: false,
    apiToken: '',
    workerToken: '',
    tlsCertPath: CERT,
    tlsKeyPath: KEY,
    serviceCaPath: '',
  };
}

type LeaderElectionStub = { readonly isLeader: boolean; readonly consecutiveLeaseFailures: number };

const leaderElection: LeaderElectionStub = { isLeader: true, consecutiveLeaseFailures: 0 };

function makeRouteDeps(config: Config): RouteDeps {
  return {
    config,
    modelRepository: { findAll: vi.fn(() => Promise.resolve([])) },
    lifecycle: {
      getAllInstances: vi.fn(() => Promise.resolve([])),
      getLastInferenceTimestamps: vi.fn(() => Promise.resolve(new Map())),
    },
    memoryBudget: {
      getAllBudgets: vi.fn(() => []),
      getWorkerBudget: vi.fn(() => undefined),
    },
    workerPool: { getAllWorkers: vi.fn(() => []) },
    routingMap: {},
    placement: {},
    eviction: {},
    sleepWake: {},
    deployOrchestration: {},
    leaderElection,
    notifications: {},
    catalogService: {},
    moduleStore: {},
    weightsBrowser: {},
    createRunnerClient: vi.fn(() => ({})),
    createWorkerClient: vi.fn(() => ({})),
    memoryProfiles: {} as unknown as RouteDeps['memoryProfiles'],
  } as unknown as RouteDeps;
}

const redisStub = { ping: vi.fn(() => Promise.resolve('PONG')) };
const dbStub = { query: vi.fn(() => Promise.resolve({ rowCount: 1 })) };

async function listenApiTls(): Promise<{ port: number; close: () => Promise<void> }> {
  const config = makeConfig();
  const app = await buildServer({
    config,
    redis: redisStub as unknown as Parameters<typeof buildServer>[0]['redis'],
    db: dbStub as unknown as Parameters<typeof buildServer>[0]['db'],
    routes: makeRouteDeps(config),
    tls: { key: readFileSync(KEY), cert: readFileSync(CERT) },
  });
  // 0.0.0.0 so the 127.0.0.2 case is a certificate-name failure, not a refused connection.
  await app.listen({ host: '0.0.0.0', port: 0 });
  const address = app.server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP address');
  }
  return { port: address.port, close: () => app.close() };
}

async function fetchWith(url: string, connect?: { ca?: string }): Promise<{ status: number }> {
  const agent = new Agent(connect ? { connect } : {});
  // undici's `dispatcher` is not part of DOM RequestInit; an `object`-typed init sidesteps the
  // excess-property check without a cast (same pattern as clients/prometheus.ts).
  const init: object = { dispatcher: agent };
  try {
    return await fetch(url, init);
  } finally {
    await agent.close();
  }
}

/** The socket-layer error code behind an undici `fetch` rejection (`TypeError: fetch failed`). */
function rejectionCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('cause' in error)) return undefined;
  const { cause } = error;
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return undefined;
  const { code } = cause;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Asserts the request is rejected by TLS verification with `code`, not by a refused connection.
 * The listener binds 0.0.0.0, so 127.0.0.2 reaches the handshake (Linux makes all of 127.0.0.0/8
 * local); a certificate/hostname code is therefore the only thing that can appear here.
 */
async function expectTlsRejection(
  url: string,
  connect: { ca?: string } | undefined,
  code: string,
): Promise<void> {
  const agent = new Agent(connect ? { connect } : {});
  const init: object = { dispatcher: agent };
  try {
    await fetch(url, init);
    throw new Error(`expected ${url} to be rejected, but it succeeded`);
  } catch (error) {
    expect(rejectionCode(error)).toBe(code);
  } finally {
    await agent.close();
  }
}

describe('control-plane API listener TLS (ADR-041)', () => {
  it('serves HTTPS for the IP SAN', async () => {
    const server = await listenApiTls();
    try {
      const res = await fetchWith(`https://127.0.0.1:${server.port}/healthz`, { ca: CA });
      expect(res.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('serves HTTPS for the localhost DNS SAN', async () => {
    const server = await listenApiTls();
    try {
      const res = await fetchWith(`https://localhost:${server.port}/healthz`, { ca: CA });
      expect(res.status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it('rejects a client that trusts only the system roots', async () => {
    const server = await listenApiTls();
    try {
      await expectTlsRejection(
        `https://127.0.0.1:${server.port}/healthz`,
        undefined,
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      );
    } finally {
      await server.close();
    }
  });

  it('rejects a client trusting an unrelated CA (fail closed, no plaintext retry)', async () => {
    const server = await listenApiTls();
    try {
      await expectTlsRejection(
        `https://127.0.0.1:${server.port}/healthz`,
        { ca: WRONG_CA },
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      );
    } finally {
      await server.close();
    }
  });

  it('rejects a host the certificate does not name', async () => {
    const server = await listenApiTls();
    try {
      await expectTlsRejection(
        `https://127.0.0.2:${server.port}/healthz`,
        { ca: CA },
        'ERR_TLS_CERT_ALTNAME_INVALID',
      );
    } finally {
      await server.close();
    }
  });

  it('has no plaintext listener on the API port', async () => {
    const server = await listenApiTls();
    try {
      // Not a TLS-verification code: the TLS client speaks to a TLS port, and a plaintext
      // request against that port must fail at the socket, proving no HTTP listener exists.
      await expectTlsRejection(
        `http://127.0.0.1:${server.port}/healthz`,
        undefined,
        'UND_ERR_SOCKET',
      );
    } finally {
      await server.close();
    }
  });

  it('keeps the admin listener plaintext (metrics + kubelet probes stay on :3001)', async () => {
    const config = makeConfig();
    const adminApp = await buildAdminServer({
      config,
      redis: redisStub as unknown as Parameters<typeof buildAdminServer>[0]['redis'],
      db: dbStub as unknown as Parameters<typeof buildAdminServer>[0]['db'],
      leaderElection,
    });
    await adminApp.listen({ host: '127.0.0.1', port: 0 });
    const address = adminApp.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('expected a TCP address');
    }
    try {
      const res = await fetch(`http://127.0.0.1:${address.port}/healthz`);
      expect(res.status).toBe(200);
    } finally {
      await adminApp.close();
    }
  });
});
