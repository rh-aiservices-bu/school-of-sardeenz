import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';

import type { Config } from './config.js';
import type { Redis } from './clients/redis.js';
import type { DatabasePool } from './clients/database.js';
import type { RouteDeps } from './routes/deps.js';
import { ControlPlaneError } from './errors.js';
import { registerProbes, type ProbesDeps } from './health/probes.js';
import { registerMetricsRoute } from './health/metrics.js';
import { registerModelRoutes } from './routes/models.js';
import { registerModelLogRoutes } from './routes/model-logs.js';
import { registerWorkerRoutes } from './routes/workers.js';
import { registerClusterRoutes } from './routes/cluster.js';
import { registerInternalRoutes } from './routes/internal.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerCatalogRoutes } from './routes/catalog.js';
import { registerMemoryProfileRoutes } from './routes/memory-profiles.js';
import { registerWeightsRoutes } from './routes/weights.js';
import { registerRebalancingRoutes } from './routes/rebalancing.js';
import { registerAuditHooks } from './utils/audit-log.js';
import { registerApiTokenHooks } from './utils/api-token-hook.js';
import { normalizeRequestId } from './utils/request-id.js';

export interface ServerDeps {
  config: Config;
  redis: Redis;
  db: DatabasePool;
  routes: RouteDeps;
  /** API-listener TLS material (PEM). Absent = plaintext, the development default. */
  tls?: { key: Buffer; cert: Buffer };
}

declare module 'fastify' {
  interface FastifyInstance {
    /**
     * Hijacked responses (e.g. SSE log streams) bypass Fastify's own connection tracking, so
     * `app.close()` never learns about them and graceful shutdown hangs waiting for a response
     * that will never end on its own. Routes that hijack register their raw response here.
     */
    hijackedResponses: Set<ServerResponse>;
  }
}

export async function buildServer(deps: ServerDeps) {
  const app = Fastify({
    logger: {
      level: deps.config.logLevel,
      transport:
        process.env['NODE_ENV'] !== 'production'
          ? { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss Z' } }
          : undefined,
    },
    // Adoption edge (#342): a valid inbound id is adopted, anything else replaced by a Uuid.
    // `requestIdHeader` is deliberately NOT set — Fastify would adopt the raw header before
    // `genReqId` runs, bypassing the validation/cap this exists to enforce.
    genReqId: (rawReq) => normalizeRequestId(rawReq.headers['x-request-id']) ?? crypto.randomUUID(),
    requestIdLogLabel: 'requestId',
    // API listener only (ADR-041): the admin factory below stays plaintext — it serves the
    // NetworkPolicy-restricted metrics/probe surface.
    ...(deps.tls ? { https: deps.tls } : {}),
  });

  app.decorate('hijackedResponses', new Set<ServerResponse>());

  app.setErrorHandler((error, request, reply) => {
    if (isBodyTooLarge(error)) {
      // The transport refused the body before any handler ran. On the import route answer the
      // contract's own 400 (an over-size document is a document error, not a 500); everywhere
      // else keep the 413 status but in the project's error envelope.
      if (request.method === 'POST' && request.url.startsWith('/api/v1/model-imports')) {
        const oversized = ControlPlaneError.importDocumentInvalid('too-large', [
          {
            index: -1,
            field: 'document',
            message:
              'request body exceeds the transport limit; a document may be at most ' +
              `${deps.config.modelImportMaxDocumentBytes} bytes`,
          },
        ]);
        return reply.code(400).send(oversized.toResponse());
      }
      return reply.code(413).send({ error: 'Request body too large', code: 'INVALID_REQUEST' });
    }

    if (isContentTypeParserClientError(error)) {
      const { statusCode, message } = error as { statusCode: number; message: string };
      request.log.warn({ err: error }, 'Rejected request');
      return reply.code(statusCode).send({ error: message, code: 'INVALID_REQUEST' });
    }

    if (error instanceof ControlPlaneError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }

    app.log.error({ err: error }, 'Unhandled error');
    return reply.code(500).send({
      error: 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
  });

  // Echo the id on every reply, error replies included: `setErrorHandler` sends through this
  // hook, so a 401/404/409 carries the same id the request was logged under (#342). Hijacked
  // SSE replies (`hijackedResponses`, model-log streams) bypass it — their headers are already
  // on the wire.
  app.addHook('onSend', (request, reply, payload, done) => {
    reply.header('x-request-id', request.id);
    done(null, payload);
  });

  // Before the auth hook: an audit context must exist before the token check can throw a 401,
  // and the 401 itself must still emit its line (#335).
  registerAuditHooks(app);

  // Shared API token (ADR-022), with the weights placement writes exempted for their own token
  // (ADR-042); the hook registers nothing when no token is configured.
  registerApiTokenHooks(app, deps.config);

  registerProbes(app, {
    redis: deps.redis,
    db: deps.db,
    leaderElection: deps.routes.leaderElection,
  });

  registerModelRoutes(app, deps.routes);
  registerModelLogRoutes(app, deps.routes);
  registerWorkerRoutes(app, deps.routes);
  registerClusterRoutes(app, deps.routes);
  registerInternalRoutes(app, deps.routes);
  registerNotificationRoutes(app, deps.routes);
  registerCatalogRoutes(app, deps.routes);
  registerMemoryProfileRoutes(app, deps.routes);
  registerWeightsRoutes(app, deps.routes);
  registerRebalancingRoutes(app, deps.routes, deps.routes.rebalancingSettings);

  return app;
}

/**
 * Fastify's content-type-parser body-limit rejection (`FST_ERR_CTP_BODY_TOO_LARGE`). It is thrown
 * before any handler runs, so only the error handler can shape its response.
 */
function isBodyTooLarge(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'FST_ERR_CTP_BODY_TOO_LARGE'
  );
}

/**
 * The content-type parser (or its media-type check) rejected the request before any handler ran:
 * an empty or malformed JSON body, a `Content-Length` mismatch, or a media type no parser accepts.
 * Gated on a 4xx `statusCode`, so the parser's programming-error codes keep the 500 fallback
 * (`FST_ERR_CTP_INVALID_PARSE_TYPE`, `FST_ERR_CTP_INVALID_HANDLER`) and a 413 keeps its own branch
 * (`isBodyTooLarge`). `FST_ERR_CTP_INSTANCE_ALREADY_STARTED` is a 400 that only registration-time
 * APIs throw, so a request can never reach here with it.
 */
function isContentTypeParserClientError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('FST_ERR_CTP_') &&
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  );
}

export interface AdminServerDeps {
  config: Config;
  redis: Redis;
  db: DatabasePool;
  leaderElection?: ProbesDeps['leaderElection'];
}

/**
 * The scrape/probe listener: `/metrics` plus the `/healthz` and `/readyz` the kubelet probes use.
 * Deliberately carries no audit hooks, no auth hook, no error handler and no API routes — its only
 * access control is the NetworkPolicy rule admitting the monitoring namespace. `leaderElection`
 * must be the same object `buildServer` got, so both listeners' `/readyz` verdicts agree.
 */
export async function buildAdminServer(deps: AdminServerDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: deps.config.logLevel } });
  registerProbes(app, {
    redis: deps.redis,
    db: deps.db,
    leaderElection: deps.leaderElection,
  });
  registerMetricsRoute(app);
  return app;
}
