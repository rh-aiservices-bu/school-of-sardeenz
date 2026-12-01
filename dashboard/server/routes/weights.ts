import type { FastifyInstance } from 'fastify';
import { composeUpstreamSignal } from '../clients/upstream-signal.js';
import { BffError } from '../errors.js';
import type { RouteDeps } from './deps.js';

export function registerWeightsRoutes(app: FastifyInstance, deps: RouteDeps): void {
  // GET /api/weights?path=<relative> — browse the shared model-weights directory (read).
  app.get(
    '/api/weights',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const query = request.query as Record<string, string>;
        const { status, data } = await deps.controlPlane.browseWeights(
          query['path'],
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/weights/placements — pull and place a digest-pinned weights artifact (write op).
  // The control plane authorises it with the dedicated weights token this BFF holds (ADR-042);
  // admin authz stays here.
  app.post(
    '/api/weights/placements',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.startWeightsPlacement(
          request.body,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // GET /api/weights/placements — in-flight plus the last 20 terminal placements (read).
  app.get(
    '/api/weights/placements',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (_request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.listWeightsPlacements(upstream.signal);
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // GET /api/weights/placements/:id — one placement's status (read).
  app.get<{ Params: { id: string } }>(
    '/api/weights/placements/:id',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        if (!request.params.id) throw BffError.notFound('weights placement');
        const { status, data } = await deps.controlPlane.getWeightsPlacement(
          request.params.id,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // DELETE /api/weights/placements/:id — cancel an in-flight placement (write op).
  app.delete<{ Params: { id: string } }>(
    '/api/weights/placements/:id',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        if (!request.params.id) throw BffError.notFound('weights placement');
        const { status, data } = await deps.controlPlane.cancelWeightsPlacement(
          request.params.id,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // GET /api/weights/provenance?path=<relative> — recorded placement provenance (read).
  app.get(
    '/api/weights/provenance',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const query = request.query as Record<string, string>;
        const path = query['path'];
        if (typeof path !== 'string' || path.length === 0) {
          throw BffError.invalidRequest('path must be a single non-empty string');
        }
        const { status, data } = await deps.controlPlane.getWeightsProvenance(
          path,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );
}
