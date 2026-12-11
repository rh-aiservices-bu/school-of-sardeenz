import { Registry, Gauge, Counter, Histogram, collectDefaultMetrics } from 'prom-client';
import type { FastifyInstance } from 'fastify';
import { RebalanceSignal, RebalancingMode } from '@sardeenz/types';

export const registry = new Registry();

collectDefaultMetrics({ register: registry });

export const modelsTotal = new Gauge({
  name: 'sardeenz_control_plane_models_total',
  // Per-instance, not per logical model (#120): a model with two ACTIVE replicas contributes 2.
  // The help text said "models" until #341; the count was already per instance, so only the
  // wording changes (a help-text change is not a rename or relabel).
  help: 'Number of model instances by state (per-instance, not per logical model)',
  labelNames: ['state'] as const,
  registers: [registry],
});

export const workersTotal = new Gauge({
  name: 'sardeenz_control_plane_workers_total',
  help: 'Number of registered workers by status',
  labelNames: ['status'] as const,
  registers: [registry],
});

export const deviceMemoryBytes = new Gauge({
  name: 'sardeenz_control_plane_device_memory_bytes',
  help: 'Device memory by worker, device, and state',
  labelNames: ['worker_id', 'device_index', 'state'] as const,
  registers: [registry],
});

/**
 * kvcached pool bytes per worker/device/state (#341). Emitted only for devices that report a
 * `kvCache` block — absent means absent, not zero (`DeviceBudget.kvCache`'s contract in
 * `memory-budget.ts`), so the pool-pressure alert stays silent when the feature is off instead of
 * firing on a fabricated 0/0.
 */
export const poolBytes = new Gauge({
  name: 'sardeenz_control_plane_pool_bytes',
  help: 'kvcached pool bytes by worker, device and state; absent when the device reports no pool (absent means absent, not zero)',
  labelNames: ['worker_id', 'device_index', 'state'] as const,
  registers: [registry],
});

/**
 * Age of the oldest instance in each lifecycle state (#341). `models_total{state}` already counts
 * instances; this is the time dimension a "stuck in STARTING for 15 minutes" alert needs.
 */
export const instanceStateAge = new Gauge({
  name: 'sardeenz_control_plane_instance_state_age_seconds',
  help: 'Age of the oldest instance currently in each lifecycle state',
  labelNames: ['state'] as const,
  registers: [registry],
});

export const placementDuration = new Histogram({
  name: 'sardeenz_control_plane_placement_duration_seconds',
  help: 'Time to complete placement pipeline',
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export const evictionsTotal = new Counter({
  name: 'sardeenz_control_plane_evictions_total',
  help: 'Evictions triggered',
  labelNames: ['reason'] as const,
  registers: [registry],
});

export const evictionDuration = new Histogram({
  name: 'sardeenz_control_plane_eviction_duration_seconds',
  help: 'Time to complete eviction cycle',
  buckets: [0.1, 0.5, 1, 5, 10, 30, 60],
  registers: [registry],
});

export const sleepDuration = new Histogram({
  name: 'sardeenz_control_plane_sleep_duration_seconds',
  help: 'Time for runner sleep operation',
  buckets: [0.5, 1, 5, 10, 30, 60, 120, 300],
  registers: [registry],
});

export const wakeDuration = new Histogram({
  name: 'sardeenz_control_plane_wake_duration_seconds',
  help: 'Time for runner wake operation',
  buckets: [0.5, 1, 5, 10, 30, 60, 120, 300],
  registers: [registry],
});

export const deployDuration = new Histogram({
  name: 'sardeenz_control_plane_deploy_duration_seconds',
  help: 'Time for full deploy orchestration (start runner to ACTIVE)',
  buckets: [1, 5, 10, 30, 60, 120, 300, 600],
  registers: [registry],
});

export const deployTriggersTotal = new Counter({
  name: 'sardeenz_control_plane_deploy_triggers_total',
  help: 'Deploy orchestrations initiated',
  registers: [registry],
});

export const wakeTriggersTotal = new Counter({
  name: 'sardeenz_control_plane_wake_triggers_total',
  help: 'Wake triggers received from proxy',
  registers: [registry],
});

export const wakeClaimFailuresTotal = new Counter({
  name: 'sardeenz_control_plane_wake_claim_failures_total',
  help: 'Instances dropped from a model-level wake claim loop by a non-conflict transition error (#303)',
  registers: [registry],
});

export const wakeUnclaimedTotal = new Counter({
  name: 'sardeenz_control_plane_wake_unclaimed_total',
  help: 'Wakes skipped: instance not claimed SLEEPING -> STARTING by the caller (idempotent no-op)',
  labelNames: ['state'] as const,
  registers: [registry],
});

export const stateTransitionsTotal = new Counter({
  name: 'sardeenz_control_plane_state_transitions_total',
  help: 'Model state transitions',
  labelNames: ['from', 'to'] as const,
  registers: [registry],
});

export const leaderIsLeader = new Gauge({
  name: 'sardeenz_control_plane_leader_is_leader',
  help: '1 if this instance is the leader, 0 otherwise',
  registers: [registry],
});

export const leaderLeaseFailuresTotal = new Counter({
  name: 'sardeenz_control_plane_leader_lease_failures_total',
  help: 'Leader lease acquisition/renewal failures',
  labelNames: ['reason'] as const,
  registers: [registry],
});

export const runnerHealthCheckErrorsTotal = new Counter({
  name: 'sardeenz_control_plane_runner_health_check_errors_total',
  help: 'Failed runner health checks',
  registers: [registry],
});

export const reconciliationTicksTotal = new Counter({
  name: 'sardeenz_control_plane_reconciliation_ticks_total',
  help: 'Total reconciliation ticks executed',
  registers: [registry],
});

export const reconciliationDeadWorkersTotal = new Counter({
  name: 'sardeenz_control_plane_reconciliation_dead_workers_total',
  help: 'Instances of dead or vanished workers cleaned up by reconciliation',
  registers: [registry],
});

export const reconciliationStuckModelsTotal = new Counter({
  name: 'sardeenz_control_plane_reconciliation_stuck_models_total',
  help: 'Stuck models recovered by reconciliation',
  registers: [registry],
});

export const reconciliationMissingRunnersTotal = new Counter({
  name: 'sardeenz_control_plane_reconciliation_missing_runners_total',
  help: 'Instances whose runner the (live) worker no longer hosts, reaped by reconciliation',
  registers: [registry],
});

export const reconciliationUnclaimedRunnersTotal = new Counter({
  name: 'sardeenz_control_plane_reconciliation_unclaimed_runners_total',
  help:
    'Unclaimed runner sightings by action: "reaped" counts runners stopped by reconciliation; ' +
    '"refused_row_guard" counts reconciliation ticks that refused wholesale instance-row pruning ' +
    '(one per tick); "refused_runner_sweep" counts worker-ticks refused by the runner sweep ' +
    '(one per worker per tick)',
  labelNames: ['action'] as const,
  registers: [registry],
});

/**
 * State recovery after a Redis loss (#241), one count per ledger row that reached a verdict in a
 * leader tick. Closed label set: the six `RecoveryVerdict` values.
 */
export const recoveryVerdictsTotal = new Counter({
  name: 'sardeenz_control_plane_recovery_verdicts_total',
  help: 'Ledger rows classified by state recovery, by verdict',
  labelNames: ['verdict'] as const,
  registers: [registry],
});

/**
 * 1 while at least one ledger row has been stalled for `stalledAfterTicks` consecutive recovery
 * ticks (its worker has not returned), 0 otherwise. Leader-only in practice — set inside the
 * leader-gated tick.
 */
export const recoveryStalled = new Gauge({
  name: 'sardeenz_control_plane_recovery_stalled',
  help: '1 while any instance row is stalled in state recovery, 0 otherwise',
  registers: [registry],
});

/**
 * Effective rebalancing mode (ADR-045): 1 for the mode this replica read on its last
 * reconciliation tick, 0 for the other two. Refreshed every tick on every replica (never a
 * boot-time value); reports `off` while the settings store is unreachable (rebalancing is then
 * frozen, not off).
 */
export const rebalanceMode = new Gauge({
  name: 'sardeenz_control_plane_rebalance_mode',
  help: 'Effective rebalancing mode: 1 for the mode in effect, 0 for the others; reports off while the settings store is unreachable, when rebalancing is frozen',
  labelNames: ['mode'] as const,
  registers: [registry],
});

export function recordRebalanceMode(mode: RebalancingMode): void {
  for (const value of Object.values(RebalancingMode)) {
    rebalanceMode.set({ mode: value }, value === mode ? 1 : 0);
  }
}

/** Devices in an open rebalancing pressure episode (ADR-045). Leader-only in practice; 0 on followers and in mode off. */
export const rebalancePressuredDevices = new Gauge({
  name: 'sardeenz_control_plane_rebalance_pressured_devices',
  help: 'Devices in an open rebalancing pressure episode (0 on followers and in mode off)',
  registers: [registry],
});

/** Closed outcome label set of `rebalanceRecommendationsTotal`. */
export const REBALANCE_OUTCOMES = [
  'proposed',
  'applied',
  'failed',
  'dismissed',
  'expired',
  'no_target',
] as const;
export type RebalanceOutcome = (typeof REBALANCE_OUTCOMES)[number];

export const rebalanceRecommendationsTotal = new Counter({
  name: 'sardeenz_control_plane_rebalance_recommendations_total',
  help: 'Rebalancing recommendation outcomes by signal',
  labelNames: ['signal', 'outcome'] as const,
  registers: [registry],
});

/** 1 while the failure breaker pauses automatic rebalancing moves, 0 otherwise (leader-only in practice). */
export const rebalanceBreakerOpen = new Gauge({
  name: 'sardeenz_control_plane_rebalance_breaker_open',
  help: '1 while the rebalancing breaker pauses automatic moves, 0 otherwise',
  registers: [registry],
});

// Zero-initialise so a feature-off cluster exports stable series.
for (const signal of Object.values(RebalanceSignal)) {
  for (const outcome of REBALANCE_OUTCOMES) {
    rebalanceRecommendationsTotal.inc({ signal, outcome }, 0);
  }
}
rebalancePressuredDevices.set(0);
rebalanceBreakerOpen.set(0);

export function recordRebalanceOutcome(signal: RebalanceSignal, outcome: RebalanceOutcome): void {
  rebalanceRecommendationsTotal.inc({ signal, outcome });
}

export const reconciliationErrors = new Counter({
  name: 'sardeenz_control_plane_reconciliation_errors_total',
  help: 'Reconciliation step errors',
  labelNames: ['step'] as const,
  registers: [registry],
});

export const routingProtocolConflictsTotal = new Counter({
  name: 'sardeenz_control_plane_routing_protocol_conflicts_total',
  help: 'Routing-map writes where the entry kept its protocol over a disagreeing value',
  labelNames: ['kind'] as const, // 'entry-vs-caller' | 'instance-vs-instance'
  registers: [registry],
});

export const reconciliationTickDuration = new Histogram({
  name: 'sardeenz_control_plane_reconciliation_tick_duration_seconds',
  help: 'Time for a single reconciliation tick',
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});

export function registerMetricsRoute(app: FastifyInstance): void {
  app.get('/metrics', async (_req, reply) => {
    const metrics = await registry.metrics();
    return reply.header('Content-Type', registry.contentType).send(metrics);
  });
}
