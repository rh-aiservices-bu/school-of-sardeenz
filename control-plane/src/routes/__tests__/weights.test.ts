// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { WeightsManifestHintsFormat, type ControlPlaneComponents } from '@sardeenz/types';

import { registerWeightsRoutes } from '../weights.js';
import { ControlPlaneError } from '../../errors.js';
import { registerApiTokenHooks } from '../../utils/api-token-hook.js';
import { registerAuditHooks } from '../../utils/audit-log.js';
import type { Config } from '../../config.js';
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

describe('weights placement routes', () => {
  const SHARED_TOKEN = 'shared-token';
  const WEIGHTS_TOKEN = 'weights-token';
  const REFERENCE = `oras://registry.example/org/repo:tag@sha256:${'b'.repeat(64)}`;
  const PLACED_STATUS = {
    id: 'placed-1',
    name: 'model-a',
    reference: REFERENCE,
    state: 'PLACED',
    percentComplete: 100,
    startedAt: '2026-12-01T00:00:00.000Z',
    finishedAt: '2026-12-01T00:01:00.000Z',
  };

  interface BuildOptions {
    apiToken?: string;
    weightsApiToken?: string;
    isLeader?: boolean;
  }

  const buildApp = async (options: BuildOptions = {}) => {
    const config = {
      apiToken: options.apiToken ?? SHARED_TOKEN,
      weightsApiToken: options.weightsApiToken ?? WEIGHTS_TOKEN,
      weightsPlacementTimeoutSecs: 3600,
    };
    const placement = {
      list: vi.fn(() => Promise.resolve([PLACED_STATUS])),
      get: vi.fn((id: string) =>
        Promise.resolve(id === PLACED_STATUS.id ? PLACED_STATUS : undefined),
      ),
      start: vi.fn((input: { reference: string; name: string; actor: string }) =>
        Promise.resolve({
          id: 'new-1',
          name: input.name,
          reference: input.reference,
          state: 'PULLING',
          percentComplete: 1,
          startedAt: '2026-12-01T00:00:00.000Z',
        }),
      ),
      cancel: vi.fn((id: string) => {
        if (id === 'terminal') {
          return Promise.reject(
            ControlPlaneError.weightsPlacementRejected('model-a', 'placement-terminal'),
          );
        }
        if (id !== PLACED_STATUS.id) {
          return Promise.reject(ControlPlaneError.weightsPlacementNotFound(id));
        }
        return Promise.resolve({ ...PLACED_STATUS, state: 'CANCELLED' });
      }),
      readProvenance: vi.fn((path: string) => {
        if (path === 'missing') throw ControlPlaneError.weightsProvenanceNotFound(path);
        return Promise.resolve({
          reference: REFERENCE,
          digest: `sha256:${'a'.repeat(64)}`,
          actor: 'alice',
          placedAt: '2026-12-01T00:00:00.000Z',
        });
      }),
    };
    const app = Fastify({ logger: false });
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof ControlPlaneError) {
        return reply.code(error.statusCode).send(error.toResponse());
      }
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(500).send({ error: message, code: 'INTERNAL_ERROR' });
    });
    // Both hooks: the audit boot guard proves the two write routes are tabled, and the shared
    // hook proves the token split.
    registerAuditHooks(app);
    registerApiTokenHooks(app, config as unknown as Config);
    registerWeightsRoutes(app, {
      config,
      weightsBrowser: { list: vi.fn(() => Promise.resolve(ROOT_LISTING)) },
      weightsPlacement: placement,
      leaderElection: { isLeader: options.isLeader ?? true },
    } as unknown as RouteDeps);
    app.get('/api/v1/models', async (_request, reply) => reply.code(200).send({ models: [] }));
    await app.ready();
    return { app, placement };
  };

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it('shared-token-cannot-place refuses the shared token on the write route', async () => {
    const { app, placement } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/weights/placements',
      headers: bearer(SHARED_TOKEN),
      payload: { reference: REFERENCE, name: 'model-a' },
    });

    expect(res.statusCode).toBe(401);
    expect(placement.start).not.toHaveBeenCalled();
    await app.close();
  });

  it('weights-token-places accepts a placement and records the asserted actor', async () => {
    const { app, placement } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/weights/placements',
      headers: { ...bearer(WEIGHTS_TOKEN), 'x-sardeenz-actor': 'alice' },
      payload: { reference: REFERENCE, name: 'model-a' },
    });

    expect(res.statusCode).toBe(202);
    expect(res.json<{ state: string }>().state).toBe('PULLING');
    expect(placement.start).toHaveBeenCalledWith({
      reference: REFERENCE,
      name: 'model-a',
      actor: 'alice',
    });
    await app.close();
  });

  it('audit-line-records-what-was-placed carries the name and reference in the audit params', async () => {
    const { app } = await buildApp();
    const infoSpy = vi.spyOn(app.log, 'info');

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/weights/placements',
      headers: { ...bearer(WEIGHTS_TOKEN), 'x-sardeenz-actor': 'alice' },
      payload: { reference: REFERENCE, name: 'model-a' },
    });
    await app.close();

    expect(res.statusCode).toBe(202);
    const line = infoSpy.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((entry) => entry['audit'] === true);
    // The audit stream outlives the process-local status store, so the line names the artifact.
    expect(line).toMatchObject({
      action: 'startWeightsPlacement',
      actor: 'alice',
      target: {},
      params: { name: 'model-a', reference: REFERENCE },
    });
  });

  it('weights-token-cannot-read-anything-else is refused on other routes', async () => {
    const { app } = await buildApp();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/models',
      headers: bearer(WEIGHTS_TOKEN),
    });

    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('missing-weights-token-config-503 refuses every placement when no weights token is set', async () => {
    const { app, placement } = await buildApp({ weightsApiToken: '' });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/weights/placements',
      headers: bearer(WEIGHTS_TOKEN),
      payload: { reference: REFERENCE, name: 'model-a' },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json<{ code: string; error: string }>()).toMatchObject({
      code: 'PLACEMENT_FAILED',
      error: 'Weights placement failed: weights placement is not configured',
    });
    expect(placement.start).not.toHaveBeenCalled();
    await app.close();
  });

  it('not-leader-503 refuses submit and cancel on a follower', async () => {
    const { app } = await buildApp({ isLeader: false });

    const post = await app.inject({
      method: 'POST',
      url: '/api/v1/weights/placements',
      headers: bearer(WEIGHTS_TOKEN),
      payload: { reference: REFERENCE, name: 'model-a' },
    });
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/v1/weights/placements/${PLACED_STATUS.id}`,
      headers: bearer(WEIGHTS_TOKEN),
    });

    expect(post.statusCode).toBe(503);
    expect(post.json<{ code: string }>().code).toBe('NOT_LEADER');
    expect(del.statusCode).toBe(503);
    expect(del.json<{ code: string }>().code).toBe('NOT_LEADER');
    await app.close();
  });

  it('unknown-id-404 reports a status this replica does not know', async () => {
    const { app } = await buildApp();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/weights/placements/unknown',
      headers: bearer(SHARED_TOKEN),
    });

    expect(res.statusCode).toBe(404);
    expect(res.json<{ code: string }>().code).toBe('WEIGHTS_PLACEMENT_NOT_FOUND');
    await app.close();
  });

  it('delete-terminal-409 refuses to cancel a finished placement', async () => {
    const { app } = await buildApp();

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/weights/placements/terminal',
      headers: bearer(WEIGHTS_TOKEN),
    });

    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string; details: { reason: string } }>()).toMatchObject({
      code: 'INVALID_STATE',
      details: { reason: 'placement-terminal' },
    });
    await app.close();
  });

  it('bad-body-400 refuses a body without string reference and name', async () => {
    const { app, placement } = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/weights/placements',
      headers: bearer(WEIGHTS_TOKEN),
      payload: { reference: 42, name: 'model-a' },
    });

    expect(res.statusCode).toBe(400);
    expect(placement.start).not.toHaveBeenCalled();
    await app.close();
  });

  it('provenance-missing-path-400 requires a single non-empty path', async () => {
    const { app } = await buildApp();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/weights/provenance',
      headers: bearer(SHARED_TOKEN),
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('provenance-404-passthrough keeps "no provenance" a 404', async () => {
    const { app } = await buildApp();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/weights/provenance?path=missing',
      headers: bearer(SHARED_TOKEN),
    });

    expect(res.statusCode).toBe(404);
    expect(res.json<{ code: string }>().code).toBe('WEIGHTS_PROVENANCE_NOT_FOUND');
    await app.close();
  });

  it('list-and-get-return-statuses for the shared read token', async () => {
    const { app } = await buildApp();

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/weights/placements',
      headers: bearer(SHARED_TOKEN),
    });
    const one = await app.inject({
      method: 'GET',
      url: `/api/v1/weights/placements/${PLACED_STATUS.id}`,
      headers: bearer(SHARED_TOKEN),
    });

    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([PLACED_STATUS]);
    expect(one.statusCode).toBe(200);
    expect(one.json()).toEqual(PLACED_STATUS);
    await app.close();
  });
});
