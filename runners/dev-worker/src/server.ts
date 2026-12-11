import Fastify from 'fastify';
import type { FastifyRequest } from 'fastify';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { registerRunnerRoutes } from './routes/runners.js';
import { registerLogRoutes } from './routes/logs.js';
import type { EntrypointAllowlist } from './entrypoint-allowlist.js';
import type { RunnerManager } from './runner-manager.js';
import { normalizeRequestId, REQUEST_ID_HEADER } from './request-id.js';

export function createServer(
  runnerManager: RunnerManager,
  token: string,
  entrypointAllowlist: EntrypointAllowlist,
) {
  const server = Fastify({ logger: false });

  // Correlation (#342). Registered before the auth hook so a 401 is correlated too, and it only
  // logs for requests that *arrived* with an id: the control plane polls the runner registry on
  // every reconciliation tick, and those calls have no client request behind them.
  const inbound = new WeakMap<FastifyRequest, string>();
  server.addHook('onRequest', (request, reply) => {
    const id = normalizeRequestId(request.headers[REQUEST_ID_HEADER]) ?? randomUUID();
    reply.header(REQUEST_ID_HEADER, id);
    if (typeof request.headers[REQUEST_ID_HEADER] === 'string') inbound.set(request, id);
    return Promise.resolve();
  });
  server.addHook('onResponse', (request, reply) => {
    const id = inbound.get(request);
    if (id) {
      // Same `[worker] …` shape as runner-manager.ts; `logger: false` is deliberate.
      console.log(
        `[worker] ${request.method} ${request.url} -> ${reply.statusCode} requestId=${id}`,
      );
    }
    return Promise.resolve();
  });

  if (token) {
    const expectedBuf = Buffer.from(token);
    server.addHook('onRequest', (request, reply) => {
      if (request.url === '/healthz') return Promise.resolve();
      const authHeader = request.headers.authorization;
      if (!authHeader?.startsWith('Bearer ')) {
        return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
      }
      const tokenBuf = Buffer.from(authHeader.slice(7));
      if (tokenBuf.length !== expectedBuf.length || !timingSafeEqual(tokenBuf, expectedBuf)) {
        return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' });
      }
      return Promise.resolve();
    });
  }

  registerRunnerRoutes(server, runnerManager, entrypointAllowlist);
  registerLogRoutes(server, runnerManager);

  server.get('/healthz', async (_req, reply) => {
    return reply.status(200).send({ status: 'ok' });
  });

  return server;
}
