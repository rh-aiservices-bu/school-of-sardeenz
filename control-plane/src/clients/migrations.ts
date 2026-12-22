import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { DatabasePool } from './database.js';

type MigrationFile = { version: number; file: string };

/**
 * A migration is a `.sql` file named `NNN-slug.sql`. A non-SQL entry is ignored silently; a `.sql`
 * entry that does not match that form looks like a migration but is not one, so it is ignored with
 * a warning instead of being applied under whatever `parseInt` makes of its prefix — `012b-x.sql`
 * was applied as version 12 before this rule.
 */
function parseMigrationFiles(files: string[]): MigrationFile[] {
  const migrations: MigrationFile[] = [];
  for (const file of files.slice().sort()) {
    if (!file.endsWith('.sql')) continue; // not SQL at all: ignore silently (unchanged)
    const match = /^(\d+)-.*\.sql$/.exec(file);
    if (match === null) {
      console.warn(`Ignoring ${file}: a migration file must be named NNN-slug.sql`);
      continue;
    }
    migrations.push({ version: Number.parseInt(match[1], 10), file });
  }
  return migrations;
}

export async function runMigrations(db: DatabasePool, migrationsDir: string): Promise<number> {
  const client = await db.connect();
  try {
    // Serialize concurrent callers (e.g. parallel test workers) with a session-level advisory lock
    await client.query('SELECT pg_advisory_lock(8675309)');
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version integer PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);

      const result = await client.query<{ version: number }>(
        'SELECT version FROM schema_migrations',
      );
      const applied = new Set(result.rows.map((row) => row.version));
      const highestApplied = applied.size === 0 ? 0 : Math.max(...applied);

      const files = await readdir(migrationsDir);
      const pending = parseMigrationFiles(files)
        .filter((migration) => !applied.has(migration.version))
        .sort((a, b) => a.version - b.version || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

      const seen = new Map<number, string>();
      for (const migration of pending) {
        const first = seen.get(migration.version);
        if (first !== undefined) {
          throw new Error(
            `Duplicate migration version ${migration.version}: "${first}" and "${migration.file}"`,
          );
        }
        seen.set(migration.version, migration.file);
      }

      for (const migration of pending) {
        if (migration.version < highestApplied) {
          console.warn(
            `Applying missing migration ${migration.file} (version ${migration.version}) ` +
              `below the highest recorded version ${highestApplied}`,
          );
        }
        const sql = await readFile(join(migrationsDir, migration.file), 'utf-8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [
            migration.version,
          ]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      }

      return pending.length;
    } finally {
      await client.query('SELECT pg_advisory_unlock(8675309)');
    }
  } finally {
    client.release();
  }
}
