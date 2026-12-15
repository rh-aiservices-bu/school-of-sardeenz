import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DatabasePool } from '../database.js';
import { runMigrations } from '../migrations.js';

type Recorded = { sql: string; params?: unknown[] };

function fakePool(applied: number[], failWhen?: string) {
  const queries: Recorded[] = [];
  const client = {
    query: (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.startsWith('SELECT version FROM schema_migrations')) {
        return Promise.resolve({ rows: applied.map((version) => ({ version })) });
      }
      if (failWhen !== undefined && sql.includes(failWhen)) {
        return Promise.reject(new Error('migration failed'));
      }
      return Promise.resolve({ rows: [] });
    },
    release: () => {},
  };
  return { pool: { connect: () => Promise.resolve(client) } as unknown as DatabasePool, queries };
}

function inserted(queries: Recorded[]): unknown[] {
  return queries
    .filter((query) => query.sql.startsWith('INSERT INTO schema_migrations'))
    .map((query) => query.params?.[0]);
}

function appliedSql(queries: Recorded[]): string[] {
  const applied: string[] = [];
  for (let index = 0; index < queries.length; index += 1) {
    if (queries[index]?.sql !== 'BEGIN') continue;
    const next = queries[index + 1];
    if (next !== undefined) {
      applied.push(next.sql);
    }
  }
  return applied;
}

function beginCount(queries: Recorded[]): number {
  return queries.filter((query) => query.sql === 'BEGIN').length;
}

function tableName(name: string): string {
  return `t_${name.replace(/\..*$/, '').replace(/[^a-z0-9]+/gi, '_')}`;
}

function sqlFor(name: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName(name)} (id int)`;
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cp-migrations-'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

/** Every `console.warn` message recorded by this test's spy, in call order. */
function warnings(): string[] {
  return vi.mocked(console.warn).mock.calls.map((call) => String(call[0]));
}

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

async function writeMigration(name: string, sql: string = sqlFor(name)): Promise<void> {
  await writeFile(join(dir, name), sql);
}

describe('runMigrations', () => {
  it('applies every file in numeric order on a fresh database', async () => {
    const { pool, queries } = fakePool([]);
    await writeMigration('001-a.sql');
    await writeMigration('002-b.sql');
    await writeMigration('003-c.sql');

    await expect(runMigrations(pool, dir)).resolves.toBe(3);

    expect(inserted(queries)).toEqual([1, 2, 3]);
    expect(appliedSql(queries)).toEqual([
      sqlFor('001-a.sql'),
      sqlFor('002-b.sql'),
      sqlFor('003-c.sql'),
    ]);
    expect(warnings()).toEqual([]);
  });

  it('fills a gap below the highest recorded version and warns once', async () => {
    const { pool, queries } = fakePool([11]);
    await writeMigration('010-settings.sql');
    await writeMigration('011-add-allow-auto-move.sql');

    await expect(runMigrations(pool, dir)).resolves.toBe(1);

    expect(inserted(queries)).toEqual([10]);
    expect(appliedSql(queries)).toEqual([sqlFor('010-settings.sql')]);
    expect(warnings()).toHaveLength(1);
    const [warning] = warnings();
    expect(warning).toContain('010-settings.sql');
    expect(warning).toContain('(version 10)');
    expect(warning).toContain('highest recorded version 11');
    expect(warning).not.toContain('011-add-allow-auto-move.sql');
    expect(warning).not.toMatch(/Error|\n/);
  });

  it('applies multiple gaps and a newer file in numeric order', async () => {
    const { pool, queries } = fakePool([1, 3]);
    for (const name of ['001-a.sql', '002-b.sql', '003-c.sql', '004-d.sql']) {
      await writeMigration(name);
    }

    await expect(runMigrations(pool, dir)).resolves.toBe(2);

    expect(inserted(queries)).toEqual([2, 4]);
    expect(appliedSql(queries)).toEqual([sqlFor('002-b.sql'), sqlFor('004-d.sql')]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('002-b.sql');
  });

  it('orders pending files numerically when code-unit order disagrees', async () => {
    const { pool, queries } = fakePool([]);
    // Creation order and code-unit order both put "10-" before "2-"; only numeric order does not.
    await writeMigration('10-b.sql');
    await writeMigration('2-a.sql');

    await expect(runMigrations(pool, dir)).resolves.toBe(2);

    expect(inserted(queries)).toEqual([2, 10]);
  });

  it('applies nothing when every version is recorded', async () => {
    const { pool, queries } = fakePool([1, 2]);
    await writeMigration('001-a.sql');
    await writeMigration('002-b.sql');

    await expect(runMigrations(pool, dir)).resolves.toBe(0);

    expect(inserted(queries)).toEqual([]);
    expect(queries.some((query) => query.sql === 'BEGIN')).toBe(false);
    expect(warnings()).toEqual([]);
  });

  it('rejects two pending files of one version before applying anything', async () => {
    const { pool, queries } = fakePool([]);
    await writeMigration('010-a.sql');
    await writeMigration('010-b-settings.sql');

    await expect(runMigrations(pool, dir)).rejects.toThrow(
      'Duplicate migration version 10: "010-a.sql" and "010-b-settings.sql"',
    );

    expect(inserted(queries)).toEqual([]);
    expect(beginCount(queries)).toBe(0);
    expect(queries.at(-1)?.sql).toBe('SELECT pg_advisory_unlock(8675309)');
  });

  it('ignores a stray second file for an already recorded version', async () => {
    const { pool, queries } = fakePool([10]);
    await writeMigration('010-a.sql');
    await writeMigration('010-b-settings.sql');

    await expect(runMigrations(pool, dir)).resolves.toBe(0);

    expect(inserted(queries)).toEqual([]);
    expect(beginCount(queries)).toBe(0);
    expect(warnings()).toEqual([]);
  });

  it('ignores and warns about .sql files that do not follow NNN-slug.sql', async () => {
    const { pool, queries } = fakePool([]);
    await writeMigration('012b-x.sql', 'CREATE TABLE IF NOT EXISTS misnamed_012b (id int)');
    await writeMigration('notes.sql', 'CREATE TABLE IF NOT EXISTS misnamed_notes (id int)');
    await writeMigration('001-a.sql');

    await expect(runMigrations(pool, dir)).resolves.toBe(1);

    expect(inserted(queries)).toEqual([1]);
    expect(appliedSql(queries)).toEqual([sqlFor('001-a.sql')]);
    expect(queries.some((query) => query.sql.includes('misnamed'))).toBe(false);
    expect(warnings()).toHaveLength(2);
    expect(warnings()[0]).toContain('012b-x.sql');
    expect(warnings()[0]).toContain('NNN-slug.sql');
    expect(warnings()[1]).toContain('notes.sql');
    expect(warnings()[1]).toContain('NNN-slug.sql');
  });

  it('ignores non-.sql files silently', async () => {
    const { pool, queries } = fakePool([]);
    await writeMigration('notes.txt', 'CREATE TABLE IF NOT EXISTS txt_notes (id int)');
    await writeMigration('012-notes.txt', 'CREATE TABLE IF NOT EXISTS txt_012 (id int)');
    await writeMigration('.keep', 'keep');
    await writeMigration('001-a.sql');

    await expect(runMigrations(pool, dir)).resolves.toBe(1);

    expect(inserted(queries)).toEqual([1]);
    expect(appliedSql(queries)).toEqual([sqlFor('001-a.sql')]);
    expect(queries.some((query) => query.sql.includes('txt_'))).toBe(false);
    expect(warnings()).toEqual([]);
  });

  it('rolls a failing file back, stops, and still releases the lock', async () => {
    const { pool, queries } = fakePool([], 'BOOM');
    await writeMigration('001-a.sql');
    await writeMigration('002-b.sql', 'BOOM');
    await writeMigration('003-c.sql');

    await expect(runMigrations(pool, dir)).rejects.toThrow('migration failed');

    expect(inserted(queries)).toEqual([1]);
    expect(beginCount(queries)).toBe(2);
    expect(queries.filter((query) => query.sql === 'ROLLBACK')).toHaveLength(1);
    expect(queries.some((query) => query.sql === sqlFor('003-c.sql'))).toBe(false);
    expect(queries.at(-1)?.sql).toBe('SELECT pg_advisory_unlock(8675309)');
  });
});
