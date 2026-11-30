import type { FastifyInstance } from 'fastify';

import { ControlPlaneError } from '../errors.js';
import type { RouteDeps } from './deps.js';

export function registerWeightsRoutes(app: FastifyInstance, deps: RouteDeps): void {
  // GET /api/v1/weights?path=<relative> — browse the shared model-weights directory (read).
  app.get<{ Querystring: { path?: string | string[] } }>(
    '/api/v1/weights',
    async (request, reply) => {
      const { path } = request.query;
      // A repeated query parameter (`?path=a&path=b`) parses as an array; refuse it rather
      // than letting it reach the service as a non-string.
      if (path !== undefined && typeof path !== 'string') {
        throw ControlPlaneError.invalidRequest('path must be a single string');
      }
      const listing = await deps.weightsBrowser.list(path ?? '');
      return reply.code(200).send(listing);
    },
  );
}
