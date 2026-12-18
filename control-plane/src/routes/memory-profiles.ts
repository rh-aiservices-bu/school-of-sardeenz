import type { FastifyInstance } from 'fastify';

import { ControlPlaneError } from '../errors.js';
import { isContainedIn } from '../utils/path-containment.js';
import { normalizeWeightsPath } from '../utils/normalize-weights-path.js';
import type { RouteDeps } from './deps.js';

export function registerMemoryProfileRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get<{ Querystring: { weightsPath?: string | string[] } }>(
    '/api/v1/memory-profiles',
    async (request, reply) => {
      const { weightsPath } = request.query;
      if (typeof weightsPath !== 'string' || weightsPath.length === 0) {
        throw ControlPlaneError.invalidRequest('weightsPath must be a single non-empty string');
      }
      if (!isContainedIn(weightsPath, deps.config.weightsDir)) {
        throw ControlPlaneError.invalidRequest('weightsPath must be inside the weights directory');
      }
      const normalized = normalizeWeightsPath(weightsPath);
      const row = await deps.memoryProfiles.findBest(normalized);
      if (!row) {
        return reply.code(200).send({ profile: null });
      }
      return reply.code(200).send({
        profile: {
          weightsPath: row.weightsPath,
          peakBytes: row.peakBytes,
          loadedBytes: row.loadedBytes,
          samples: row.samples,
          measuredAt: row.measuredAt.toISOString(),
          runnerType: row.runnerType,
          engineArgs: row.engineArgs,
          tensorParallel: row.tensorParallel,
          deviceType: row.deviceType,
          deviceCount: row.deviceCount,
          source: row.source,
        },
      });
    },
  );
}
