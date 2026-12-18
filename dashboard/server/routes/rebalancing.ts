import type { FastifyInstance } from 'fastify';
import { RebalancingMode } from '@sardeenz/types';
import { composeUpstreamSignal } from '../clients/upstream-signal.js';
import { effectiveLeaderRetryBudgetMs } from '../config.js';
import { BffError } from '../errors.js';
import type { RouteDeps } from './deps.js';

/** `RebalanceRecommendation.id` is `format: uuid`; checked here so a malformed id never leaves the BFF. */
export const RECOMMENDATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MODES: readonly string[] = Object.values(RebalancingMode);

export function isRebalancingMode(value: unknown): value is RebalancingMode {
  return typeof value === 'string' && MODES.includes(value);
}

export function registerRebalancingRoutes(app: FastifyInstance, deps: RouteDeps): void {
  // GET /api/rebalancing — mode, thresholds, breaker, pressured devices, recommendations (read).
  app.get(
    '/api/rebalancing',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (_request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.getRebalancing(upstream.signal);
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // PUT /api/rebalancing/mode — switch off | advisory | automatic (write op).
  // A 503 DATABASE_ERROR means the mode was not stored; returned as-is.
  app.put<{ Body: unknown }>(
    '/api/rebalancing/mode',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const body = request.body as { mode?: unknown } | null | undefined;
        if (!body || typeof body !== 'object' || !isRebalancingMode(body.mode)) {
          throw BffError.invalidRequest('mode must be one of: off, advisory, automatic');
        }
        // Forward only `{ mode }`; the client rebuilds the body.
        const { status, data } = await deps.controlPlane.setRebalancingMode(
          body.mode,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/rebalancing/recommendations/:id/apply — execute a proposed move (write op).
  app.post<{ Params: { id: string } }>(
    '/api/rebalancing/recommendations/:id/apply',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      // Leader-gated: the client's `not-leader` retry class may spend the leader budget, so the
      // composed signal has to outlive it (both bounds or the wait still ends at the upstream
      // timeout).
      const upstream = composeUpstreamSignal(effectiveLeaderRetryBudgetMs(deps.config), reply);
      try {
        if (!RECOMMENDATION_ID_PATTERN.test(request.params.id)) {
          throw BffError.invalidRequest('recommendationId must be a UUID');
        }
        const { status, data } = await deps.controlPlane.applyRecommendation(
          request.params.id,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/rebalancing/recommendations/:id/dismiss — discard a proposed move (write op).
  app.post<{ Params: { id: string } }>(
    '/api/rebalancing/recommendations/:id/dismiss',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      // Leader-gated, same as apply: the composed signal must outlive the leader budget.
      const upstream = composeUpstreamSignal(effectiveLeaderRetryBudgetMs(deps.config), reply);
      try {
        if (!RECOMMENDATION_ID_PATTERN.test(request.params.id)) {
          throw BffError.invalidRequest('recommendationId must be a UUID');
        }
        const { status, data } = await deps.controlPlane.dismissRecommendation(
          request.params.id,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );
}
