import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadRootEnv } from './load-env.js';
import { loadConfig, redactUrl } from './config.js';
import type { Config } from './config.js';
import { bootstrapDataStores } from './bootstrap.js';
import { runMigrations } from './clients/migrations.js';
import { RunnerClient } from './clients/runner.js';
import { buildServer, buildAdminServer } from './server.js';
import { ModelRepository } from './services/model-repository.js';
import { InstanceRepository } from './services/instance-repository.js';
import { ModelLifecycleService } from './services/model-lifecycle.js';
import { MemoryBudgetService } from './services/memory-budget.js';
import { WorkerPoolService } from './services/worker-pool.js';
import { RoutingMapService } from './services/routing-map.js';
import { PlacementPipeline } from './services/placement.js';
import { EvictionEngine } from './services/eviction.js';
import { SleepWakeService } from './services/sleep-wake.js';
import { DeployOrchestrationService } from './services/deploy-orchestration.js';
import { LeaderElectionService } from './services/leader-election.js';
import { ReconciliationService } from './services/reconciliation.js';
import { StateRecoveryService } from './services/state-recovery.js';
import { NotificationService } from './services/notification.js';
import { CatalogService } from './services/catalog-service.js';
import { ModuleStoreService } from './services/module-store.js';
import { WeightsBrowserService } from './services/weights-browser.js';
import { WeightsPolicyService } from './services/weights-policy.js';
import { WeightsPlacementService } from './services/weights-placement.js';
import { ModelImportService } from './services/model-import.js';
import { WeightsArtifactService } from './services/weights-artifact.js';
import { RegistryClient } from './services/oci-registry.js';
import { ProxyProtocolsService } from './services/proxy-protocols.js';
import { MoveOrchestrationService } from './services/move-orchestration.js';
import { MoveInitiationService } from './services/move-initiation.js';
import { RebalancingLedger } from './services/rebalancing-ledger.js';
import { Rebalancer } from './services/rebalancer.js';
import { StubImporter, OrasImporter, type SifImporter } from './services/sif-importer.js';
import { WorkerClient } from './clients/worker.js';
import type { ControlPlaneComponents } from '@sardeenz/types';
import { MemoryProfileStore } from './clients/memory-profiles.js';
import { StartupLogRepository } from './services/startup-log-repository.js';
import { SettingsRepository } from './services/settings-repository.js';
import { RebalancingSettingsService } from './services/rebalancing-settings.js';
import { StartupLogCaptureService } from './services/startup-log-capture.js';
import { ClusterEventPublisher } from './services/cluster-events.js';

async function main(): Promise<void> {
  loadRootEnv();
  const config = loadConfig();

  const { redis, db } = await bootstrapDataStores(config);

  await redis.connect();

  const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
  const applied = await runMigrations(db, migrationsDir);
  if (applied > 0) {
    console.log(`Applied ${applied} database migration(s)`);
  }

  const modelRepository = new ModelRepository(db);
  const instanceRepository = new InstanceRepository(db);
  const memoryProfiles = new MemoryProfileStore(db);
  const startupLogRepository = new StartupLogRepository(db);
  const notificationLogger = {
    info: (obj: Record<string, unknown>, msg: string) => console.log(msg, obj),
    warn: (obj: Record<string, unknown>, msg: string) => console.warn(msg, obj),
    error: (obj: Record<string, unknown>, msg: string) => console.error(msg, obj),
    debug: (obj: Record<string, unknown>, msg: string) => console.debug(msg, obj),
  };
  // ADR-045 Decision 7: the runtime rebalancing mode. One instance shared by the API routes and
  // the reconciliation tick; it reads Postgres on every call (no cache across leadership changes).
  const rebalancingSettings = new RebalancingSettingsService(
    new SettingsRepository(db),
    config.rebalanceDefaultMode,
    notificationLogger,
  );
  // Shared publisher for {prefix}:cluster-events — the channel the BFF relays verbatim to the
  // dashboard SSE stream. Used by the lifecycle's orphan audit (#286) and the runner-catalog events
  // below (one publisher, one channel, one failure policy: never throws).
  const clusterEvents = new ClusterEventPublisher(redis, config.redisKeyPrefix, notificationLogger);
  const lifecycle = new ModelLifecycleService(
    redis,
    config.redisKeyPrefix,
    clusterEvents,
    notificationLogger,
  );
  // #405: constructed before the memory budget so the budget service can take the live
  // write-authority verdict as its predicate. The constructor does no I/O beyond
  // detectKubernetes(); start() runs much later, before the boot publish below.
  const leaderElection = new LeaderElectionService({
    leaseName: config.leaseName,
    leaseNamespace: config.leaseNamespace,
    renewIntervalMs: 10_000,
    leaseDurationMs: 30_000,
    logger: notificationLogger,
  });
  const memoryBudget = new MemoryBudgetService(
    redis,
    config.redisKeyPrefix,
    // Staleness horizon for memory reports, not liveness: in-memory budgets are only refreshed
    // by reconciliation's refreshAll(), so a report legitimately ages up to a full reconciliation
    // interval on top of the worker's own reporting cadence. Without the allowance, healthy
    // workers read stale (and drop out of placement/summaries) in the tail of every window now
    // that workers stamp reportedAt (#163). Worker liveness keeps the strict timeout below.
    config.workerHeartbeatTimeoutSecs + config.reconciliationIntervalSecs,
    () => leaderElection.isLeader, // #405: live write-authority verdict
    Math.max(3 * config.reconciliationIntervalSecs, 30), // projection TTL: three ticks, 30 s floor
  );
  const workerPool = new WorkerPoolService(
    redis,
    config.redisKeyPrefix,
    config.workerHeartbeatTimeoutSecs,
  );
  const routingMap = new RoutingMapService(redis, config.redisKeyPrefix, notificationLogger);
  const proxyProtocols = new ProxyProtocolsService(redis, config.redisKeyPrefix);
  const placement = new PlacementPipeline(undefined, {
    maxPoolHeadroomPercent: config.colocationMaxPoolHeadroomPercent,
  });
  const eviction = new EvictionEngine(undefined, {
    maxPerCycle: config.evictionMaxPerCycle,
    minActiveTimeSecs: 60,
    circuitBreakerThreshold: 5,
    circuitBreakerWindowSecs: 60,
  });
  const sleepWake = new SleepWakeService(
    lifecycle,
    routingMap,
    memoryBudget,
    config.sleepTimeoutSecs * 1000,
    config.wakeTimeoutSecs * 1000,
    config.healthCheckIntervalSecs * 1000,
    notificationLogger,
  );
  const notifications = new NotificationService(redis, config.redisKeyPrefix, notificationLogger);

  // Runner catalog + SIF import. The importer is pluggable so the control plane stays
  // runtime-agnostic: 'oras' streams a digest-checked OCI SIF layer (real), while 'stub' writes a
  // placeholder (dev/CI, no apptainer). Progress is published on the cluster-events channel.
  const catalogService = new CatalogService(
    redis,
    config.redisKeyPrefix,
    config.runnerCatalogUrl,
    notificationLogger,
    { allowInsecureCatalog: config.allowInsecureCatalog },
  );
  const sifImporter: SifImporter =
    config.sifImporter === 'oras'
      ? new OrasImporter({ apptainerBin: config.apptainerBin, verifySif: config.verifySif })
      : new StubImporter();
  const emitClusterEvent = (event: ControlPlaneComponents['schemas']['ClusterEvent']): void => {
    clusterEvents.publish(event);
  };
  const moduleStore = new ModuleStoreService(
    redis,
    config.redisKeyPrefix,
    config.modulesDir,
    sifImporter,
    emitClusterEvent,
    notificationLogger,
    () => leaderElection.isLeader,
    notifications,
  );
  const weightsBrowser = new WeightsBrowserService(config.weightsDir, notificationLogger);
  const weightsPolicy = new WeightsPolicyService(notificationLogger);
  // ADR-042: the control plane is the only writer of the weights claim. Placement pulls a
  // digest-pinned single-layer tar, extracts it in `<weights>/.staging`, and renames it into place.
  const weightsArtifact = new WeightsArtifactService(new RegistryClient());
  const createWorkerClient = (baseUrl: string, requestId?: string) =>
    new WorkerClient({
      baseUrl,
      token: config.workerToken,
      ...(requestId ? { requestId } : {}),
    });
  const startupLogCapture = new StartupLogCaptureService(
    startupLogRepository,
    workerPool,
    createWorkerClient,
  );
  const deployOrchestration = new DeployOrchestrationService(
    lifecycle,
    routingMap,
    workerPool,
    memoryBudget,
    // startRunner blocks on the worker until the runner is healthy (a large model can take many
    // minutes to load), so give it a start timeout matching the deploy budget plus a margin — the
    // worker's own health timeout should fire first with a clean error, not this abort.
    (baseUrl, requestId) =>
      new WorkerClient({
        baseUrl,
        startTimeoutMs: config.deployTimeoutSecs * 1000 + 60_000,
        token: config.workerToken,
        ...(requestId ? { requestId } : {}),
      }),
    (host, port, requestId) =>
      new RunnerClient({ host, port, ...(requestId ? { requestId } : {}) }),
    config.deployTimeoutSecs * 1000,
    config.healthCheckIntervalSecs * 1000,
    notifications,
    startupLogCapture,
  );
  // #406: built after the election so the service can read the live verdict, and before anything
  // that reads its status, because the shared ledger is adopted at boot below.
  const weightsPlacement = new WeightsPlacementService(
    {
      weightsDir: config.weightsDir,
      timeoutSecs: config.weightsPlacementTimeoutSecs,
      ...(config.weightsMaxUncompressedBytes !== undefined
        ? { maxUncompressedBytes: config.weightsMaxUncompressedBytes }
        : {}),
    },
    weightsArtifact,
    emitClusterEvent,
    notificationLogger,
    redis,
    config.redisKeyPrefix,
    () => leaderElection.isLeader,
  );
  // Bulk model export/import: the shared, replica-safe status ledger mirrors #406's placement
  // ledger. Only the leader mutates; any replica serves the read routes.
  const modelImport = new ModelImportService(
    redis,
    config.redisKeyPrefix,
    notificationLogger,
    () => leaderElection.isLeader,
    { maxModels: config.modelImportMaxModels },
    notifications,
  );
  const moveOrchestration = new MoveOrchestrationService(
    lifecycle,
    routingMap,
    sleepWake,
    workerPool,
    memoryBudget,
    instanceRepository,
    leaderElection,
    (host, port) => new RunnerClient({ host, port }),
    createWorkerClient,
    config.deployTimeoutSecs * 1000,
    notificationLogger,
    notifications,
    startupLogCapture,
  );
  // Bound by registerModelRoutes inside buildServer; the reconciliation tick starts moves
  // through it (#421).
  const moveInitiation = new MoveInitiationService();
  // #421 (ADR-045 D5-D7): one leader-written ledger + one rebalancer shared by the routes and the
  // reconciliation tick. The ledger loads on the first leader use; followers only read it.
  const rebalancingLedger = new RebalancingLedger(
    redis,
    config.redisKeyPrefix,
    () => leaderElection.isLeader,
    config,
    notificationLogger,
  );
  const rebalancer = new Rebalancer({
    config,
    ledger: rebalancingLedger,
    lifecycle,
    memoryBudget,
    workerPool,
    modelRepository,
    moveInitiation,
    notifications,
    clusterEvents,
    placement,
    logger: notificationLogger,
  });
  moveOrchestration.addFinishListener((event) => rebalancer.recordMoveFinish(event));

  const tls = config.tlsCertPath ? readTlsMaterial(config) : undefined;

  const app = await buildServer({
    config,
    redis,
    db,
    tls,
    routes: {
      config,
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
      moveInitiation,
      leaderElection,
      notifications,
      catalogService,
      moduleStore,
      weightsBrowser,
      weightsPolicy,
      weightsPlacement,
      modelImport,
      proxyProtocols,
      createRunnerClient: (host, port, requestId) =>
        new RunnerClient({ host, port, ...(requestId ? { requestId } : {}) }),
      createWorkerClient,
      startupLogRepository,
      clusterEvents,
      rebalancingSettings,
      rebalancer,
      memoryProfiles,
    },
  });

  // Same leaderElection object as the API app so both listeners' /readyz verdicts agree (#135).
  const adminApp = await buildAdminServer({ config, redis, db, leaderElection });

  // #241: rebuild runtime state from the durable ledger after a Redis loss. Built here (rather
  // than beside the catalog) because it is only consumed by the reconciliation tick below; its
  // snapshot is the tick's single evidence source for row pruning and runner reaping.
  const stateRecovery = new StateRecoveryService({
    instanceRepository,
    modelRepository,
    lifecycle,
    workerPool,
    routingMap,
    memoryBudget,
    resolveProtocol: (runnerType) => catalogService.resolveProtocolStrict(runnerType),
    createWorkerClient,
    createRunnerClient: (host, port) => new RunnerClient({ host, port }),
    events: clusterEvents,
    logger: notificationLogger,
    stalledAfterTicks: config.recoveryStalledAfterTicks,
  });

  const reconciliation = new ReconciliationService(
    lifecycle,
    workerPool,
    memoryBudget,
    routingMap,
    leaderElection,
    {
      reconciliationIntervalSecs: config.reconciliationIntervalSecs,
      deployTimeoutSecs: config.deployTimeoutSecs,
      sleepTimeoutSecs: config.sleepTimeoutSecs,
      // STARTING grace for the missing-runner probe: a confirmed miss is only actionable once a
      // start has had its full deploy budget to be a problem; ACTIVE misses are confirmed
      // immediately (see ReconciliationConfig).
      missingRunnerProbeGraceSecs: config.deployTimeoutSecs,
      // Phase 5 (#277): shared-pool pressure response knobs (env: SARDEENZ_POOL_PRESSURE_*).
      poolPressureEnabled: config.poolPressureEnabled,
      poolPressureThresholdPercent: config.poolPressureThresholdPercent,
      poolPressureReleaseTargetPercent: config.poolPressureReleaseTargetPercent,
      poolPressureDebounceTicks: config.poolPressureDebounceTicks,
      // Bounds one tick's total pressure-eviction victims (all fired devices share it; the
      // engine's maxPerCycle caps each selectVictims call).
      evictionMaxPerCycle: config.evictionMaxPerCycle,
      // #403: consecutive completed discovery scans a worker must stay absent from before its
      // instances are reaped; also bounds how fast a Redis blip could act (a failed scan resets).
      workerVanishedAfterTicks: config.workerVanishedAfterTicks,
    },
    app.log,
    redis,
    config.redisKeyPrefix,
    notifications,
    instanceRepository,
    modelRepository,
    createWorkerClient,
    moveOrchestration,
    startupLogCapture,
    // Phase 5 (#277): the same wired engine the routes use — breaker + maxPerCycle shared,
    // never a second engine; sleepWake gives the stop action its proven teardown path.
    eviction,
    sleepWake,
    stateRecovery,
    // #406: placements adoption/abort on leadership change.
    weightsPlacement,
    // Import ledger adoption/abort on leadership change (same pattern).
    modelImport,
    // #416: move-initiation seam (the rebalancer starts its moves through it).
    moveInitiation,
    // #417: mode gauge every tick; the same read feeds the rebalancer step.
    rebalancingSettings,
    // #421: the leader-only rebalancer step (same instance the routes use).
    rebalancer,
    memoryProfiles,
  );

  // Leader election runs before the one-shot startup tick below so `isLeader` already reflects
  // whether this instance may do leader-gated work at boot.
  await leaderElection.start();
  // ADR-042: adopt the shared placements ledger (and resolve a dead leader's in-flight rows)
  // before the staging sweep and before the listener serves a single request. Never throws;
  // any failure is logged and retried by the reconciliation tick.
  await weightsPlacement.syncLeadership(leaderElection.isLeader);
  // Import ledger: a new leader resolves a dead leader's RUNNING import to INTERRUPTED before
  // the listener serves a single request. Never throws; the tick retries any failure.
  await modelImport.syncLeadership(leaderElection.isLeader);
  // Only the leader imports (the import route is leader-gated), so only the leader creates temp
  // files — and only the leader should sweep them. A non-leader sweeping the shared RWX module
  // store could unlink the leader's in-flight import temp file mid-download.
  if (leaderElection.isLeader) {
    // #405: a leadership change cannot leak the previous leader's holds — start from this
    // replica's ledger (empty at boot; state recovery re-reserves what it adopts and republishes).
    // Before the first read-model refresh, so the first served figure already has a projection.
    await memoryBudget.publishHolds();
    await moduleStore.sweepTempFiles();
    // ADR-042: a dead leader's `.staging` leftovers are never a visible directory; remove the
    // ones older than twice the placement timeout.
    await weightsPlacement.sweepStaging();
  }
  await workerPool.discoverWorkers();
  await memoryBudget.refreshAll();
  // #166: heal boot-time drift immediately instead of after up to one reconciliation interval —
  // a control-plane restart can otherwise leave ghost instance records (e.g. from a blank
  // worker restart) showing as ACTIVE for up to `reconciliationIntervalSecs` longer than
  // necessary. tick() is itself leader-gated, so a non-leader boots without doing it.
  await reconciliation.tick();
  reconciliation.start();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down');
    reconciliation.stop();
    await leaderElection.stop();
    // Hijacked responses (SSE log streams) are invisible to Fastify's own connection tracking, so
    // app.close() would otherwise wait forever for them to end on their own.
    for (const res of app.hijackedResponses) {
      res.end();
    }
    await Promise.all([app.close(), adminApp.close()]);
    // Belt-and-braces: if something still keeps the event loop alive (a connection app.close()
    // couldn't reach), don't hang the process indefinitely.
    setTimeout(() => {
      process.exit(1);
    }, 10_000).unref();
    redis.disconnect();
    await db.end();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  process.on('unhandledRejection', (reason: unknown) => {
    app.log.fatal({ err: reason }, 'Unhandled promise rejection — exiting');
    process.exit(1);
  });

  await app.listen({ host: config.listenAddr, port: config.listenPort });
  await adminApp.listen({ host: config.adminListenAddr, port: config.adminListenPort });
  app.log.info(
    {
      address: `${config.listenAddr}:${config.listenPort}`,
      apiTls: tls !== undefined,
      adminAddress: `${config.adminListenAddr}:${config.adminListenPort}`,
      redisUrl: redactUrl(config.redisUrl),
      databaseUrl: redactUrl(config.databaseUrl),
      isLeader: leaderElection.isLeader,
      leadershipMode: leaderElection.leadershipMode,
    },
    'Control plane started',
  );
  if (!config.apiToken) {
    app.log.warn(
      'unauthenticated mode enabled (SARDEENZ_ALLOW_UNAUTHENTICATED_API) — API authentication is disabled',
    );
  }
  if (!config.workerToken) {
    app.log.warn(
      'unauthenticated mode enabled (SARDEENZ_ALLOW_UNAUTHENTICATED_API) — control plane will not authenticate to worker agents',
    );
  }
}

main().catch((err: unknown) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

function readTlsMaterial(config: Config): { key: Buffer; cert: Buffer } {
  const read = (path: string, envName: string): Buffer => {
    try {
      return readFileSync(path);
    } catch (cause) {
      throw new Error(
        `Failed to read ${envName} (${path}): ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  };
  return {
    cert: read(config.tlsCertPath, 'SARDEENZ_CONTROL_PLANE_TLS_CERT_PATH'),
    key: read(config.tlsKeyPath, 'SARDEENZ_CONTROL_PLANE_TLS_KEY_PATH'),
  };
}
