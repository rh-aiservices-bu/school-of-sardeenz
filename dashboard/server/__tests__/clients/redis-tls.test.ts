// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisSpy = vi.hoisted(() => vi.fn());

vi.mock('ioredis', () => ({ Redis: redisSpy, default: redisSpy }));

// Dynamic on purpose (repo pattern, dashboard/server/__tests__/clients/redis.test.ts): the module
// under test must be loaded after the hoisted ioredis mock is registered.
const { RedisReader } = await import('../../clients/redis.js');
import type { Config } from '../../config.js';

const PEM = '-----BEGIN CERTIFICATE-----\nfake-ca\n-----END CERTIFICATE-----\n';

let caDir: string;
let caPath: string;

function redisReader(redisUrl: string, serviceCaPath = caPath): InstanceType<typeof RedisReader> {
  return new RedisReader({ redisUrl, serviceCaPath } as Config);
}

beforeEach(async () => {
  redisSpy.mockClear();
  caDir = await mkdtemp(join(tmpdir(), 'bff-redis-ca-'));
  caPath = join(caDir, 'ca.crt');
  await writeFile(caPath, PEM);
});

afterEach(async () => {
  await rm(caDir, { recursive: true, force: true });
});

describe('RedisReader data-store TLS (ADR-041 §8)', () => {
  it('passes tls.ca from a readable bundle for a rediss URL', () => {
    redisReader('rediss://sardeenz-redis:6379');

    expect(redisSpy).toHaveBeenCalledWith(
      'rediss://sardeenz-redis:6379',
      expect.objectContaining({ tls: { ca: PEM } }),
    );
  });

  it('never passes tls to a redis:// client even when the knob is set', () => {
    redisReader('redis://localhost:6379');

    const [, options] = redisSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(options).not.toHaveProperty('tls');
  });

  it('throws naming SARDEENZ_SERVICE_CA_PATH when the bundle cannot be read', () => {
    expect(() => redisReader('rediss://sardeenz-redis:6379', join(caDir, 'missing.crt'))).toThrow(
      /SARDEENZ_SERVICE_CA_PATH/,
    );
  });

  it('rejects a zero-byte bundle instead of trusting the default store', async () => {
    await writeFile(caPath, '');

    expect(() => redisReader('rediss://sardeenz-redis:6379')).toThrow(
      /Empty SARDEENZ_SERVICE_CA_PATH/,
    );
    expect(redisSpy).not.toHaveBeenCalled();
  });

  it('rejects a whitespace-only bundle instead of trusting the default store', async () => {
    await writeFile(caPath, '  \n\t ');

    expect(() => redisReader('rediss://sardeenz-redis:6379')).toThrow(
      /Empty SARDEENZ_SERVICE_CA_PATH/,
    );
    expect(redisSpy).not.toHaveBeenCalled();
  });

  it('passes an explicit tls object when a rediss URL has no bundle', () => {
    // `{}` (not undefined): ioredis's own scheme check is case-sensitive, so an upper-case
    // REDISS URL would otherwise be treated as plaintext.
    redisReader('rediss://sardeenz-redis:6379', '');

    expect(redisSpy).toHaveBeenCalledWith(
      'rediss://sardeenz-redis:6379',
      expect.objectContaining({ tls: {} }),
    );
  });

  it('honours an upper-case REDISS scheme', () => {
    redisReader('REDISS://sardeenz-redis:6379');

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
      expect(() => redisReader(`rediss://sardeenz-redis:6379${query}`)).toThrow(
        /"tls" URL query parameter/,
      );
    },
  );

  it('fails closed when a rediss URL cannot be parsed', () => {
    expect(() => redisReader('rediss://sardeenz-redis:notaport')).toThrow(
      /"tls" URL query parameter/,
    );
  });
});
