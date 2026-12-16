// @vitest-environment node
// Fixtures: tests/fixtures/tls/ — test-only PKI, never referenced by a manifest (ADR-041).
// Regenerate with `python3 tests/fixtures/tls/generate.py`. No test pins a fingerprint: ECDSA
// signatures are randomised, so the PEM bytes differ per regeneration.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from 'undici';

import { ControlPlaneClient } from '../../clients/control-plane.js';
import type { Config } from '../../config.js';

const FIXTURES = resolve(import.meta.dirname, '../../../../tests/fixtures/tls');
const CERT = resolve(FIXTURES, 'server.crt');
const KEY = resolve(FIXTURES, 'server.key');
const CA = resolve(FIXTURES, 'ca.crt');
const WRONG_CA = resolve(FIXTURES, 'unrelated-ca.crt');

const baseConfig: Config = {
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
  upstreamTimeoutMs: 2_000,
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

/** Fast retry policy: one retry at 1 ms, so a failure case finishes in milliseconds. */
const FAST_RETRY = { delaysMs: [1], perAttemptMs: 500 } as const;

const servers: https.Server[] = [];

async function listenTls(): Promise<number> {
  const server = https.createServer(
    { key: readFileSync(KEY), cert: readFileSync(CERT) },
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    },
  );
  servers.push(server);
  await new Promise<void>((done) => {
    // 0.0.0.0 so the 127.0.0.2 case is a certificate-name failure, not a refused connection.
    server.listen(0, '0.0.0.0', done);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP address');
  }
  return address.port;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.close(() => {
            done();
          });
        }),
    ),
  );
});

function tlsConfig(overrides: Partial<Config>): Config {
  return { ...baseConfig, serviceCaPath: CA, ...overrides };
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
 * The client wraps a transport failure in a generic `502 UPSTREAM_ERROR` (the deliberate
 * "Control plane unreachable" shape), so the reason a case failed is asserted on a direct undici
 * request instead. The server binds 0.0.0.0, so 127.0.0.2 reaches the handshake and the rejection
 * is genuinely a certificate-name failure, never ECONNREFUSED.
 */
async function expectDirectTlsRejection(url: string, ca: string, code: string): Promise<void> {
  const agent = new Agent({ connect: { ca } });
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

describe('ControlPlaneClient over TLS (ADR-041)', () => {
  it('dials the IP SAN with the configured bundle', async () => {
    const port = await listenTls();
    const client = new ControlPlaneClient(
      tlsConfig({ controlPlaneUrl: `https://127.0.0.1:${port}` }),
      FAST_RETRY,
    );

    await expect(client.listModels()).resolves.toMatchObject({ status: 200 });
  });

  it('dials the localhost DNS SAN with the same bundle', async () => {
    const port = await listenTls();
    const client = new ControlPlaneClient(
      tlsConfig({ controlPlaneUrl: `https://localhost:${port}` }),
      FAST_RETRY,
    );

    await expect(client.listModels()).resolves.toMatchObject({ status: 200 });
  });

  it('fails closed with an UPSTREAM_ERROR when the bundle is the wrong CA', async () => {
    const port = await listenTls();
    const client = new ControlPlaneClient(
      tlsConfig({ controlPlaneUrl: `https://127.0.0.1:${port}`, serviceCaPath: WRONG_CA }),
      FAST_RETRY,
    );

    await expectDirectTlsRejection(
      `https://127.0.0.1:${port}/api/v1/models`,
      readFileSync(WRONG_CA, 'utf8'),
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    );
    await expect(client.listModels()).rejects.toMatchObject({
      statusCode: 502,
      code: 'UPSTREAM_ERROR',
    });
  });

  it('fails closed when the URL host is not a certificate name', async () => {
    const port = await listenTls();
    const client = new ControlPlaneClient(
      tlsConfig({ controlPlaneUrl: `https://127.0.0.2:${port}` }),
      FAST_RETRY,
    );

    await expectDirectTlsRejection(
      `https://127.0.0.2:${port}/api/v1/models`,
      readFileSync(CA, 'utf8'),
      'ERR_TLS_CERT_ALTNAME_INVALID',
    );
    await expect(client.listModels()).rejects.toMatchObject({
      statusCode: 502,
      code: 'UPSTREAM_ERROR',
    });
  });

  it('throws at construction when the CA file cannot be read', () => {
    expect(
      () =>
        new ControlPlaneClient(
          tlsConfig({
            controlPlaneUrl: 'https://127.0.0.1:1',
            serviceCaPath: resolve(FIXTURES, 'missing-ca.crt'),
          }),
          FAST_RETRY,
        ),
    ).toThrow(/Failed to read SARDEENZ_SERVICE_CA_PATH/);
  });

  it('throws at construction when the CA bundle does not parse', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sardeenz-garbage-ca-'));
    const path = join(dir, 'ca.crt');
    await writeFile(path, 'garbage bytes, not a certificate bundle\n');
    try {
      expect(
        () =>
          new ControlPlaneClient(
            tlsConfig({ controlPlaneUrl: 'https://127.0.0.1:1', serviceCaPath: path }),
            FAST_RETRY,
          ),
      ).toThrow(/Failed to parse SARDEENZ_SERVICE_CA_PATH/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws at construction for an https URL built with no CA path (defence in depth)', () => {
    expect(
      () =>
        new ControlPlaneClient(
          { ...baseConfig, controlPlaneUrl: 'https://127.0.0.1:1', serviceCaPath: '' },
          FAST_RETRY,
        ),
    ).toThrow(/no system-root fallback/);
  });

  it('probes /healthz over TLS with the long-lived dispatcher', async () => {
    const port = await listenTls();
    const client = new ControlPlaneClient(
      tlsConfig({ controlPlaneUrl: `https://127.0.0.1:${port}` }),
      FAST_RETRY,
    );

    // Without the dispatcher the global fetch verifies against system roots and returns false,
    // which would make the BFF's /readyz permanently false under TLS.
    await expect(client.isHealthy()).resolves.toBe(true);
  });
});
