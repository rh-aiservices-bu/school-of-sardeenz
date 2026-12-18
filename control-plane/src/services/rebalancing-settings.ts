import { RebalancingMode, RebalancingSettingsSource } from '@sardeenz/types';
import type { ControlPlaneComponents } from '@sardeenz/types';
import { isRebalancingMode } from '../config.js';
import { ControlPlaneError } from '../errors.js';
import type { SettingRecord, SettingsStore } from './settings-repository.js';

export const REBALANCING_MODE_KEY = 'rebalancing.mode';
export type RebalancingSettings = ControlPlaneComponents['schemas']['RebalancingSettings'];

export interface RebalancingSettingsLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/** What the reconciliation tick needs: the effective mode; rejects when the store is unreadable. */
export interface RebalancingModeSource {
  getEffectiveMode(): Promise<RebalancingMode>;
}

/** Contract `RebalancingSettings.updatedBy` maxLength. */
const MAX_UPDATED_BY = 256;

type ReadPath = 'api' | 'tick';

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Typed view of the `rebalancing.mode` runtime setting (ADR-045 Decision 7). No cache: every call
 * reads Postgres, so nothing survives a leadership change and the leader sees a change on its
 * next tick. A stored value that fails validation reads as absent (the default) and never throws.
 */
export class RebalancingSettingsService implements RebalancingModeSource {
  /** `updatedAt` ISO of the bad row last warned about, per read path (warn once per bad row). */
  private readonly warnedInvalidRow = new Map<ReadPath, string>();
  /**
   * Per read path: an outage is logged and not yet seen to end. The tick and the API paths fail
   * separately, so each owns its own onset/recovery line instead of `2 × ticks` per outage.
   */
  private readonly loggedOutage = new Set<ReadPath>();

  constructor(
    private readonly store: SettingsStore,
    private readonly defaultMode: RebalancingMode,
    private readonly logger: RebalancingSettingsLogger,
  ) {}

  /** API read path. A store failure logs and throws the 503 `DATABASE_ERROR`. */
  async getSettings(): Promise<RebalancingSettings> {
    try {
      return await this.resolve('api');
    } catch (err) {
      throw this.storeFailure(err, 'api');
    }
  }

  /**
   * Tick read path. A store failure logs and throws the 503 `DATABASE_ERROR`: the reconciliation
   * tick treats that as "frozen" (O27) - no new proposals or automatic starts, but a Postgres blip
   * must not close episodes or expire proposals the way an explicit stored `off` does, and a
   * dismissal is never expired.
   */
  async getEffectiveMode(): Promise<RebalancingMode> {
    try {
      return (await this.resolve('tick')).mode;
    } catch (err) {
      throw this.storeFailure(err, 'tick');
    }
  }

  async setMode(mode: RebalancingMode, actor: string): Promise<RebalancingSettings> {
    if (!isRebalancingMode(mode)) {
      throw ControlPlaneError.invalidRebalancingMode();
    }
    try {
      const record = await this.store.set(REBALANCING_MODE_KEY, { mode }, actor);
      return this.storedSettings(mode, record);
    } catch (err) {
      throw this.storeFailure(err, 'api');
    }
  }

  /** Logged once per outage per read path: this line is the only one carrying the raw driver text. */
  private storeFailure(err: unknown, path: ReadPath): ControlPlaneError {
    if (!this.loggedOutage.has(path)) {
      this.loggedOutage.add(path);
      this.logger.error(
        { key: REBALANCING_MODE_KEY, err: errMessage(err) },
        'Settings store unreachable',
      );
    }
    return ControlPlaneError.settingsStoreUnavailable();
  }

  private async resolve(path: ReadPath): Promise<RebalancingSettings> {
    const record = await this.store.get(REBALANCING_MODE_KEY);
    if (this.loggedOutage.delete(path)) {
      this.logger.warn({ key: REBALANCING_MODE_KEY, path }, 'Settings store reachable again');
    }
    if (!record) {
      this.warnedInvalidRow.delete(path);
      return this.defaultSettings();
    }
    const mode = parseMode(record.value);
    if (mode === null) {
      const updatedAt = record.updatedAt.toISOString();
      if (this.warnedInvalidRow.get(path) !== updatedAt) {
        this.warnedInvalidRow.set(path, updatedAt);
        // Never log the raw value.
        this.logger.warn(
          { key: REBALANCING_MODE_KEY, path, updatedAt },
          'Ignoring invalid stored rebalancing mode; using the default',
        );
      }
      return this.defaultSettings();
    }
    this.warnedInvalidRow.delete(path);
    return this.storedSettings(mode, record);
  }

  private defaultSettings(): RebalancingSettings {
    return { mode: this.defaultMode, source: RebalancingSettingsSource.default };
  }

  private storedSettings(mode: RebalancingMode, record: SettingRecord): RebalancingSettings {
    return {
      mode,
      source: RebalancingSettingsSource.stored,
      updatedAt: record.updatedAt.toISOString(),
      ...(record.updatedBy !== null
        ? { updatedBy: record.updatedBy.slice(0, MAX_UPDATED_BY) }
        : {}),
    };
  }
}

function parseMode(value: unknown): RebalancingMode | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const mode = (value as { mode?: unknown }).mode;
  return isRebalancingMode(mode) ? mode : null;
}
