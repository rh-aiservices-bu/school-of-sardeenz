/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
// @vitest-environment node
import { Headers } from 'undici';
import { RebalancingMode } from '@sardeenz/types';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  CONTROL_PLANE_RETRY_DELAYS_MS,
  CONTROL_PLANE_RETRY_PER_ATTEMPT_MS,
  ControlPlaneClient,
  perAttemptTimeoutMs,
  type ProxyResult,
} from '../../clients/control-plane.js';
import { ClientDisconnectedError } from '../../clients/upstream-signal.js';
import { BffError } from '../../errors.js';
import { runWithRequestContext, setActor, setRequestId } from '../../request-context.js';
import type { Config } from '../../config.js';

/**
 * The file's client retries with zero delays so every case stays sub-second; the production
 * schedule is asserted on its own below (`CONTROL_PLANE_RETRY_DELAYS_MS`).
 */
const ZERO_DELAYS = [0, 0, 0, 0] as const;

const RECOMMENDATION_ID = '11111111-1111-4111-8111-111111111111';

const mockConfig: Config = {
  listenAddr: '0.0.0.0',
  listenPort: 4000,
  logLevel: 'silent',
  controlPlaneUrl: 'http://cp.test',
  serviceCaPath: '',
  redisUrl: 'redis://localhost:6379',
  redisKeyPrefix: 'sardeenz',
  prometheusUrl: 'http://prom.test',
  prometheusBearerTokenPath: '',
  prometheusCaPath: '',
  prometheusTenantNamespace: '',
  inferenceUrl: 'http://inference.test',
  maxConcurrentInferenceRequestsPerUser: 4,
  upstreamTimeoutMs: 15_000,
  leaderRetryBudgetMs: 50_000,
  authMode: 'none',
  adminUsername: 'admin',
  adminPassword: '',
  jwtSecret: '',
  jwtExpirationHours: 8,
  oauthClientId: 'sardeenz',
  oauthClientSecret: '',
  oauthIssuerUrl: '',
  k8sApiUrl: '',
  namespace: 'sardeenz',
  controlPlaneApiToken: '',
  weightsApiToken: '',
  publicUrl: '',
  repoStatsUrl: '',
};

function makeFetchResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

/** A gateway's HTML error page: the status is real, the body is not the contract's JSON. */
function makeNonJsonResponse(status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () =>
      Promise.reject(new SyntaxError('Unexpected token < at position 0, "<html>" is not JSON')),
  } as Response;
}

/**
 * A fetch that accepts the request and never answers — the shape of a control plane that is
 * reachable at the TCP level but wedged. It rejects only when this client's own per-attempt
 * abort fires, which is exactly the failure the retry loop has to classify.
 */
function hangingFetch(onAttempt?: () => void): typeof fetch {
  // The BFF's tsconfig lib predates ES2024, so `Promise.withResolvers` is unavailable here.
  return (_url: unknown, init?: RequestInit) => {
    onAttempt?.();
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return; // never answers
      const fail = (): void => {
        // Preserve the abort reason instance: the client checks for its own timeout error.
        reject(signal.reason instanceof Error ? signal.reason : new Error('attempt aborted'));
      };
      if (signal.aborted) {
        fail();
        return;
      }
      signal.addEventListener('abort', fail, { once: true });
    });
  };
}

// Helpers to extract typed call args from fetch spy
const fetchSpy = vi.fn();

function firstCallUrl(): string {
  const firstCall = fetchSpy.mock.calls[0];
  if (!firstCall) return '';
  return String(firstCall[0]);
}

function firstCallInit(): RequestInit {
  const firstCall = fetchSpy.mock.calls[0];
  if (!firstCall || firstCall.length < 2) return {};
  return (firstCall[1] ?? {}) as RequestInit;
}

describe('ControlPlaneClient', () => {
  let client: ControlPlaneClient;

  beforeEach(() => {
    fetchSpy.mockReset();
    vi.stubGlobal('fetch', fetchSpy);
    client = new ControlPlaneClient(mockConfig, { delaysMs: ZERO_DELAYS });
  });

  describe('listModels', () => {
    it('returns status and data on success', async () => {
      const payload = { models: [{ modelName: 'test-model', state: 'ACTIVE' }] };
      fetchSpy.mockResolvedValue(makeFetchResponse(200, payload));

      const result = await client.listModels();

      expect(result.status).toBe(200);
      expect(result.data).toEqual(payload);
    });

    it('includes state query param when provided', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, { models: [] }));

      await client.listModels('ACTIVE');

      expect(firstCallUrl()).toContain('state=ACTIVE');
    });

    it('throws BffError when network fails', async () => {
      fetchSpy.mockRejectedValue(new Error('ECONNREFUSED'));

      await expect(client.listModels()).rejects.toBeInstanceOf(BffError);
    });

    it('thrown BffError has UPSTREAM_ERROR code and 502 status', async () => {
      fetchSpy.mockRejectedValue(new Error('network timeout'));

      try {
        await client.listModels();
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(BffError);
        const bffErr = err as BffError;
        expect(bffErr.code).toBe('UPSTREAM_ERROR');
        expect(bffErr.statusCode).toBe(502);
      }
    });
  });

  describe('getModel', () => {
    it('proxies to the correct path', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, { modelName: 'llama', state: 'ACTIVE' }));

      await client.getModel('llama');

      expect(firstCallUrl()).toBe('http://cp.test/api/v1/models/llama');
    });

    it('URL-encodes model names with special characters', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, {}));

      await client.getModel('meta-llama/Llama-3.1-8B');

      expect(firstCallUrl()).toContain(encodeURIComponent('meta-llama/Llama-3.1-8B'));
    });
  });

  describe('moveInstance', () => {
    it('encodes both path segments and sends the explicit target body', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(202, {}));
      await client.moveInstance('org/model', 'inst/a', {
        targetWorkerId: 'worker-2',
        targetDeviceIndices: [1],
      });
      expect(firstCallUrl()).toBe(
        'http://cp.test/api/v1/models/org%2Fmodel/instances/inst%2Fa/move',
      );
      expect(firstCallInit().method).toBe('POST');
      expect(firstCallInit().body).toBe(
        JSON.stringify({ targetWorkerId: 'worker-2', targetDeviceIndices: [1] }),
      );
    });
  });

  describe('rebalancing (ADR-045)', () => {
    it('getRebalancing GETs /api/v1/rebalancing', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, {}));
      await client.getRebalancing();
      expect(firstCallUrl()).toBe('http://cp.test/api/v1/rebalancing');
      expect(firstCallInit().method).toBe('GET');
    });

    it('setRebalancingMode PUTs { mode } with a JSON content type', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, {}));
      await client.setRebalancingMode(RebalancingMode.advisory);
      expect(firstCallUrl()).toBe('http://cp.test/api/v1/rebalancing/mode');
      expect(firstCallInit().method).toBe('PUT');
      expect(firstCallInit().body).toBe(JSON.stringify({ mode: 'advisory' }));
      expect((firstCallInit().headers as Record<string, string>)['Content-Type']).toBe(
        'application/json',
      );
    });

    it('applyRecommendation/dismissRecommendation POST the encoded path with no body', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, {}));
      await client.applyRecommendation('a/b');
      await client.dismissRecommendation('c d');
      const calls = fetchSpy.mock.calls as Array<[string, RequestInit]>;
      expect(calls[0]?.[0]).toBe('http://cp.test/api/v1/rebalancing/recommendations/a%2Fb/apply');
      expect(calls[1]?.[0]).toBe('http://cp.test/api/v1/rebalancing/recommendations/c%20d/dismiss');
      for (const [, init] of calls) {
        expect(init.method).toBe('POST');
        expect(init.body).toBeUndefined();
        expect(
          (init.headers as Record<string, string> | undefined)?.['Content-Type'],
        ).toBeUndefined();
      }
    });

    it('setRebalancingMode returns 503 DATABASE_ERROR without retrying', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(503, { error: 'db', code: 'DATABASE_ERROR' }));
      const result = await client.setRebalancingMode(RebalancingMode.off);
      expect(result.status).toBe(503);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('applyRecommendation retries 503 NOT_LEADER', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeFetchResponse(503, { error: 'x', code: 'NOT_LEADER' }))
        .mockResolvedValueOnce(makeFetchResponse(202, {}));
      const result = await client.applyRecommendation('11111111-1111-4111-8111-111111111111');
      expect(result.status).toBe(202);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('browseWeights', () => {
    it('lists the weights root with no path query', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, { root: '/weights', entries: [] }));

      await client.browseWeights();

      expect(firstCallUrl()).toBe('http://cp.test/api/v1/weights');
      expect(firstCallInit().method).toBe('GET');
    });

    it('URL-encodes the relative path query', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, { entries: [] }));

      await client.browseWeights('org-a/model x');

      expect(firstCallUrl()).toBe(
        `http://cp.test/api/v1/weights?path=${encodeURIComponent('org-a/model x')}`,
      );
    });
  });

  describe('deployModel', () => {
    it('sends POST with body', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(202, { modelName: 'test', state: 'PENDING' }));

      const body = {
        modelName: 'test',
        runnerType: 'vllm',
        modelPath: '/models/test',
        requiredMemory: 8192,
        tensorParallel: 1,
        pinned: false,
      };
      await client.deployModel(body);

      expect(firstCallInit().method).toBe('POST');
      expect(firstCallInit().body).toBe(JSON.stringify(body));
    });

    it('sets JSON content-type on bodied requests', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(202, {}));

      await client.deployModel({ modelName: 'test' });

      expect(firstCallInit().headers).toEqual({ 'Content-Type': 'application/json' });
    });
  });

  describe('deleteModel', () => {
    it('sends DELETE without a body or JSON content-type', async () => {
      // Regression: a JSON content-type on a bodyless request trips Fastify's
      // default parser (FST_ERR_CTP_EMPTY_JSON_BODY) on the control plane.
      fetchSpy.mockResolvedValue(makeFetchResponse(200, {}));

      await client.deleteModel('meta-llama/Llama-3.1-8B');

      expect(firstCallUrl()).toContain(encodeURIComponent('meta-llama/Llama-3.1-8B'));
      expect(firstCallInit().method).toBe('DELETE');
      expect(firstCallInit().body).toBeUndefined();
      expect(firstCallInit().headers).toBeUndefined();
    });

    it('adds the explicit force query without adding a request body', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(202, {}));

      await client.deleteModel('stalled/model', true);

      expect(firstCallUrl()).toContain(`${encodeURIComponent('stalled/model')}?force=true`);
      expect(firstCallInit().method).toBe('DELETE');
      expect(firstCallInit().body).toBeUndefined();
    });
  });

  describe('updateModel', () => {
    it('sends the replacement configuration with PUT', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, {}));
      const body = { runnerType: 'vllm', modelPath: '/weights/m', requiredMemory: 1 };

      await client.updateModel('org/model', body);

      expect(firstCallUrl()).toContain(encodeURIComponent('org/model'));
      expect(firstCallInit().method).toBe('PUT');
      expect(firstCallInit().body).toBe(JSON.stringify(body));
    });
  });

  describe('stopModel', () => {
    it('adds the force query for a failed-runtime reset', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(202, {}));

      await client.stopModel('org/model', true);

      expect(firstCallUrl()).toContain(`${encodeURIComponent('org/model')}/stop?force=true`);
      expect(firstCallInit().method).toBe('POST');
    });
  });

  describe('uninstallRunner', () => {
    it('accepts a successful 204 response without trying to parse JSON', async () => {
      const json = vi.fn(() => Promise.reject(new SyntaxError('Unexpected end of JSON input')));
      fetchSpy.mockResolvedValue({ ok: true, status: 204, json });

      await expect(client.uninstallRunner('vllm-0.21')).resolves.toEqual({
        status: 204,
        data: undefined,
      });
      expect(json).not.toHaveBeenCalled();
    });
  });

  describe('isHealthy', () => {
    it('returns true when /healthz responds ok', async () => {
      fetchSpy.mockResolvedValue({ ok: true });

      const result = await client.isHealthy();

      expect(result).toBe(true);
    });

    it('returns false when /healthz responds with error status', async () => {
      fetchSpy.mockResolvedValue({ ok: false });

      const result = await client.isHealthy();

      expect(result).toBe(false);
    });

    it('returns false on network error', async () => {
      fetchSpy.mockRejectedValue(new Error('ECONNREFUSED'));

      const result = await client.isHealthy();

      expect(result).toBe(false);
    });

    it('passes a timeout signal and reports unhealthy when the probe hangs', async () => {
      // Emulate real fetch: a hung request rejects with the signal's abort reason.
      // (Promise.withResolvers is not in the ES2022 lib this project typechecks against.)
      fetchSpy.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener(
              'abort',
              () =>
                reject(
                  init.signal?.reason instanceof Error ? init.signal.reason : new Error('aborted'),
                ),
              { once: true },
            );
          }),
      );
      const slowClient = new ControlPlaneClient({ ...mockConfig, upstreamTimeoutMs: 30 });

      await expect(slowClient.isHealthy()).resolves.toBe(false);
      expect(firstCallInit().signal).toBeInstanceOf(AbortSignal);
    });
  });

  describe('upstream signal', () => {
    it('request() composes the provided signal with its per-attempt timeout', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, { models: [] }));
      const controller = new AbortController();

      await client.request('GET', '/api/v1/models', undefined, controller.signal);

      // The caller's signal still governs the call; the per-attempt controller is raced with it
      // so a single attempt can time out and be retried (#329).
      const composed = firstCallInit().signal as AbortSignal;
      expect(composed).toBeInstanceOf(AbortSignal);
      expect(composed.aborted).toBe(false);
      controller.abort();
      expect(composed.aborted).toBe(true);
    });

    it('request() without a caller signal still bounds each attempt', async () => {
      // The model-logs route streams through proxyRequest without a signal (that path stays
      // untimed); request() always applies its own per-attempt bound.
      fetchSpy.mockResolvedValue(makeFetchResponse(200, { models: [] }));

      await client.listModels();

      expect(firstCallInit().signal).toBeInstanceOf(AbortSignal);
    });

    it('proxyRequest() with a signal passes it through', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, {}));
      const controller = new AbortController();

      await client.proxyRequest('GET', '/api/v1/models', undefined, controller.signal);

      expect(firstCallInit().signal).toBe(controller.signal);
    });

    it('request() maps a TimeoutError abort to 504 UPSTREAM_TIMEOUT', async () => {
      fetchSpy.mockRejectedValue(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      );

      await expect(client.request('GET', '/api/v1/models')).rejects.toMatchObject({
        statusCode: 504,
        code: 'UPSTREAM_TIMEOUT',
        details: { service: 'control-plane' },
      });
    });

    it('request() rethrows ClientDisconnectedError untouched', async () => {
      const reason = new ClientDisconnectedError();
      fetchSpy.mockRejectedValue(reason);

      await expect(client.request('GET', '/api/v1/models')).rejects.toBe(reason);
    });
  });

  describe('leader-aware retry (#329, ADR-037)', () => {
    /** The undici dispatcher each fetch call carried, in order. */
    function dispatchers(): Array<{ closed: boolean } | undefined> {
      return fetchSpy.mock.calls.map(
        (call) => (call[1] as { dispatcher?: { closed: boolean } } | undefined)?.dispatcher,
      );
    }

    function notLeaderResponse(): Response {
      return makeFetchResponse(503, {
        error: 'This replica is not the leader',
        code: 'NOT_LEADER',
      });
    }

    /**
     * An answer that takes real time on the fake clock: `make` is evaluated when the request goes
     * out and its response arrives `delayMs` later. The abort wiring mirrors `hangingFetch`, so a
     * per-attempt timeout rejects with the client's own timer error while the answer is in flight —
     * which is what lets a case prove that an attempt's ceiling was large enough to receive it.
     */
    function delayedFetch(
      delayMs: number,
      make: () => Response,
      onAttempt?: () => void,
    ): (url: unknown, init?: RequestInit) => Promise<Response> {
      return (_url, init) => {
        onAttempt?.();
        const answer = make();
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          const timer = setTimeout(() => resolve(answer), delayMs);
          const fail = (): void => {
            clearTimeout(timer);
            reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
          };
          if (signal?.aborted) {
            fail();
            return;
          }
          signal?.addEventListener('abort', fail, { once: true });
        });
      };
    }

    it('retries a 503 NOT_LEADER, on a fresh dispatcher', async () => {
      fetchSpy
        .mockResolvedValueOnce(notLeaderResponse())
        .mockResolvedValueOnce(makeFetchResponse(200, { models: [] }));

      const result: ProxyResult = await client.listModels();

      expect(result.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [first, second] = dispatchers();
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      // No keep-alive socket to a non-leader replica can be reused by the retry.
      expect(first).not.toBe(second);
      expect(first?.closed).toBe(true);
    });

    it('serves a delayed leader answer after the first two scheduled waits', async () => {
      // The production schedule, driven by a fake clock: a leaderless survivor answers
      // NOT_LEADER until it acquires the Lease, so the second and third attempts must land 2 s
      // and then 5 s later — not back-to-back. A zero-delay retry burns all five attempts and
      // resolves inside the first advance, so the intermediate assertions below (exactly two
      // calls, still pending, clock at the first delay) are what make this a regression pin for
      // the #329 round-1 finding rather than a restatement of it.
      vi.useFakeTimers();
      try {
        fetchSpy
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(makeFetchResponse(200, { models: [] }));
        const productionClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 60_000,
        });

        const started = Date.now();
        let settled = false;
        const pending = productionClient.listModels().then((result) => {
          settled = true;
          return result;
        });

        // First scheduled wait only: the second attempt has gone out on a fresh dispatcher and
        // the third is still sleeping through the 5 s slot.
        await vi.advanceTimersByTimeAsync(CONTROL_PLANE_RETRY_DELAYS_MS[0]);
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(settled).toBe(false);
        expect(Date.now() - started).toBe(CONTROL_PLANE_RETRY_DELAYS_MS[0]);

        // Second scheduled wait: the answer arrives exactly then, not earlier.
        await vi.advanceTimersByTimeAsync(CONTROL_PLANE_RETRY_DELAYS_MS[1]);
        const result = await pending;

        expect(result.status).toBe(200);
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(Date.now() - started).toBe(
          CONTROL_PLANE_RETRY_DELAYS_MS[0] + CONTROL_PLANE_RETRY_DELAYS_MS[1],
        );
      } finally {
        vi.useRealTimers();
      }
    });

    /**
     * The shipped defect (#447): four attempts admitted by a 20 s budget stop at 17 s, inside a
     * hard kill's ≤40 s leaderless window. Both halves of the contrast are asserted — the opted-in
     * leader-gated call survives the burst, the plain call still stops at 17 s.
     */
    it('survives a 30 s refusal burst on a leader-gated call, and still stops at 20 s elsewhere', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 20_000,
          leaderRetryBudgetMs: 50_000,
        });
        const started = Date.now();
        // The schedule has no attempt at 30 s, so "after 30 s" means the first one past it: the
        // fifth, at 37 s.
        fetchSpy.mockImplementation(() =>
          Promise.resolve(
            Date.now() - started < 30_000
              ? notLeaderResponse()
              : makeFetchResponse(202, { id: RECOMMENDATION_ID }),
          ),
        );

        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID);
        for (const delay of CONTROL_PLANE_RETRY_DELAYS_MS) {
          await vi.advanceTimersByTimeAsync(delay);
        }
        const result = await pending;

        expect(result.status).toBe(202);
        expect(fetchSpy).toHaveBeenCalledTimes(5);
        expect(Date.now() - started).toBe(37_000);

        fetchSpy.mockClear();
        fetchSpy.mockImplementation(() => Promise.resolve(notLeaderResponse()));
        const plainPending = leaderClient.listModels();
        await vi.advanceTimersByTimeAsync(37_000);
        const plain = await plainPending;

        expect(plain).toMatchObject({ status: 503, data: { code: 'NOT_LEADER' } });
        expect(fetchSpy).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
      }
    });

    it('gives a late fifth attempt its full ceiling inside the default leader budget', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 20_000,
          leaderRetryBudgetMs: 50_000,
        });
        fetchSpy
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockImplementation(hangingFetch());

        const started = Date.now();
        let failedAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then(
          () => undefined,
          (error: unknown) => {
            failedAt = Date.now() - started;
            return error;
          },
        );
        await vi.advanceTimersByTimeAsync(45_000);
        const error = await pending;

        // 37 s of delays plus the full 5 s ceiling. Any budget of 43 000 ms or more keeps that
        // ceiling (45 000 and the 50 000 default both do); a 40 000 ms budget clamps this attempt
        // to 2 s (39 s) and a 38 000 ms one to the 50 ms floor (37.05 s). The assertion pins the
        // ceiling, not the default's size.
        expect(error).toMatchObject({ statusCode: 504, code: 'UPSTREAM_TIMEOUT' });
        expect(fetchSpy).toHaveBeenCalledTimes(5);
        expect(failedAt).toBe(42_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('reaches a leader answer 500 ms into the final attempt with its full ceiling', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 20_000,
          leaderRetryBudgetMs: 50_000,
        });
        const started = Date.now();
        const starts: number[] = [];
        // The pair stays leaderless past the schedule's last slot (37 s) and past the 40 s a hard
        // kill can leave it; this leader is elected at 44.5 s and needs 500 ms to answer, so the
        // final attempt must keep a real ceiling — a 50 ms one would be cut here, not answered.
        fetchSpy.mockImplementation((url: unknown, init?: RequestInit) => {
          const at = Date.now() - started;
          starts.push(at);
          if (at < 44_000) return Promise.resolve(notLeaderResponse());
          return delayedFetch(500, () => makeFetchResponse(202, { id: RECOMMENDATION_ID }))(
            url,
            init,
          );
        });

        let settledAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then((value) => {
          settledAt = Date.now() - started;
          return value;
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const result = await pending;

        // Five scheduled attempts, then exactly one final one: 50 000 − 5 000 − 1 000 ms.
        expect(result.status).toBe(202);
        expect(starts).toEqual([0, 2_000, 7_000, 17_000, 37_000, 44_000]);
        expect(settledAt).toBeGreaterThanOrEqual(44_000);
        expect(settledAt).toBeLessThanOrEqual(50_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns the residual NOT_LEADER bound by the leader budget, after one final attempt', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 20_000,
          leaderRetryBudgetMs: 50_000,
        });
        const started = Date.now();
        const starts: number[] = [];
        fetchSpy.mockImplementation(() => {
          starts.push(Date.now() - started);
          return Promise.resolve(notLeaderResponse());
        });

        let settledAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then((value) => {
          settledAt = Date.now() - started;
          return value;
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const result = await pending;

        // The refusal stays the upstream envelope, machine-readable for the browser. A loop that
        // kept retrying adds a seventh attempt; a schedule-only loop stops at the fifth (37 s).
        expect(result).toMatchObject({ status: 503, data: { code: 'NOT_LEADER' } });
        expect(starts).toEqual([0, 2_000, 7_000, 17_000, 37_000, 44_000]);
        expect(settledAt).toBe(44_000);
        expect(settledAt).toBeLessThanOrEqual(50_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('still issues an attempt past 40 s when every refusal takes 1.5 s', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 20_000,
          leaderRetryBudgetMs: 50_000,
        });
        const started = Date.now();
        const starts: number[] = [];
        fetchSpy.mockImplementation(
          delayedFetch(1_500, notLeaderResponse, () => {
            starts.push(Date.now() - started);
          }),
        );

        let settledAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then((value) => {
          settledAt = Date.now() - started;
          return value;
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const result = await pending;

        // Four 1.5 s refusals leave 23 s spent, where the 20 s delay still fits a 50 s budget: the
        // fifth attempt goes out at 43 s, past the 40 s hard-kill bound, and refuses at 44.5 s with
        // 5.5 s left. That is the clamped final attempt — immediately, with a 4.5 s ceiling — and
        // its refusal is the residual answer at 46 s.
        // The final attempt's `setTimeout(0)` costs the fake clock 1 ms, so the last start is
        // asserted as a window, not a tick.
        expect(starts.slice(0, 5)).toEqual([0, 3_500, 10_000, 21_500, 43_000]);
        expect(starts.at(-1)).toBeGreaterThanOrEqual(44_500);
        expect(starts.at(-1)).toBeLessThan(44_600);
        expect(result).toMatchObject({ status: 503, data: { code: 'NOT_LEADER' } });
        expect(settledAt).toBeGreaterThanOrEqual(46_000);
        expect(settledAt).toBeLessThanOrEqual(50_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('issues a clamped final attempt when a slow fifth refusal leaves under 6 s', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 20_000,
          leaderRetryBudgetMs: 50_000,
        });
        const started = Date.now();
        const starts: number[] = [];
        // 625 ms refusals put the fifth attempt at 39.5 s; that one is slow to answer too, so its
        // refusal arrives at 44.25 s with 5.75 s of budget left — less than a full 5 s ceiling plus
        // the 1 s margin. The leader was elected at 40 s and answers 500 ms into the final attempt.
        fetchSpy.mockImplementation((url: unknown, init?: RequestInit) => {
          const at = Date.now() - started;
          starts.push(at);
          if (at >= 44_250) {
            return delayedFetch(500, () => makeFetchResponse(202, { id: RECOMMENDATION_ID }))(
              url,
              init,
            );
          }
          if (at >= 39_500) return delayedFetch(4_750, notLeaderResponse)(url, init);
          return delayedFetch(625, notLeaderResponse)(url, init);
        });

        let settledAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then((value) => {
          settledAt = Date.now() - started;
          return value;
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const result = await pending;

        // The final attempt is admitted on the floor plus margin, goes out at once (the remainder
        // cannot fund a wait) and gets the 4.75 s the clamp allows — enough for the leader's answer.
        expect(result.status).toBe(202);
        expect(starts.slice(0, 5)).toEqual([0, 2_625, 8_250, 18_875, 39_500]);
        // The invariant, not a tick: an attempt after the 40 s election and before the budget ends.
        expect(starts.at(-1)).toBeGreaterThanOrEqual(40_000);
        expect(starts.at(-1)).toBeLessThan(50_000);
        expect(settledAt).toBeGreaterThanOrEqual(44_000);
        expect(settledAt).toBeLessThan(50_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('never exceeds the leader budget when a slow schedule lands the fifth attempt at 49 s', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 20_000,
          leaderRetryBudgetMs: 50_000,
        });
        const started = Date.now();
        const starts: number[] = [];
        fetchSpy.mockImplementation(
          delayedFetch(3_000, notLeaderResponse, () => {
            starts.push(Date.now() - started);
          }),
        );

        let failedAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then(
          () => undefined,
          (error: unknown) => {
            failedAt = Date.now() - started;
            return error;
          },
        );
        await vi.advanceTimersByTimeAsync(60_000);
        const error = await pending;

        // A bound pin, not a coverage proof: the 20 s delay is admitted at exactly its margin, so the
        // fifth attempt starts at 49 s with only the 50 ms floor left; the client's own timer cuts
        // off whatever this fixture scripts (3 s), exactly as it would cut off a real answer. The
        // point is that the loop stops at its budget, not that this shape recovers anything.
        expect(starts).toEqual([0, 5_000, 13_000, 26_000, 49_000]);
        expect(error).toMatchObject({ statusCode: 504, code: 'UPSTREAM_TIMEOUT' });
        expect(failedAt).toBe(49_050);
        expect(failedAt).toBeLessThanOrEqual(50_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('times out a hung final attempt inside the leader budget', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 20_000,
          leaderRetryBudgetMs: 50_000,
        });
        const started = Date.now();
        let finalStart: number | undefined;
        fetchSpy
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockImplementation(
            hangingFetch(() => {
              finalStart = Date.now() - started;
            }),
          );

        let failedAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then(
          () => undefined,
          (error: unknown) => {
            failedAt = Date.now() - started;
            return error;
          },
        );
        await vi.advanceTimersByTimeAsync(60_000);
        const error = await pending;

        // The final attempt starts at 44 s and burns the whole 5 s ceiling, which is the point:
        // a floor-ceiling attempt would have timed out 50 ms after it went out.
        expect(error).toMatchObject({ statusCode: 504, code: 'UPSTREAM_TIMEOUT' });
        expect(fetchSpy).toHaveBeenCalledTimes(6);
        expect(finalStart).toBe(44_000);
        expect(failedAt).toBe(49_000);
        expect((failedAt ?? 0) - (finalStart ?? 0)).toBe(CONTROL_PLANE_RETRY_PER_ATTEMPT_MS);
      } finally {
        vi.useRealTimers();
      }
    });

    it('gives no final attempt to a gateway failure on the same opted-in call', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient({
          ...mockConfig,
          upstreamTimeoutMs: 20_000,
          leaderRetryBudgetMs: 50_000,
        });
        fetchSpy
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(makeFetchResponse(502, { error: 'bad gateway' }))
          .mockResolvedValue(makeFetchResponse(202, { id: RECOMMENDATION_ID }));

        const started = Date.now();
        let settledAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then((value) => {
          settledAt = Date.now() - started;
          return value;
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const result = await pending;

        // The fourth attempt is a gateway failure: the 20 s delay does not fit at 17 s, and the 3 s
        // of hard budget left still admit a clamped final attempt (the floor plus margin). Only the
        // class keeps the loop from taking it, so the stub's 202 is never consumed.
        expect(result).toMatchObject({ status: 502 });
        expect(fetchSpy).toHaveBeenCalledTimes(4);
        expect(settledAt).toBe(17_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('gives no final attempt to a gateway failure while the hard budget still has room', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient(
          { ...mockConfig, upstreamTimeoutMs: 20_000, leaderRetryBudgetMs: 50_000 },
          { delaysMs: [2000, 5000] },
        );
        // Two refusals exhaust this short schedule at 7 s, where the 20 s hard budget still has
        // 13 s — ample for a clamped final attempt. The third attempt is a gateway failure, so only
        // its class keeps the loop from taking that room.
        fetchSpy
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(makeFetchResponse(502, { error: 'bad gateway' }))
          .mockResolvedValue(makeFetchResponse(202, { id: RECOMMENDATION_ID }));

        const started = Date.now();
        let settledAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then((value) => {
          settledAt = Date.now() - started;
          return value;
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const result = await pending;

        // Exactly the three attempts the schedule allows: a class-blind final branch would sleep
        // 13 000 − 6 000 = 7 000 ms more and consume the 202 at 14 000 ms, still inside 20 000.
        expect(result).toMatchObject({ status: 502 });
        expect(fetchSpy).toHaveBeenCalledTimes(3);
        expect(settledAt).toBe(7_000);
        expect(settledAt).toBeLessThanOrEqual(20_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('returns the residual NOT_LEADER when a scheduled delay no longer fits the budget', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient(
          { ...mockConfig, upstreamTimeoutMs: 20_000, leaderRetryBudgetMs: 50_000 },
          { delaysMs: [2000, 5000, 10000, 20000, 30000] },
        );
        fetchSpy.mockImplementation(() => Promise.resolve(notLeaderResponse()));

        const started = Date.now();
        let settledAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then((value) => {
          settledAt = Date.now() - started;
          return value;
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const result = await pending;

        // A 30 s delay does not fit the 13 s left at 37 s, so it is not taken: the final attempt is
        // issued at 44 s instead and its refusal stays the upstream envelope, machine-readable for
        // the browser.
        expect(result).toMatchObject({ status: 503, data: { code: 'NOT_LEADER' } });
        expect(fetchSpy).toHaveBeenCalledTimes(6);
        expect(settledAt).toBe(44_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('lets only the not-leader class spend the leader budget', async () => {
      vi.useFakeTimers();
      try {
        const leaderClient = new ControlPlaneClient(
          { ...mockConfig, upstreamTimeoutMs: 20_000, leaderRetryBudgetMs: 50_000 },
          { delaysMs: [2000, 5000, 10000, 5000, 5000] },
        );
        fetchSpy
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(notLeaderResponse())
          .mockResolvedValueOnce(makeFetchResponse(502, { error: 'bad gateway' }))
          .mockResolvedValueOnce(makeFetchResponse(200, { id: RECOMMENDATION_ID }));

        const started = Date.now();
        let settledAt: number | undefined;
        const pending = leaderClient.applyRecommendation(RECOMMENDATION_ID).then((value) => {
          settledAt = Date.now() - started;
          return value;
        });
        await vi.advanceTimersByTimeAsync(60_000);
        const result = await pending;

        // The fifth attempt is a gateway failure, so its next delay is judged against the 20 s
        // budget: were the class ignored, 5 s would fit the leader deadline and a sixth attempt
        // would go out at 27 s.
        expect(result).toMatchObject({ status: 502 });
        expect(fetchSpy).toHaveBeenCalledTimes(5);
        expect(settledAt).toBe(22_000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('surfaces 409 recommendation-not-proposed when a committed attempt is retried', async () => {
      fetchSpy
        .mockRejectedValueOnce(new Error('read ECONNRESET'))
        .mockResolvedValueOnce(
          makeFetchResponse(409, {
            error: 'recommendation is not proposed',
            code: 'INVALID_STATE',
            details: { reason: 'recommendation-not-proposed' },
          }),
        )
        .mockResolvedValueOnce(makeFetchResponse(200, { id: RECOMMENDATION_ID }));

      const result = await client.applyRecommendation(RECOMMENDATION_ID);

      expect(result).toMatchObject({
        status: 409,
        data: { details: { reason: 'recommendation-not-proposed' } },
      });
      // A terminal answer is handed back, not retried: the third stub is never consumed.
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('does not retry a 503 DATABASE_ERROR on a leader-gated route', async () => {
      fetchSpy.mockResolvedValue(
        makeFetchResponse(503, { error: 'db down', code: 'DATABASE_ERROR' }),
      );

      const result = await client.applyRecommendation(RECOMMENDATION_ID);

      // The class is NOT_LEADER, not "any 503": nothing was stored, so the operator must see it.
      expect(result).toMatchObject({ status: 503, data: { code: 'DATABASE_ERROR' } });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('retries a transport failure (connection reset)', async () => {
      fetchSpy
        .mockRejectedValueOnce(new Error('read ECONNRESET'))
        .mockResolvedValueOnce(makeFetchResponse(200, { models: [] }));

      const result = await client.listModels();

      expect(result.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('retries a 502 from a dead endpoint', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeFetchResponse(502, { error: 'bad gateway' }))
        .mockResolvedValueOnce(makeFetchResponse(200, { models: [] }));

      await expect(client.listModels()).resolves.toMatchObject({ status: 200 });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('retries a 504 from an intermediary', async () => {
      fetchSpy
        .mockResolvedValueOnce(makeFetchResponse(504, { error: 'gateway timeout' }))
        .mockResolvedValueOnce(makeFetchResponse(200, { models: [] }));

      await expect(client.listModels()).resolves.toMatchObject({ status: 200 });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('returns a 400 and a 409 immediately — work may already have happened', async () => {
      for (const status of [400, 409]) {
        fetchSpy.mockClear();
        fetchSpy.mockResolvedValue(makeFetchResponse(status, { error: 'nope' }));

        const result = await client.listModels();

        expect(result.status).toBe(status);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      }
    });

    it('does not retry a 503 with any other code', async () => {
      fetchSpy.mockResolvedValue(
        makeFetchResponse(503, { error: 'overloaded', code: 'OVERLOADED' }),
      );

      const result = await client.listModels();

      expect(result).toMatchObject({ status: 503 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('does not retry once the caller has aborted, and keeps the disconnect classification', async () => {
      const reason = new ClientDisconnectedError();
      const controller = new AbortController();
      fetchSpy.mockImplementationOnce(() => {
        controller.abort(reason);
        return Promise.resolve(notLeaderResponse());
      });

      await expect(
        client.request('GET', '/api/v1/models', undefined, controller.signal),
      ).rejects.toBe(reason);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('keeps the caller-timeout classification when the budget dies between attempts', async () => {
      const controller = new AbortController();
      fetchSpy.mockImplementationOnce(() => {
        controller.abort(new DOMException('timeout', 'TimeoutError'));
        return Promise.resolve(notLeaderResponse());
      });

      await expect(
        client.request('GET', '/api/v1/models', undefined, controller.signal),
      ).rejects.toMatchObject({ statusCode: 504, code: 'UPSTREAM_TIMEOUT' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('clamps retries to the caller budget and returns the last upstream answer', async () => {
      // 1.5 s of budget cannot fit a 2 s delay plus the margin, so the 502 is handed back.
      const tightClient = new ControlPlaneClient(
        { ...mockConfig, upstreamTimeoutMs: 1500 },
        { delaysMs: CONTROL_PLANE_RETRY_DELAYS_MS },
      );
      fetchSpy.mockResolvedValue(makeFetchResponse(502, { error: 'bad gateway' }));

      const started = Date.now();
      const result = await tightClient.listModels();

      expect(result).toMatchObject({ status: 502 });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(Date.now() - started).toBeLessThan(1500);
    });

    it('carries the shared retry schedule the proxy mirrors', () => {
      expect(CONTROL_PLANE_RETRY_DELAYS_MS).toEqual([2000, 5000, 10000, 20000]);
      expect(CONTROL_PLANE_RETRY_DELAYS_MS.length + 1).toBe(5);
      expect(CONTROL_PLANE_RETRY_PER_ATTEMPT_MS).toBe(5000);
    });

    it('clamps the per-attempt timer below the caller budget, never above the ceiling', () => {
      expect(perAttemptTimeoutMs(30_000, CONTROL_PLANE_RETRY_PER_ATTEMPT_MS)).toBe(5000);
      // 1.5 s of budget leaves 0.5 s for the attempt, so the caller's own timeout cannot fire at
      // the same instant as this client's timer and steal the classification.
      expect(perAttemptTimeoutMs(1500, CONTROL_PLANE_RETRY_PER_ATTEMPT_MS)).toBe(500);
      // A spent budget still issues a real attempt instead of a zero-length timer.
      expect(perAttemptTimeoutMs(200, CONTROL_PLANE_RETRY_PER_ATTEMPT_MS)).toBe(50);
    });

    it('hands back a residual 503 NOT_LEADER unchanged when the budget is spent', async () => {
      fetchSpy.mockImplementation(() => Promise.resolve(notLeaderResponse()));

      const result = await client.listModels();

      expect(result).toMatchObject({ status: 503, data: { code: 'NOT_LEADER' } });
      expect(fetchSpy).toHaveBeenCalledTimes(ZERO_DELAYS.length + 1);
    });

    it('exhausts to 504 UPSTREAM_TIMEOUT when attempts time out with no upstream answer', async () => {
      // The pre-#329 shape for an upstream that never replies, and the honest label for it: a
      // spent budget must not surface as a 502 "non-JSON response" that blames a malformed body
      // nobody ever wrote.
      const timingOutClient = new ControlPlaneClient(mockConfig, {
        delaysMs: ZERO_DELAYS,
        perAttemptMs: 10,
      });
      fetchSpy.mockImplementation(hangingFetch());

      await expect(timingOutClient.listModels()).rejects.toMatchObject({
        statusCode: 504,
        code: 'UPSTREAM_TIMEOUT',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(ZERO_DELAYS.length + 1);
    });

    it('exhausts to 502 unreachable on a non-JSON gateway reply, not a non-JSON-body claim', async () => {
      fetchSpy.mockImplementation(() => Promise.resolve(makeNonJsonResponse(504)));

      await expect(client.listModels()).rejects.toMatchObject({
        statusCode: 502,
        code: 'UPSTREAM_ERROR',
        message: 'Control plane unreachable',
        details: { status: 504 },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(ZERO_DELAYS.length + 1);
    });

    it('leaves the streaming primitive single-shot and untimed', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, {}));

      await client.proxyRequest('GET', '/api/v1/models');

      const init = firstCallInit() as RequestInit & { dispatcher?: unknown };
      expect(init.signal).toBeUndefined();
      expect(init.dispatcher).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('actor forwarding', () => {
    it('adds the actor headers to a mutating request inside a request context', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(202, {}));

      await runWithRequestContext(async () => {
        setActor('alice', ['admin', 'viewer']);
        setRequestId('req-1');
        return client.deployModel({ modelName: 'llama-3' });
      });

      const headers = firstCallInit().headers as Record<string, string>;
      expect(headers['X-Sardeenz-Actor']).toBe('alice');
      expect(headers['X-Sardeenz-Actor-Roles']).toBe('admin,viewer');
      expect(headers['x-request-id']).toBe('req-1');
      // the existing token/content-type assembly survives the merge
      expect(headers['Content-Type']).toBe('application/json');
    });

    it('omits the roles header when the verified user has no roles', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(202, {}));

      await runWithRequestContext(async () => {
        setActor('bob', []);
        return client.deployModel({ modelName: 'llama-3' });
      });

      const headers = firstCallInit().headers as Record<string, string>;
      expect(headers['X-Sardeenz-Actor']).toBe('bob');
      expect(headers['X-Sardeenz-Actor-Roles']).toBeUndefined();
    });

    it('forwards the request id but not the actor headers on a GET', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, { models: [] }));

      await runWithRequestContext(async () => {
        setActor('alice', ['admin']);
        setRequestId('req-1');
        return client.listModels();
      });

      // #342: reads correlate too now; a read has no acting user, so the actor stays non-GET.
      const headers = firstCallInit().headers as Record<string, string>;
      expect(headers['x-request-id']).toBe('req-1');
      expect(headers['X-Sardeenz-Actor']).toBeUndefined();
      expect(headers['X-Sardeenz-Actor-Roles']).toBeUndefined();
    });

    it('adds no headers at all to a GET outside a request context', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(200, { models: [] }));

      await client.listModels();

      expect(firstCallInit().headers).toBeUndefined();
    });

    it('sends x-request-id without an actor header when no actor was asserted', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(202, {}));

      // AUTH_MODE=none, and any unauthenticated path: a request id exists, no verified actor.
      await runWithRequestContext(async () => {
        setRequestId('req-none');
        return client.deployModel({ modelName: 'llama-3' });
      });

      const headers = firstCallInit().headers as Record<string, string>;
      expect(headers['x-request-id']).toBe('req-none');
      expect(headers['X-Sardeenz-Actor']).toBeUndefined();
      expect(headers['X-Sardeenz-Actor-Roles']).toBeUndefined();
    });

    it('adds no actor header outside a request context', async () => {
      fetchSpy.mockResolvedValue(makeFetchResponse(202, {}));

      await client.deployModel({ modelName: 'llama-3' });

      const headers = firstCallInit().headers as Record<string, string>;
      expect(headers['X-Sardeenz-Actor']).toBeUndefined();
      expect(headers['Content-Type']).toBe('application/json');
    });

    it('keeps concurrent request contexts isolated', async () => {
      let releaseFirst: () => void = () => {};
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      fetchSpy
        .mockImplementationOnce(async () => {
          await firstGate;
          return makeFetchResponse(202, {});
        })
        .mockImplementationOnce(() => Promise.resolve(makeFetchResponse(202, {})));

      const first = runWithRequestContext(async () => {
        setActor('alice', ['admin']);
        return client.deployModel({ modelName: 'a' });
      });
      const second = runWithRequestContext(async () => {
        setActor('bob', ['admin-readonly']);
        return client.deployModel({ modelName: 'b' });
      });
      await second;
      releaseFirst();
      await first;

      const firstInit = fetchSpy.mock.calls[0]?.[1] as RequestInit;
      const secondInit = fetchSpy.mock.calls[1]?.[1] as RequestInit;
      expect((firstInit.headers as Record<string, string>)['X-Sardeenz-Actor']).toBe('alice');
      expect((secondInit.headers as Record<string, string>)['X-Sardeenz-Actor']).toBe('bob');
    });
  });
});

describe('ControlPlaneClient weights placement token split', () => {
  const placementConfig: Config = {
    ...mockConfig,
    controlPlaneApiToken: 'shared-secret',
    weightsApiToken: 'weights-secret',
  };

  beforeEach(() => {
    fetchSpy.mockReset();
    vi.stubGlobal('fetch', fetchSpy);
    fetchSpy.mockResolvedValue(makeFetchResponse(202, {}));
  });

  const authorization = (): string | null => {
    const headers = firstCallInit().headers;
    return headers ? new Headers(headers as Record<string, string>).get('authorization') : null;
  };

  it('weights-token-sent-only-on-placement sends the weights token on writes only', async () => {
    const client = new ControlPlaneClient(placementConfig, { delaysMs: ZERO_DELAYS });

    await client.startWeightsPlacement({ reference: 'oras://r/x@sha256:a', name: 'm' });
    expect(authorization()).toBe('Bearer weights-secret');

    fetchSpy.mockClear();
    await client.cancelWeightsPlacement('placement-1');
    expect(authorization()).toBe('Bearer weights-secret');

    fetchSpy.mockClear();
    await client.listWeightsPlacements();
    expect(authorization()).toBe('Bearer shared-secret');

    fetchSpy.mockClear();
    await client.getWeightsProvenance('org/model');
    expect(authorization()).toBe('Bearer shared-secret');
  });

  it('placement-methods-hit-the-contract-paths', async () => {
    const client = new ControlPlaneClient(placementConfig, { delaysMs: ZERO_DELAYS });

    await client.startWeightsPlacement({ reference: 'oras://r/x@sha256:a', name: 'm' });
    expect(firstCallUrl()).toBe('http://cp.test/api/v1/weights/placements');
    expect(firstCallInit().method).toBe('POST');
    expect(firstCallInit().body).toBe(
      JSON.stringify({ reference: 'oras://r/x@sha256:a', name: 'm' }),
    );

    fetchSpy.mockClear();
    await client.listWeightsPlacements();
    expect(firstCallUrl()).toBe('http://cp.test/api/v1/weights/placements');

    fetchSpy.mockClear();
    await client.getWeightsPlacement('placement/1');
    expect(firstCallUrl()).toBe(
      `http://cp.test/api/v1/weights/placements/${encodeURIComponent('placement/1')}`,
    );

    fetchSpy.mockClear();
    await client.cancelWeightsPlacement('placement/1');
    expect(firstCallUrl()).toBe(
      `http://cp.test/api/v1/weights/placements/${encodeURIComponent('placement/1')}`,
    );
    expect(firstCallInit().method).toBe('DELETE');

    fetchSpy.mockClear();
    await client.getWeightsProvenance('org-a/model x');
    expect(firstCallUrl()).toBe(
      `http://cp.test/api/v1/weights/provenance?path=${encodeURIComponent('org-a/model x')}`,
    );
  });

  it('no-token-no-authorization-header never sends an empty bearer', async () => {
    const client = new ControlPlaneClient(
      { ...mockConfig, controlPlaneApiToken: '', weightsApiToken: '' },
      { delaysMs: ZERO_DELAYS },
    );

    await client.startWeightsPlacement({ reference: 'oras://r/x@sha256:a', name: 'm' });

    expect(authorization()).toBeNull();
  });
});

describe('ControlPlaneClient text mode (model export)', () => {
  let localClient: InstanceType<typeof ControlPlaneClient>;
  beforeEach(() => {
    fetchSpy.mockReset();
    vi.stubGlobal('fetch', fetchSpy);
    localClient = new ControlPlaneClient(mockConfig, { delaysMs: ZERO_DELAYS });
  });
  it('requestText returns status, contentType and body', async () => {
    const text = 'kind: SardeenzModelList';
    const spy = fetchSpy as never;
    (spy as unknown as { mockResolvedValue(v: unknown): void }).mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve(text),
      json: () => Promise.resolve(JSON.parse('{}')),
      headers: new Headers({ 'content-type': 'application/yaml; charset=utf-8' }),
    } as unknown as Response);

    const res = await localClient.requestText('GET', '/api/v1/model-export?format=yaml');
    expect(res).toEqual({
      status: 200,
      contentType: 'application/yaml; charset=utf-8',
      body: text,
    });
    expect(firstCallUrl()).toContain('/api/v1/model-export');
  });

  it('requestText retries a 503 NOT_LEADER and returns the later body', async () => {
    const yaml = 'kind: SardeenzModelList';

    fetchSpy
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        text: () => Promise.resolve(JSON.stringify({ code: 'NOT_LEADER' })),
        json: () => Promise.resolve({ code: 'NOT_LEADER' }),
        headers: new Headers({ 'content-type': 'application/json' }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: () => Promise.resolve(yaml),
        json: () => Promise.resolve({}),
        headers: new Headers({ 'content-type': 'application/yaml' }),
      } as unknown as Response);

    const res = await localClient.requestText('GET', '/api/v1/model-export?format=yaml');
    expect(res.body).toBe(yaml);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('requestText hands back a residual NOT_LEADER text once the budget is spent', async () => {
    const body = JSON.stringify({ code: 'NOT_LEADER' });
    fetchSpy.mockResolvedValue({
      ok: false,
      status: 503,
      text: () => Promise.resolve(body),
      json: () => Promise.resolve(JSON.parse(body)),
      headers: new Headers({ 'content-type': 'application/json' }),
    } as unknown as Response);

    const res = await localClient.requestText('GET', '/api/v1/model-export?format=yaml');
    expect(res.status).toBe(503);
    expect(res.body).toBe(body);
  });

  it('request is unchanged for JSON', async () => {
    const payload = { models: [{ modelName: 'm1' }] };
    fetchSpy.mockResolvedValue(makeFetchResponse(200, payload));
    const result = await localClient.listModels();
    expect(result).toEqual({ status: 200, data: payload });
  });
});
