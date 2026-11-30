// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { WeightsManifestHintsFormat, type ControlPlaneComponents } from '@sardeenz/types';

import { registerWeightsRoutes } from '../weights.js';
import { ControlPlaneError } from '../../errors.js';
import type { RouteDeps } from '../deps.js';

type WeightsListing = ControlPlaneComponents['schemas']['WeightsListing'];

const ROOT_LISTING: WeightsListing = {
  root: '/weights',
  path: '/weights',
  relativePath: '',
  entries: [
    {
      name: 'org-a',
      relativePath: 'org-a',
      path: '/weights/org-a',
      isModelDir: true,
      sizeBytes: 4096,
      fileCount: 3,
      sizeCapped: false,
      manifestHints: {
        format: WeightsManifestHintsFormat.safetensors,
        sharded: false,
        hasConfig: true,
        hasTokenizer: false,
      },
    },
  ],
};

describe('GET /api/v1/weights', () => {
  let app: FastifyInstance;
  let list: Mock;

  beforeEach(async () => {
    list = vi.fn(() => Promise.resolve(ROOT_LISTING));
    app = Fastify({ logger: false });
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof ControlPlaneError) {
        return reply.code(error.statusCode).send(error.toResponse());
      }
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(500).send({ error: message, code: 'INTERNAL_ERROR' });
    });
    registerWeightsRoutes(app, { weightsBrowser: { list } } as unknown as RouteDeps);
    await app.ready();
  });

  it('returns the service listing unchanged', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/weights' });

    expect(res.statusCode).toBe(200);
    expect(res.json<WeightsListing>()).toEqual(ROOT_LISTING);
    expect(list).toHaveBeenCalledWith('');
  });

  it('passes the relative path query to the service', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/weights?path=org-a' });

    expect(res.statusCode).toBe(200);
    expect(list).toHaveBeenCalledWith('org-a');
  });

  it('rejects a repeated path query instead of forwarding an array', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/weights?path=a&path=b' });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string; error: string }>()).toMatchObject({
      code: 'INVALID_REQUEST',
      error: 'path must be a single string',
    });
    expect(list).not.toHaveBeenCalled();
  });

  it('maps an escape refusal to 400', async () => {
    list.mockRejectedValue(
      ControlPlaneError.invalidRequest('Path escapes the weights root: ../etc'),
    );

    const res = await app.inject({ method: 'GET', url: '/api/v1/weights?path=../etc' });

    expect(res.statusCode).toBe(400);
    expect(res.json<{ code: string }>().code).toBe('INVALID_REQUEST');
  });

  it('returns an empty listing for a missing root', async () => {
    list.mockResolvedValue({
      root: '/weights',
      path: '/weights',
      relativePath: '',
      entries: [],
    } satisfies WeightsListing);

    const res = await app.inject({ method: 'GET', url: '/api/v1/weights' });

    expect(res.statusCode).toBe(200);
    expect(res.json<WeightsListing>().entries).toEqual([]);
  });
});
