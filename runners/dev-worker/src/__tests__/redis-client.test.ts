// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisSpy = vi.hoisted(() => vi.fn());

vi.mock('ioredis', () => ({ Redis: redisSpy, default: redisSpy }));

// Dynamic on purpose (repo pattern, dashboard/server/__tests__/clients/redis.test.ts): the module
// under test must be loaded after the hoisted ioredis mock is registered.
const { createWorkerRedis, needsServiceCaWait } = await import('../redis-client.js');
import type { DevWorkerConfig } from '../config.js';

const PEM = '-----BEGIN CERTIFICATE-----\nfake-ca\n-----END CERTIFICATE-----\n';

let caDir: string;
let caPath: string;

function workerRedis(redisUrl: string, serviceCaPath = caPath): void {
  createWorkerRedis({ redisUrl, serviceCaPath } as DevWorkerConfig);
}

beforeEach(async () => {
  redisSpy.mockClear();
  caDir = await mkdtemp(join(tmpdir(), 'worker-redis-ca-'));
  caPath = join(caDir, 'ca.crt');
  await writeFile(caPath, PEM);
});

afterEach(async () => {
  await rm(caDir, { recursive: true, force: true });
});

describe('createWorkerRedis data-store TLS (ADR-041 §8)', () => {
  it('passes tls.ca from a readable bundle for a rediss URL', () => {
    workerRedis('rediss://sardeenz-redis:6379');

    expect(redisSpy).toHaveBeenCalledWith(
      'rediss://sardeenz-redis:6379',
      expect.objectContaining({ tls: { ca: PEM } }),
    );
  });

  it('never passes tls to a redis:// client even when the knob is set', () => {
    workerRedis('redis://localhost:6379');

    const [, options] = redisSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(options).not.toHaveProperty('tls');
  });

  it('throws naming SARDEENZ_SERVICE_CA_PATH when the bundle cannot be read', () => {
    expect(() => workerRedis('rediss://sardeenz-redis:6379', join(caDir, 'missing.crt'))).toThrow(
      /SARDEENZ_SERVICE_CA_PATH/,
    );
  });

  it('rejects a zero-byte bundle instead of trusting the default store', async () => {
    await writeFile(caPath, '');

    expect(() => workerRedis('rediss://sardeenz-redis:6379')).toThrow(
      /Empty SARDEENZ_SERVICE_CA_PATH/,
    );
    expect(redisSpy).not.toHaveBeenCalled();
  });

  it('rejects a whitespace-only bundle instead of trusting the default store', async () => {
    await writeFile(caPath, '  \n\t ');

    expect(() => workerRedis('rediss://sardeenz-redis:6379')).toThrow(
      /Empty SARDEENZ_SERVICE_CA_PATH/,
    );
    expect(redisSpy).not.toHaveBeenCalled();
  });

  it('passes an explicit tls object when a rediss URL has no bundle', () => {
    workerRedis('rediss://sardeenz-redis:6379', '');

    expect(redisSpy).toHaveBeenCalledWith(
      'rediss://sardeenz-redis:6379',
      expect.objectContaining({ tls: {} }),
    );
  });

  it('honours an upper-case REDISS scheme', () => {
    workerRedis('REDISS://sardeenz-redis:6379');

    expect(redisSpy).toHaveBeenCalledWith(
      'REDISS://sardeenz-redis:6379',
      expect.objectContaining({ tls: { ca: PEM } }),
    );
  });

  it.each(['?tls=1', '?tls', '?%74ls=1'])(
    'rejects a rediss URL that carries a tls query parameter (%s)',
    (query) => {
      // ioredis folds URL query keys into its options BEFORE the helper's object (lodash.defaults),
      // so a `tls` key — valued, valueless or percent-encoded — would silently shadow `tls: { ca }`.
      expect(() => workerRedis(`rediss://sardeenz-redis:6379${query}`)).toThrow(
        /"tls" URL query parameter/,
      );
    },
  );

  it('fails closed when a rediss URL cannot be parsed', () => {
    expect(() => workerRedis('rediss://sardeenz-redis:notaport')).toThrow(
      /"tls" URL query parameter/,
    );
  });
});

describe('needsServiceCaWait (ADR-041 §6 bounded injection wait)', () => {
  it('waits only for a rediss URL with the knob set', () => {
    const base = { serviceCaPath: caPath };
    expect(needsServiceCaWait({ ...base, redisUrl: 'rediss://sardeenz-redis:6379' })).toBe(true);
    expect(needsServiceCaWait({ ...base, redisUrl: 'REDISS://sardeenz-redis:6379' })).toBe(true);
    expect(needsServiceCaWait({ ...base, redisUrl: 'redis://localhost:6379' })).toBe(false);
    expect(needsServiceCaWait({ ...base, redisUrl: 'valkeys://sardeenz-redis:6379' })).toBe(false);
    expect(needsServiceCaWait({ redisUrl: 'rediss://sardeenz-redis:6379', serviceCaPath: '' })).toBe(
      false,
    );
  });
});
