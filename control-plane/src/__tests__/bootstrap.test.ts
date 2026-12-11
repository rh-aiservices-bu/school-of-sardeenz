// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Config } from '../config.js';
import { bootstrapDataStores, needsServiceCaWait, startupMaterialPaths } from '../bootstrap.js';

const PEM = '-----BEGIN CERTIFICATE-----\nfake-ca\n-----END CERTIFICATE-----\n';
const BASE = 'postgresql://sardeenz:sardeenz@sardeenz-postgres:5432/sardeenz';
const SSLMODES = ['require', 'verify-ca', 'verify-full', 'no-verify', 'prefer'] as const;

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cp-bootstrap-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('needsServiceCaWait (ADR-041 §6, #384)', () => {
  const caPath = join('/tmp', 'ca.crt');

  it('is never true without the knob, even when both clients opt into TLS', () => {
    const tlsUrls = {
      redisUrl: 'rediss://redis:6379',
      databaseUrl: `${BASE}?sslmode=verify-full`,
    };

    expect(needsServiceCaWait({ ...tlsUrls, serviceCaPath: '' })).toBe(false);
    expect(needsServiceCaWait({ ...tlsUrls, serviceCaPath: '   ' })).toBe(false);
  });

  it('is false when the knob is set but both data-store URLs are plaintext', () => {
    expect(
      needsServiceCaWait({
        redisUrl: 'redis://localhost:6379',
        databaseUrl: BASE,
        serviceCaPath: caPath,
      }),
    ).toBe(false);
  });

  it.each(['rediss://redis:6379', 'REDISS://redis:6379'])(
    'is true for a %s Redis URL',
    (redisUrl) => {
      expect(needsServiceCaWait({ redisUrl, databaseUrl: BASE, serviceCaPath: caPath })).toBe(true);
    },
  );

  it.each(SSLMODES)('is true for sslmode=%s', (mode) => {
    expect(
      needsServiceCaWait({
        redisUrl: 'redis://localhost:6379',
        databaseUrl: `${BASE}?sslmode=${mode}`,
        serviceCaPath: caPath,
      }),
    ).toBe(true);
  });

  it('is false for sslmode=disable or an unknown mode', () => {
    for (const mode of ['disable', 'bogus']) {
      expect(
        needsServiceCaWait({
          redisUrl: 'redis://localhost:6379',
          databaseUrl: `${BASE}?sslmode=${mode}`,
          serviceCaPath: caPath,
        }),
      ).toBe(false);
    }
  });

  it('is false when the operator supplies sslrootcert', () => {
    expect(
      needsServiceCaWait({
        redisUrl: 'redis://localhost:6379',
        databaseUrl: `${BASE}?sslmode=verify-full&sslrootcert=${encodeURIComponent('/operator/ca.crt')}`,
        serviceCaPath: caPath,
      }),
    ).toBe(false);
  });

  it.each(['postgres://user@/db?sslmode=require', 'not a url'])(
    'is false for a URL WHATWG URL rejects (%s)',
    (databaseUrl) => {
      expect(
        needsServiceCaWait({
          redisUrl: 'redis://localhost:6379',
          databaseUrl,
          serviceCaPath: caPath,
        }),
      ).toBe(false);
    },
  );

  it('is false for a non-rediss scheme', () => {
    expect(
      needsServiceCaWait({
        redisUrl: 'valkeys://host:6379',
        databaseUrl: BASE,
        serviceCaPath: caPath,
      }),
    ).toBe(false);
  });
});

describe('startupMaterialPaths (ADR-041 §6, #384)', () => {
  const caPath = join('/tmp', 'ca.crt');
  const cert = join('/tmp', 'tls.crt');
  const key = join('/tmp', 'tls.key');
  const plaintext = { redisUrl: 'redis://localhost:6379', databaseUrl: BASE };
  const noServingTls = { tlsCertPath: '', tlsKeyPath: '' };

  it('is empty on a plaintext run', () => {
    expect(
      startupMaterialPaths({ ...plaintext, serviceCaPath: '', ...noServingTls }),
    ).toEqual([]);
  });

  it('is empty when the knob is set but both data-store URLs are plaintext', () => {
    expect(
      startupMaterialPaths({ ...plaintext, serviceCaPath: caPath, ...noServingTls }),
    ).toEqual([]);
  });

  it('is the CA alone when only the Redis URL opts into TLS', () => {
    expect(
      startupMaterialPaths({
        redisUrl: 'rediss://redis:6379',
        databaseUrl: BASE,
        serviceCaPath: caPath,
        ...noServingTls,
      }),
    ).toEqual([caPath]);
  });

  it('is the CA alone when only the PostgreSQL URL opts into TLS', () => {
    expect(
      startupMaterialPaths({
        redisUrl: 'redis://localhost:6379',
        databaseUrl: `${BASE}?sslmode=verify-full`,
        serviceCaPath: caPath,
        ...noServingTls,
      }),
    ).toEqual([caPath]);
  });

  it('lists the CA exactly once when both clients opt into TLS', () => {
    expect(
      startupMaterialPaths({
        redisUrl: 'rediss://redis:6379',
        databaseUrl: `${BASE}?sslmode=verify-full`,
        serviceCaPath: caPath,
        ...noServingTls,
      }),
    ).toEqual([caPath]);
  });

  it('is the cert/key pair when only serving TLS is configured', () => {
    expect(
      startupMaterialPaths({
        ...plaintext,
        serviceCaPath: '',
        tlsCertPath: cert,
        tlsKeyPath: key,
      }),
    ).toEqual([cert, key]);
  });

  it('orders the CA before the serving cert/key pair', () => {
    expect(
      startupMaterialPaths({
        redisUrl: 'rediss://redis:6379',
        databaseUrl: BASE,
        serviceCaPath: caPath,
        tlsCertPath: cert,
        tlsKeyPath: key,
      }),
    ).toEqual([caPath, cert, key]);
  });
});

describe('bootstrapDataStores (ADR-041 §6, #384)', () => {
  it('constructs both clients only after a late CA bundle appears', async () => {
    const caPath = join(dir, 'service-ca.crt'); // does not exist yet
    const config = {
      redisUrl: 'rediss://redis:6379',
      databaseUrl: BASE, // plaintext DB: only the Redis client opts in
      serviceCaPath: caPath,
    } as Config;
    // Real timers on purpose: the arrival is an fs event that `waitForFile` polls for, which fake
    // timers cannot drive (same reason as `__tests__/wait-for-file.test.ts`).
    setTimeout(() => {
      void writeFile(caPath, PEM);
    }, 100);

    const { redis, db } = await bootstrapDataStores(config);
    try {
      expect(redis.status).toBe('wait'); // lazy: no connection attempted
      expect(redis.options.tls?.ca).toBe(PEM); // the CA the wait proved present
    } finally {
      redis.disconnect();
      await db.end();
    }
  });

  it('does not wait when the knob is set but both data-store URLs are plaintext', async () => {
    const config = {
      redisUrl: 'redis://localhost:6379',
      databaseUrl: BASE,
      serviceCaPath: join(dir, 'never-created.crt'), // a wait would hit the 120 s bound
    } as Config;

    const { redis, db } = await bootstrapDataStores(config);
    try {
      expect(redis.status).toBe('wait');
    } finally {
      redis.disconnect();
      await db.end();
    }
  });
});
