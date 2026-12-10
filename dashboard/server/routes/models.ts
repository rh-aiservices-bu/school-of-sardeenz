import type { FastifyInstance } from 'fastify';
import type { ControlPlaneComponents } from '@sardeenz/types';
import { composeUpstreamSignal } from '../clients/upstream-signal.js';
import { BffError } from '../errors.js';
import type { RouteDeps } from './deps.js';

export function registerModelRoutes(app: FastifyInstance, deps: RouteDeps): void {
  // POST /api/models — deploy a new model (write op: no Redis fallback)
  app.post(
    '/api/models',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.deployModel(request.body, upstream.signal);
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // GET /api/models — list models with Redis fallback
  app.get(
    '/api/models',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const query = request.query as Record<string, string>;
        const state = query['state'];
        try {
          const { status, data } = await deps.controlPlane.listModels(state, upstream.signal);
          return reply.code(status).send(data);
        } catch (err) {
          if (!(err instanceof BffError)) throw err;
          app.log.warn('Control plane unavailable for listModels, falling back to Redis');
          const models = await deps.redis.listModels();
          return reply.code(200).send({ models, source: 'redis-fallback' });
        }
      } finally {
        upstream.done();
      }
    },
  );

  // GET /api/models/:name — get model detail with Redis fallback
  app.get<{ Params: { name: string } }>(
    '/api/models/:name',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { name } = request.params;
        try {
          const { status, data } = await deps.controlPlane.getModel(name, upstream.signal);
          return reply.code(status).send(data);
        } catch (err) {
          if (!(err instanceof BffError)) throw err;
          app.log.warn(
            { modelName: name },
            'Control plane unavailable for getModel, falling back to Redis',
          );
          const model = await deps.redis.getModel(name);
          if (model === null) {
            throw BffError.notFound(name);
          }
          return reply.code(200).send({ ...model, source: 'redis-fallback' });
        }
      } finally {
        upstream.done();
      }
    },
  );

  app.get<{ Params: { name: string } }>(
    '/api/models/:name/startup-logs',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.request(
          'GET',
          `/api/v1/models/${encodeURIComponent(request.params.name)}/startup-logs`,
          undefined,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // DELETE /api/models/:name — write op: no Redis fallback
  app.delete<{ Params: { name: string }; Querystring: { force?: boolean | string } }>(
    '/api/models/:name',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const force = request.query.force === true || request.query.force === 'true';
        const { status, data } = await deps.controlPlane.deleteModel(
          request.params.name,
          force,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // PUT /api/models/:name — replace a stopped model configuration
  app.put<{ Params: { name: string } }>(
    '/api/models/:name',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.updateModel(
          request.params.name,
          request.body,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/models/:name/sleep — write op: no Redis fallback
  app.post<{ Params: { name: string } }>(
    '/api/models/:name/sleep',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.sleepModel(
          request.params.name,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/models/:name/wake — write op: no Redis fallback
  app.post<{ Params: { name: string } }>(
    '/api/models/:name/wake',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.wakeModel(
          request.params.name,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/models/:name/stop — write op: no Redis fallback
  app.post<{ Params: { name: string }; Querystring: { force?: boolean | string } }>(
    '/api/models/:name/stop',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const force = request.query.force === true || request.query.force === 'true';
        const { status, data } = await deps.controlPlane.stopModel(
          request.params.name,
          force,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/models/:name/start — write op: no Redis fallback
  app.post<{ Params: { name: string } }>(
    '/api/models/:name/start',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.startModel(
          request.params.name,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/models/:name/instances — create a replica instance: no Redis fallback
  app.post<{ Params: { name: string } }>(
    '/api/models/:name/instances',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.createInstance(
          request.params.name,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // DELETE /api/models/:name/instances/:instanceId — write op: no Redis fallback
  app.delete<{ Params: { name: string; instanceId: string } }>(
    '/api/models/:name/instances/:instanceId',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.deleteInstance(
          request.params.name,
          request.params.instanceId,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/models/:name/instances/:instanceId/sleep — write op: no Redis fallback
  app.post<{ Params: { name: string; instanceId: string } }>(
    '/api/models/:name/instances/:instanceId/sleep',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.sleepInstance(
          request.params.name,
          request.params.instanceId,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/models/:name/instances/:instanceId/wake — write op: no Redis fallback
  app.post<{ Params: { name: string; instanceId: string } }>(
    '/api/models/:name/instances/:instanceId/wake',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.wakeInstance(
          request.params.name,
          request.params.instanceId,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/models/:name/instances/:instanceId/move — administrative write, never Redis fallback.
  app.post<{ Params: { name: string; instanceId: string } }>(
    '/api/models/:name/instances/:instanceId/move',
    { preHandler: [app.authenticate, app.requireRole('admin')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.moveInstance(
          request.params.name,
          request.params.instanceId,
          request.body as ControlPlaneComponents['schemas']['MoveModelInstanceRequest'],
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // ---------------------------------------------------------------------------
  // Model list export / import — transport only: the control plane owns the document format.
  // ---------------------------------------------------------------------------

  // GET /api/model-export — relay the document text with a download filename.
  app.get<{ Querystring: { format?: string | string[] } }>(
    '/api/model-export',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (request, reply) => {
      const raw = request.query.format;
      if (raw !== undefined && (typeof raw !== 'string' || !['yaml', 'json'].includes(raw))) {
        throw BffError.invalidRequest('format must be yaml or json');
      }
      const format: 'json' | 'yaml' = raw === 'yaml' ? 'yaml' : 'json';
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, contentType, body } = await deps.controlPlane.exportModels(
          format,
          upstream.signal,
        );
        if (status < 200 || status >= 300) {
          // Relay the upstream JSON envelope verbatim; fall back to the BFF error only when the
          // body was not JSON at all.
          let data: unknown;
          try {
            data = JSON.parse(body);
          } catch {
            throw BffError.upstreamError('Control plane returned a non-JSON export error', {
              status,
            });
          }
          return reply.code(status).send(data);
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        return reply
          .type(contentType || (format === 'yaml' ? 'application/yaml' : 'application/json'))
          .header(
            'Content-Disposition',
            `attachment; filename="sardeenz-models-${stamp}.${format}"`,
          )
          .send(body);
      } finally {
        upstream.done();
      }
    },
  );

  // POST /api/model-imports — forward the submission body verbatim.
  app.post(
    '/api/model-imports',
    { preHandler: [app.authenticate, app.requireRole('admin')], bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.startModelImport(
          request.body,
          upstream.signal,
        );
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // GET /api/model-imports — list in-flight plus terminal jobs (any replica).
  app.get(
    '/api/model-imports',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (_request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.listModelImports(upstream.signal);
        return reply.code(status).send(data);
      } finally {
        upstream.done();
      }
    },
  );

  // GET /api/model-imports/:id — one job's status (any replica).
  app.get<{ Params: { id: string } }>(
    '/api/model-imports/:id',
    { preHandler: [app.authenticate, app.requireRole('admin-readonly')] },
    async (request, reply) => {
      const upstream = composeUpstreamSignal(deps.config.upstreamTimeoutMs, reply);
      try {
        const { status, data } = await deps.controlPlane.getModelImport(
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
