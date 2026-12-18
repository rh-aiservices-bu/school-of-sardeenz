import type { FastifyInstance } from 'fastify';
import { composeUpstreamSignal } from '../clients/upstream-signal.js';
import { BffError } from '../errors.js';
import type { RouteDeps } from './deps.js';

export function registerMemoryProfileRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get(
    '/api/memory-profiles',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (request, reply) => {
      const { weightsPath } = request.query as { weightsPath?: string | string[] };
      if (typeof weightsPath !== 'string' || weightsPath.length === 0) {
        throw BffError.invalidRequest('weightsPath must be a single non-empty string');
      }
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.getMemoryProfile(
          weightsPath,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );
}
