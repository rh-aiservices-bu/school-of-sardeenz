import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Config } from '../../config.js';
import { createDatabasePool } from '../database.js';
import { databaseUsesServiceCa, withServiceCa } from '../database-tls.js';

const PEM = '-----BEGIN CERTIFICATE-----\nfake-ca\n-----END CERTIFICATE-----\n';
const BASE = 'postgresql://sardeenz:sardeenz@sardeenz-postgres:5432/sardeenz';

let caDir: string;
let caPath: string;

beforeEach(async () => {
  caDir = await mkdtemp(join(tmpdir(), 'cp-pg-ca-'));
  caPath = join(caDir, 'ca.crt');
  await writeFile(caPath, PEM);
});

afterEach(async () => {
  await rm(caDir, { recursive: true, force: true });
});

/** pg's parsed `ssl` option, read off the runtime-only `connectionParameters` property. */
type PgSsl = { ca?: string } | false | undefined;

function paramsOf(rewritten: string): PgSsl {
  // `connectionParameters` is a runtime property pg does not declare in its types.
  const client = new pg.Client({ connectionString: rewritten });
  const { connectionParameters } = client as unknown as {
    connectionParameters: { ssl?: PgSsl };
  };
  return connectionParameters.ssl;
}

describe('withServiceCa (ADR-041 §8)', () => {
  it('leaves a plaintext URL byte-for-byte unchanged and never reads the knob', () => {
    const missing = join(caDir, 'missing.crt');
    expect(withServiceCa(BASE, missing)).toBe(BASE);
  });

  it('leaves the URL unchanged when the knob is unset', () => {
    expect(withServiceCa(`${BASE}?sslmode=verify-full`, '')).toBe(`${BASE}?sslmode=verify-full`);
  });

  it('adds sslrootcert for verify-full and keeps the operator mode', () => {
    const rewritten = withServiceCa(`${BASE}?sslmode=verify-full`, caPath);
    const url = new URL(rewritten);

    expect(url.searchParams.get('sslmode')).toBe('verify-full');
    expect(url.searchParams.get('sslrootcert')).toBe(caPath);
  });

  it.each(['require', 'verify-ca', 'prefer', 'no-verify'])(
    'adds sslrootcert for sslmode=%s',
    (mode) => {
      const url = new URL(withServiceCa(`${BASE}?sslmode=${mode}`, caPath));

      expect(url.searchParams.get('sslrootcert')).toBe(caPath);
    },
  );

  it('leaves sslmode=disable alone', () => {
    expect(withServiceCa(`${BASE}?sslmode=disable`, caPath)).toBe(`${BASE}?sslmode=disable`);
  });

  it('keeps an operator-supplied sslrootcert and does not read the knob', () => {
    const explicit = `${BASE}?sslmode=verify-full&sslrootcert=${encodeURIComponent('/operator/ca.crt')}`;
    // The knob path does not exist: an explicit sslrootcert must win before any read.
    expect(withServiceCa(explicit, join(caDir, 'missing.crt'))).toBe(explicit);
  });

  it('throws naming SARDEENZ_SERVICE_CA_PATH when the bundle cannot be read', () => {
    expect(() => withServiceCa(`${BASE}?sslmode=verify-full`, join(caDir, 'missing.crt'))).toThrow(
      /SARDEENZ_SERVICE_CA_PATH/,
    );
  });

  it('rejects a zero-byte bundle for an opted-in URL', async () => {
    await writeFile(caPath, '');

    expect(() => withServiceCa(`${BASE}?sslmode=verify-full`, caPath)).toThrow(
      /Empty SARDEENZ_SERVICE_CA_PATH/,
    );
    expect(() => withServiceCa(`${BASE}?sslmode=verify-full`, caPath)).toThrow(caPath);
  });

  it('rejects a whitespace-only bundle', async () => {
    await writeFile(caPath, '  \n\t ');

    expect(() => withServiceCa(`${BASE}?sslmode=verify-full`, caPath)).toThrow(
      /Empty SARDEENZ_SERVICE_CA_PATH/,
    );
  });

  it('passes through a URL that WHATWG URL rejects but pg accepts', () => {
    // A libpq empty-host form: `new URL` throws, `pg-connection-string` parses it. `pg` owns
    // parsing, so the string passes through untouched — and the knob is never read (the
    // missing path would throw if it were).
    const unixSocket = 'postgres://user@/db?sslmode=require';
    expect(withServiceCa(unixSocket, join(caDir, 'missing.crt'))).toBe(unixSocket);
    expect(withServiceCa('not a url', join(caDir, 'missing.crt'))).toBe('not a url');
  });
});

describe('databaseUsesServiceCa (ADR-041 §6, #384)', () => {
  it.each(['require', 'verify-ca', 'verify-full', 'no-verify', 'prefer'])(
    'is true for sslmode=%s',
    (mode) => {
      expect(databaseUsesServiceCa(`${BASE}?sslmode=${mode}`)).toBe(true);
    },
  );

  it('is false without sslmode', () => {
    expect(databaseUsesServiceCa(BASE)).toBe(false);
  });

  it('is false for sslmode=disable or an unknown mode', () => {
    expect(databaseUsesServiceCa(`${BASE}?sslmode=disable`)).toBe(false);
    expect(databaseUsesServiceCa(`${BASE}?sslmode=bogus`)).toBe(false);
  });

  it('is false when the operator supplies sslrootcert', () => {
    expect(
      databaseUsesServiceCa(
        `${BASE}?sslmode=verify-full&sslrootcert=${encodeURIComponent('/operator/ca.crt')}`,
      ),
    ).toBe(false);
  });

  it('is false for URLs WHATWG URL rejects', () => {
    expect(databaseUsesServiceCa('postgres://user@/db?sslmode=require')).toBe(false);
    expect(databaseUsesServiceCa('not a url')).toBe(false);
  });
});

describe('createDatabasePool (ADR-041 §8)', () => {
  it('puts the rewrite on the pool connection string', async () => {
    const config = {
      databaseUrl: `${BASE}?sslmode=verify-full`,
      serviceCaPath: caPath,
    } as Config;
    const pool = createDatabasePool(config);

    try {
      expect(pool.options.connectionString).toContain('sslrootcert=');
    } finally {
      await pool.end();
    }
  });

  it('keeps a plaintext URL verbatim', async () => {
    const config = { databaseUrl: BASE, serviceCaPath: caPath } as Config;
    const pool = createDatabasePool(config);

    try {
      expect(pool.options.connectionString).toBe(BASE);
    } finally {
      await pool.end();
    }
  });

  it('fails pool construction on a zero-byte bundle', async () => {
    await writeFile(caPath, '');

    expect(() =>
      createDatabasePool({
        databaseUrl: `${BASE}?sslmode=verify-full`,
        serviceCaPath: caPath,
      } as Config),
    ).toThrow(/Empty SARDEENZ_SERVICE_CA_PATH/);
  });

  it('makes pg resolve the CA from the rewritten URL and keep sslmode', () => {
    const rewritten = withServiceCa(`${BASE}?sslmode=verify-full`, caPath);

    expect(paramsOf(rewritten)).toMatchObject({ ca: PEM });
    expect(new URL(rewritten).searchParams.get('sslmode')).toBe('verify-full');
  });
});
