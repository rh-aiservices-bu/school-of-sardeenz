import { Redis } from 'ioredis';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ControlPlaneComponents, WorkerAgentComponents } from '@sardeenz/types';
import { ModelType, Protocol, RebalancingMode, SleepLevel } from '@sardeenz/types';

import { loadRootEnv } from '../../../load-env.js';

import { buildServer } from '../../../server.js';
import type { Config } from '../../../config.js';
import type { RouteDeps } from '../../../routes/deps.js';
import { redisKey } from '../../../clients/redis.js';
import { runMigrations } from '../../../clients/migrations.js';
import { ModelRepository } from '../../../services/model-repository.js';
import { InstanceRepository } from '../../../services/instance-repository.js';
import { ModelLifecycleService } from '../../../services/model-lifecycle.js';
import { RebalancingSettingsService } from '../../../services/rebalancing-settings.js';
import { SettingsRepository } from '../../../services/settings-repository.js';
import { ClusterEventPublisher } from '../../../services/cluster-events.js';
import { MemoryBudgetService } from '../../../services/memory-budget.js';
import { WorkerPoolService } from '../../../services/worker-pool.js';
import { RoutingMapService } from '../../../services/routing-map.js';
import { PlacementPipeline } from '../../../services/placement.js';
import { EvictionEngine } from '../../../services/eviction.js';
import { SleepWakeService } from '../../../services/sleep-wake.js';
import { DeployOrchestrationService } from '../../../services/deploy-orchestration.js';
import {
  MoveOrchestrationService,
  type MoveOrchestrationLogger,
} from '../../../services/move-orchestration.js';
import { MoveInitiationService } from '../../../services/move-initiation.js';
import { RebalancingLedger } from '../../../services/rebalancing-ledger.js';
import { Rebalancer } from '../../../services/rebalancer.js';
import type { ClusterEventSink } from '../../../services/cluster-events.js';
import type { NotificationService } from '../../../services/notification.js';
import { RunnerClient } from '../../../clients/runner.js';
import { WorkerClient } from '../../../clients/worker.js';

// Pick up the repo-root .env so integration tests reach the same Postgres/Redis server as the apps.
loadRootEnv();

// Integration tests TRUNCATE tables and must NEVER run against the dev database. We reach the same
// *server* as the apps (via the loaded .env) but on a DEDICATED database, derived by suffixing the
// dev DB name with `_test` (e.g. sardeenz -> sardeenz_test). setup() additionally hard-refuses any
// database whose name doesn't end in `_test`, so a stray SARDEENZ_DATABASE_URL can never wipe real
// data again (see the incident that motivated this: the harness used to truncate the dev DB).
// Overrides: SARDEENZ_TEST_DATABASE_URL / SARDEENZ_TEST_REDIS_URL for full control;
// SARDEENZ_ALLOW_NON_TEST_DB=1 to bypass the guard (dangerous — only for a throwaway DB).
const TEST_DB_SUFFIX = '_test';
const TEST_REDIS_DB = 1; // keyspace kept off the dev default (DB 0)

const DEV_DATABASE_URL =
  process.env['SARDEENZ_DATABASE_URL'] ?? 'postgresql://sardeenz:sardeenz@localhost:5432/sardeenz';
const DEV_REDIS_URL = process.env['SARDEENZ_REDIS_URL'] ?? 'redis://localhost:6379';

function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
}

function isTestDatabase(url: string): boolean {
  return databaseName(url).endsWith(TEST_DB_SUFFIX);
}

function deriveTestDatabaseUrl(devUrl: string): string {
  const u = new URL(devUrl);
  const dbName = databaseName(devUrl);
  const testName = dbName.endsWith(TEST_DB_SUFFIX) ? dbName : `${dbName}${TEST_DB_SUFFIX}`;
  u.pathname = `/${encodeURIComponent(testName)}`;
  return u.toString();
}

function deriveTestRedisUrl(devUrl: string): string {
  const u = new URL(devUrl);
  u.pathname = `/${TEST_REDIS_DB}`;
  return u.toString();
}

const REDIS_URL = process.env['SARDEENZ_TEST_REDIS_URL'] ?? deriveTestRedisUrl(DEV_REDIS_URL);
const DATABASE_URL =
  process.env['SARDEENZ_TEST_DATABASE_URL'] ?? deriveTestDatabaseUrl(DEV_DATABASE_URL);
const ALLOW_NON_TEST_DB = process.env['SARDEENZ_ALLOW_NON_TEST_DB'] === '1';

// Advisory-lock key that serializes concurrent CREATE DATABASE across vitest's parallel test-file
// workers (each runs canConnect() in its own process). Any stable constant works.
const CREATE_DB_LOCK_KEY = 0x5a2d_7e57; // "SARD-TEST"

async function testDatabaseReachable(): Promise<boolean> {
  const probe = new pg.Pool({
    connectionString: DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 2000,
  });
  try {
    await probe.query('SELECT 1');
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === '3D000') return false; // database does not exist (yet)
    throw err; // real failure (server down, auth) — surface it so canConnect() skips honestly
  } finally {
    await probe.end();
  }
}

// Create the dedicated test database if it doesn't exist yet, so `npm test` works out of the box
// against a local dev Postgres. No-op when it already exists; when we can't reach/create it,
// canConnect() reports unavailable and the integration suite skips.
async function ensureTestDatabaseExists(): Promise<void> {
  if (await testDatabaseReachable()) return; // fast path: already there, no maintenance connection

  const adminUrl = new URL(DATABASE_URL);
  adminUrl.pathname = '/postgres'; // maintenance DB on the same server
  const admin = new pg.Pool({
    connectionString: adminUrl.toString(),
    max: 1,
    connectionTimeoutMillis: 2000,
  });
  const client = await admin.connect();
  try {
    // Serialize with parallel workers so only one CREATE runs at a time — avoids the
    // "template database is being accessed by other users" race and duplicate creates.
    await client.query('SELECT pg_advisory_lock($1)', [CREATE_DB_LOCK_KEY]);
    const { rows } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      databaseName(DATABASE_URL),
    ]);
    if (rows.length === 0) {
      // The name is derived/guarded (ends in `_test`); CREATE DATABASE can't be parameterized, so
      // quote-escape defensively.
      await client.query(`CREATE DATABASE "${databaseName(DATABASE_URL).replace(/"/g, '""')}"`);
    }
    await client.query('SELECT pg_advisory_unlock($1)', [CREATE_DB_LOCK_KEY]);
  } finally {
    client.release();
    await admin.end();
  }
}

export interface TestHarness {
  redis: Redis;
  db: pg.Pool;
  keyPrefix: string;
  /**
   * This graph's leader verdict. Flip `value` to model a Lease handover (#329): every service in
   * the graph reads it fresh, exactly as production reads its live election object.
   */
  leader: LeaderCell;
  modelRepository: ModelRepository;
  instanceRepository: InstanceRepository;
  lifecycle: ModelLifecycleService;
  memoryBudget: MemoryBudgetService;
  workerPool: WorkerPoolService;
  routingMap: RoutingMapService;
  placement: PlacementPipeline;
  eviction: EvictionEngine;
  sleepWake: SleepWakeService;
  deployOrchestration: DeployOrchestrationService;
  /**
   * The resumable move executor (#329). Wired the way `src/index.ts` wires it so a reconciliation
   * tick really runs its `resumeMoves` step, and so a standby graph can resume a durable
   * `MoveOperation` the leader left behind.
   */
  moveOrchestration: MoveOrchestrationService;
  registerWorker(opts: RegisterWorkerOpts): Promise<void>;
  /**
   * Subscribe to this harness's `{prefix}:cluster-events` channel (the one the BFF relays to the
   * dashboard). Resolves to an unsubscribe function. Used by the #286 reconciliation test to see the
   * RUNNER_ORPHANED events the sweep publishes for real rather than through a spy.
   */
  subscribeClusterEvents(
    handler: (event: ControlPlaneComponents['schemas']['ClusterEvent']) => void,
  ): Promise<() => Promise<void>>;
  setup(): Promise<void>;
  teardown(): Promise<void>;
}

// Current WorkerInfo/WorkerMemoryReport contract shape (packages/contracts/specs/worker-agent.yaml),
// validated at the Redis boundary by WorkerPoolService (control-plane/src/services/worker-pool.ts).
// Typing the fixture against the generated contract types (rather than ad-hoc shapes) means a future
// contract change that this fixture doesn't account for fails typecheck instead of silently rotting
// until the next live-stack integration run (see #141).
type WorkerInfoPayload = WorkerAgentComponents['schemas']['WorkerInfo'];
type WorkerDeviceInfo = WorkerAgentComponents['schemas']['WorkerDeviceInfo'];
type WorkerMemoryReportPayload = WorkerAgentComponents['schemas']['WorkerMemoryReport'];

export interface RegisterWorkerOpts {
  workerId: string;
  managementUrl: string;
  devices: WorkerDeviceInfo[];
  runnerType?: string;
}

let prefixCounter = 0;

/**
 * A leader verdict a test can flip, backed by a getter so a `readonly isLeader` dependency reads
 * the current value on every access — the shape every service and route takes.
 */
export interface LeaderCell {
  value: boolean;
}

/** Adapt a cell to the `{ readonly isLeader }` dependency services and route deps expect. */
export function leaderDependency(cell: LeaderCell): { readonly isLeader: boolean } {
  return {
    get isLeader() {
      return cell.value;
    },
  };
}

/** The move executor's logger in the harness: nothing asserts on it, so it stays silent. */
const SILENT_MOVE_LOGGER: MoveOrchestrationLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export async function canConnect(): Promise<boolean> {
  let redis: Redis | undefined;
  let db: pg.Pool | undefined;
  try {
    redis = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 2000 });
    await redis.connect();
    await redis.ping();
    await ensureTestDatabaseExists();
    db = new pg.Pool({ connectionString: DATABASE_URL, max: 1, connectionTimeoutMillis: 2000 });
    await db.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    redis?.disconnect();
    await db?.end();
  }
}

/**
 * Build the service graph over an existing Redis connection and Postgres pool. Extracted from
 * {@link createHarness} so {@link rebuildHarnessGraph} can mint a *fresh* graph (new service
 * objects, same durable state) — the in-process model of a control-plane restart (D10) — and
 * {@link createReplicaHarness} can mint a second, concurrently live graph over the same stores
 * (the in-process model of the standby replica, #329).
 *
 * `leader` is a mutable cell the graph reads through a getter, so a test can hand leadership over
 * mid-operation exactly as a Lease change does in production.
 */
function buildGraph(
  redis: Redis,
  db: pg.Pool,
  keyPrefix: string,
  leader: LeaderCell = { value: true },
): Omit<TestHarness, 'setup' | 'teardown'> {
  const modelRepository = new ModelRepository(db);
  const instanceRepository = new InstanceRepository(db);
  // Same wiring as production (control-plane/src/index.ts): one publisher on this harness's
  // `{prefix}:cluster-events` channel, so the record-dropped events `removeInstance` publishes are
  // observable here through `subscribeClusterEvents` rather than invisible to the suite.
  const clusterEvents = new ClusterEventPublisher(redis, keyPrefix);
  const lifecycle = new ModelLifecycleService(redis, keyPrefix, clusterEvents);
  // #405: the budget service reads the graph's live leader verdict (same wiring as src/index.ts),
  // so a replica graph loads the shared hold projection and only a leader publishes it.
  const memoryBudget = new MemoryBudgetService(redis, keyPrefix, 30, () => leader.value, 3 * 30);
  const workerPool = new WorkerPoolService(redis, keyPrefix, 300);
  const routingMap = new RoutingMapService(redis, keyPrefix);
  const placement = new PlacementPipeline();
  const eviction = new EvictionEngine(undefined, {
    maxPerCycle: 3,
    minActiveTimeSecs: 0,
    circuitBreakerThreshold: 10,
    circuitBreakerWindowSecs: 60,
  });
  const sleepWake = new SleepWakeService(lifecycle, routingMap, memoryBudget, 3000, 3000, 100);
  // Same shape as src/index.ts: the route's request id reaches the wire when one is supplied.
  const createWorkerClient = (baseUrl: string, requestId?: string) =>
    new WorkerClient({ baseUrl, timeoutMs: 5000, ...(requestId ? { requestId } : {}) });
  const createRunnerClient = (host: string, port: number, requestId?: string) =>
    new RunnerClient({ host, port, timeoutMs: 5000, ...(requestId ? { requestId } : {}) });
  const deployOrchestration = new DeployOrchestrationService(
    lifecycle,
    routingMap,
    workerPool,
    memoryBudget,
    createWorkerClient,
    createRunnerClient,
    5000,
    100,
  );
  const moveOrchestration = new MoveOrchestrationService(
    lifecycle,
    routingMap,
    sleepWake,
    workerPool,
    memoryBudget,
    instanceRepository,
    leaderDependency(leader),
    createRunnerClient,
    createWorkerClient,
    5000,
    SILENT_MOVE_LOGGER,
  );

  async function registerWorker(opts: RegisterWorkerOpts): Promise<void> {
    const infoKey = redisKey(keyPrefix, 'workers', opts.workerId, 'info');
    const heartbeatKey = redisKey(keyPrefix, 'workers', opts.workerId, 'heartbeat');
    const memoryKey = redisKey(keyPrefix, 'workers', opts.workerId, 'memory');

    const info: WorkerInfoPayload = {
      capabilities: [
        {
          runnerType: opts.runnerType ?? 'vllm',
          engineName: 'vLLM',
          supportedModelTypes: [ModelType.LLM],
          supportedDeviceTypes: opts.devices.map((d) => d.deviceType),
          supportedSleepLevels: [SleepLevel.L1_HOST_RAM],
          maxTensorParallelism: 1,
          kvCacheElasticSharing: false,
        },
      ],
      devices: opts.devices.map((d) => ({
        deviceIndex: d.deviceIndex,
        deviceType: d.deviceType,
        memoryTotalBytes: d.memoryTotalBytes,
      })),
      managementUrl: opts.managementUrl,
    };

    const memoryReport: WorkerMemoryReportPayload = {
      devices: opts.devices.map((d) => ({
        deviceIndex: d.deviceIndex,
        deviceType: d.deviceType,
        memoryUsedBytes: 0,
        memoryTotalBytes: d.memoryTotalBytes,
      })),
      reportedAt: new Date().toISOString(),
    };

    await redis
      .pipeline()
      .set(infoKey, JSON.stringify(info))
      .set(heartbeatKey, new Date().toISOString())
      .set(memoryKey, JSON.stringify(memoryReport))
      .exec();

    await workerPool.discoverWorkers();
    await memoryBudget.refreshAll();
  }

  async function subscribeClusterEvents(
    handler: (event: ControlPlaneComponents['schemas']['ClusterEvent']) => void,
  ): Promise<() => Promise<void>> {
    const sub = new Redis(REDIS_URL, { lazyConnect: true });
    await sub.connect();
    await sub.subscribe(redisKey(keyPrefix, 'cluster-events'));
    sub.on('message', (_chan: string, message: string) => {
      handler(JSON.parse(message) as ControlPlaneComponents['schemas']['ClusterEvent']);
    });
    return async () => {
      await sub.unsubscribe();
      sub.disconnect();
    };
  }

  return {
    redis,
    db,
    keyPrefix,
    leader,
    modelRepository,
    instanceRepository,
    lifecycle,
    memoryBudget,
    workerPool,
    routingMap,
    placement,
    eviction,
    sleepWake,
    deployOrchestration,
    moveOrchestration,
    registerWorker,
    subscribeClusterEvents,
  };
}

export function createHarness(): TestHarness {
  const keyPrefix = `test-${++prefixCounter}-${Date.now()}`;

  const redis = new Redis(REDIS_URL, { lazyConnect: true });
  const db = new pg.Pool({
    connectionString: DATABASE_URL,
    max: 5,
    connectionTimeoutMillis: 5000,
  });
  const graph = buildGraph(redis, db, keyPrefix);

  async function setup(): Promise<void> {
    // Last line of defence: the truncation below must only ever hit a dedicated test DB.
    if (!ALLOW_NON_TEST_DB && !isTestDatabase(DATABASE_URL)) {
      throw new Error(
        `Refusing to run integration tests against non-test database "${databaseName(DATABASE_URL)}": ` +
          `these tests TRUNCATE tables. Point SARDEENZ_TEST_DATABASE_URL at a database whose name ends in ` +
          `"${TEST_DB_SUFFIX}", or set SARDEENZ_ALLOW_NON_TEST_DB=1 to override (only for a throwaway DB).`,
      );
    }
    await redis.connect();
    const migrationsDir = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      '..',
      '..',
      'migrations',
    );
    await runMigrations(db, migrationsDir);
    await db.query('TRUNCATE models, instances, memory_profiles, benchmarks, settings CASCADE');
  }

  async function teardown(): Promise<void> {
    const keys = await redis.keys(`${keyPrefix}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    redis.disconnect();
    // Leave no residue behind, so the last test of a run doesn't linger in the test DB (this is the
    // very failure mode that seeded herd-model/stuck-model into the dev DB before this fix).
    await db.query('TRUNCATE models, instances, memory_profiles, benchmarks, settings CASCADE');
    await db.end();
  }

  return { ...graph, setup, teardown };
}

/**
 * The in-process model of a control-plane restart (D10): a fresh service graph over the **same**
 * Redis connection, Postgres pool and key prefix, so every durable fact survives while every
 * in-memory structure (confirmation windows, episode sets, discovered workers, budgets) does not.
 * `setup()`/`teardown()` are no-ops on purpose — re-running `setup()` would TRUNCATE the state the
 * scenario asserts on, and the owning harness keeps store lifecycle (the scenario tears down once).
 * The abandoned in-process task keeps running, but it is parked on a runner socket and therefore
 * writes nothing to Redis while the scenario runs.
 */
export function rebuildHarnessGraph(harness: TestHarness): TestHarness {
  return {
    ...buildGraph(harness.redis, harness.db, harness.keyPrefix, harness.leader),
    setup: async () => {},
    teardown: async () => {},
  };
}

/**
 * The in-process model of the **standby replica** (#329): a second, concurrently live service
 * graph over the **same** Redis and Postgres state, with its own connections and its own leader
 * verdict. Independent connections are the production shape — pub/sub duplicates a connection and
 * two live graphs must never share one client — and the shared `keyPrefix` is what makes both
 * graphs see one cluster.
 *
 * Like {@link rebuildHarnessGraph} it never TRUNCATEs: the owning harness owns store lifecycle, so
 * both `setup()` and this harness's `teardown()` only close what this graph opened.
 */
export async function createReplicaHarness(
  harness: TestHarness,
  leader: LeaderCell = { value: false },
): Promise<TestHarness> {
  const redis = new Redis(REDIS_URL, { lazyConnect: true });
  await redis.connect();
  const db = new pg.Pool({
    connectionString: DATABASE_URL,
    max: 5,
    connectionTimeoutMillis: 5000,
  });
  return {
    ...buildGraph(redis, db, harness.keyPrefix, leader),
    setup: async () => {},
    teardown: async () => {
      redis.disconnect();
      await db.end();
    },
  };
}

/**
 * Config for an API app built over a harness (#342). Only `weightsDir` (the deploy path's
 * containment check) and `apiToken` (empty — no auth hook, so the tests can drive routes directly)
 * matter to the model routes these hop tests exercise.
 */
const HARNESS_API_CONFIG: Config = {
  listenAddr: '127.0.0.1',
  listenPort: 3000,
  adminListenAddr: '127.0.0.1',
  adminListenPort: 3001,
  logLevel: 'silent',
  redisUrl: REDIS_URL,
  databaseUrl: DATABASE_URL,
  redisKeyPrefix: 'test',
  leaseName: 'test-lease',
  leaseNamespace: 'default',
  workerHeartbeatTimeoutSecs: 30,
  evictionMaxPerCycle: 3,
  colocationMaxPoolHeadroomPercent: 50,
  poolPressureEnabled: false,
  poolPressureThresholdPercent: 90,
  poolPressureReleaseTargetPercent: 75,
  poolPressureDebounceTicks: 3,
  rebalanceDefaultMode: RebalancingMode.off,
  rebalanceMemoryThresholdPercent: 80,
  rebalanceMemoryReleaseTargetPercent: 70,
  rebalancePoolThresholdPercent: 80,
  rebalancePoolReleaseTargetPercent: 70,
  rebalanceDebounceTicks: 3,
  rebalanceMinActiveSecs: 300,
  rebalanceAllowSimulatedTelemetry: false,
  rebalanceModelCooldownSecs: 900,
  rebalanceFailureCooldownSecs: 1800,
  rebalanceBreakerThreshold: 3,
  rebalanceBreakerWindowSecs: 1800,
  sleepTimeoutSecs: 3000,
  wakeTimeoutSecs: 3000,
  healthCheckIntervalSecs: 100,
  deployTimeoutSecs: 5000,
  reconciliationIntervalSecs: 30,
  recoveryStalledAfterTicks: 10,
  workerVanishedAfterTicks: 3,
  modelImportMaxModels: 50,
  modelImportMaxDocumentBytes: 1048576,
  runnerCatalogUrl: 'http://catalog.test/runners.yaml',
  allowInsecureCatalog: true,
  modulesDir: '/modules',
  weightsDir: '/models',
  weightsApiToken: '',
  weightsPlacementTimeoutSecs: 3600,
  sifImporter: 'stub',
  apptainerBin: 'apptainer',
  verifySif: false,
  apiToken: '',
  workerToken: '',
  tlsCertPath: '',
  tlsKeyPath: '',
  serviceCaPath: '',
};

/**
 * A real `Rebalancer` (#421) over this harness's services and a ledger on its Redis keyspace. The
 * ledger's write authority follows `opts.leader` (default: the harness's own cell), so two replicas
 * over one store can be modelled with two cells. Pass the same `moveInitiation` the API app binds.
 */
export function buildRebalancer(
  harness: TestHarness,
  opts: {
    moveInitiation?: MoveInitiationService;
    config?: Partial<Config>;
    notifications?: Pick<NotificationService, 'createNotification'>;
    clusterEvents?: ClusterEventSink;
    leader?: LeaderCell;
  } = {},
): Rebalancer {
  const cfg: Config = { ...HARNESS_API_CONFIG, ...opts.config };
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  const cell = opts.leader ?? harness.leader;
  const ledger = new RebalancingLedger(
    harness.redis,
    harness.keyPrefix,
    () => cell.value,
    cfg,
    logger,
  );
  return new Rebalancer({
    config: cfg,
    ledger,
    lifecycle: harness.lifecycle,
    memoryBudget: harness.memoryBudget,
    workerPool: harness.workerPool,
    modelRepository: harness.modelRepository,
    moveInitiation: opts.moveInitiation ?? new MoveInitiationService(),
    ...(opts.notifications ? { notifications: opts.notifications } : {}),
    ...(opts.clusterEvents ? { clusterEvents: opts.clusterEvents } : {}),
    placement: harness.placement,
    logger,
  });
}

/**
 * Build the **real** control-plane API app over this harness's live services (#342, blueprint hop
 * 11). Deliberately `buildServer`, not a bare `Fastify`: the `x-request-id` adoption edge
 * (`genReqId`), its response echo (`onSend`) and the route table are the very wiring a composed
 * CP → worker / CP → runner hop test has to see. The two client factories mirror `src/index.ts`,
 * so the `request.id` a route threads through is what lands on the wire.
 *
 * Services the exercised model routes never call (catalog, modules, weights, protocols, moves) are
 * inert stubs — `buildServer` only registers their routes. Anything a test needs for real (e.g. a
 * `sleepWake` spy) comes in through `overrides`.
 */
export async function buildApiApp(
  harness: TestHarness,
  overrides: Partial<RouteDeps> = {},
  configOverrides: Partial<Config> = {},
): Promise<FastifyInstance> {
  // `configOverrides` lets one test opt into e.g. `apiToken` (service-token auth, so the
  // `x-sardeenz-actor` header is honoured) without changing the shared no-auth default.
  const config: Config = { ...HARNESS_API_CONFIG, ...configOverrides };
  const deps = {
    config,
    modelRepository: harness.modelRepository,
    instanceRepository: harness.instanceRepository,
    lifecycle: harness.lifecycle,
    memoryBudget: harness.memoryBudget,
    workerPool: harness.workerPool,
    routingMap: harness.routingMap,
    placement: harness.placement,
    eviction: harness.eviction,
    sleepWake: harness.sleepWake,
    deployOrchestration: harness.deployOrchestration,
    leaderElection: { isLeader: true, consecutiveLeaseFailures: 0 },
    notifications: { createNotification: () => Promise.resolve() },
    catalogService: {
      resolveRunnerMetadata: () => Promise.resolve({ protocol: Protocol.openai }),
    },
    moduleStore: {},
    weightsBrowser: {},
    weightsPolicy: {},
    proxyProtocols: {},
    moveOrchestration: {},
    rebalancingSettings: new RebalancingSettingsService(
      new SettingsRepository(harness.db),
      config.rebalanceDefaultMode,
      { warn: () => undefined, error: () => undefined },
    ),
    rebalancer: buildRebalancer(harness),
    createRunnerClient: (host: string, port: number, requestId?: string) =>
      new RunnerClient({ host, port, timeoutMs: 5000, ...(requestId ? { requestId } : {}) }),
    createWorkerClient: (baseUrl: string, requestId?: string) =>
      new WorkerClient({ baseUrl, timeoutMs: 5000, ...(requestId ? { requestId } : {}) }),
    ...overrides,
  } as unknown as RouteDeps;

  const app = await buildServer({
    config,
    redis: harness.redis,
    db: harness.db,
    routes: deps,
  });
  await app.ready();
  return app;
}
