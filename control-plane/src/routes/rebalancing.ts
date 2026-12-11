import type { FastifyInstance } from 'fastify';
import {
  ClusterEventType,
  RebalanceStateChangedReason,
  RebalancingStatusPolicy,
  type ControlPlaneComponents,
} from '@sardeenz/types';

import type { RouteDeps } from './deps.js';
import { isRebalancingMode } from '../config.js';
import { ControlPlaneError } from '../errors.js';
import { assertedActor } from '../utils/audit-log.js';
import type { RebalancingSettingsService } from '../services/rebalancing-settings.js';

type RebalancingStatus = ControlPlaneComponents['schemas']['RebalancingStatus'];

/**
 * Boot-time policy thresholds served by GET until #421 reads them from config (M29 decision 11).
 * Values are #420's documented defaults for SARDEENZ_REBALANCE_*.
 */
export const DEFAULT_REBALANCE_THRESHOLDS: RebalancingStatus['thresholds'] = {
  memoryThresholdPercent: 80,
  memoryReleaseTargetPercent: 70,
  poolThresholdPercent: 80,
  poolReleaseTargetPercent: 70,
  debounceTicks: 3,
};

/**
 * Rebalancing mode API (ADR-045 Decision 7). Neither route is leader-gated: GET is a read and PUT
 * is a Postgres write any replica can serve (ADR-037 reserves the gate for leader-only work).
 * Apply/dismiss routes and the live episode/recommendation lists arrive with #421.
 */
export function registerRebalancingRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
  settings: RebalancingSettingsService,
): void {
  app.get('/api/v1/rebalancing', async (_request, reply) => {
    const status: RebalancingStatus = {
      settings: await settings.getSettings(),
      policy: RebalancingStatusPolicy.pressure_relief,
      thresholds: DEFAULT_REBALANCE_THRESHOLDS,
      breaker: { open: false, consecutiveFailures: 0 },
      pressuredDevices: [],
      recommendations: [],
    };
    return reply.code(200).send(status);
  });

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
