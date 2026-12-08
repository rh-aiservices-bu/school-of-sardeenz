import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { ControlPlaneError } from '../errors.js';
import { assertedActor, captureAssertedActor } from '../utils/audit-log.js';
import type { RouteDeps } from './deps.js';

export function registerWeightsRoutes(app: FastifyInstance, deps: RouteDeps): void {
  // The weights placement writes are the one exception to the shared `SARDEENZ_API_TOKEN` (the
  // shared hook skips them): they require the BFF-held `SARDEENZ_WEIGHTS_API_TOKEN` (ADR-042).
  // Blank token configuration — the dev escape hatch — refuses with 503 instead of accepting.
  function requireWeightsToken(request: FastifyRequest): Promise<void> {
    const expected = deps.config.weightsApiToken;
    if (!expected) {
      throw ControlPlaneError.weightsPlacementFailed('weights placement is not configured');
    }
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw ControlPlaneError.unauthorized();
    const got = Buffer.from(header.slice(7));
    const want = Buffer.from(expected);
    if (got.length !== want.length || !timingSafeEqual(got, want)) {
      throw ControlPlaneError.unauthorized();
    }
    captureAssertedActor(request);
    return Promise.resolve();
  }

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

  // POST /api/v1/weights/placements — pull and place a digest-pinned weights artifact.
  app.post<{ Body: unknown }>(
    '/api/v1/weights/placements',
    { preHandler: requireWeightsToken },
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();
      const body = request.body as { reference?: unknown; name?: unknown } | null | undefined;
      const reference = body?.reference;
      const name = body?.name;
      if (typeof reference !== 'string' || typeof name !== 'string') {
        throw ControlPlaneError.invalidRequest('body must contain string `reference` and `name`');
      }
      const status = await deps.weightsPlacement.start({
        reference,
        name,
        actor: assertedActor(request),
      });
      return reply.code(202).send(status);
    },
  );

  // GET /api/v1/weights/placements — in-flight plus the last 20 terminal entries, newest first.
  app.get('/api/v1/weights/placements', async (_request, reply) => {
    return reply.code(200).send(await deps.weightsPlacement.list());
  });

  // GET /api/v1/weights/placements/:id — status of one placement from the shared ledger: any
  // replica answers, and an id a previous leader left in flight has already been resolved FAILED
  // by the new leader.
  app.get<{ Params: { id: string } }>('/api/v1/weights/placements/:id', async (request, reply) => {
    const status = await deps.weightsPlacement.get(request.params.id);
    if (!status) throw ControlPlaneError.weightsPlacementNotFound(request.params.id);
    return reply.code(200).send(status);
  });

  // DELETE /api/v1/weights/placements/:id — cancel an in-flight placement.
  app.delete<{ Params: { id: string } }>(
    '/api/v1/weights/placements/:id',
    { preHandler: requireWeightsToken },
    async (request, reply) => {
      if (!deps.leaderElection.isLeader) throw ControlPlaneError.notLeader();
      return reply.code(202).send(await deps.weightsPlacement.cancel(request.params.id));
    },
  );

  // GET /api/v1/weights/provenance?path=<relative> — the recorded placement provenance of one
  // directory. 404 means "placed before platform placement", never an error for the caller.
  app.get<{ Querystring: { path?: string | string[] } }>(
    '/api/v1/weights/provenance',
    async (request, reply) => {
      const { path } = request.query;
      if (typeof path !== 'string' || path.length === 0) {
        throw ControlPlaneError.invalidRequest('path must be a single non-empty string');
      }
      return reply.code(200).send(await deps.weightsPlacement.readProvenance(path));
    },
  );
}
