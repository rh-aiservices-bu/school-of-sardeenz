import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { RebalancingMode } from '@sardeenz/types';

import { ControlPlaneError } from '../../errors.js';
import { RebalancingSettingsService } from '../rebalancing-settings.js';
import type { SettingRecord, SettingsStore } from '../settings-repository.js';

function record(value: unknown, overrides: Partial<SettingRecord> = {}): SettingRecord {
  return {
    key: 'rebalancing.mode',
    value,
    updatedAt: new Date('2026-12-11T10:00:00Z'),
    updatedBy: 'alice',
    ...overrides,
  };
}

function makeStore(initial: SettingRecord | null): {
  store: SettingsStore;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
} {
  const get = vi.fn(() => Promise.resolve(initial));
  const set = vi.fn((key: string, value: unknown, updatedBy: string) =>
    Promise.resolve(record(value, { key, updatedBy })),
  );
  return { store: { get, set }, get, set };
}

type LogFn = (obj: Record<string, unknown>, msg: string) => void;

function makeLogger(): { warn: Mock<LogFn>; error: Mock<LogFn> } {
  return { warn: vi.fn<LogFn>(), error: vi.fn<LogFn>() };
}

describe('RebalancingSettingsService.getSettings', () => {
  it('returns off/default when no row exists, without writing', async () => {
    const { store, set } = makeStore(null);
    const service = new RebalancingSettingsService(store, RebalancingMode.off, makeLogger());
    expect(await service.getSettings()).toEqual({ mode: 'off', source: 'default' });
    expect(set).not.toHaveBeenCalled();
  });

  it('uses the configured default mode when no row exists', async () => {
    const { store, set } = makeStore(null);
    const service = new RebalancingSettingsService(store, RebalancingMode.advisory, makeLogger());
    expect(await service.getSettings()).toEqual({ mode: 'advisory', source: 'default' });
    expect(set).not.toHaveBeenCalled();
  });

  it('returns a valid stored row with updatedAt and updatedBy', async () => {
    const { store } = makeStore(record({ mode: 'automatic' }));
    const service = new RebalancingSettingsService(store, RebalancingMode.off, makeLogger());
    expect(await service.getSettings()).toEqual({
      mode: 'automatic',
      source: 'stored',
      updatedAt: '2026-12-11T10:00:00.000Z',
      updatedBy: 'alice',
    });
  });

  it('caps a stored updatedBy at the contract maxLength without altering it', async () => {
    const long = 'a\u00e9 '.repeat(200);
    const { store } = makeStore(record({ mode: 'advisory' }, { updatedBy: long }));
    const service = new RebalancingSettingsService(store, RebalancingMode.off, makeLogger());
    const settings = await service.getSettings();
    expect(settings.updatedBy).toBe(long.slice(0, 256));
    expect(settings.updatedBy).toHaveLength(256);
  });

  it('omits updatedBy when the stored actor is null', async () => {
    const { store } = makeStore(record({ mode: 'advisory' }, { updatedBy: null }));
    const service = new RebalancingSettingsService(store, RebalancingMode.off, makeLogger());
    const settings = await service.getSettings();
    expect(settings).toEqual({
      mode: 'advisory',
      source: 'stored',
      updatedAt: '2026-12-11T10:00:00.000Z',
    });
    expect('updatedBy' in settings).toBe(false);
  });

  it.each([
    ['unknown mode', { mode: 'sideways' }],
    ['non-object', 'automatic'],
    ['null', null],
    ['array', []],
    ['missing mode', {}],
  ])('treats an invalid row (%s) as the default and never throws', async (_label, value) => {
    const { store } = makeStore(record(value));
    const logger = makeLogger();
    const service = new RebalancingSettingsService(store, RebalancingMode.advisory, logger);
    expect(await service.getSettings()).toEqual({ mode: 'advisory', source: 'default' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('sideways');
  });

  it('warns once per bad row per read path, and again when the row changes', async () => {
    const bad = record({ mode: 'sideways' });
    const { store, get } = makeStore(bad);
    const logger = makeLogger();
    const service = new RebalancingSettingsService(store, RebalancingMode.off, logger);

    await service.getSettings();
    await service.getSettings();
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // The tick path warns separately from the API path.
    await service.getEffectiveMode();
    await service.getEffectiveMode();
    expect(logger.warn).toHaveBeenCalledTimes(2);

    // A different bad row (new updatedAt) warns again.
    get.mockResolvedValue(
      record({ mode: 'sideways' }, { updatedAt: new Date('2026-12-11T11:00:00Z') }),
    );
    await service.getSettings();
    expect(logger.warn).toHaveBeenCalledTimes(3);
  });

  it('rejects with 503 DATABASE_ERROR when the store fails', async () => {
    const { store, get } = makeStore(null);
    get.mockRejectedValue(new Error('connection refused'));
    const logger = makeLogger();
    const service = new RebalancingSettingsService(store, RebalancingMode.advisory, logger);
    await expect(service.getSettings()).rejects.toMatchObject({
      statusCode: 503,
      code: 'DATABASE_ERROR',
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('RebalancingSettingsService.getEffectiveMode', () => {
  it('returns the stored mode', async () => {
    const { store } = makeStore(record({ mode: 'automatic' }));
    const service = new RebalancingSettingsService(store, RebalancingMode.off, makeLogger());
    expect(await service.getEffectiveMode()).toBe('automatic');
  });

  it('rejects with the 503 (never reads as off or the default) and logs an error when the store rejects', async () => {
    const { store, get } = makeStore(null);
    get.mockRejectedValue(new Error('connection refused'));
    const logger = makeLogger();
    const service = new RebalancingSettingsService(store, RebalancingMode.advisory, logger);
    await expect(service.getEffectiveMode()).rejects.toMatchObject({
      statusCode: 503,
      code: 'DATABASE_ERROR',
    });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('observes a change on the next read (no cache)', async () => {
    const { store, get } = makeStore(record({ mode: 'off' }));
    const service = new RebalancingSettingsService(store, RebalancingMode.off, makeLogger());
    expect(await service.getEffectiveMode()).toBe('off');
    get.mockResolvedValue(record({ mode: 'automatic' }));
    expect(await service.getEffectiveMode()).toBe('automatic');
  });
});

describe('RebalancingSettingsService.setMode', () => {
  it('upserts { mode } with the actor and returns stored settings', async () => {
    const { store, set } = makeStore(null);
    const service = new RebalancingSettingsService(store, RebalancingMode.off, makeLogger());
    const result = await service.setMode(RebalancingMode.automatic, 'alice');
    expect(set).toHaveBeenCalledWith('rebalancing.mode', { mode: 'automatic' }, 'alice');
    expect(result).toMatchObject({ mode: 'automatic', source: 'stored', updatedBy: 'alice' });
    expect(typeof result.updatedAt).toBe('string');
  });

  it('rejects an invalid mode with 400 without writing', async () => {
    const { store, set } = makeStore(null);
    const service = new RebalancingSettingsService(store, RebalancingMode.off, makeLogger());
    const failure = await service
      .setMode('on' as RebalancingMode, 'alice')
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ControlPlaneError);
    expect(failure).toMatchObject({ statusCode: 400, code: 'INVALID_REQUEST' });
    expect(set).not.toHaveBeenCalled();
  });

  it('rejects with 503 DATABASE_ERROR when the store fails', async () => {
    const { store, set } = makeStore(null);
    set.mockRejectedValue(new Error('down'));
    const service = new RebalancingSettingsService(store, RebalancingMode.off, makeLogger());
    await expect(service.setMode(RebalancingMode.advisory, 'alice')).rejects.toMatchObject({
      statusCode: 503,
      code: 'DATABASE_ERROR',
    });
  });
});

describe('RebalancingSettingsService outage log (#429)', () => {
  it('logs one error line per outage per read path and one recovery each', async () => {
    const { store, get } = makeStore(null);
    get.mockRejectedValue(new Error('connection refused'));
    const logger = makeLogger();
    const service = new RebalancingSettingsService(store, RebalancingMode.advisory, logger);

    for (let i = 0; i < 3; i += 1) {
      await expect(service.getEffectiveMode()).rejects.toMatchObject({ statusCode: 503 });
    }
    expect(logger.error).toHaveBeenCalledTimes(1);
    // The API path owns its own line: the 503s it answers are not the tick's ticks.
    for (let i = 0; i < 3; i += 1) {
      await expect(service.getSettings()).rejects.toMatchObject({ statusCode: 503 });
    }
    expect(logger.error).toHaveBeenCalledTimes(2);

    get.mockResolvedValue(record({ mode: 'off' }));
    expect(await service.getEffectiveMode()).toBe('off');
    expect((await service.getSettings()).mode).toBe('off');
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls.map((c) => c[1])).toEqual([
      'Settings store reachable again',
      'Settings store reachable again',
    ]);
    expect(logger.warn.mock.calls.map((c) => c[0]['path']).sort()).toEqual(['api', 'tick']);

    // A second outage is a new edge and logs again.
    get.mockRejectedValue(new Error('down again'));
    await expect(service.getEffectiveMode()).rejects.toMatchObject({ statusCode: 503 });
    expect(logger.error).toHaveBeenCalledTimes(3);
  });
});
