import type { FastifyInstance } from 'fastify';
import {
  ClusterEventType,
  RebalanceStateChangedReason,
  RebalancingStatusPolicy,
  type ControlPlaneComponents,
} from '@sardeenz/types';

import type { RouteDeps } from './deps.js';
import { isRebalancingMode, type Config } from '../config.js';
import { ControlPlaneError } from '../errors.js';
import { assertedActor } from '../utils/audit-log.js';
import { assertValidRecommendationId } from '../utils/recommendation-id.js';
import { deriveBreaker, listView, toPressuredDevice } from '../services/rebalancing-ledger.js';
import type { RebalancingSettingsService } from '../services/rebalancing-settings.js';

type RebalancingStatus = ControlPlaneComponents['schemas']['RebalancingStatus'];

/** The boot-time policy thresholds GET serves (SARDEENZ_REBALANCE_*). */
export function rebalanceThresholds(
  config: Pick<
    Config,
    | 'rebalanceMemoryThresholdPercent'
    | 'rebalanceMemoryReleaseTargetPercent'
    | 'rebalancePoolThresholdPercent'
    | 'rebalancePoolReleaseTargetPercent'
    | 'rebalanceDebounceTicks'
  >,
): RebalancingStatus['thresholds'] {
  return {
    memoryThresholdPercent: config.rebalanceMemoryThresholdPercent,
    memoryReleaseTargetPercent: config.rebalanceMemoryReleaseTargetPercent,
    poolThresholdPercent: config.rebalancePoolThresholdPercent,
    poolReleaseTargetPercent: config.rebalancePoolReleaseTargetPercent,
    debounceTicks: config.rebalanceDebounceTicks,
  };
}

/**
 * Rebalancing API (ADR-045 Decision 7, #421). GET is served on any replica from the shared ledger,
 * the settings store and config; PUT is a Postgres write any replica can serve. Apply and dismiss
 * mutate the leader-written ledger, so they are leader-gated (ADR-037): the gate is the first
 * statement, then the id is validated before any ledger access.
 */
export function registerRebalancingRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
  settings: RebalancingSettingsService,
): void {
  app.get('/api/v1/rebalancing', async (_request, reply) => {
    const [settingsValue, state] = await Promise.all([
      settings.getSettings(),
      deps.rebalancer.readShared(),
    ]);
    const { open, consecutiveFailures, openUntil } = deriveBreaker(
      state.recommendations,
      new Date(),
      deps.config,
    );
    const status: RebalancingStatus = {
      settings: settingsValue,
      policy: RebalancingStatusPolicy.pressure_relief,
      thresholds: rebalanceThresholds(deps.config),
      breaker: { open, consecutiveFailures, ...(openUntil ? { openUntil } : {}) },
      pressuredDevices: state.episodes.map((e) => toPressuredDevice(e, state.recommendations)),
      recommendations: listView(state.recommendations),
    };
    return reply.code(200).send(status);
  });

  app.post<{ Params: { recommendationId: string } }>(
    '/api/v1/rebalancing/recommendations/:recommendationId/apply',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();
      const { recommendationId } = request.params;
      assertValidRecommendationId(recommendationId);
      const updated = await deps.rebalancer.applyRecommendation(
        recommendationId,
        assertedActor(request),
        request.id,
      );
      return reply.code(202).send(updated);
    },
  );

  app.post<{ Params: { recommendationId: string } }>(
    '/api/v1/rebalancing/recommendations/:recommendationId/dismiss',
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();
      const { recommendationId } = request.params;
      assertValidRecommendationId(recommendationId);
      const updated = await deps.rebalancer.dismissRecommendation(
        recommendationId,
        assertedActor(request),
      );
      return reply.code(200).send(updated);
    },
  );

  app.put('/api/v1/rebalancing/mode', async (request, reply) => {
    const body = request.body as { mode?: unknown } | null | undefined;
    if (!body || typeof body !== 'object' || !isRebalancingMode(body.mode)) {
      throw ControlPlaneError.invalidRebalancingMode();
    }
    const actor = assertedActor(request);
    const updated = await settings.setMode(body.mode, actor);

    void deps.clusterEvents?.publish({
      type: ClusterEventType.REBALANCE_STATE_CHANGED,
      timestamp: new Date().toISOString(),
      message: `Rebalancing mode changed to ${updated.mode}`,
      data: { reason: RebalanceStateChangedReason.mode_changed },
    });

    // The mode is already stored: fire-and-forget so a slow or failed Valkey never holds the PUT.
    deps.notifications
      .createNotification({
        title: `Rebalancing mode changed to ${updated.mode}`,
        description: `Set by ${actor}`,
        variant: 'info',
        source: { type: 'system' },
      })
      .catch((err: unknown) => {
        request.log.debug({ err }, 'Failed to create rebalancing mode notification');
      });

    return reply.code(200).send(updated);
  });
}
