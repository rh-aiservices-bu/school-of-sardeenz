import { describe, expect, it, vi } from 'vitest';

import type { DatabasePool } from '../../clients/database.js';
import { SettingsRepository } from '../settings-repository.js';

const row = {
  key: 'rebalancing.mode',
  value: { mode: 'advisory' },
  updated_at: new Date('2026-12-11T10:00:00Z'),
  updated_by: 'alice',
};

function repoWith(query: ReturnType<typeof vi.fn>): SettingsRepository {
  return new SettingsRepository({ query } as unknown as DatabasePool);
}

describe('SettingsRepository.get', () => {
  it('maps a row, preserving a null updated_by', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ ...row, updated_by: null }], rowCount: 1 });
    const record = await repoWith(query).get('rebalancing.mode');
    expect(record).toEqual({
      key: 'rebalancing.mode',
      value: { mode: 'advisory' },
      updatedAt: row.updated_at,
      updatedBy: null,
    });
    expect(query.mock.calls[0]?.[1]).toEqual(['rebalancing.mode']);
  });

  it('returns null when there is no row', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    expect(await repoWith(query).get('missing')).toBeNull();
  });

  it('propagates a rejected query', async () => {
    const query = vi.fn().mockRejectedValue(new Error('connection refused'));
    await expect(repoWith(query).get('k')).rejects.toThrow('connection refused');
  });
});

describe('SettingsRepository.set', () => {
  it('upserts with a JSON-encoded value and maps RETURNING', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [row], rowCount: 1 });
    const record = await repoWith(query).set('rebalancing.mode', { mode: 'advisory' }, 'alice');
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ON CONFLICT (key) DO UPDATE');
    expect(params).toEqual(['rebalancing.mode', JSON.stringify({ mode: 'advisory' }), 'alice']);
    expect(record).toEqual({
      key: 'rebalancing.mode',
      value: { mode: 'advisory' },
      updatedAt: row.updated_at,
      updatedBy: 'alice',
    });
  });

  it('rejects an undefined value before touching the database', async () => {
    const query = vi.fn();
    await expect(repoWith(query).set('k', undefined, 'a')).rejects.toThrow(
      'settings value for k must not be undefined',
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('throws when RETURNING yields no row', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
    await expect(repoWith(query).set('k', {}, 'a')).rejects.toThrow(
      'settings upsert for k returned no row',
    );
  });

  it('propagates a rejected query', async () => {
    const query = vi.fn().mockRejectedValue(new Error('down'));
    await expect(repoWith(query).set('k', {}, 'a')).rejects.toThrow('down');
  });
});
