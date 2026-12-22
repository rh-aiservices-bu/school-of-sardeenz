import type { Redis } from 'ioredis';
import type { DevWorkerConfig } from './config.js';
import type { DetectedDevice } from './gpu-detect.js';
import { clampPoolToDevice, type KVCacheDeviceStats } from './kvcache-pool.js';

export interface CatalogCapabilityOverrides {
  supportedModelTypes?: string[];
  supportedDeviceTypes?: string[];
  supportedSleepLevels?: string[];
  engineVersion?: string;
  maxTensorParallelism?: number;
  kvCacheElasticSharing?: boolean;
  features?: Record<string, unknown>;
}

export type CatalogCapabilitiesByRunner = Map<string, CatalogCapabilityOverrides>;

/**
 * One device's measured (NVML) usage, as sampled at report-build time. Doctrine: measured memory
 * IS the number everywhere downstream — there's no separate "reserved" figure. `memoryUsedBytes`
 * here always means an NVML reading; buildMemoryReport() falls back to the internal ledger itself
 * (as a simulated measurement) for any device this sample doesn't cover.
 */
export interface MeasuredDeviceSample {
  deviceIndex: number;
  memoryUsedBytes: number;
  deviceName?: string;
  utilizationPercent?: number;
  temperatureC?: number;
}

/** One runner instance's measured (NVML, process-attributed) usage on one device. */
export interface MeasuredInstanceSample {
  instanceId: string;
  modelName: string;
  deviceIndex: number;
  memoryUsedBytes: number;
  /** Row scope (ADR-027): NVML rows are stamped 'runner' at report assembly; ledger rows carry
   * their source share's scope (absent when the source declared none — unknown, device-like). */
  attribution?: 'runner' | 'device';
}

export interface MeasuredMemorySample {
  devices: MeasuredDeviceSample[];
  instances: MeasuredInstanceSample[];
}

/** Where one report's device and instance figures came from (worker-agent contract
 *  `WorkerMemoryReport.source`, ADR-045 Decision 1). Decided per report. */
export type MemoryReportSource = 'nvml' | 'simulated';

// Supplies a fresh NVML-derived sample on demand. Returns null when measurement isn't possible
// (no NVML, CPU box) — buildMemoryReport() then falls back to the ledger for devices and to
// ledgerInstancesProvider for instances. Owned by src/index.ts, which composes the NvmlReader with
// RunnerManager.getRunnerProcesses().
export type MeasuredMemoryProvider = () => Promise<MeasuredMemorySample | null>;

// Simulates instances[] from the worker's own runner ledger when measuredProvider is absent or
// resolves null (no NVML — stub mode / CPU-only host). Owned by src/index.ts, which composes
// RunnerManager.getLedgerInstanceShares() — see that method for why this correctly reports nothing
// for a sleeping runner despite being ledger-derived rather than NVML-derived.
export type LedgerInstancesProvider = () => Promise<MeasuredInstanceSample[]>;

// Per-device kvcached pool stats (issue #165): the sum of the pool blocks the runners on each
// device report in /memory-report. Owned by src/index.ts, which composes
// RunnerManager.getKvCacheDeviceStats(). Returns null when nothing is available (no running
// runners, every query failed); a device missing from the Map simply gets no kvCache field.
// buildMemoryReport bounds each block by its device's memory before publishing it; since Phase 5
// (#276) the control plane's elastic co-location branch reads freeBytes/preallocBytes as bounded
// headroom — the figures never feed this worker's own ledger.
export type KVCacheDeviceProvider = () => Promise<Map<number, KVCacheDeviceStats> | null>;

export class WorkerRegistration {
  private pushScheduled = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private readonly deviceMemoryUsed: number[];
  private readonly devices: DetectedDevice[];

  constructor(
    private readonly redis: Redis,
    private readonly config: DevWorkerConfig,
    // The advertised fleet. Defaults to the configured (simulated) fleet when not supplied — real
    // deployments pass GPUs resolved via resolveDevices() (NVML in apptainer mode).
    devices?: DetectedDevice[],
    private readonly fetchFn: typeof fetch = globalThis.fetch,
    // A singular override is retained for source compatibility with embedders/tests written
    // before workers could advertise multiple runner families.
    private readonly catalogCapabilities?: CatalogCapabilityOverrides | CatalogCapabilitiesByRunner,
    private readonly measuredProvider?: MeasuredMemoryProvider,
    private readonly ledgerInstancesProvider?: LedgerInstancesProvider,
    private readonly kvCacheDeviceProvider?: KVCacheDeviceProvider,
    // True only when the advertised fleet itself was NVML-detected (DeviceReport.source ===
    // 'nvml'). A configured (fabricated) fleet must never be stamped `nvml`, even if an NVML
    // sample happens to cover its device indices (#419).
    private readonly fleetMeasured: boolean = false,
  ) {
    this.devices =
      devices ??
      Array.from({ length: config.deviceCount }, (_, i) => ({
        deviceIndex: i,
        deviceType: config.deviceType,
        memoryTotalBytes: config.deviceMemoryBytes,
      }));
    this.deviceMemoryUsed = new Array<number>(this.devices.length).fill(0);
  }

  private key(...parts: string[]): string {
    return [this.config.redisKeyPrefix, ...parts].join(':');
  }

  /**
   * Single TTL source of truth for everything this worker registers. Four missed heartbeat
   * intervals (default 5 s → 20 s) — long enough to survive one slow tick, short enough that a
   * crashed worker stops being discoverable well before the control plane's OFFLINE threshold.
   * See issue #240.
   */
  private get keyTtlMs(): number {
    return this.config.heartbeatIntervalMs * 4;
  }

  async register(): Promise<void> {
    const runnerTypes = this.config.runnerTypes ?? [this.config.runnerType];
    const overridesFor = (runnerType: string): CatalogCapabilityOverrides | undefined =>
      this.catalogCapabilities instanceof Map
        ? this.catalogCapabilities.get(runnerType)
        : runnerType === this.config.runnerType
          ? this.catalogCapabilities
          : undefined;
    const info = {
      capabilities: runnerTypes.map((runnerType) => {
        const overrides = overridesFor(runnerType);
        return {
          runnerType,
          engineName:
            this.config.mode === 'stub' ? `Dev Stub (${runnerType})` : `${runnerType} (apptainer)`,
          supportedModelTypes: overrides?.supportedModelTypes ?? ['LLM'],
          // Always derived from detected devices — catalog overrides intentionally ignored
          supportedDeviceTypes: [...new Set(this.devices.map((d) => d.deviceType))],
          supportedSleepLevels: overrides?.supportedSleepLevels ?? ['L1_HOST_RAM'],
          engineVersion: overrides?.engineVersion ?? '0.0.1-dev',
          maxTensorParallelism: overrides?.maxTensorParallelism ?? 1,
          kvCacheElasticSharing: overrides?.kvCacheElasticSharing ?? false,
          features: overrides?.features ?? {},
        };
      }),
      devices: this.devices,
      managementUrl: `http://${this.config.advertiseHost}:${this.config.workerPort}`,
    };

    const pipeline = this.redis.pipeline();
    pipeline.set(
      this.key('workers', this.config.workerId, 'info'),
      JSON.stringify(info),
      'PX',
      this.keyTtlMs,
    );
    pipeline.set(
      this.key('workers', this.config.workerId, 'heartbeat'),
      new Date().toISOString(),
      'PX',
      this.keyTtlMs,
    );
    pipeline.set(
      this.key('workers', this.config.workerId, 'memory'),
      JSON.stringify(await this.buildMemoryReport()),
      'PX',
      this.keyTtlMs,
    );
    await pipeline.exec();
  }

  startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    const heartbeatKey = this.key('workers', this.config.workerId, 'heartbeat');
    const infoKey = this.key('workers', this.config.workerId, 'info');
    const ttlMs = this.keyTtlMs;
    this.heartbeatTimer = setInterval(() => {
      void (async () => {
        try {
          const res = await this.fetchFn(`http://127.0.0.1:${this.config.workerPort}/healthz`);
          if (!res.ok) return;
          await this.redis.set(heartbeatKey, new Date().toISOString(), 'PX', ttlMs);
          // #240: keep the info key on the same TTL. PEXPIRE answers 0 when the key is gone —
          // the control plane reaped this worker, or the TTL lapsed while /healthz was failing —
          // so re-register instead of staying invisible to discovery forever.
          if ((await this.redis.pexpire(infoKey, ttlMs)) === 0) {
            await this.register();
          }
          // Refresh the memory report every tick too, in every mode — this is what keeps
          // `reportedAt` (and any measured NVML figures) fresh for the control plane's staleness
          // checks, not just the coalesced pushes `pushMemoryReportOnce()` schedules after
          // ledger changes.
          await this.pushMemoryReport();
        } catch {
          // Health check failed or Redis write failed — skip this tick and let the key age out.
        }
      })();
    }, this.config.heartbeatIntervalMs);
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  async deregister(): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.del(this.key('workers', this.config.workerId, 'info'));
    pipeline.del(this.key('workers', this.config.workerId, 'heartbeat'));
    pipeline.del(this.key('workers', this.config.workerId, 'memory'));
    await pipeline.exec();
  }

  // Ledger-only: these update the device ledger without publishing — RunnerManager calls
  // pushMemoryReportOnce() once per operation (after each per-device loop), so a multi-device
  // start/stop/exit builds and pushes one coalesced report per tick instead of one per device.
  allocateMemory(deviceIndex: number, bytes: number): void {
    if (deviceIndex < 0 || deviceIndex >= this.deviceMemoryUsed.length) return;
    this.deviceMemoryUsed[deviceIndex] += bytes;
  }

  freeMemory(deviceIndex: number, bytes: number): void {
    if (deviceIndex < 0 || deviceIndex >= this.deviceMemoryUsed.length) return;
    this.deviceMemoryUsed[deviceIndex] = Math.max(0, this.deviceMemoryUsed[deviceIndex] - bytes);
  }

  getDeviceMemoryUsed(deviceIndex: number): number {
    return this.deviceMemoryUsed[deviceIndex] ?? 0;
  }

  // Doctrine: measured memory IS `memoryUsedBytes` everywhere downstream — there is no separate
  // "reserved"/ledger figure exposed anywhere in the report. Per device: an NVML reading from
  // measuredProvider when available, else the internal allocation ledger (deviceMemoryUsed) as a
  // simulated measurement — the ledger's only remaining purpose post-doctrine. `instances` is
  // always present (never omitted): NVML mode uses the process-attributed measurements: sample
  // from measuredProvider, no-NVML mode simulates them via ledgerInstancesProvider (backed by
  // RunnerManager's runner records). Both providers degrade silently on failure (thrown error, or
  // genuinely unavailable) rather than ever throwing out of report-building. reportedAt is always
  // set, in every mode, since it's what the control plane uses to judge staleness even for a stub
  // worker with no NVML measurement at all. `source` states which of the two paths produced the
  // report (`nvml` only when the advertised fleet itself was NVML-detected and every advertised
  // device was NVML-sampled in this report — a configured fleet is always `simulated`; see ADR-045
  // Decision 1).
  private async buildMemoryReport(): Promise<Record<string, unknown>> {
    const [measured, kvCache] = await Promise.all([
      this.measuredProvider ? this.measuredProvider().catch(() => null) : Promise.resolve(null),
      this.kvCacheDeviceProvider
        ? this.kvCacheDeviceProvider().catch(() => null)
        : Promise.resolve(null),
    ]);
    const measuredByDevice = new Map(measured?.devices.map((d) => [d.deviceIndex, d]) ?? []);

    // ADR-045 Decision 1 (#419): `nvml` only when the advertised fleet was NVML-detected
    // (`fleetMeasured`; a configured fleet never is) and THIS report's figures all came from an NVML
    // sample — a provider that is absent, resolved null, threw, or left any advertised device to
    // the ledger fallback below makes the whole report `simulated`. Decided per report, so a tick
    // whose NVML read fails is stamped `simulated` even on an NVML host. kvCache is reported either way.
    const source: MemoryReportSource =
      this.fleetMeasured &&
      measured &&
      this.devices.length > 0 &&
      this.devices.every((d) => measuredByDevice.has(d.deviceIndex))
        ? 'nvml'
        : 'simulated';

    const devices = this.devices.map((device) => {
      const out: Record<string, unknown> = {
        deviceIndex: device.deviceIndex,
        deviceType: device.deviceType,
        memoryTotalBytes: device.memoryTotalBytes,
      };
      const sample = measuredByDevice.get(device.deviceIndex);
      if (sample) {
        out.memoryUsedBytes = sample.memoryUsedBytes;
        if (sample.deviceName !== undefined) out.deviceName = sample.deviceName;
        if (sample.utilizationPercent !== undefined)
          out.utilizationPercent = sample.utilizationPercent;
        if (sample.temperatureC !== undefined) out.temperatureC = sample.temperatureC;
      } else {
        // No NVML reading for this device (no reader at all, or just this device's query failed)
        // — fall back to the ledger as a simulated measurement. No device stats in this case;
        // the ledger has no notion of utilization/temperature/name. Indexed by deviceIndex to
        // match allocateMemory/freeMemory, not by array position.
        out.memoryUsedBytes = this.deviceMemoryUsed[device.deviceIndex] ?? 0;
      }
      // kvcached pool telemetry is independent of the NVML-vs-ledger choice above: it comes from
      // the runners themselves in every mode, and absence (no pool reported for this device)
      // means the field is omitted, never zeroed. The runners' figures are pool limits sized
      // against the whole device; bound them by this device's memory so the published block
      // says what the pools can physically reach.
      const kvStats = kvCache?.get(device.deviceIndex);
      if (kvStats !== undefined) {
        out.kvCache = clampPoolToDevice(
          kvStats,
          device.memoryTotalBytes,
          out.memoryUsedBytes as number,
        );
      }
      return out;
    });

    // NVML rows are process-attributed by construction (see the doctrine comment above), so the
    // report stamps them runner-scope here at assembly time; measured-sample.ts stays untouched.
    // Ledger rows (no-NVML fallback) already carry their source share's attribution through
    // ledgerInstancesProvider — carried verbatim, never relabeled (ADR-027, issue #278).
    const instances = measured
      ? measured.instances.map((row) => ({ ...row, attribution: 'runner' as const }))
      : ((await this.ledgerInstancesProvider?.().catch(() => [])) ?? []);

    return { devices, instances, reportedAt: new Date().toISOString(), source };
  }

  private async pushMemoryReport(): Promise<void> {
    await this.redis.set(
      this.key('workers', this.config.workerId, 'memory'),
      JSON.stringify(await this.buildMemoryReport()),
      'PX',
      this.keyTtlMs,
    );
  }

  // Coalesced fire-and-forget publish for ledger changes: schedules at most one push per tick
  // (a microtask, never a timer — the control plane's staleness check relies on a push happening
  // right after the ledger changes, so it must not be delayed by a debounce). The rejection
  // handler logs instead of surfacing an unhandledRejection (issue #257, #84-class).
  pushMemoryReportOnce(): void {
    if (this.pushScheduled) return;
    this.pushScheduled = true;
    queueMicrotask(() => {
      // Cleared before the push: a rejection must never wedge future coalescing.
      this.pushScheduled = false;
      void this.pushMemoryReport().catch((err) =>
        console.error('[worker] memory-report push failed', err),
      );
    });
  }
}
