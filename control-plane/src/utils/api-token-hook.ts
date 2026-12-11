import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

import type { Config } from '../config.js';
import { ControlPlaneError } from '../errors.js';
import { captureAssertedActor } from './audit-log.js';

/**
 * True for the weights placement write routes, which the shared `SARDEENZ_API_TOKEN` hook must
 * neither reject nor accept: they are authorised by the dedicated `SARDEENZ_WEIGHTS_API_TOKEN`
 * inside the route (ADR-042, D10). `POST` matches exactly the collection path (with or without a
 * trailing slash); `DELETE` matches any placement id.
 */
export function isWeightsWriteRequest(method: string, url: string): boolean {
  const path = url.split('?')[0] ?? '';
  if (method === 'POST') {
    return path === '/api/v1/weights/placements' || path === '/api/v1/weights/placements/';
  }
  if (method === 'DELETE') return path.startsWith('/api/v1/weights/placements/');
  return false;
}

/**
 * The shared-token `onRequest` hook for `/api/v1/*` (ADR-022). Registers nothing when no token is
 * configured — that absence is the dev escape hatch, not a conditional inside the hook. The
 * weights placement writes are skipped here and guarded by their own token in the route.
 */
export function registerApiTokenHooks(app: FastifyInstance, config: Config): void {
  if (!config.apiToken) return;
  const expectedBuf = Buffer.from(config.apiToken);
  app.addHook('onRequest', (request) => {
    if (!request.url.startsWith('/api/v1/')) return Promise.resolve();
    if (isWeightsWriteRequest(request.method, request.url)) return Promise.resolve();
    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      throw ControlPlaneError.unauthorized();
    }
    const tokenBuf = Buffer.from(authHeader.slice(7));
    if (tokenBuf.length !== expectedBuf.length || !timingSafeEqual(tokenBuf, expectedBuf)) {
      throw ControlPlaneError.unauthorized();
    }
    captureAssertedActor(request);
    return Promise.resolve();
  });
}
