/**
 * Mock Control Plane server for E2E tests.
 *
 * Starts a lightweight Fastify server on a random port that returns
 * configurable responses for all endpoints the BFF ControlPlaneClient calls.
 * Also exposes an SSE endpoint that can push events on demand.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { EventEmitter } from 'node:events';
import {
  ModelImportAction,
  ModelImportOperationState,
  ModelImportState,
  RebalanceRecommendationStatus,
  RebalancingMode,
  RebalancingSettingsSource,
  RebalancingStatusPolicy,
  PressuredDeviceRemedy,
  WeightsPlacementState,
} from '@sardeenz/types';
import type { ControlPlaneComponents } from '@sardeenz/types';

// ---------------------------------------------------------------------------
// Types mirroring the shapes the BFF and frontend expect
// ---------------------------------------------------------------------------

export interface MockModelInfo {
  modelName: string;
  displayName?: string;
  servedModelName?: string;
  state: string;
  runnerType: string;
  requiredMemory: number;
  currentMemory?: number;
  /** Unambiguous only when the model has exactly one instance — mirrors the real contract. */
  workerId?: string;
  instanceCount?: number;
  pinned?: boolean;
  createdAt?: string;
  lastInferenceAt?: string;
}

/** One instance (replica) of a mock model — #120's ModelDetail.instances[] shape. */
export interface MockInstanceInfo {
  instanceId: string;
  state: string;
  workerId?: string;
  deviceIndices?: number[];
  runnerEndpoint?: { host: string; port: number };
  createdAt?: string;
  /** NVML-measured device memory for this instance (#163). Absent when unmeasured. */
  currentMemory?: number;
}

// memoryUsedBytes IS the NVML measurement now (doctrine: measured memory is the only number,
// #163) — no more memoryReservedBytes/memoryMeasuredUsedBytes fields to carry.
export interface MockDeviceInfo {
  deviceIndex: number;
  deviceType: string;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  memoryAvailableBytes: number;
  /** Device product name from NVML. Absent when the worker cannot query it. */
  deviceName?: string;
  /** GPU utilization percentage at report time. Absent when unavailable. */
  utilizationPercent?: number;
  /** GPU temperature in °C at report time. Absent when unavailable. */
  temperatureC?: number;
}

/** Mirrors WorkerModelInfo (per-instance placement summary) for ClusterMemory.workers[].models. */
export interface MockWorkerModelInfo {
  modelName: string;
  displayName?: string;
  instanceId?: string;
  state: string;
  memoryUsedBytes?: number;
  deviceIndices?: number[];
}

export interface MockWorkerInfo {
  workerId: string;
  status: string;
  devices: MockDeviceInfo[];
  modelCount?: number;
  runnerCapabilities?: Array<{
    runnerType: string;
    engineName: string;
    supportedModelTypes: string[];
    supportedDeviceTypes: string[];
    maxTensorParallelism?: number;
    kvCacheElasticSharing?: boolean;
  }>;
  lastHeartbeatAt?: string;
}

export interface MockWorkerDetail extends MockWorkerInfo {
  models: MockWorkerModelInfo[];
  runnerCapabilities?: Array<{
    runnerType: string;
    engineName: string;
    supportedModelTypes: string[];
    supportedDeviceTypes: string[];
  }>;
  joinedAt?: string;
}

export interface MockClusterStatus {
  workerCount: number;
  workersOnline: number;
  modelCounts: {
    total: number;
    active?: number;
    sleeping?: number;
    starting?: number;
    error?: number;
    other?: number;
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
  };
}

export interface MockClusterMemory {
  workers: Array<{
    workerId: string;
    devices: MockDeviceInfo[];
    models?: MockWorkerModelInfo[];
    memorySource?: 'nvml' | 'simulated';
  }>;
  summary?: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
  };
}

/** Minimal RunnerCatalogView (control-plane.yaml) for the deploy form's Runtime Module dropdown. */
export interface MockCatalogItem {
  entry: {
    id: string;
    title: string;
    description: string;
    engine?: string;
    runnerType: string;
    version: string;
    image: string;
    sifName: string;
    protocol: 'openai' | 'oip';
  };
  status: {
    id: string;
    state: 'NOT_IMPORTED' | 'IMPORTING' | 'IMPORTED' | 'FAILED';
    /** Import progress while IMPORTING (CatalogItemStatus.percentComplete, control-plane.yaml). */
    percentComplete?: number;
  };
  updateAvailable: boolean;
  updateReason?: 'digest-changed' | 'shim-source-advanced' | 'unprovenanced';
  catalogShimSource?: string;
  importedShimSource?: string;
}

export interface MockRunnerCatalog {
  source?: string;
  fetchedAt?: string;
  runners: MockCatalogItem[];
  unmanagedModules: string[];
}

export interface MockSseEvent {
  type: string;
  timestamp: string;
  modelName?: string;
  workerId?: string;
  state?: string;
  message?: string;
}

export type MockMemoryProfile = ControlPlaneComponents['schemas']['MemoryProfile'];
type MockNotification = ControlPlaneComponents['schemas']['Notification'];

/** One weights placement (#373). */
export type MockWeightsPlacement = ControlPlaneComponents['schemas']['WeightsPlacementStatus'];

/** One directory's recorded placement provenance (#373). */
export type MockWeightsProvenance = ControlPlaneComponents['schemas']['WeightsProvenance'];

/** Rebalancing status and recommendation records (M29, ADR-045). */
export type MockRebalancingStatus = ControlPlaneComponents['schemas']['RebalancingStatus'];
export type MockRebalanceRecommendation =
  ControlPlaneComponents['schemas']['RebalanceRecommendation'];

/** One model import job, mirroring ModelImportStatus. */
export type MockModelImport = ControlPlaneComponents['schemas']['ModelImportStatus'];

// ---------------------------------------------------------------------------
// State store
// ---------------------------------------------------------------------------

interface MockState {
  models: MockModelInfo[];
  /** modelName -> instances (#120). Auto-populated for models set via setModels() that don't
   * already have an entry, so existing single-instance test fixtures keep working unmodified. */
  modelInstances: Record<string, MockInstanceInfo[]>;
  workers: MockWorkerInfo[];
  workerDetails: Record<string, MockWorkerDetail>;
  clusterStatus: MockClusterStatus;
  clusterMemory: MockClusterMemory;
  catalog: MockRunnerCatalog;
  /** Weights listing keyed by root-relative path (`''` is the root) — #370. */
  weights: Record<string, ControlPlaneComponents['schemas']['WeightsListing']>;
  /** Weights placements, newest first — #373. */
  placements: MockWeightsPlacement[];
  /** Provenance sidecars keyed by root-relative directory path — #373. */
  provenance: Record<string, MockWeightsProvenance>;
  memoryProfiles: Record<string, MockMemoryProfile>;
  /** Rebalancing status (M29). */
  rebalancing: MockRebalancingStatus;
  /** One-shot failure injected into the next apply/dismiss call. */
  rebalancingFailNext: { status: number; body: unknown } | null;
  imports: MockModelImport[];
  importRequests: unknown[];
  notifications: MockNotification[];
  healthy: boolean;
  apiError: boolean;
}

// ---------------------------------------------------------------------------
// MockControlPlane
// ---------------------------------------------------------------------------

export class MockControlPlane {
  private app: FastifyInstance;
  private sseEmitter = new EventEmitter();
  private state: MockState;
  private _port = 0;
  private placementSeq = 0;
  private importSeq = 0;
  /** Runtime-log SSE connections currently open (#437) — read by specs via openRuntimeLogStreams(). */
  private runtimeLogStreams = 0;

  constructor() {
    this.app = Fastify({ logger: false });
    this.state = MockControlPlane.defaultState();
    this.registerRoutes();
  }

  private static defaultState(): MockState {
    return {
      models: [],
      modelInstances: {},
      workers: [],
      workerDetails: {},
      clusterStatus: {
        workerCount: 0,
        workersOnline: 0,
        modelCounts: { total: 0, active: 0, sleeping: 0, starting: 0, error: 0, other: 0 },
        memory: { totalBytes: 0, usedBytes: 0, availableBytes: 0 },
      },
      clusterMemory: { workers: [] },
      catalog: MockControlPlane.defaultCatalog(),
      weights: {},
      placements: [],
      provenance: {},
      rebalancing: {
        settings: {
          mode: RebalancingMode.off,
          source: RebalancingSettingsSource.default,
        },
        policy: RebalancingStatusPolicy.pressure_relief,
        thresholds: {
          memoryThresholdPercent: 80,
          memoryReleaseTargetPercent: 70,
          poolThresholdPercent: 80,
          poolReleaseTargetPercent: 70,
          debounceTicks: 3,
        },
        breaker: { open: false, consecutiveFailures: 0 },
        pressuredDevices: [],
        recommendations: [],
      },
      memoryProfiles: {},
      rebalancingFailNext: null,
      imports: [],
      importRequests: [],
      notifications: [],
      healthy: true,
      apiError: false,
    };
  }

  private static defaultCatalog(): MockRunnerCatalog {
    return {
      source: 'mock://runners.yaml',
      fetchedAt: new Date().toISOString(),
      runners: [
        {
          entry: {
            id: 'vllm-0.21',
            title: 'vLLM 0.21',
            description: 'vLLM reference runner (mock).',
            engine: 'vLLM',
            runnerType: 'vllm',
            version: '0.21',
            image:
              'oras://quay.io/rh-aiservices-bu/sardeenz-runners/vllm:0.21@sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
            sifName: 'vllm-0.21',
            protocol: 'openai',
          },
          status: { id: 'vllm-0.21', state: 'IMPORTED' },
          updateAvailable: false,
        },
      ],
      unmanagedModules: [],
    };
  }

  // ---------------------------------------------------------------------------
  // Route registration
  // ---------------------------------------------------------------------------

  private toExportYaml(doc: Record<string, unknown>): string {
    const lines: string[] = [
      `kind: ${String(doc.kind)}`,
      `version: ${String(doc.version)}`,
      `exportedAt: ${JSON.stringify(doc.exportedAt)}`,
      'models:',
    ];
    for (const entry of (doc.models as Record<string, unknown>[]) ?? []) {
      lines.push(`  - modelName: ${JSON.stringify(entry.modelName)}`);
      for (const key of [
        'displayName',
        'servedModelName',
        'runnerType',
        'modelPath',
        'requiredMemory',
        'deviceType',
        'tensorParallel',
        'engineArgs',
        'runtimeModule',
        'pinned',
        'allowCoLocation',
        'allowUnsafeWeights',
        'allowAutoMove',
        'engineConfig',
      ] as const) {
        if (entry[key] !== undefined) {
          const v = entry[key];
          lines.push(
            `    ${key}: ${typeof v === 'object' ? JSON.stringify(v) : JSON.stringify(v)}`,
          );
        }
      }
    }
    return lines.join('\n') + '\n';
  }

  private registerRoutes(): void {
    const app = this.app;

    app.get('/healthz', async (_req, reply) => {
      if (!this.state.healthy) return reply.code(503).send({ error: 'unhealthy' });
      return reply.send({ status: 'ok' });
    });

    // API error simulation — returns 503 on all /api/v1/* routes
    app.addHook('onRequest', async (req, reply) => {
      if (this.state.apiError && req.url.startsWith('/api/v1/')) {
        // Non-JSON body: the BFF ControlPlaneClient.request() calls res.json(), which throws on
        // this, raising a BffError so the routes take their Redis-fallback path (source:
        // 'redis-fallback'). A JSON 503 would be passed straight through and never trigger fallback.
        return reply.code(503).type('text/plain').send('service unavailable');
      }
    });

    // Models
    app.get('/api/v1/models', async (req, reply) => {
      const query = req.query as Record<string, string>;
      const stateFilter = query['state'];
      const models = stateFilter
        ? this.state.models.filter((m) => m.state === stateFilter)
        : this.state.models;
      return reply.send({ models });
    });

    app.get<{ Params: { name: string } }>('/api/v1/models/:name', async (req, reply) => {
      const model = this.state.models.find((m) => m.modelName === req.params.name);
      if (!model) return reply.code(404).send({ error: 'not found' });
      const instances = this.instancesFor(model.modelName);
      return reply.send({ ...model, instances });
    });

    // Model-level startup-log sessions (#386). The real route validates the model name and
    // answers 400 on a malformed one (control-plane/src/routes/model-logs.ts:31–45); the mock
    // answers 200 for any name because every fixture name is valid — a deliberate divergence.
    app.get<{ Params: { name: string } }>(
      '/api/v1/models/:name/startup-logs',
      async (_req, reply) => reply.send({ sessions: [] }),
    );

    app.post('/api/v1/models', async (req, reply) => {
      const body = req.body as MockModelInfo;
      const existing = this.state.models.find((m) => m.modelName === body.modelName);
      if (existing) return reply.code(409).send({ error: 'already exists' });
      const newModel: MockModelInfo = {
        modelName: body.modelName,
        displayName: body.displayName,
        servedModelName: body.servedModelName,
        state: ModelImportOperationState.PENDING,
        runnerType: body.runnerType ?? 'vllm',
        requiredMemory: body.requiredMemory ?? 0,
        // currentMemory intentionally absent (not 0) — mirrors the real contract, where it's
        // only populated once the worker reports a measurement (#163).
        instanceCount: 1,
        createdAt: new Date().toISOString(),
      };
      this.state.models.push(newModel);
      const instance = this.newInstance(newModel);
      this.state.modelInstances[newModel.modelName] = [instance];
      return reply.code(201).send({
        modelName: newModel.modelName,
        instanceId: instance.instanceId,
        state: newModel.state,
      });
    });

    app.delete<{ Params: { name: string } }>('/api/v1/models/:name', async (req, reply) => {
      const idx = this.state.models.findIndex((m) => m.modelName === req.params.name);
      if (idx === -1) return reply.code(404).send({ error: 'not found' });
      this.state.models.splice(idx, 1);
      delete this.state.modelInstances[req.params.name];
      return reply.code(204).send();
    });

    app.post<{ Params: { name: string } }>('/api/v1/models/:name/sleep', async (req, reply) => {
      const model = this.state.models.find((m) => m.modelName === req.params.name);
      if (!model) return reply.code(404).send({ error: 'not found' });
      model.state = 'SLEEPING';
      for (const inst of this.instancesFor(model.modelName)) inst.state = 'SLEEPING';
      return reply.send(model);
    });

    app.post<{ Params: { name: string } }>('/api/v1/models/:name/wake', async (req, reply) => {
      const model = this.state.models.find((m) => m.modelName === req.params.name);
      if (!model) return reply.code(404).send({ error: 'not found' });
      model.state = 'STARTING';
      for (const inst of this.instancesFor(model.modelName)) inst.state = 'STARTING';
      return reply.send(model);
    });

    app.post<{ Params: { name: string } }>('/api/v1/models/:name/stop', async (req, reply) => {
      const model = this.state.models.find((m) => m.modelName === req.params.name);
      if (!model) return reply.code(404).send({ error: 'not found' });
      model.state = 'STOPPED';
      this.state.modelInstances[model.modelName] = [];
      model.instanceCount = 0;
      return reply.send(model);
    });

    app.post<{ Params: { name: string } }>('/api/v1/models/:name/start', async (req, reply) => {
      const model = this.state.models.find((m) => m.modelName === req.params.name);
      if (!model) return reply.code(404).send({ error: 'not found' });
      model.state = 'STARTING';
      this.state.modelInstances[model.modelName] = [this.newInstance(model)];
      model.instanceCount = 1;
      return reply.send(model);
    });

    // Instances (#120)
    app.post<{ Params: { name: string } }>('/api/v1/models/:name/instances', async (req, reply) => {
      const model = this.state.models.find((m) => m.modelName === req.params.name);
      if (!model) return reply.code(404).send({ error: 'not found' });
      const instances = this.instancesFor(model.modelName);
      const instance = this.newInstance(model);
      instances.push(instance);
      model.instanceCount = instances.length;
      model.workerId = instances.length === 1 ? instance.workerId : undefined;
      return reply.code(202).send({
        modelName: model.modelName,
        instanceId: instance.instanceId,
        state: instance.state,
      });
    });

    app.delete<{ Params: { name: string; instanceId: string } }>(
      '/api/v1/models/:name/instances/:instanceId',
      async (req, reply) => {
        const model = this.state.models.find((m) => m.modelName === req.params.name);
        if (!model) return reply.code(404).send({ error: 'not found' });
        const instances = this.instancesFor(model.modelName);
        const idx = instances.findIndex((i) => i.instanceId === req.params.instanceId);
        if (idx === -1) return reply.code(404).send({ error: 'not found' });
        instances.splice(idx, 1);
        model.instanceCount = instances.length;
        model.workerId = instances.length === 1 ? instances[0].workerId : undefined;
        return reply.code(202).send({
          modelName: model.modelName,
          instanceId: req.params.instanceId,
          state: 'STOPPING',
        });
      },
    );

    app.post<{ Params: { name: string; instanceId: string } }>(
      '/api/v1/models/:name/instances/:instanceId/sleep',
      async (req, reply) => {
        const model = this.state.models.find((m) => m.modelName === req.params.name);
        if (!model) return reply.code(404).send({ error: 'not found' });
        const instance = this.instancesFor(model.modelName).find(
          (i) => i.instanceId === req.params.instanceId,
        );
        if (!instance) return reply.code(404).send({ error: 'not found' });
        instance.state = 'SLEEPING';
        return reply.code(202).send({
          modelName: model.modelName,
          instanceId: instance.instanceId,
          state: instance.state,
        });
      },
    );

    app.post<{ Params: { name: string; instanceId: string } }>(
      '/api/v1/models/:name/instances/:instanceId/wake',
      async (req, reply) => {
        const model = this.state.models.find((m) => m.modelName === req.params.name);
        if (!model) return reply.code(404).send({ error: 'not found' });
        const instance = this.instancesFor(model.modelName).find(
          (i) => i.instanceId === req.params.instanceId,
        );
        if (!instance) return reply.code(404).send({ error: 'not found' });
        instance.state = 'STARTING';
        return reply.code(202).send({
          modelName: model.modelName,
          instanceId: instance.instanceId,
          state: instance.state,
        });
      },
    );

    app.post<{
      Params: { name: string; instanceId: string };
      Body: { targetWorkerId: string; targetDeviceIndices: number[] };
    }>('/api/v1/models/:name/instances/:instanceId/move', async (req, reply) => {
      const model = this.state.models.find((candidate) => candidate.modelName === req.params.name);
      if (!model) return reply.code(404).send({ error: 'not found' });
      const source = this.instancesFor(model.modelName).find(
        (instance) => instance.instanceId === req.params.instanceId,
      );
      if (!source) return reply.code(404).send({ error: 'not found' });
      const replacementInstanceId = `inst-move${(++this.instanceCounter).toString().padStart(4, '0')}`;
      this.instancesFor(model.modelName).push({
        instanceId: replacementInstanceId,
        state: 'STARTING',
        workerId: req.body.targetWorkerId,
        deviceIndices: req.body.targetDeviceIndices,
        createdAt: new Date().toISOString(),
      });
      model.instanceCount = this.instancesFor(model.modelName).length;
      model.workerId = undefined;
      return reply.code(202).send({
        modelName: model.modelName,
        sourceInstanceId: source.instanceId,
        replacementInstanceId,
      });
    });

    // Workers
    app.get('/api/v1/workers', async (_req, reply) => {
      return reply.send({ workers: this.state.workers });
    });

    app.get<{ Params: { id: string } }>('/api/v1/workers/:id', async (req, reply) => {
      const detail = this.state.workerDetails[req.params.id];
      if (!detail) return reply.code(404).send({ error: 'not found' });
      return reply.send(detail);
    });

    // Cluster
    app.get('/api/v1/cluster/status', async (_req, reply) => {
      return reply.send(this.state.clusterStatus);
    });

    app.get('/api/v1/cluster/memory', async (_req, reply) => {
      return reply.send(this.state.clusterMemory);
    });

    app.get('/api/v1/memory-profiles', async (request, reply) => {
      const { weightsPath } = request.query as { weightsPath?: string };
      if (!weightsPath) return reply.send({ profile: null });
      const profile = this.state.memoryProfiles[weightsPath] ?? null;
      return reply.send({ profile });
    });

    // Runner catalog (#155) — merged catalog + import state the deploy form reads.
    app.get('/api/v1/catalog', async (_req, reply) => {
      return reply.send(this.state.catalog);
    });
    app.post('/api/v1/catalog/refresh', async (_req, reply) => {
      this.state.catalog.fetchedAt = new Date().toISOString();
      return reply.send(this.state.catalog);
    });
    app.delete<{ Params: { id: string } }>('/api/v1/catalog/:id', async (req, reply) => {
      const runner = this.state.catalog.runners.find((item) => item.entry.id === req.params.id);
      if (!runner) return reply.code(404).send({ error: 'not found' });
      runner.status = { id: runner.entry.id, state: 'NOT_IMPORTED' };
      runner.updateAvailable = false;
      // Deleting drops the module's provenance too; a NOT_IMPORTED card must not keep a stale
      // reason label or `Shim source:` line.
      delete runner.updateReason;
      delete runner.catalogShimSource;
      delete runner.importedShimSource;
      return reply.code(204).send();
    });

    // Weights browser (#370) — the standalone Weights page and the deploy-form folder picker.
    app.get<{ Querystring: { path?: string } }>('/api/v1/weights', async (req, reply) => {
      const path = req.query.path ?? '';
      const listing = this.state.weights[path];
      if (listing) return reply.send(listing);
      return reply.send({
        root: '/weights',
        path: path ? `/weights/${path}` : '/weights',
        relativePath: path,
        entries: [],
      });
    });

    // Weights placements (#373) — the Weights page's placement surface.
    app.get('/api/v1/weights/placements', async (_req, reply) => {
      return reply.send(this.state.placements);
    });

    app.post<{ Body: { reference: string; name: string } }>(
      '/api/v1/weights/placements',
      async (req, reply) => {
        const placement: MockWeightsPlacement = {
          id: `placement-${++this.placementSeq}`,
          name: req.body.name,
          reference: req.body.reference,
          state: WeightsPlacementState.PULLING,
          percentComplete: 0,
          startedAt: new Date().toISOString(),
        };
        this.state.placements = [placement, ...this.state.placements];
        return reply.code(202).send(placement);
      },
    );

    app.delete<{ Params: { id: string } }>('/api/v1/weights/placements/:id', async (req, reply) => {
      const placement = this.state.placements.find((row) => row.id === req.params.id);
      if (!placement) return reply.code(404).send({ error: 'not found' });
      placement.state = WeightsPlacementState.CANCELLED;
      placement.finishedAt = new Date().toISOString();
      return reply.send(placement);
    });

    // Rebalancing (M29, ADR-045) — the Rebalancing page.
    app.get('/api/v1/rebalancing', async (_req, reply) => {
      return reply.send(this.state.rebalancing);
    });

    app.put<{ Body: { mode?: unknown } | undefined }>(
      '/api/v1/rebalancing/mode',
      async (req, reply) => {
        const mode = req.body?.mode;
        if (
          typeof mode !== 'string' ||
          !(Object.values(RebalancingMode) as string[]).includes(mode)
        ) {
          return reply.code(400).send({ error: 'invalid mode', code: 'INVALID_REQUEST' });
        }
        const settings = {
          mode: mode as RebalancingMode,
          source: RebalancingSettingsSource.stored,
          updatedAt: new Date().toISOString(),
          updatedBy: (req.headers['x-sardeenz-actor'] as string | undefined) ?? 'service',
        };
        this.state.rebalancing = { ...this.state.rebalancing, settings };
        return reply.send(settings);
      },
    );

    for (const action of ['apply', 'dismiss'] as const) {
      app.post<{ Params: { id: string } }>(
        `/api/v1/rebalancing/recommendations/:id/${action}`,
        async (req, reply) => {
          const injected = this.state.rebalancingFailNext;
          if (injected) {
            this.state.rebalancingFailNext = null;
            return reply.code(injected.status).send(injected.body);
          }
          const record = this.state.rebalancing.recommendations.find((r) => r.id === req.params.id);
          if (!record) {
            return reply.code(404).send({
              error: 'recommendation not found',
              code: 'REBALANCE_RECOMMENDATION_NOT_FOUND',
            });
          }
          if (record.status !== RebalanceRecommendationStatus.PROPOSED) {
            return reply.code(409).send({
              error: 'recommendation is not proposed',
              code: 'INVALID_STATE',
              details: { reason: 'recommendation-not-proposed' },
            });
          }
          record.updatedAt = new Date().toISOString();
          const device = this.state.rebalancing.pressuredDevices.find(
            (d) => d.recommendationId === record.id,
          );
          if (action === 'apply') {
            record.status = RebalanceRecommendationStatus.APPLYING;
            record.initiatedBy =
              (req.headers['x-sardeenz-actor'] as string | undefined) ?? 'service';
            if (device) device.remedy = PressuredDeviceRemedy.moving;
            return reply.code(202).send(record);
          }
          record.status = RebalanceRecommendationStatus.DISMISSED;
          record.dismissedBy = (req.headers['x-sardeenz-actor'] as string | undefined) ?? 'service';
          if (device) device.remedy = PressuredDeviceRemedy.dismissed;
          return reply.send(record);
        },
      );
    }

    // Model export / import (config-only; placement/metrics omitted)
    app.get<{ Querystring: { format?: string | string[] } }>(
      '/api/v1/model-export',
      async (req, reply) => {
        const format = req.query.format === 'yaml' ? 'yaml' : 'json';
        const doc: Record<string, unknown> = {
          kind: 'SardeenzModelList',
          version: 1,
          exportedAt: new Date().toISOString(),
          models: this.state.models.map((m) => ({
            modelName: m.modelName,
            displayName: m.displayName,
            servedModelName: m.servedModelName,
            runnerType: m.runnerType,
            modelPath: `/weights/${m.modelName}`,
            requiredMemory: m.requiredMemory,
            tensorParallel: 1,
            runtimeModule: 'vllm-0.21',
            pinned: false,
            allowCoLocation: false,
            allowUnsafeWeights: false,
          })),
        };
        return format === 'yaml'
          ? reply.type('application/yaml; charset=utf-8').send(this.toExportYaml(doc))
          : reply.send(doc);
      },
    );

    app.post('/api/v1/model-imports', async (req, reply) => {
      const body = req.body as { mode?: string; onExisting?: string; document?: string };
      const doc = String(body?.document ?? '');
      this.state.importRequests.push(body);
      const kindOk = /\bkind:\s*SardeenzModelList\b/.test(doc) || doc.includes('"kind"');
      if (!kindOk) {
        return reply.code(400).send({
          error: 'Import document is invalid',
          code: 'IMPORT_DOCUMENT_INVALID',
          details: {
            reason: 'invalid',
            errors: [{ index: -1, field: 'kind', message: 'kind must be SardeenzModelList' }],
          },
        });
      }
      let entries: { modelName: string }[] = [];
      try {
        const json: unknown = JSON.parse(doc);
        if (
          json !== null &&
          typeof json === 'object' &&
          'models' in json &&
          Array.isArray(json.models)
        ) {
          entries = json.models as { modelName: string }[];
        }
      } catch {
        for (const m of doc.matchAll(/^\s*-\s*modelName:\s*"?([^"\n]+)"?\s*$/gm))
          entries.push({ modelName: m[1].trim() });
      }
      const inventory = new Set(this.state.models.map((m) => m.modelName));
      const ops: MockModelImport['operations'] = [];
      const mode = body?.mode ?? 'MERGE';
      const onExisting = body?.onExisting ?? 'KEEP';
      if (mode === 'REPLACE_ALL') {
        for (const name of inventory)
          ops.push({
            modelName: name,
            action: ModelImportAction.DELETE,
            state: ModelImportOperationState.PENDING,
          });
        for (const e of entries)
          ops.push({
            modelName: e.modelName,
            action: ModelImportAction.CREATE,
            state: ModelImportOperationState.PENDING,
          });
      } else if (onExisting === 'KEEP') {
        // CREATEs first in document order, then SKIPs in document order (spec §2).
        for (const e of entries)
          if (!inventory.has(e.modelName))
            ops.push({
              modelName: e.modelName,
              action: ModelImportAction.CREATE,
              state: ModelImportOperationState.PENDING,
            });
        for (const e of entries)
          if (inventory.has(e.modelName))
            ops.push({
              modelName: e.modelName,
              action: ModelImportAction.SKIP,
              state: ModelImportOperationState.PENDING,
            });
      } else {
        for (const name of inventory)
          if (entries.some((e) => e.modelName === name))
            ops.push({
              modelName: name,
              action: ModelImportAction.DELETE,
              state: ModelImportOperationState.PENDING,
            });
        for (const e of entries)
          ops.push({
            modelName: e.modelName,
            action: ModelImportAction.CREATE,
            state: ModelImportOperationState.PENDING,
          });
      }
      const deletes = ops.filter((op) => op.action === ModelImportAction.DELETE).length;
      const creates = ops.filter((op) => op.action === ModelImportAction.CREATE).length;
      const skips = ops.filter((op) => op.action === ModelImportAction.SKIP).length;
      const rec: MockModelImport = {
        importId: `import-${++this.importSeq}`,
        state: ModelImportState.RUNNING,
        mode: mode as never,
        onExisting: onExisting as never,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        operations: ops.map((op) =>
          op.action === ModelImportAction.SKIP ? { ...op, state: 'SKIPPED' as never } : op,
        ),
        summary: {
          delete: { planned: deletes, succeeded: 0, failed: 0 },
          create: { planned: creates, succeeded: 0, failed: 0 },
          skip: skips,
        },
      };
      this.state.imports = [rec, ...this.state.imports];
      return reply.code(202).send(rec);
    });

    app.get('/api/v1/model-imports', async (_req, reply) => {
      return reply.send({ imports: this.state.imports });
    });

    app.get<{ Params: { importId: string } }>(
      '/api/v1/model-imports/:importId',
      async (req, reply) => {
        const found = this.state.imports.find((row) => row.importId === req.params.importId);
        if (!found)
          return reply.code(404).send({
            error: 'not found',
            code: 'MODEL_IMPORT_NOT_FOUND',
            details: { importId: req.params.importId },
          });
        return reply.send(found);
      },
    );

    app.get<{ Querystring: { path?: string } }>(
      '/api/v1/weights/provenance',
      async (req, reply) => {
        const provenance = this.state.provenance[req.query.path ?? ''];
        if (!provenance) return reply.code(404).send({ error: 'no provenance recorded' });
        return reply.send(provenance);
      },
    );

    // Notifications
    app.get('/api/v1/notifications', async (req, reply) => {
      const query = req.query as Record<string, string | undefined>;
      const limit = query['limit'] ? Number(query['limit']) : 50;
      const offset = query['offset'] ? Number(query['offset']) : 0;
      return reply.send({ notifications: this.state.notifications.slice(offset, offset + limit) });
    });

    // Live runtime output of one instance (#437). Mirrors the real relay's preconditions loosely:
    // 404 RUNNER_UNAVAILABLE unless the instance exists and is placed, then a replay of two canned
    // runtime lines and an open stream until the client disconnects. The open-connection count lets
    // a spec prove that closing the view closes the stream (no standing load).
    app.get<{ Params: { name: string; instanceId: string } }>(
      '/api/v1/models/:name/instances/:instanceId/runtime-logs',
      async (req, reply) => {
        const instance = this.instancesFor(req.params.name).find(
          (i) => i.instanceId === req.params.instanceId,
        );
        if (!instance?.workerId) {
          return reply
            .code(404)
            .send({ error: 'runner is not running', code: 'RUNNER_UNAVAILABLE' });
        }
        reply.hijack();
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        reply.raw.flushHeaders();
        this.runtimeLogStreams += 1;
        const ts = new Date().toISOString();
        for (const [stream, content] of [
          ['stdout', 'INFO:     10.0.0.7:41000 - "POST /v1/chat/completions HTTP/1.1" 200 OK'],
          ['stderr', 'ERROR Engine core proc EngineCore_0 died unexpectedly'],
        ]) {
          reply.raw.write(`event: log\ndata: ${JSON.stringify({ ts, stream, content })}\n\n`);
        }

        let cleanedUp = false;
        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          this.runtimeLogStreams -= 1;
          reply.raw.end();
        };
        req.raw.on('close', cleanup);
        req.raw.on('error', cleanup);
        await new Promise<void>((resolve) => {
          req.raw.on('close', resolve);
          req.raw.on('error', resolve);
        });
      },
    );

    // SSE — push events from sseEmitter
    app.get('/api/v1/events', async (req, reply) => {
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      reply.raw.flushHeaders();

      const listener = (event: MockSseEvent) => {
        reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
      };

      this.sseEmitter.on('event', listener);

      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        this.sseEmitter.off('event', listener);
        reply.raw.end();
      };

      req.raw.on('close', cleanup);
      req.raw.on('error', cleanup);

      await new Promise<void>((resolve) => {
        req.raw.on('close', resolve);
        req.raw.on('error', resolve);
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<number> {
    await this.app.listen({ host: '127.0.0.1', port: 0 });
    const address = this.app.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Unexpected server address');
    }
    this._port = address.port;
    return this._port;
  }

  async stop(): Promise<void> {
    await this.app.close();
  }

  get port(): number {
    return this._port;
  }

  get url(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  // ---------------------------------------------------------------------------
  // Test helpers
  // ---------------------------------------------------------------------------

  /**
   * Return (creating if absent) the instance list for a model. Models set via setModels() that
   * don't already have an entry in modelInstances get one instance auto-derived from the model's
   * own state/workerId, so existing single-instance test fixtures need no changes for #120.
   */
  private instancesFor(modelName: string): MockInstanceInfo[] {
    if (!this.state.modelInstances[modelName]) {
      const model = this.state.models.find((m) => m.modelName === modelName);
      this.state.modelInstances[modelName] =
        model && model.state !== 'STOPPED' ? [this.newInstance(model)] : [];
    }
    return this.state.modelInstances[modelName];
  }

  private instanceCounter = 0;

  private newInstance(model: MockModelInfo): MockInstanceInfo {
    this.instanceCounter += 1;
    return {
      instanceId: `inst-mock${this.instanceCounter.toString().padStart(4, '0')}`,
      state: model.state,
      workerId: model.workerId,
      createdAt: new Date().toISOString(),
    };
  }

  /** Replace the full model list. */
  setModels(models: MockModelInfo[]): void {
    this.state.models = models.map((m) => ({
      ...m,
      instanceCount: m.instanceCount ?? (m.state === 'STOPPED' ? 0 : 1),
      createdAt: m.createdAt ?? new Date().toISOString(),
    }));
    // Reset auto-derived instances; instancesFor() lazily rebuilds them from the new model state.
    this.state.modelInstances = {};
    this.syncClusterStatus();
  }

  /** Explicitly set the instances for a model (for tests exercising multi-instance scenarios). */
  setInstances(modelName: string, instances: MockInstanceInfo[]): void {
    this.state.modelInstances[modelName] = instances;
    const model = this.state.models.find((m) => m.modelName === modelName);
    if (model) {
      model.instanceCount = instances.length;
      model.workerId = instances.length === 1 ? instances[0].workerId : undefined;
    }
  }

  /** Replace the full worker list. Also updates cluster status. */
  setWorkers(workers: MockWorkerInfo[], details?: Record<string, MockWorkerDetail>): void {
    this.state.workers = workers;
    if (details) {
      this.state.workerDetails = details;
    } else {
      // Auto-generate minimal details
      for (const w of workers) {
        this.state.workerDetails[w.workerId] = {
          ...w,
          models: [],
        };
      }
    }
    this.syncClusterStatus();
  }

  /** Directly override cluster status. */
  setClusterStatus(status: MockClusterStatus): void {
    this.state.clusterStatus = status;
  }

  /** Set cluster memory snapshot. */
  setClusterMemory(memory: MockClusterMemory): void {
    if (memory.summary) {
      this.state.clusterMemory = memory;
      return;
    }
    // Auto-compute the summary when the caller didn't supply one — mirrors the real
    // MemoryBudgetService.getClusterSummary() aggregation so tests don't need to hand-roll it.
    let totalBytes = 0;
    let usedBytes = 0;
    let availableBytes = 0;
    for (const w of memory.workers) {
      for (const d of w.devices) {
        totalBytes += d.memoryTotalBytes;
        usedBytes += d.memoryUsedBytes;
        availableBytes += d.memoryAvailableBytes;
      }
    }
    this.state.clusterMemory = { ...memory, summary: { totalBytes, usedBytes, availableBytes } };
  }

  /** Replace the mock runner catalog (deploy form's Runtime Module source). */
  setCatalog(catalog: MockRunnerCatalog): void {
    this.state.catalog = catalog;
  }

  /** Replace the weights listings returned by the control plane (#370), keyed by relativePath. */
  setWeights(listings: Record<string, ControlPlaneComponents['schemas']['WeightsListing']>): void {
    this.state.weights = listings;
  }

  /** Replace the placements list returned by the control plane (#373), newest first. */
  setPlacements(placements: MockWeightsPlacement[]): void {
    this.state.placements = placements;
  }

  /** Replace the provenance sidecars returned by the control plane (#373), keyed by relativePath. */
  setProvenance(provenance: Record<string, MockWeightsProvenance>): void {
    this.state.provenance = provenance;
  }

  /** Replace the stored memory profiles returned by the control plane (#449), keyed by normalized weightsPath. */
  setMemoryProfiles(profiles: Record<string, MockMemoryProfile>): void {
    this.state.memoryProfiles = profiles;
  }

  /** Shallow-merge into the rebalancing status returned by the control plane (M29). */
  setRebalancing(status: Partial<MockRebalancingStatus>): void {
    this.state.rebalancing = { ...this.state.rebalancing, ...status };
  }

  /** Move one recommendation to another status (M29), as the control plane would on an event. */
  setRecommendationStatus(
    id: string,
    status: RebalanceRecommendationStatus,
    extra: Partial<MockRebalanceRecommendation> = {},
  ): void {
    const record = this.state.rebalancing.recommendations.find((r) => r.id === id);
    if (!record) throw new Error(`no mock recommendation ${id}`);
    Object.assign(record, extra, { status, updatedAt: new Date().toISOString() });
  }

  /** Fail the next apply/dismiss call once with this status and body (M29). */
  failNextRebalancingAction(status: number, body: unknown): void {
    this.state.rebalancingFailNext = { status, body };
  }

  getRebalancing(): Readonly<MockRebalancingStatus> {
    return this.state.rebalancing;
  }

  /** Replace the notification history returned by the control plane. */
  setNotifications(notifications: MockNotification[]): void {
    this.state.notifications = notifications;
  }

  /** Mark the health endpoint as healthy or unhealthy. */
  setHealthy(healthy: boolean): void {
    this.state.healthy = healthy;
  }

  /** Make all /api/v1/* endpoints return 503 (simulates CP unavailability). */
  setApiError(enabled: boolean): void {
    this.state.apiError = enabled;
  }

  /** Push an SSE event to all connected clients. */
  pushEvent(event: MockSseEvent): void {
    this.sseEmitter.emit('event', event);
  }

  completeImport(failures: string[] = []): MockModelImport | undefined {
    const rec = this.state.imports.find((row) => row.state === ModelImportState.RUNNING);
    if (!rec) return undefined;
    const now = new Date().toISOString();
    for (const op of rec.operations) {
      if (
        op.state !== ModelImportOperationState.PENDING &&
        op.state !== ModelImportOperationState.RUNNING
      )
        continue;
      op.state = (failures.includes(op.modelName) ? 'FAILED' : 'SUCCEEDED') as never;
      if (op.state === 'FAILED') (op as { message?: string }).message = 'failed';
    }
    const d = rec.operations.filter((op) => op.action === ModelImportAction.DELETE);
    const c = rec.operations.filter((op) => op.action === ModelImportAction.CREATE);
    rec.summary = {
      delete: {
        planned: d.length,
        succeeded: d.filter((op) => op.state === ModelImportOperationState.SUCCEEDED).length,
        failed: d.filter((op) => op.state === ModelImportOperationState.FAILED).length,
      },
      create: {
        planned: c.length,
        succeeded: c.filter((op) => op.state === ModelImportOperationState.SUCCEEDED).length,
        failed: c.filter((op) => op.state === ModelImportOperationState.FAILED).length,
      },
      skip: rec.operations.filter((op) => op.action === ModelImportAction.SKIP).length,
    };
    rec.state =
      rec.summary.delete.failed + rec.summary.create.failed > 0
        ? ('PARTIAL' as never)
        : ('SUCCEEDED' as never);
    (rec as { finishedAt?: string; message?: string }).finishedAt = now;
    rec.updatedAt = now;
    (rec as { message?: string }).message = rec.state === 'SUCCEEDED' ? 'succeeded' : 'partial';
    // apply model mutations
    for (const op of rec.operations) {
      if (op.state !== ModelImportOperationState.SUCCEEDED) continue;
      if (op.action === ModelImportAction.DELETE) {
        this.state.models = this.state.models.filter((m) => m.modelName !== op.modelName);
        delete this.state.modelInstances[op.modelName];
      } else if (op.action === ModelImportAction.CREATE) {
        if (!this.state.models.some((m) => m.modelName === op.modelName)) {
          const info = {
            modelName: op.modelName,
            state: 'STOPPED',
            displayName: op.modelName,
            runnerType: 'vllm',
            requiredMemory: 1 << 30,
            createdAt: now,
          } as never;
          this.state.models.push(info);
          this.state.modelInstances[op.modelName] = [];
        }
      }
    }
    this.syncClusterStatus();
    return rec;
  }

  importRequestCount(): number {
    return this.state.importRequests.length;
  }

  /** Current model inventory held by the mock control plane (test inspection, read-only). */
  getModels(): readonly MockModelInfo[] {
    return this.state.models;
  }

  /**
   * Most recently submitted import job, including the plan the mock derived from the request
   * body (test inspection, read-only). `undefined` before the first submission.
   */
  lastImport(): MockModelImport | undefined {
    return this.state.imports[0];
  }

  /** Number of runtime-log streams (#437) currently held open by clients. */
  openRuntimeLogStreams(): number {
    return this.runtimeLogStreams;
  }

  /** Reset to default empty state. */
  reset(): void {
    this.state = MockControlPlane.defaultState();
  }

  /** Sync cluster status from current workers/models. */
  private syncClusterStatus(): void {
    const models = this.state.models;
    const workers = this.state.workers;

    const counts = {
      total: models.length,
      active: models.filter((m) => m.state === 'ACTIVE').length,
      sleeping: models.filter((m) => m.state === 'SLEEPING').length,
      starting: models.filter((m) => m.state === 'STARTING').length,
      error: models.filter((m) => m.state === 'ERROR').length,
      other: models.filter((m) => !['ACTIVE', 'SLEEPING', 'STARTING', 'ERROR'].includes(m.state))
        .length,
    };

    const workersOnline = workers.filter((w) => w.status === 'ONLINE').length;
    let totalBytes = 0;
    let usedBytes = 0;
    let availableBytes = 0;
    for (const w of workers) {
      for (const d of w.devices) {
        totalBytes += d.memoryTotalBytes;
        usedBytes += d.memoryUsedBytes;
        availableBytes += d.memoryAvailableBytes;
      }
    }

    this.state.clusterStatus = {
      workerCount: workers.length,
      workersOnline,
      modelCounts: counts,
      memory: { totalBytes, usedBytes, availableBytes },
    };
  }
}
