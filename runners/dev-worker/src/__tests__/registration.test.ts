import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  WorkerRegistration,
  type CatalogCapabilityOverrides,
  type MeasuredMemorySample,
} from '../registration.js';
import type { DevWorkerConfig } from '../config.js';
import type { DetectedDevice } from '../gpu-detect.js';
import type { KVCacheStats, WorkerInfo, WorkerMemoryReport } from './response-types.js';

function makeConfig(overrides: Partial<DevWorkerConfig> = {}): DevWorkerConfig {
  return {
    redisUrl: 'redis://localhost:6379',
    redisKeyPrefix: 'sardeenz',
    workerId: 'test-worker-0',
    workerPort: 9100,
    advertiseHost: 'localhost',
    runnerPortStart: 9101,
    maxRunners: 32,
    deviceCount: 2,
    deviceType: 'CUDA',
    deviceMemoryBytes: 24 * 1024 * 1024 * 1024,
    runnerType: 'vllm',
    startupDelayMs: 3000,
    sleepDelayMs: 500,
    wakeDelayMs: 1500,
    inferenceDelayMs: 200,
    heartbeatIntervalMs: 100,
    mode: 'stub',
    apptainer: {
      apptainerBin: 'apptainer',
      modulesDir: '/modules',
      weightsDir: '/weights',
      scratchDir: '/scratch',
      binds: ['/weights', '/scratch'],
      runnerEntrypoint: ['python3', '-m', 'sardeenz_vllm_runner'],
      home: '/scratch/home',
      verifySif: true,
      healthTimeoutMs: 300000,
      healthIntervalMs: 1000,
      stopGraceMs: 15000,
      advertiseHost: 'localhost',
    },
    workerToken: '',
    catalogUrl: '',
    serviceCaPath: '',
    allowInsecureCatalog: false,
    ...overrides,
  };
}

interface PipelineCall {
  method: string;
  args: unknown[];
}

function makeMockRedis() {
  const pipelineCalls: PipelineCall[] = [];
  const setHistory: Array<{ key: string; value: string }> = [];

  const pipeline = {
    set: (...args: unknown[]) => {
      pipelineCalls.push({ method: 'set', args });
      return pipeline;
    },
    del: (...args: unknown[]) => {
      pipelineCalls.push({ method: 'del', args });
      return pipeline;
    },
    exec: vi.fn(() => {
      return pipelineCalls.map(() => [null, 'OK']);
    }),
  };

  return {
    pipeline: vi.fn(() => {
      pipelineCalls.length = 0;
      return pipeline;
    }),
    set: vi.fn((...args: unknown[]) => {
      const [key, value] = args as [string, string];
      setHistory.push({ key, value });
      return 'OK';
    }),
    pexpire: vi.fn(() => Promise.resolve(1)),
    _pipelineCalls: pipelineCalls,
    _setHistory: setHistory,
    _pipeline: pipeline,
  };
}

function makeFetchFn(ok = true): typeof fetch {
  return vi.fn(() => Promise.resolve({ ok }) as unknown as Promise<Response>);
}

describe('WorkerRegistration', () => {
  let config: DevWorkerConfig;
  let mockRedis: ReturnType<typeof makeMockRedis>;
  let registration: WorkerRegistration;

  beforeEach(() => {
    config = makeConfig();
    mockRedis = makeMockRedis();
    registration = new WorkerRegistration(mockRedis as never, config);
  });

  afterEach(() => {
    registration.stopHeartbeat();
  });

  describe('register()', () => {
    it('writes info, heartbeat, and memory keys via pipeline', async () => {
      await registration.register();

      expect(mockRedis.pipeline).toHaveBeenCalled();
      expect(mockRedis._pipeline.exec).toHaveBeenCalled();

      const calls = mockRedis._pipelineCalls;
      const setKeys = calls.filter((c) => c.method === 'set').map((c) => c.args[0]);

      expect(setKeys).toContain('sardeenz:workers:test-worker-0:info');
      expect(setKeys).toContain('sardeenz:workers:test-worker-0:heartbeat');
      expect(setKeys).toContain('sardeenz:workers:test-worker-0:memory');
    });

    it('writes correct WorkerInfo shape', async () => {
      await registration.register();

      const infoCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':info'),
      );
      const info = JSON.parse(infoCall!.args[1] as string) as WorkerInfo;

      expect(info.capabilities).toHaveLength(1);
      expect(info.capabilities[0].runnerType).toBe('vllm');
      expect(info.capabilities[0].supportedSleepLevels).toEqual(['L1_HOST_RAM']);
      expect(info.devices).toHaveLength(2);
      expect(info.devices[0].deviceIndex).toBe(0);
      expect(info.devices[0].deviceType).toBe('CUDA');
      expect(info.devices[0].memoryTotalBytes).toBe(config.deviceMemoryBytes);
      expect(info.managementUrl).toBe('http://localhost:9100');
    });

    it('advertises every configured runner family', async () => {
      config = makeConfig({ runnerTypes: ['vllm', 'mlserver'] });
      registration = new WorkerRegistration(mockRedis as never, config);

      await registration.register();

      const infoCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':info'),
      );
      const info = JSON.parse(infoCall!.args[1] as string) as WorkerInfo;

      expect(info.capabilities.map((capability) => capability.runnerType)).toEqual([
        'vllm',
        'mlserver',
      ]);
    });

    it('uses advertiseHost in managementUrl', async () => {
      config = makeConfig({ advertiseHost: '10.244.1.5' });
      registration = new WorkerRegistration(mockRedis as never, config);

      await registration.register();

      const infoCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':info'),
      );
      const info = JSON.parse(infoCall!.args[1] as string) as WorkerInfo;

      expect(info.managementUrl).toBe('http://10.244.1.5:9100');
    });

    it('writes initial memory report with zero (ledger-simulated) usage and no device stats', async () => {
      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      expect(report.devices).toHaveLength(2);
      for (const dev of report.devices) {
        // No measuredProvider at all here — memoryUsedBytes falls all the way back to the ledger.
        expect(dev.memoryUsedBytes).toBe(0);
        expect(dev.memoryTotalBytes).toBe(config.deviceMemoryBytes);
        expect(dev.deviceName).toBeUndefined();
        expect(dev.utilizationPercent).toBeUndefined();
        expect(dev.temperatureC).toBeUndefined();
      }
      // instances[] is always present post-doctrine, even with no ledgerInstancesProvider wired.
      expect(report.instances).toEqual([]);
    });

    it('always sets reportedAt, even with no measuredProvider (stub mode)', async () => {
      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      expect(report.reportedAt).toBeDefined();
      expect(() => new Date(report.reportedAt!)).not.toThrow();
      expect(new Date(report.reportedAt!).toISOString()).toBe(report.reportedAt);
    });

    it('registers with catalog-sourced capabilities', async () => {
      const overrides: CatalogCapabilityOverrides = {
        supportedModelTypes: ['LLM'],
        supportedSleepLevels: ['L1_HOST_RAM'],
        engineVersion: '0.21',
        maxTensorParallelism: 8,
        kvCacheElasticSharing: true,
        features: { prefixCaching: true },
      };
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        overrides,
      );

      await registration.register();

      const infoCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':info'),
      );
      const info = JSON.parse(infoCall!.args[1] as string) as WorkerInfo;
      const capability = info.capabilities[0];

      expect(capability.engineVersion).toBe('0.21');
      expect(capability.maxTensorParallelism).toBe(8);
      expect(capability.kvCacheElasticSharing).toBe(true);
      expect(capability.features).toEqual({ prefixCaching: true });
    });

    it('defaults to fallback capabilities when no catalog overrides', async () => {
      await registration.register();

      const infoCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':info'),
      );
      const info = JSON.parse(infoCall!.args[1] as string) as WorkerInfo;
      const capability = info.capabilities[0];

      expect(capability.supportedModelTypes).toEqual(['LLM']);
      expect(capability.engineVersion).toBe('0.0.1-dev');
      expect(capability.maxTensorParallelism).toBe(1);
      expect(capability.kvCacheElasticSharing).toBe(false);
      expect(capability.features).toEqual({});
    });

    it('register() writes info, heartbeat and memory with the same PX TTL', async () => {
      await registration.register();
      const sets = mockRedis._pipelineCalls.filter((c) => c.method === 'set');
      expect(sets).toHaveLength(3);
      for (const call of sets) {
        expect(call.args[2]).toBe('PX');
        expect(call.args[3]).toBe(config.heartbeatIntervalMs * 4); // 100 ms → 400
      }
    });
  });

  describe('heartbeat', () => {
    it('updates heartbeat key on interval', async () => {
      registration = new WorkerRegistration(mockRedis as never, config, undefined, makeFetchFn());
      registration.startHeartbeat();

      await new Promise((r) => setTimeout(r, 350));

      registration.stopHeartbeat();

      const hbCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':heartbeat'));
      expect(hbCalls.length).toBeGreaterThanOrEqual(2);

      for (const call of hbCalls) {
        expect(() => new Date(call.value)).not.toThrow();
      }
    });

    it('does not start duplicate heartbeat timers', () => {
      registration.startHeartbeat();
      registration.startHeartbeat();
      registration.stopHeartbeat();
    });

    it('writes heartbeat with TTL when healthz is healthy', async () => {
      const fetchFn = makeFetchFn(true);
      registration = new WorkerRegistration(mockRedis as never, config, undefined, fetchFn);

      registration.startHeartbeat();
      await new Promise((r) => setTimeout(r, 350));
      registration.stopHeartbeat();

      expect(fetchFn).toHaveBeenCalledWith('http://127.0.0.1:9100/healthz');

      const hbCalls = mockRedis.set.mock.calls.filter((c) =>
        (c[0] as string).endsWith(':heartbeat'),
      );
      expect(hbCalls.length).toBeGreaterThanOrEqual(2);
      for (const call of hbCalls) {
        expect(call[2]).toBe('PX');
        expect(call[3]).toBe(config.heartbeatIntervalMs * 4);
      }
    });

    it('the heartbeat tick refreshes the info TTL and does not re-register while it exists', async () => {
      vi.useFakeTimers();
      try {
        registration = new WorkerRegistration(
          mockRedis as never,
          config,
          undefined,
          makeFetchFn(true),
        );
        registration.startHeartbeat();
        await vi.advanceTimersByTimeAsync(config.heartbeatIntervalMs);
        registration.stopHeartbeat();

        expect(mockRedis.pexpire).toHaveBeenCalledWith('sardeenz:workers:test-worker-0:info', 400);
        expect(mockRedis.pipeline).not.toHaveBeenCalled(); // no re-registration
      } finally {
        vi.useRealTimers();
      }
    });

    it('the heartbeat tick re-registers when the info key has vanished (#240)', async () => {
      vi.useFakeTimers();
      try {
        mockRedis.pexpire.mockResolvedValue(0);
        registration = new WorkerRegistration(
          mockRedis as never,
          config,
          undefined,
          makeFetchFn(true),
        );
        registration.startHeartbeat();
        await vi.advanceTimersByTimeAsync(config.heartbeatIntervalMs);
        registration.stopHeartbeat();

        expect(mockRedis.pexpire).toHaveBeenCalledTimes(1);
        expect(mockRedis.pipeline).toHaveBeenCalledTimes(1);
        expect(mockRedis._pipeline.exec).toHaveBeenCalledTimes(1);
        const sets = mockRedis._pipelineCalls.filter((c) => c.method === 'set');
        expect(sets.map((c) => c.args[0])).toEqual([
          'sardeenz:workers:test-worker-0:info',
          'sardeenz:workers:test-worker-0:heartbeat',
          'sardeenz:workers:test-worker-0:memory',
        ]);
        for (const call of sets) {
          expect(call.args[2]).toBe('PX');
          expect(call.args[3]).toBe(400);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not refresh the info TTL nor re-register when healthz is unhealthy', async () => {
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        makeFetchFn(false),
      );
      registration.startHeartbeat();
      await new Promise((r) => setTimeout(r, 350));
      registration.stopHeartbeat();

      expect(mockRedis.pexpire).not.toHaveBeenCalled();
      expect(mockRedis.pipeline).not.toHaveBeenCalled();
    });

    it('skips heartbeat write when healthz returns non-200', async () => {
      const fetchFn = makeFetchFn(false);
      registration = new WorkerRegistration(mockRedis as never, config, undefined, fetchFn);

      registration.startHeartbeat();
      await new Promise((r) => setTimeout(r, 350));
      registration.stopHeartbeat();

      expect(fetchFn).toHaveBeenCalled();
      const hbCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':heartbeat'));
      expect(hbCalls.length).toBe(0);
    });

    it('skips heartbeat write when healthz fetch throws', async () => {
      const fetchFn = vi.fn(() =>
        Promise.reject(new Error('connection refused')),
      ) as unknown as typeof fetch;
      registration = new WorkerRegistration(mockRedis as never, config, undefined, fetchFn);

      registration.startHeartbeat();
      await new Promise((r) => setTimeout(r, 350));
      registration.stopHeartbeat();

      expect(fetchFn).toHaveBeenCalled();
      const hbCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':heartbeat'));
      expect(hbCalls.length).toBe(0);
    });

    it('pushes a fresh memory report on every successful heartbeat tick', async () => {
      const fetchFn = makeFetchFn(true);
      registration = new WorkerRegistration(mockRedis as never, config, undefined, fetchFn);

      registration.startHeartbeat();
      await new Promise((r) => setTimeout(r, 350));
      registration.stopHeartbeat();

      const memCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':memory'));
      expect(memCalls.length).toBeGreaterThanOrEqual(2);
      for (const call of memCalls) {
        const report = JSON.parse(call.value) as WorkerMemoryReport;
        expect(report.reportedAt).toBeDefined();
      }
    });

    it('does not push a memory report when healthz is unhealthy', async () => {
      const fetchFn = makeFetchFn(false);
      registration = new WorkerRegistration(mockRedis as never, config, undefined, fetchFn);

      registration.startHeartbeat();
      await new Promise((r) => setTimeout(r, 350));
      registration.stopHeartbeat();

      const memCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':memory'));
      expect(memCalls.length).toBe(0);
    });

    it('a throwing measuredProvider never blocks the heartbeat SET or the memory push, across several ticks', async () => {
      // Fake timers drive several deterministic ticks (rather than racing real setTimeout waits)
      // so this test can assert ordering — the heartbeat SET and the memory push both still
      // happen on every tick — without relying on wall-clock timing.
      vi.useFakeTimers();
      try {
        const fetchFn = makeFetchFn(true);
        const measuredProvider = vi.fn(() => Promise.reject(new Error('NVML query failed')));
        registration = new WorkerRegistration(
          mockRedis as never,
          config,
          undefined,
          fetchFn,
          undefined,
          measuredProvider,
        );

        registration.startHeartbeat();
        await vi.advanceTimersByTimeAsync(config.heartbeatIntervalMs * 3);
        registration.stopHeartbeat();

        expect(measuredProvider.mock.calls.length).toBeGreaterThanOrEqual(2);

        const hbCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':heartbeat'));
        expect(hbCalls.length).toBeGreaterThanOrEqual(2);

        const memCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':memory'));
        expect(memCalls.length).toBeGreaterThanOrEqual(2);
        // Same tick count on both keys — the throwing provider never causes a tick to skip
        // the heartbeat SET or drop the memory push entirely.
        expect(memCalls.length).toBe(hbCalls.length);
        for (const call of memCalls) {
          const report = JSON.parse(call.value) as WorkerMemoryReport;
          expect(report.reportedAt).toBeDefined();
          for (const dev of report.devices) {
            // NVML provider is throwing every tick, and no ledgerInstancesProvider is wired here —
            // devices fall back to the (untouched) ledger, currently 0.
            expect(dev.memoryUsedBytes).toBe(0);
            expect(dev.deviceName).toBeUndefined();
          }
          expect(report.instances).toEqual([]);
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('measured memory (NVML)', () => {
    it('folds measuredProvider device + instance samples into the report, incl. device stats', async () => {
      const sample: MeasuredMemorySample = {
        devices: [
          {
            deviceIndex: 0,
            memoryUsedBytes: 5_000_000,
            deviceName: 'NVIDIA GeForce RTX 4070 Ti',
            utilizationPercent: 42,
            temperatureC: 65,
          },
        ],
        instances: [
          {
            instanceId: 'inst-abc123',
            modelName: 'llama-3-8b',
            deviceIndex: 0,
            memoryUsedBytes: 4_500_000,
          },
        ],
      };
      const measuredProvider = vi.fn(() => Promise.resolve(sample));
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        measuredProvider,
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      // Device 0 is NVML-measured, including the extra stats.
      expect(report.devices[0].memoryUsedBytes).toBe(5_000_000);
      expect(report.devices[0].deviceName).toBe('NVIDIA GeForce RTX 4070 Ti');
      expect(report.devices[0].utilizationPercent).toBe(42);
      expect(report.devices[0].temperatureC).toBe(65);
      // Device 1 has no NVML sample — falls back to the (untouched) ledger, currently 0, with no
      // device stats (the ledger has no notion of utilization/temperature/name).
      expect(report.devices[1].memoryUsedBytes).toBe(0);
      expect(report.devices[1].deviceName).toBeUndefined();
      // NVML instance rows are stamped runner-scope at report assembly (ADR-027, #278).
      expect(report.instances).toEqual(
        sample.instances.map((row) => ({ ...row, attribution: 'runner' as const })),
      );
    });

    it('falls back to the ledger for devices and to [] for instances when measuredProvider resolves null (CPU/stub box, no ledgerInstancesProvider wired)', async () => {
      const measuredProvider = vi.fn(() => Promise.resolve(null));
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        measuredProvider,
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      expect(measuredProvider).toHaveBeenCalled();
      for (const dev of report.devices) {
        expect(dev.memoryUsedBytes).toBe(0);
        expect(dev.deviceName).toBeUndefined();
      }
      expect(report.instances).toEqual([]);
    });

    it('degrades to ledger fallback when measuredProvider throws', async () => {
      const measuredProvider = vi.fn(() => Promise.reject(new Error('NVML query failed')));
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        measuredProvider,
      );

      await expect(registration.register()).resolves.toBeUndefined();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      expect(report.devices).toHaveLength(2);
      expect(report.instances).toEqual([]);
      expect(report.reportedAt).toBeDefined();
    });

    it('uses ledgerInstancesProvider to simulate instances[] when there is no NVML sample', async () => {
      const ledgerInstancesProvider = vi.fn(() =>
        Promise.resolve([
          {
            instanceId: 'inst-stub-1',
            modelName: 'stub-model',
            deviceIndex: 0,
            memoryUsedBytes: 2_000_000,
          },
        ]),
      );
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        undefined, // no measuredProvider at all — stub mode
        ledgerInstancesProvider,
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      expect(ledgerInstancesProvider).toHaveBeenCalled();
      expect(report.instances).toEqual([
        {
          instanceId: 'inst-stub-1',
          modelName: 'stub-model',
          deviceIndex: 0,
          memoryUsedBytes: 2_000_000,
        },
      ]);
    });

    it('stamps NVML instance rows with attribution "runner" (#278)', async () => {
      const sample: MeasuredMemorySample = {
        devices: [{ deviceIndex: 0, memoryUsedBytes: 5_000_000 }],
        instances: [
          {
            instanceId: 'inst-nvml-1',
            modelName: 'llama-3-8b',
            deviceIndex: 0,
            memoryUsedBytes: 4_500_000,
          },
        ],
      };
      const measuredProvider = vi.fn(() => Promise.resolve(sample));
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        measuredProvider,
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      // NVML rows are process-attributed by construction — the report stamps them runner-scope
      // at assembly time (ADR-027, #278); measured-sample.ts stays untouched.
      expect(report.instances).toEqual([
        {
          instanceId: 'inst-nvml-1',
          modelName: 'llama-3-8b',
          deviceIndex: 0,
          memoryUsedBytes: 4_500_000,
          attribution: 'runner',
        },
      ]);
    });

    it("carries the ledger share's source attribution through to the report (#278)", async () => {
      const ledgerInstancesProvider = vi.fn(() =>
        Promise.resolve([
          {
            instanceId: 'inst-stub-1',
            modelName: 'stub-model',
            deviceIndex: 0,
            memoryUsedBytes: 2_000_000,
            attribution: 'runner' as const,
          },
          {
            instanceId: 'inst-shim-2',
            modelName: 'real-shim-model',
            deviceIndex: 0,
            memoryUsedBytes: 9_000_000,
            attribution: 'device' as const,
          },
          {
            instanceId: 'inst-legacy-3',
            modelName: 'legacy-model',
            deviceIndex: 0,
            memoryUsedBytes: 1_000_000,
            // legacy shim: no attribution — carried as absent (unknown scope downstream)
          },
        ]),
      );
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        undefined, // no measuredProvider at all — stub mode
        ledgerInstancesProvider,
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      // Shares carry their SOURCE scope verbatim — never relabeled; absence stays absent.
      expect(report.instances).toEqual([
        {
          instanceId: 'inst-stub-1',
          modelName: 'stub-model',
          deviceIndex: 0,
          memoryUsedBytes: 2_000_000,
          attribution: 'runner',
        },
        {
          instanceId: 'inst-shim-2',
          modelName: 'real-shim-model',
          deviceIndex: 0,
          memoryUsedBytes: 9_000_000,
          attribution: 'device',
        },
        {
          instanceId: 'inst-legacy-3',
          modelName: 'legacy-model',
          deviceIndex: 0,
          memoryUsedBytes: 1_000_000,
        },
      ]);
    });

    it('never calls ledgerInstancesProvider when the NVML measuredProvider succeeds', async () => {
      const sample: MeasuredMemorySample = {
        devices: [{ deviceIndex: 0, memoryUsedBytes: 5_000_000 }],
        instances: [],
      };
      const measuredProvider = vi.fn(() => Promise.resolve(sample));
      const ledgerInstancesProvider = vi.fn(() => Promise.resolve([]));
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        measuredProvider,
        ledgerInstancesProvider,
      );

      await registration.register();

      expect(measuredProvider).toHaveBeenCalled();
      expect(ledgerInstancesProvider).not.toHaveBeenCalled();
    });

    it('degrades to [] when ledgerInstancesProvider itself throws', async () => {
      const ledgerInstancesProvider = vi.fn(() => Promise.reject(new Error('worker unreachable')));
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        ledgerInstancesProvider,
      );

      await expect(registration.register()).resolves.toBeUndefined();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;
      expect(report.instances).toEqual([]);
    });
  });

  describe('memory report source (#419)', () => {
    const full: MeasuredMemorySample = {
      devices: [
        { deviceIndex: 0, memoryUsedBytes: 1_000 },
        { deviceIndex: 1, memoryUsedBytes: 2_000 },
      ],
      instances: [],
    };

    function memoryReports(): WorkerMemoryReport[] {
      return mockRedis._pipelineCalls
        .filter((c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'))
        .map((c) => JSON.parse(c.args[1] as string) as WorkerMemoryReport);
    }

    function withProvider(
      provider?: () => Promise<MeasuredMemorySample | null>,
      fleetMeasured = true,
      devices?: DetectedDevice[],
    ) {
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        devices,
        undefined,
        undefined,
        provider,
        undefined,
        undefined,
        fleetMeasured,
      );
    }

    it('stamps "nvml" when the NVML sample covers every advertised device', async () => {
      withProvider(() => Promise.resolve(full));
      await registration.register();
      expect(memoryReports()[0].source).toBe('nvml');
    });

    it('stamps "simulated" for a configured fleet even when the NVML sample covers every device', async () => {
      withProvider(() => Promise.resolve(full), false);
      await registration.register();
      expect(memoryReports()[0].source).toBe('simulated');
    });

    it('stamps "simulated" for an empty fleet even with an NVML sample', async () => {
      withProvider(() => Promise.resolve(full), true, []);
      await registration.register();
      expect(memoryReports()[0].source).toBe('simulated');
    });

    it('stamps "simulated" when there is no measuredProvider (stub / no NVML reader)', async () => {
      withProvider();
      await registration.register();
      expect(memoryReports()[0].source).toBe('simulated');
    });

    it('stamps "simulated" when the reader yields nothing for a tick (provider resolves null)', async () => {
      withProvider(() => Promise.resolve(null));
      await registration.register();
      expect(memoryReports()[0].source).toBe('simulated');
    });

    it('stamps "simulated" when measuredProvider throws', async () => {
      withProvider(() => Promise.reject(new Error('NVML query failed')));
      await registration.register();
      expect(memoryReports()[0].source).toBe('simulated');
    });

    it('stamps "simulated" when the sample covers only some devices (partial NVML read)', async () => {
      withProvider(() =>
        Promise.resolve({ devices: [{ deviceIndex: 0, memoryUsedBytes: 1_000 }], instances: [] }),
      );
      await registration.register();
      const report = memoryReports()[0];
      expect(report.source).toBe('simulated');
      expect(report.devices[0].memoryUsedBytes).toBe(1_000);
    });

    it('decides per report, not per process lifetime', async () => {
      const provider = vi
        .fn<() => Promise<MeasuredMemorySample | null>>()
        .mockResolvedValueOnce(full)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(full);
      withProvider(provider);
      const sources: Array<string | undefined> = [];
      // pipeline() resets the recorded calls on every register(), so collect after each one.
      for (let i = 0; i < 3; i++) {
        await registration.register();
        sources.push(memoryReports()[0]?.source);
      }
      expect(sources).toEqual(['nvml', 'simulated', 'nvml']);
    });

    it('kvCache relay is independent of source', async () => {
      const kvStats: KVCacheStats = {
        totalBytes: 8_000,
        usedBytes: 3_000,
        preallocBytes: 1_000,
        freeBytes: 4_000,
      };
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        vi.fn(() => Promise.resolve(new Map([[0, kvStats]]))),
      );
      await registration.register();
      const report = memoryReports()[0];
      expect(report.source).toBe('simulated');
      expect(report.devices[0].kvCache).toEqual(kvStats);
    });
  });

  describe('kvcached pool telemetry (#165)', () => {
    const kvStats: KVCacheStats = {
      totalBytes: 8_000,
      usedBytes: 3_000,
      preallocBytes: 1_000,
      freeBytes: 4_000,
    };

    function kvProvider(map: Map<number, KVCacheStats> | null) {
      return vi.fn(() => Promise.resolve(map));
    }

    it('reports a pool that fits the device unchanged; devices without a pool omit it', async () => {
      const kvCacheDeviceProvider = kvProvider(new Map([[0, kvStats]]));
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        kvCacheDeviceProvider,
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      expect(kvCacheDeviceProvider).toHaveBeenCalled();
      expect(report.devices[0].kvCache).toEqual(kvStats);
      // Device 1 has no pool — the field is absent, not zeroed.
      expect(report.devices[1].kvCache).toBeUndefined();
    });

    it('includes kvCache alongside NVML-measured devices (independent of the ledger fallback)', async () => {
      const sample: MeasuredMemorySample = {
        devices: [{ deviceIndex: 0, memoryUsedBytes: 5_000_000, deviceName: 'NVIDIA RTX 4090' }],
        instances: [],
      };
      const measuredProvider = vi.fn(() => Promise.resolve(sample));
      const kvCacheDeviceProvider = kvProvider(
        new Map([
          [0, kvStats],
          [1, kvStats],
        ]),
      );
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        measuredProvider,
        undefined,
        kvCacheDeviceProvider,
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;

      expect(report.devices[0].memoryUsedBytes).toBe(5_000_000);
      expect(report.devices[0].kvCache).toEqual(kvStats);
      // Device 1 is ledger-fallback (no NVML sample) but still carries its pool stats.
      expect(report.devices[1].memoryUsedBytes).toBe(0);
      expect(report.devices[1].kvCache).toEqual(kvStats);
    });

    it('bounds the pool by the device memory the pools can still be backed with', async () => {
      // Two runners' limits summed: far more virtual capacity than the device has free.
      const total = config.deviceMemoryBytes;
      const used = Math.floor(total * 0.6);
      const summed: KVCacheStats = {
        totalBytes: 2 * total,
        usedBytes: 1_000,
        preallocBytes: 200,
        freeBytes: 2 * total - 1_200,
      };
      const sample: MeasuredMemorySample = {
        devices: [{ deviceIndex: 0, memoryUsedBytes: used }],
        instances: [],
      };
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        vi.fn(() => Promise.resolve(sample)),
        undefined,
        kvProvider(new Map([[0, summed]])),
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;
      // Growable = device free minus kvcached's 5% reserve; used/prealloc pass through and the
      // block stays a partition.
      const growable = total - used - Math.ceil(total * 0.05);
      expect(report.devices[0].kvCache).toEqual({
        totalBytes: 1_200 + growable,
        usedBytes: 1_000,
        preallocBytes: 200,
        freeBytes: growable,
      });
    });

    it('includes kvCache in no-NVML (ledger) mode too', async () => {
      const ledgerInstancesProvider = vi.fn(() =>
        Promise.resolve([
          { instanceId: 'inst-1', modelName: 'm', deviceIndex: 0, memoryUsedBytes: 2_000 },
        ]),
      );
      const kvCacheDeviceProvider = kvProvider(new Map([[0, kvStats]]));
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        ledgerInstancesProvider,
        kvCacheDeviceProvider,
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;
      expect(report.devices[0].kvCache).toEqual(kvStats);
      expect(report.instances).toHaveLength(1);
    });

    it('omits kvCache entirely when the provider resolves null', async () => {
      const kvCacheDeviceProvider = kvProvider(null);
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        kvCacheDeviceProvider,
      );

      await registration.register();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;
      for (const dev of report.devices) expect(dev.kvCache).toBeUndefined();
    });

    it('a throwing kvCacheDeviceProvider degrades to no kvCache, report still built', async () => {
      const kvCacheDeviceProvider = vi.fn(() => Promise.reject(new Error('runner unreachable')));
      registration = new WorkerRegistration(
        mockRedis as never,
        config,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        kvCacheDeviceProvider,
      );

      await expect(registration.register()).resolves.toBeUndefined();

      const memoryCall = mockRedis._pipelineCalls.find(
        (c) => c.method === 'set' && (c.args[0] as string).endsWith(':memory'),
      );
      const report = JSON.parse(memoryCall!.args[1] as string) as WorkerMemoryReport;
      expect(report.devices).toHaveLength(2);
      for (const dev of report.devices) expect(dev.kvCache).toBeUndefined();
      expect(report.reportedAt).toBeDefined();
    });
  });

  describe('deregister()', () => {
    it('deletes all three Redis keys', async () => {
      await registration.deregister();

      const delKeys = mockRedis._pipelineCalls
        .filter((c) => c.method === 'del')
        .map((c) => c.args[0]);

      expect(delKeys).toContain('sardeenz:workers:test-worker-0:info');
      expect(delKeys).toContain('sardeenz:workers:test-worker-0:heartbeat');
      expect(delKeys).toContain('sardeenz:workers:test-worker-0:memory');
    });
  });

  describe('memory tracking', () => {
    it('allocateMemory updates tracked usage without pushing (ledger-only, #257)', async () => {
      const bytes = 4 * 1024 * 1024 * 1024;
      registration.allocateMemory(0, bytes);

      expect(registration.getDeviceMemoryUsed(0)).toBe(bytes);
      expect(registration.getDeviceMemoryUsed(1)).toBe(0);

      // Ledger-only: nothing publishes until RunnerManager calls pushMemoryReportOnce().
      // The coalesced push is microtask-scheduled: two deterministic macrotask turns drain the
      // microtask, the redis.set promise and its .catch — no wall-clock wait.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      const memCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':memory'));
      expect(memCalls.length).toBe(0);
    });

    it('pushMemoryReport writes memory with PX', async () => {
      registration.pushMemoryReportOnce();
      await new Promise((r) => setTimeout(r, 0)); // flush the queueMicrotask + report build
      const memSet = mockRedis.set.mock.calls.find((c) => (c[0] as string).endsWith(':memory'));
      expect(memSet).toBeDefined();
      expect(memSet![2]).toBe('PX');
      expect(memSet![3]).toBe(400);
    });

    it('coalesces N ledger updates in one tick into a single report push', async () => {
      registration.allocateMemory(0, 1000);
      registration.allocateMemory(1, 2000);
      registration.freeMemory(0, 400);
      registration.freeMemory(1, 500);
      registration.pushMemoryReportOnce();

      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      const memCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':memory'));
      expect(memCalls.length).toBe(1);
      const report = JSON.parse(memCalls[0].value) as WorkerMemoryReport;
      expect(report.devices[0].memoryUsedBytes).toBe(600);
      expect(report.devices[1].memoryUsedBytes).toBe(1500);
    });

    it('concurrent pushMemoryReportOnce calls within one tick schedule only one push', async () => {
      registration.allocateMemory(0, 1000);
      registration.pushMemoryReportOnce();
      registration.pushMemoryReportOnce();
      registration.pushMemoryReportOnce();

      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      const memCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':memory'));
      expect(memCalls.length).toBe(1);
    });

    it('a later tick can push again after a coalesced push (flag resets)', async () => {
      registration.allocateMemory(0, 1000);
      registration.pushMemoryReportOnce();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      registration.allocateMemory(0, 1000);
      registration.pushMemoryReportOnce();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      const memCalls = mockRedis._setHistory.filter((c) => c.key.endsWith(':memory'));
      expect(memCalls.length).toBe(2);
      expect(JSON.parse(String(memCalls[1].value))).toMatchObject({
        devices: [{ memoryUsedBytes: 2000 }, { memoryUsedBytes: 0 }],
      });
    });

    it('a failed ledger push is logged and never surfaces as an unhandled rejection', async () => {
      const pushError = new Error('redis connection lost');
      mockRedis.set.mockRejectedValueOnce(pushError);
      const unhandled: unknown[] = [];
      const onUnhandled = (err: unknown): void => {
        unhandled.push(err);
      };
      process.on('unhandledRejection', onUnhandled);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        registration.allocateMemory(0, 1000);
        registration.pushMemoryReportOnce();

        // Drain microtasks plus macrotask turns: the scheduled microtask runs, the rejected
        // redis.set settles, and the logged .catch lands.
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        // The rejected set never reaches _setHistory (the once-implementation replaces the
        // recording default) — assert on the redis.set mock's call list instead.
        const memSets = mockRedis.set.mock.calls.filter((c) =>
          (c[0] as string).endsWith(':memory'),
        );
        expect(memSets).toHaveLength(1);
        expect(errorSpy).toHaveBeenCalledWith('[worker] memory-report push failed', pushError);
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        errorSpy.mockRestore();
      }
    });

    it('freeMemory decreases tracked usage', () => {
      registration.allocateMemory(0, 1000);
      registration.freeMemory(0, 400);

      expect(registration.getDeviceMemoryUsed(0)).toBe(600);
    });

    it('freeMemory does not go below zero', () => {
      registration.freeMemory(0, 1000);
      expect(registration.getDeviceMemoryUsed(0)).toBe(0);
    });

    it('ignores invalid device indices', () => {
      registration.allocateMemory(-1, 1000);
      registration.allocateMemory(99, 1000);
      expect(registration.getDeviceMemoryUsed(-1)).toBe(0);
      expect(registration.getDeviceMemoryUsed(99)).toBe(0);
    });
  });
});
