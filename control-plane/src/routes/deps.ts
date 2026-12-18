import type { Config } from '../config.js';
import type { ModelRepository } from '../services/model-repository.js';
import type { InstanceRepository } from '../services/instance-repository.js';
import type { ModelLifecycleService } from '../services/model-lifecycle.js';
import type { MemoryBudgetService } from '../services/memory-budget.js';
import type { WorkerPoolService } from '../services/worker-pool.js';
import type { RoutingMapService } from '../services/routing-map.js';
import type { PlacementPipeline } from '../services/placement.js';
import type { EvictionEngine } from '../services/eviction.js';
import type { SleepWakeService } from '../services/sleep-wake.js';
import type { DeployOrchestrationService } from '../services/deploy-orchestration.js';
import type { LeaderElectionService } from '../services/leader-election.js';
import type { NotificationService } from '../services/notification.js';
import type { CatalogService } from '../services/catalog-service.js';
import type { ModuleStoreService } from '../services/module-store.js';
import type { WeightsBrowserService } from '../services/weights-browser.js';
import type { WeightsPolicyService } from '../services/weights-policy.js';
import type { WeightsPlacementService } from '../services/weights-placement.js';
import type { ModelImportService } from '../services/model-import.js';
import type { ProxyProtocolsService } from '../services/proxy-protocols.js';
import type { MoveOrchestrationService } from '../services/move-orchestration.js';
import type { MoveInitiationService } from '../services/move-initiation.js';
import type { RunnerClient } from '../clients/runner.js';
import type { WorkerClient } from '../clients/worker.js';
import type { StartupLogRepository } from '../services/startup-log-repository.js';
import type { ClusterEventSink } from '../services/cluster-events.js';
import type { MemoryProfileStore } from '../clients/memory-profiles.js';
import type { RebalancingSettingsService } from '../services/rebalancing-settings.js';
import type { Rebalancer } from '../services/rebalancer.js';

export interface RouteDeps {
  config: Config;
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
  moveOrchestration: MoveOrchestrationService;
  /** #416 seam: bound by `registerModelRoutes`; optional so cast-built test deps need not wire it. */
  moveInitiation?: MoveInitiationService;
  leaderElection: LeaderElectionService;
  notifications: NotificationService;
  catalogService: CatalogService;
  moduleStore: ModuleStoreService;
  weightsBrowser: WeightsBrowserService;
  weightsPolicy: WeightsPolicyService;
  weightsPlacement: WeightsPlacementService;
  modelImport: ModelImportService;
  proxyProtocols: ProxyProtocolsService;
  /** `requestId` correlates the call with the client request that caused it (#342). */
  createRunnerClient: (host: string, port: number, requestId?: string) => RunnerClient;
  createWorkerClient: (baseUrl: string, requestId?: string) => WorkerClient;
  startupLogRepository?: StartupLogRepository;
  clusterEvents?: ClusterEventSink;
  /** #417: runtime rebalancing settings; one instance shared with the reconciliation tick. */
  rebalancingSettings: RebalancingSettingsService;
  /** #421: rebalancer (shared ledger, apply/dismiss); same instance as the reconciliation tick. */
  rebalancer: Rebalancer;
  /** #449: measured memory profiles by weights location; same store the tick and the lookup route share. */
  memoryProfiles: MemoryProfileStore;
}
