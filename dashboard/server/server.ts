import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';

import type { Config } from './config.js';
import type { RouteDeps } from './routes/deps.js';
import { BffError, isClientDisconnect } from './errors.js';
import { authPlugin } from './plugins/auth.js';
import { registerProbes } from './health/probes.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerModelRoutes } from './routes/models.js';
import { registerModelLogRoutes } from './routes/model-logs.js';
import { registerInferenceRoutes } from './routes/inference.js';
import { registerWorkerRoutes } from './routes/workers.js';
import { registerClusterRoutes } from './routes/cluster.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerRepoStatsRoutes } from './routes/repo-stats.js';
import { registerMetricsRoutes } from './routes/metrics.js';
import { registerEventRoutes } from './routes/events.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerCatalogRoutes } from './routes/catalog.js';
import { registerMemoryProfileRoutes } from './routes/memory-profiles.js';
import { registerWeightsRoutes } from './routes/weights.js';
import { registerRebalancingRoutes } from './routes/rebalancing.js';
import { reqSerializer } from './log-redaction.js';
import { normalizeRequestId } from './request-context.js';

export interface ServerDeps {
  config: Config;
  routes: RouteDeps;
}

export async function buildServer(deps: ServerDeps) {
  const app = Fastify({
    logger: {
      level: deps.config.logLevel,
      transport:
        process.env['NODE_ENV'] !== 'production'
          ? { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss Z' } }
          : undefined,
      // Fastify's default `req` serializer logs the raw URL, which puts the deprecated
      // `?token=` SSE fallback into the access log (issue #269).
      serializers: { req: reqSerializer },
    },
    // Adoption edge (#342): adopt a valid inbound id, replace anything else with a Uuid.
    // `requestIdHeader` is deliberately NOT set — Fastify would adopt the browser header verbatim
    // before `genReqId` runs, bypassing this validation.
    genReqId: (rawReq) => normalizeRequestId(rawReq.headers['x-request-id']) ?? crypto.randomUUID(),
    requestIdLogLabel: 'requestId',
    trustProxy: true,
  });

  app.setErrorHandler((error, request, reply) => {
    if (isBodyTooLarge(error)) {
      // The transport refused the body before any route handler ran. For the import submission
      // answer the control plane's own document-error envelope; every other route keeps the 413
      // status in the project's envelope instead of a 500.
      if (request.method === 'POST' && request.url.startsWith('/api/model-imports')) {
        return reply.code(400).send({
          error: 'Import document is too large',
          code: 'IMPORT_DOCUMENT_INVALID',
          details: {
            reason: 'too-large',
            errors: [
              {
                index: -1,
                field: 'document',
                message: 'request body exceeds the transport limit',
              },
            ],
          },
        });
      }
      return reply.code(413).send({ error: 'Request body too large', code: 'INVALID_REQUEST' });
    }

    if (error instanceof BffError) {
      return reply.code(error.statusCode).send(error.toResponse());
    }

    if (isClientDisconnect(error)) {
      // A browser navigating away is routine, not a fault: nothing can reach that socket and
      // a 500 write on it is pointless. Log at info and return without touching the reply —
      // Fastify's error handler sends nothing when it gets undefined, so no write is attempted
      // on the dead socket and no "reply already sent" warn path is entered.
      request.log.info({ err: error }, 'Client disconnected before the upstream call completed');
      return;
    }

    app.log.error({ err: error }, 'Unhandled error');
    return reply.code(500).send({
      error: 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
  });

  // Echo the id on every reply — error and not-found replies included, since both send through
  // this hook (#342). Hijacked SSE replies never run it: their headers are already on the wire.
  app.addHook('onSend', (request, reply, payload, done) => {
    reply.header('x-request-id', request.id);
    done(null, payload);
  });

  await app.register(fastifyCookie);

  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
      },
    },
  });

  // Wire the app logger in now that it exists (the client is constructed before the app is).
  deps.routes.githubRepoStats.setLogger((msg) => app.log.debug(msg));

  // Auth plugin MUST be registered before routes
  await app.register(authPlugin, { config: deps.config });

  registerProbes(app, deps.routes);
  registerAuthRoutes(app, deps.config);
  registerModelRoutes(app, deps.routes);
  registerModelLogRoutes(app, deps.routes);
  registerInferenceRoutes(app, deps.routes);
  registerWorkerRoutes(app, deps.routes);
  registerClusterRoutes(app, deps.routes);
  registerConfigRoutes(app, deps.routes);
  registerRepoStatsRoutes(app, deps.routes);
  registerMetricsRoutes(app, deps.routes);
  registerEventRoutes(app, deps.routes);
  registerNotificationRoutes(app, deps.routes);
  registerCatalogRoutes(app, deps.routes);
  registerMemoryProfileRoutes(app, deps.routes);
  registerWeightsRoutes(app, deps.routes);
  registerRebalancingRoutes(app, deps.routes);

  // In production, serve the frontend SPA from dist/client/. SARDEENZ_CLIENT_DIR overrides the
  // resolved path — needed by e2e, which spawns this server from TS source (not the compiled
  // dist/server/ layout this default assumes), so the default `../client` guess doesn't resolve.
  const serverDir = dirname(fileURLToPath(import.meta.url));
  const clientDir = process.env['SARDEENZ_CLIENT_DIR'] ?? join(serverDir, '..', 'client');

  const serveStatic =
    process.env['NODE_ENV'] === 'production' || process.env['SARDEENZ_SERVE_STATIC'] === '1';

  if (serveStatic && existsSync(clientDir)) {
    await app.register(fastifyStatic, {
      root: clientDir,
      prefix: '/',
      wildcard: false,
    });

    // SPA fallback: serve index.html for non-API routes (client-side routing)
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'Not found', code: 'NOT_FOUND' });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}

/**
 * Fastify's content-type-parser body-limit rejection (`FST_ERR_CTP_BODY_TOO_LARGE`), thrown
 * before any route handler runs.
 */
function isBodyTooLarge(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'FST_ERR_CTP_BODY_TOO_LARGE'
  );
}
