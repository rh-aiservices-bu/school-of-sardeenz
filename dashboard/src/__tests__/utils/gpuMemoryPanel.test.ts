/**
 * Pure-logic tests for ModelsPlacementPanel's attribution/bar-data helpers (#163 — v1
 * GpuMemoryPanel port). Kept separate from the component per the project's established
 * convention of testing logic directly rather than rendering PatternFly charts.
 */
import { describe, it, expect } from 'vitest';
import { ModelLifecycleState, type ControlPlaneComponents } from '@sardeenz/types';
import {
  attributeModelsToDevice,
  buildDeviceBarData,
  buildKvcacheData,
  buildWorkerBarData,
  modelBelongsToDevice,
  summarizeWorkerVram,
  KVCACHE_COLORS,
} from '../../utils/gpuMemoryPanel';
import { MODEL_PALETTE_HEX } from '../../utils/memorySegments';

type DeviceInfo = ControlPlaneComponents['schemas']['DeviceInfo'];
type WorkerModelInfo = ControlPlaneComponents['schemas']['WorkerModelInfo'];

function makeDevice(overrides?: Partial<DeviceInfo>): DeviceInfo {
  return {
    deviceIndex: 0,
    deviceType: 'CUDA',
    memoryTotalBytes: 16 * 1024 ** 3,
    memoryUsedBytes: 8 * 1024 ** 3,
    memoryAvailableBytes: 8 * 1024 ** 3,
    ...overrides,
  };
}

function makeModel(overrides?: Partial<WorkerModelInfo>): WorkerModelInfo {
  return {
    modelName: 'llama-3-8b',
    state: ModelLifecycleState.ACTIVE,
    ...overrides,
  };
}

describe('attributeModelsToDevice', () => {
  it('attributes a model to the device it names via deviceIndices', () => {
    const device = makeDevice({ deviceIndex: 1 });
    const models = [
      makeModel({ deviceIndices: [1], memoryUsedBytes: 4 * 1024 ** 3 }),
      makeModel({ modelName: 'other', deviceIndices: [0], memoryUsedBytes: 2 * 1024 ** 3 }),
    ];
    const attributed = attributeModelsToDevice(device, 2, models);
    expect(attributed).toHaveLength(1);
    expect(attributed[0].modelName).toBe('llama-3-8b');
    expect(attributed[0].bytes).toBe(4 * 1024 ** 3);
  });

  it('splits a tensor-parallel model evenly across the devices it names', () => {
    const device = makeDevice({ deviceIndex: 0 });
    const models = [makeModel({ deviceIndices: [0, 1], memoryUsedBytes: 8 * 1024 ** 3 })];
    const attributed = attributeModelsToDevice(device, 2, models);
    expect(attributed[0].bytes).toBe(4 * 1024 ** 3);
  });

  it('falls back to attributing every model when the worker has exactly one device and no model carries deviceIndices', () => {
    const device = makeDevice();
    const models = [makeModel({ memoryUsedBytes: 3 * 1024 ** 3 })];
    const attributed = attributeModelsToDevice(device, 1, models);
    expect(attributed).toHaveLength(1);
  });

  it('attributes nothing when the worker has multiple devices and no model carries deviceIndices', () => {
    const device = makeDevice();
    const models = [makeModel({ memoryUsedBytes: 3 * 1024 ** 3 })];
    const attributed = attributeModelsToDevice(device, 2, models);
    expect(attributed).toHaveLength(0);
  });

  it('returns nothing for a device no model names (a GPU 0 model must not repeat on GPU 1)', () => {
    const models = [
      makeModel({ modelName: 'llama', deviceIndices: [0], memoryUsedBytes: 8 * 1024 ** 3 }),
      makeModel({ modelName: 'mistral', deviceIndices: [0], memoryUsedBytes: 4 * 1024 ** 3 }),
    ];
    const gpu0 = attributeModelsToDevice(makeDevice({ deviceIndex: 0 }), 2, models);
    const gpu1 = attributeModelsToDevice(makeDevice({ deviceIndex: 1 }), 2, models);
    expect(gpu0.map((m) => m.modelName)).toEqual(['llama', 'mistral']);
    expect(gpu1).toEqual([]);
  });

  it('returns an empty array when there are no models', () => {
    expect(attributeModelsToDevice(makeDevice(), 1, undefined)).toEqual([]);
    expect(attributeModelsToDevice(makeDevice(), 1, [])).toEqual([]);
  });

  it('marks a SLEEPING model as sleeping and builds a unique key from instanceId', () => {
    const device = makeDevice();
    const models = [
      makeModel({ instanceId: 'inst-a', state: ModelLifecycleState.SLEEPING }),
      makeModel({ instanceId: 'inst-b', state: ModelLifecycleState.ACTIVE }),
    ];
    const attributed = attributeModelsToDevice(device, 1, models);
    const sleeping = attributed.find((m) => m.instanceId === 'inst-a');
    const active = attributed.find((m) => m.instanceId === 'inst-b');
    expect(sleeping?.sleeping).toBe(true);
    expect(sleeping?.key).toBe('llama-3-8b#inst-a');
    expect(active?.sleeping).toBe(false);
  });
});

describe('buildDeviceBarData', () => {
  it('assigns Other to used bytes not accounted for by any attributed model', () => {
    const device = makeDevice({ memoryUsedBytes: 8 * 1024 ** 3 });
    const attributed = attributeModelsToDevice(device, 1, [
      makeModel({ memoryUsedBytes: 5 * 1024 ** 3 }),
    ]);
    const bar = buildDeviceBarData(device, attributed);
    expect(bar.otherBytes).toBe(3 * 1024 ** 3);
    expect(bar.segments.map((segment) => segment.key)).toContain('Other');
  });

  it('clamps Other to 0 when attributed models exceed the device used bytes (never negative)', () => {
    const device = makeDevice({ memoryUsedBytes: 4 * 1024 ** 3 });
    const attributed = attributeModelsToDevice(device, 1, [
      makeModel({ memoryUsedBytes: 10 * 1024 ** 3 }),
    ]);
    const bar = buildDeviceBarData(device, attributed);
    expect(bar.otherBytes).toBe(0);
    expect(bar.segments.map((segment) => segment.key)).not.toContain('Other');
  });

  it('computes Free as total minus used, clamped to 0', () => {
    const device = makeDevice({
      memoryTotalBytes: 16 * 1024 ** 3,
      memoryUsedBytes: 16 * 1024 ** 3,
    });
    const bar = buildDeviceBarData(device, []);
    expect(bar.freeBytes).toBe(0);

    const device2 = makeDevice({
      memoryTotalBytes: 16 * 1024 ** 3,
      memoryUsedBytes: 6 * 1024 ** 3,
    });
    const bar2 = buildDeviceBarData(device2, []);
    expect(bar2.freeBytes).toBe(10 * 1024 ** 3);
  });

  it('omits models with 0 attributed bytes from the rendered entries', () => {
    const device = makeDevice();
    const attributed = attributeModelsToDevice(device, 1, [
      makeModel({ modelName: 'zero-model', memoryUsedBytes: 0 }),
      makeModel({ modelName: 'real-model', memoryUsedBytes: 2 * 1024 ** 3 }),
    ]);
    const bar = buildDeviceBarData(device, attributed);
    expect(bar.entries.map((e) => e.modelName)).toEqual(['real-model']);
  });

  it('marks the sleeping model segment and only that one', () => {
    const device = makeDevice();
    const attributed = attributeModelsToDevice(device, 1, [
      makeModel({
        modelName: 'sleepy',
        instanceId: 'i1',
        state: ModelLifecycleState.SLEEPING,
        memoryUsedBytes: 2 * 1024 ** 3,
      }),
      makeModel({
        modelName: 'awake',
        instanceId: 'i2',
        state: ModelLifecycleState.ACTIVE,
        memoryUsedBytes: 2 * 1024 ** 3,
      }),
    ]);
    const bar = buildDeviceBarData(device, attributed);
    const sleepingKeys = bar.segments
      .filter((segment) => segment.sleeping)
      .map((segment) => segment.key);
    expect(sleepingKeys).toEqual(['sleepy#i1']);
  });

  it('orders entries by modelName then instanceId for stable rendering', () => {
    const device = makeDevice();
    const attributed = attributeModelsToDevice(device, 1, [
      makeModel({ modelName: 'b-model', instanceId: 'x', memoryUsedBytes: 1024 }),
      makeModel({ modelName: 'a-model', instanceId: 'y', memoryUsedBytes: 1024 }),
    ]);
    const bar = buildDeviceBarData(device, attributed);
    expect(bar.entries.map((e) => e.modelName)).toEqual(['a-model', 'b-model']);
  });

  it('every segment carries its color, models and Free included', () => {
    const device = makeDevice();
    const attributed = attributeModelsToDevice(device, 1, [
      makeModel({ modelName: 'model-a', memoryUsedBytes: 1024 }),
    ]);
    const bar = buildDeviceBarData(device, attributed);
    expect(bar.segments.find((segment) => segment.key === 'model-a')?.color).toBeDefined();
    expect(bar.segments.find((segment) => segment.key === 'Free')?.color).toBeDefined();
  });
});

describe('buildWorkerBarData (compact view)', () => {
  it('aggregates replicas of the same model into one segment with summed bytes', () => {
    const devices = [makeDevice()];
    const models = [
      makeModel({ instanceId: 'inst-a', memoryUsedBytes: 2 * 1024 ** 3 }),
      makeModel({ instanceId: 'inst-b', memoryUsedBytes: 3 * 1024 ** 3 }),
    ];
    const bar = buildWorkerBarData(devices, models);
    expect(bar.segments).toHaveLength(1);
    expect(bar.segments[0].key).toBe('llama-3-8b');
    expect(bar.segments[0].bytes).toBe(5 * 1024 ** 3);
  });

  it('propagates displayName, falling back to the bare model name', () => {
    const devices = [makeDevice()];
    const models = [
      makeModel({ modelName: 'm-with', displayName: 'Llama 3 8B Instruct', memoryUsedBytes: 1024 }),
      makeModel({ modelName: 'm-without', memoryUsedBytes: 1024 }),
    ];
    const bar = buildWorkerBarData(devices, models);
    expect(bar.segments.map((s) => [s.key, s.displayName])).toEqual([
      ['m-with', 'Llama 3 8B Instruct'],
      ['m-without', 'm-without'],
    ]);
  });

  it('marks a segment sleeping when any replica sleeps and omits zero-byte models', () => {
    const devices = [makeDevice()];
    const models = [
      makeModel({
        instanceId: 'sleepy',
        state: ModelLifecycleState.SLEEPING,
        memoryUsedBytes: 1024,
      }),
      makeModel({ modelName: 'zero-model', memoryUsedBytes: 0 }),
    ];
    const bar = buildWorkerBarData(devices, models);
    expect(bar.segments).toHaveLength(1);
    expect(bar.segments[0].key).toBe('llama-3-8b');
    expect(bar.segments[0].sleeping).toBe(true);
  });

  it('computes Other and Free from the worker devices', () => {
    const devices = [makeDevice({ memoryUsedBytes: 8 * 1024 ** 3 })];
    const models = [makeModel({ memoryUsedBytes: 5 * 1024 ** 3 })];
    const bar = buildWorkerBarData(devices, models);
    expect(bar.otherBytes).toBe(3 * 1024 ** 3);
    expect(bar.freeBytes).toBe(8 * 1024 ** 3);
  });
});

describe('deduped route figures (CP scope rule, issue #278)', () => {
  it('renders deduped figures without double-counting: a co-located instance absent from models[] surfaces in Other', () => {
    // Post-fix route output: the CP dropped the device-scope co-tenant row, so models[]
    // holds only the runner-scope instance; the device's usedBytes is the whole 14 GiB.
    const device = makeDevice({
      memoryTotalBytes: 16 * 1024 ** 3,
      memoryUsedBytes: 14 * 1024 ** 3,
    });
    const models = [makeModel({ instanceId: 'inst-a', memoryUsedBytes: 4 * 1024 ** 3 })];

    const deviceBar = buildDeviceBarData(device, attributeModelsToDevice(device, 1, models));
    expect(deviceBar.entries.map((e) => e.instanceId)).toEqual(['inst-a']);
    expect(deviceBar.otherBytes).toBe(10 * 1024 ** 3); // the dropped co-tenant's bytes
    expect(deviceBar.freeBytes).toBe(2 * 1024 ** 3);

    const workerBar = buildWorkerBarData([device], models);
    expect(workerBar.segments.map((s) => s.bytes)).toEqual([4 * 1024 ** 3]);
    expect(workerBar.otherBytes).toBe(10 * 1024 ** 3);
  });

  it('sole-resident promoted figure attributes cleanly and Other clamps to 0', () => {
    // The CP promoted the sole resident's device-scope row: memoryUsedBytes equals the
    // device's used bytes — attributed total covers everything, Other clamps to 0.
    const device = makeDevice({
      memoryTotalBytes: 16 * 1024 ** 3,
      memoryUsedBytes: 14 * 1024 ** 3,
    });
    const models = [makeModel({ instanceId: 'inst-a', memoryUsedBytes: 14 * 1024 ** 3 })];

    const deviceBar = buildDeviceBarData(device, attributeModelsToDevice(device, 1, models));
    expect(deviceBar.entries[0].bytes).toBe(14 * 1024 ** 3);
    expect(deviceBar.otherBytes).toBe(0);
    expect(deviceBar.segments.map((segment) => segment.key)).not.toContain('Other');

    const workerBar = buildWorkerBarData([device], models);
    expect(workerBar.segments[0].bytes).toBe(14 * 1024 ** 3);
    expect(workerBar.otherBytes).toBe(0);
  });
});

describe('buildKvcacheData (issue #165)', () => {
  const kvCache = {
    totalBytes: 12 * 1024 ** 3,
    usedBytes: 5 * 1024 ** 3,
    preallocBytes: 1 * 1024 ** 3,
    freeBytes: 6 * 1024 ** 3,
  };

  it('builds the Prealloc/Used/Free segments from the device kvCache block', () => {
    const bar = buildKvcacheData(makeDevice({ kvCache }), true);
    expect(bar).not.toBeNull();
    expect(bar!.segments.map(({ key, bytes, color }) => ({ key, bytes, color }))).toEqual([
      { key: 'Prealloc', bytes: kvCache.preallocBytes, color: KVCACHE_COLORS.Prealloc },
      { key: 'Used', bytes: kvCache.usedBytes, color: KVCACHE_COLORS.Used },
      { key: 'Free', bytes: kvCache.freeBytes, color: KVCACHE_COLORS.Free },
    ]);
    expect(bar!.totalBytes).toBe(kvCache.totalBytes);
  });

  it('returns null when the device has no kvCache block (absent means absent)', () => {
    expect(buildKvcacheData(makeDevice(), true)).toBeNull();
  });

  it('returns null when the pool has no capacity (totalBytes 0)', () => {
    expect(
      buildKvcacheData(makeDevice({ kvCache: { ...kvCache, totalBytes: 0 } }), true),
    ).toBeNull();
  });

  it('returns null when the worker has no models (v1 guard: a pool with nothing serving is not rendered)', () => {
    expect(buildKvcacheData(makeDevice({ kvCache }), false)).toBeNull();
  });

  it('uses a grayscale palette disjoint from the model palette (no color collision)', () => {
    // The model palette spans all seven chromatic PF6 chart hues, so a KVCache segment color must
    // never equal a model-segment color — otherwise a model and its KVCache sub-bar look identical.
    const kvcacheColors = Object.values(KVCACHE_COLORS).map((c) => c.toLowerCase());
    for (const hex of kvcacheColors) {
      expect(MODEL_PALETTE_HEX.map((c) => c.toLowerCase())).not.toContain(hex);
    }
    // Grayscale: each channel equal.
    for (const hex of kvcacheColors) {
      const n = Number.parseInt(hex.slice(1), 16);
      const r = (n >> 16) & 0xff;
      const g = (n >> 8) & 0xff;
      const b = n & 0xff;
      expect(g).toBe(r);
      expect(b).toBe(r);
    }
  });
});

describe('summarizeWorkerVram', () => {
  it('computes the rounded used percent across all devices', () => {
    const devices = [
      makeDevice({
        deviceIndex: 0,
        memoryTotalBytes: 8 * 1024 ** 3,
        memoryUsedBytes: 4 * 1024 ** 3,
      }),
      makeDevice({
        deviceIndex: 1,
        memoryTotalBytes: 8 * 1024 ** 3,
        memoryUsedBytes: 8 * 1024 ** 3,
      }),
    ];
    const { usedPercent, totalBytes, usedBytes } = summarizeWorkerVram(devices);
    expect(totalBytes).toBe(16 * 1024 ** 3);
    expect(usedBytes).toBe(12 * 1024 ** 3);
    expect(usedPercent).toBe(75);
  });

  it('returns 0% for a worker with no devices (divide-by-zero guard)', () => {
    expect(summarizeWorkerVram([]).usedPercent).toBe(0);
  });
});

describe('modelBelongsToDevice', () => {
  it('attaches a model only to the devices it names', () => {
    const model = makeModel({ deviceIndices: [0] });
    expect(modelBelongsToDevice(model, 0, 2, true)).toBe(true);
    expect(modelBelongsToDevice(model, 1, 2, true)).toBe(false);
  });

  it('attaches a tensor-parallel model to every device it names', () => {
    const model = makeModel({ deviceIndices: [0, 1] });
    expect(modelBelongsToDevice(model, 0, 2, true)).toBe(true);
    expect(modelBelongsToDevice(model, 1, 2, true)).toBe(true);
  });

  it('gives an unattributed model to a single-device worker when nothing carries attribution', () => {
    expect(modelBelongsToDevice(makeModel(), 0, 1, false)).toBe(true);
  });

  it('claims an unattributed model for no device on a multi-device worker', () => {
    expect(modelBelongsToDevice(makeModel(), 0, 2, false)).toBe(false);
    expect(modelBelongsToDevice(makeModel(), 1, 2, false)).toBe(false);
  });

  it('does not fall back for an unattributed model once another model carries attribution', () => {
    expect(modelBelongsToDevice(makeModel(), 0, 1, true)).toBe(false);
  });
});
