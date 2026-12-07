import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Config } from '../../config.js';
import { createRedisClient, type Redis } from '../redis.js';

const PEM = '-----BEGIN CERTIFICATE-----\nfake-ca\n-----END CERTIFICATE-----\n';

let caDir: string;
let caPath: string;
const clients: Redis[] = [];

function config(redisUrl: string, serviceCaPath = caPath): Config {
  return { redisUrl, serviceCaPath } as Config;
}

beforeEach(async () => {
  caDir = await mkdtemp(join(tmpdir(), 'cp-redis-ca-'));
  caPath = join(caDir, 'ca.crt');
  await writeFile(caPath, PEM);
});

afterEach(async () => {
  // `lazyConnect` means nothing was dialled; disconnect still tears down the client.
  for (const client of clients.splice(0)) client.disconnect();
  await rm(caDir, { recursive: true, force: true });
});

describe('createRedisClient data-store TLS (ADR-041 §8)', () => {
  it('sets tls.ca from a readable bundle for a rediss URL', () => {
    const client = createRedisClient(config('rediss://sardeenz-redis:6379'));
    clients.push(client);

    expect(client.options.tls?.ca).toBe(PEM);
  });

  it('never passes tls to a redis:// client even when the knob is set', () => {
    const client = createRedisClient(config('redis://localhost:6379'));
    clients.push(client);

    expect(client.options.tls).toBeUndefined();
  });

  it('honours an upper-case REDISS scheme', () => {
    // ioredis's own scheme check is a case-sensitive startsWith("rediss://"); the helper must
    // not let the upper-case form silently downgrade to plaintext or drop the bundle.
    const client = createRedisClient(config('REDISS://sardeenz-redis:6379'));
    clients.push(client);

    expect(client.options.tls?.ca).toBe(PEM);
  });

  it.each(['?tls=1', '?tls', '?%74ls=1'])(
    'rejects a rediss URL that carries a tls query parameter (%s)',
    (query) => {
      // ioredis folds URL query keys into its options BEFORE the helper's object (lodash.defaults),
      // so a `tls` key — valued, valueless or percent-encoded — would silently shadow `tls: { ca }`.
      expect(() => createRedisClient(config(`rediss://sardeenz-redis:6379${query}`))).toThrow(
        /"tls" URL query parameter/,
      );
    },
  );

  it('fails closed when a rediss URL cannot be parsed', () => {
    expect(() => createRedisClient(config('rediss://sardeenz-redis:notaport'))).toThrow(
      /"tls" URL query parameter/,
    );
  });

  it('throws naming SARDEENZ_SERVICE_CA_PATH when the bundle cannot be read', () => {
    expect(() =>
      createRedisClient(config('rediss://sardeenz-redis:6379', join(caDir, 'missing.crt'))),
    ).toThrow(/SARDEENZ_SERVICE_CA_PATH/);
  });

  it('rejects a zero-byte bundle instead of trusting the default store', async () => {
    await writeFile(caPath, '');

    expect(() => createRedisClient(config('rediss://sardeenz-redis:6379'))).toThrow(
      /Empty SARDEENZ_SERVICE_CA_PATH/,
    );
    expect(() => createRedisClient(config('rediss://sardeenz-redis:6379'))).toThrow(caPath);
  });

  it('rejects a whitespace-only bundle instead of trusting the default store', async () => {
    await writeFile(caPath, '  \n\t ');

    expect(() => createRedisClient(config('rediss://sardeenz-redis:6379'))).toThrow(
      /Empty SARDEENZ_SERVICE_CA_PATH/,
    );
    expect(() => createRedisClient(config('rediss://sardeenz-redis:6379'))).toThrow(caPath);
  });
});
