import type { DatabasePool } from '../clients/database.js';

export interface SettingRecord {
  key: string;
  /** Parsed jsonb, unvalidated: each typed consumer validates its own shape. */
  value: unknown;
  updatedAt: Date;
  updatedBy: string | null;
}

/** Structural seam so typed settings services unit-test without Postgres. */
export interface SettingsStore {
  get(key: string): Promise<SettingRecord | null>;
  set(key: string, value: unknown, updatedBy: string): Promise<SettingRecord>;
}

interface SettingRow {
  key: string;
  value: unknown;
  updated_at: Date;
  updated_by: string | null;
}

function toRecord(row: SettingRow): SettingRecord {
  return {
    key: row.key,
    value: row.value,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
  };
}

/**
 * Generic key/value runtime settings over the `settings` table (ADR-045 Decision 7). Errors are
 * not caught here: a Postgres failure propagates and the typed service decides fail-safe vs 503.
 */
export class SettingsRepository implements SettingsStore {
  constructor(private readonly db: DatabasePool) {}

  async get(key: string): Promise<SettingRecord | null> {
    const result = await this.db.query<SettingRow>(
      'SELECT key, value, updated_at, updated_by FROM settings WHERE key = $1',
      [key],
    );
    const row = result.rows[0];
    return row ? toRecord(row) : null;
  }

  async set(key: string, value: unknown, updatedBy: string): Promise<SettingRecord> {
    if (value === undefined) {
      throw new Error(`settings value for ${key} must not be undefined`);
    }
    const result = await this.db.query<SettingRow>(
      `INSERT INTO settings (key, value, updated_at, updated_by)
       VALUES ($1, $2::jsonb, now(), $3)
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by
       RETURNING key, value, updated_at, updated_by`,
      [key, JSON.stringify(value), updatedBy],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`settings upsert for ${key} returned no row`);
    return toRecord(row);
  }
}
