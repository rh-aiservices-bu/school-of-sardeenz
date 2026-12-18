import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Agent } from 'undici';

import type { Config } from '../config.js';
import { controlPlaneUsesTls, effectiveLeaderRetryBudgetMs } from '../config.js';
import type { ControlPlaneComponents } from '@sardeenz/types';
import { BffError, rethrowUpstreamAbort } from '../errors.js';
import { getActor, getActorRoles, getRequestId } from '../request-context.js';

export interface ProxyResult {
  status: number;
  data: unknown;
}

/** A buffered upstream answer whose body must stay text (the model export document). */
export interface TextResponse {
  status: number;
  contentType: string;
  body: string;
}

/**
 * Delays applied after every retryable failure — the same schedule for a `503 NOT_LEADER`, a
 * `502`/`504` and a transport error. A follower answers before doing any work, but a leaderless
 * pair keeps refusing until the survivor acquires the Lease, so a zero-delay retry would only
 * burn the attempt budget inside a leaderless window.
 *
 * This schedule is written once per language and mirrored in the proxy's wake trigger (ADR-037):
 * the first attempt is immediate, then these delays (attempts at 0, 2, 7, 17 and 37 s). The
 * **delays** stay a code constant on purpose — no environment variable and no shared module across
 * the two components; the **budget** they are admitted against is a knob:
 * `SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS` for every call, and `SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS` for
 * the `not-leader` class on the two leader-gated rebalancing mutations (#447).
 *
 * The schedule alone cannot cover the window it exists for: its last attempt lands at 37 s, while
 * a hard kill leaves the pair leaderless for up to 40 s (30 s lease + one 10 s renew tick), and a
 * slow refusal pushes the last scheduled attempt past that window only by accident. So on a
 * leader-gated call a `not-leader` refusal is retried until the leader budget is nearly spent:
 * every scheduled delay that still fits is used, and then **one clamped final attempt** is issued
 * whenever at least `MIN_ATTEMPT_MS` plus the margin remains — as late as the remainder funds and
 * no later. Its ceiling is whatever `perAttemptTimeoutMs` allows from the remainder: the full 5 s
 * when the schedule ended at 37 s (the attempt starts at 44 s at the 50 s default), a clamped
 * ~4.75 s when a slow fifth attempt refused at 44.25 s and the attempt must go out at once, down to
 * the 50 ms floor when the remainder is nearly gone. So the loop keeps trying past the 40 s
 * leaderless bound for as long as the budget lasts, but it cannot promise that every election
 * inside the budget is answered: a 44 s final attempt can itself be refused before a 44.5 s
 * election, and a very late one can be left too little ceiling to receive an answer. That final
 * attempt is the last one — a second refusal is the residual `NOT_LEADER` the browser sees — and
 * the total wait on those two calls cannot exceed the leader budget (50 s by default), because both
 * the delay and the ceiling are computed from what remains.
 *
 * The costs of that split are deliberate, not accidents. Each attempt's ceiling is
 * `max(50 ms, min(CONTROL_PLANE_RETRY_PER_ATTEMPT_MS, remaining − RETRY_BUDGET_MARGIN_MS))`. A hung
 * upstream that hangs from the first attempt surfaces `504 UPSTREAM_TIMEOUT` at ≤22 s
 * instead of ≤19 s. The retry class is unchanged: only `not-leader` may spend the leader budget,
 * while a transport failure, `502` or `504` on the same opted-in call still exhausts at
 * `upstreamTimeoutMs`. Six attempts instead of four also lower "every attempt landed on the
 * follower" from 1/16 to 1/64 under independent per-connection balancing, which narrows unlucky
 * balancing but cannot remove it. ADR-037 decision 4 carries the per-client numbers and the
 * requirement that the ingress read timeout in front of the BFF exceed this budget.
 */
export const CONTROL_PLANE_RETRY_DELAYS_MS: readonly number[] = [2000, 5000, 10000, 20000];

/** Ceiling for one attempt; shortened to the caller's remaining budget. */
export const CONTROL_PLANE_RETRY_PER_ATTEMPT_MS = 5000;

/** A retry only starts when at least this much of the caller's budget remains after its delay. */
const RETRY_BUDGET_MARGIN_MS = 1000;

/** Floor for one attempt, so an already-spent budget still issues a real request. */
const MIN_ATTEMPT_MS = 50;

/**
 * Per-attempt timeout: the ceiling, clamped to the caller's remaining budget **minus** the retry
 * margin. The margin keeps this client's per-attempt timer from firing at the same instant as the
 * caller's own `upstreamTimeoutMs` signal, which would make a hung upstream race between the two
 * classifications; the attempt always times out first, so the retry loop owns the decision (and a
 * spent budget still ends in `504 UPSTREAM_TIMEOUT`). Mirrors the proxy's `per_attempt_timeout`.
 */
export function perAttemptTimeoutMs(remainingMs: number, ceilingMs: number): number {
  return Math.max(MIN_ATTEMPT_MS, Math.min(ceilingMs, remainingMs - RETRY_BUDGET_MARGIN_MS));
}

/** Test seam: the production schedule is 2–37 s long, so tests inject faster delays. */
export interface ControlPlaneRetryPolicy {
  delaysMs?: readonly number[] | undefined;
  perAttemptMs?: number | undefined;
}

/** Per-call retry options. Only the two leader-gated rebalancing mutations opt in (ADR-037). */
export interface ControlPlaneRequestOptions {
  readonly leaderGated?: boolean;
}

const LEADER_GATED: ControlPlaneRequestOptions = { leaderGated: true };

/** Abort reason for a timeout this client applied to one attempt (not the caller's budget). */
class UpstreamAttemptTimeoutError extends Error {
  constructor() {
    super('control plane attempt timed out');
    this.name = 'UpstreamAttemptTimeoutError';
  }
}

/** True for the control plane's retryable refusal: `503 { code: "NOT_LEADER" }`. */
function isNotLeaderBody(data: unknown): boolean {
  if (typeof data !== 'object' || data === null) return false;
  return 'code' in data && data.code === 'NOT_LEADER';
}

/** Retry classes the loop distinguishes. Only `not-leader` claimed nothing and may extend past
 *  `upstreamTimeoutMs`; `transport` and `gateway` stay on the caller's original budget. */
type RetryClass = 'not-leader' | 'transport' | 'gateway';

/** What one attempt produced: an answer to return, or a retryable failure. */
type AttemptOutcome<R> = { kind: 'response'; result: R } | { kind: 'retry'; retry: Retryable<R> };

/** Decode one response body; `notLeader` feeds the 503 retry classification. */
type Decoder<R> = (res: Response) => Promise<{ result: R; notLeader: boolean }>;

/**
 * A retryable failure, and what the caller gets if the budget runs out: either the last upstream
 * answer (handed back unchanged, so a residual `NOT_LEADER` still reaches the browser
 * machine-readable) or, when no answer was ever produced, a terminal `BffError` — the union makes
 * "retry with neither" impossible. `class` decides which deadline the *retry admission* is judged
 * against on a leader-gated call.
 */
type Retryable<R> =
  | { readonly lastResponse: R; readonly error: null; readonly class: RetryClass }
  | { readonly lastResponse: null; readonly error: BffError; readonly class: RetryClass };

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Parses every certificate in the bundle so a corrupt CA fails at construction (ADR-041 decision
 * 4: read once at startup, fail loudly) instead of as a per-request `502 UPSTREAM_ERROR`.
 *
 * `tls.createSecureContext({ ca })` is not a validator on Node 22 — it silently skips PEM it
 * cannot parse, so a garbage bundle would pass. `X509Certificate` runs the same OpenSSL parse as
 * `tls.connect` and throws `ERR_OSSL_*` for a malformed block or a bundle with none.
 */
function assertCaBundleParses(ca: string): void {
  const blocks = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  if (blocks.length === 0) {
    throw new Error('bundle contains no certificate block');
  }
  for (const block of blocks) {
    void new X509Certificate(block);
  }
}

export class ControlPlaneClient {
  private readonly baseUrl: string;
  private readonly token: string;
  /** ADR-042: sent only on the weights placement write calls (submit/cancel). */
  private readonly weightsApiToken: string;
  private readonly upstreamTimeoutMs: number;
  /** Already max'd against `upstreamTimeoutMs` at construction (#447). */
  private readonly leaderBudgetMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly retryPerAttemptMs: number;
  /** undici connect options for the TLS hop; undefined in plaintext mode. */
  private readonly connect?: { ca: string };
  /** Long-lived TLS dispatcher for the paths that must not open a per-attempt pool
   *  (`/healthz`, the model-log SSE stream). Absent in plaintext mode. */
  private readonly tlsDispatcher?: Agent;

  constructor(config: Config, retry: ControlPlaneRetryPolicy = {}) {
    this.baseUrl = config.controlPlaneUrl;
    this.token = config.controlPlaneApiToken;
    this.weightsApiToken = config.weightsApiToken;
    this.upstreamTimeoutMs = config.upstreamTimeoutMs;
    this.leaderBudgetMs = effectiveLeaderRetryBudgetMs(config);
    this.retryDelaysMs = retry.delaysMs ?? CONTROL_PLANE_RETRY_DELAYS_MS;
    this.retryPerAttemptMs = retry.perAttemptMs ?? CONTROL_PLANE_RETRY_PER_ATTEMPT_MS;

    // TLS material is read once, at construction (ADR-041: rotation is a rollout restart). The
    // bundle is a trust input, so a missing one fails here rather than degrading to system roots.
    if (controlPlaneUsesTls(config)) {
      if (!config.serviceCaPath) {
        throw new Error(
          'SARDEENZ_CONTROL_PLANE_URL is https:// but SARDEENZ_SERVICE_CA_PATH is empty ' +
            '(no system-root fallback)',
        );
      }
      let ca: string;
      try {
        ca = readFileSync(config.serviceCaPath, 'utf8');
      } catch (cause) {
        throw new Error(
          `Failed to read SARDEENZ_SERVICE_CA_PATH (${config.serviceCaPath}): ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
        );
      }
      // Parse at load, not first use: a corrupt bundle is a startup error (ADR-041 decision 4),
      // never a per-request 502 from a dispatcher that cannot build a trust store.
      try {
        assertCaBundleParses(ca);
      } catch (cause) {
        throw new Error(
          `Failed to parse SARDEENZ_SERVICE_CA_PATH (${config.serviceCaPath}): ${
            cause instanceof Error ? cause.message : String(cause)
          }`,
        );
      }
      // The URL host is the verification name: the shipped manifests dial the namespaced FQDN,
      // which the service-serving certificate carries as a SAN (ADR-041, decision 3).
      this.connect = { ca };
      this.tlsDispatcher = new Agent({ connect: this.connect });
    }
  }

  async proxyRequest(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    dispatcher?: Agent,
    tokenOverride?: string,
  ): Promise<Response> {
    // Default to the long-lived TLS dispatcher: the model-log SSE stream calls this method
    // directly, and a plaintext-only default would 502 every log stream under TLS (ADR-041).
    const effectiveDispatcher = dispatcher ?? this.tlsDispatcher;
    const url = `${this.baseUrl}${path}`;
    const init: RequestInit = { method };
    // Only send a JSON content-type when there is actually a body. Setting it on
    // bodyless requests (DELETE, sleep/wake, etc.) trips Fastify's default JSON
    // parser with FST_ERR_CTP_EMPTY_JSON_BODY on the control plane.
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const bearer = tokenOverride ?? this.token;
    if (bearer) {
      const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
      headers['Authorization'] = `Bearer ${bearer}`;
      init.headers = headers;
    }
    // Forward the identity the BFF verified so the control plane can attribute the action
    // (#335), and the request id for BFF↔control-plane correlation (#342). The two are
    // independent: the actor headers stay non-GET only — a read has no acting user — while the
    // request id goes on every method, so read paths, the SSE log stream and error responses
    // correlate too. With `AUTH_MODE=none`, or on any unauthenticated path, there is no actor but
    // correlation still works; the control plane then records `actor: "service"`.
    const requestId = getRequestId();
    const actor = method !== 'GET' ? getActor() : undefined;
    if (actor !== undefined || requestId !== undefined) {
      const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
      if (actor !== undefined) {
        headers['X-Sardeenz-Actor'] = actor;
        const roles = getActorRoles();
        if (roles) headers['X-Sardeenz-Actor-Roles'] = roles.join(',');
      }
      if (requestId !== undefined) headers['x-request-id'] = requestId;
      init.headers = headers;
    }
    // No timeout here on purpose: the model-logs route streams through this method and must
    // stay untimed. Buffered callers pass a composed signal from `request()`'s call sites.
    if (signal) {
      init.signal = signal;
    }
    // undici's `dispatcher` is not part of the DOM RequestInit type; spreading it into an
    // `object`-typed value sidesteps TypeScript's excess-property check without a cast (same
    // pattern as clients/prometheus.ts).
    const initWithDispatcher: object = effectiveDispatcher
      ? { ...init, dispatcher: effectiveDispatcher }
      : init;
    return fetch(url, initWithDispatcher);
  }

  /**
   * Buffered control-plane call with the leader-aware retry (ADR-037): a `503 NOT_LEADER`, a
   * transport failure, `502` and `504` are all retried after the shared schedule's next delay,
   * and every attempt goes out on its own dispatcher so no keep-alive socket to a dead leader can
   * be reused. Every retry is clamped to the caller's `upstreamTimeoutMs` budget except the
   * `not-leader` widening described below (the leader budget on a leader-gated call); a delay that
   * does not fit ends the schedule, which then returns the last upstream answer unchanged (so a
   * residual `NOT_LEADER` still reaches the browser machine-readable) or throws the terminal
   * `504 UPSTREAM_TIMEOUT` / `502 UPSTREAM_ERROR` for a failure that produced no answer.
   *
   * `signal` keeps its meaning: a browser disconnect is rethrown untouched and the caller's own
   * timeout still maps to `504 UPSTREAM_TIMEOUT`; only a timeout this method applied to a single
   * attempt counts as a retryable transport failure.
   *
   * A leader-gated call (`leaderGated`) additionally lets a `not-leader` failure spend the leader
   * budget (#447), and once its schedule is spent that class gets one final attempt as late as the
   * budget allows; a transport failure, a 502/504 and every other class still exhaust at
   * `upstreamTimeoutMs`.
   */
  async request(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    tokenOverride?: string,
    options: ControlPlaneRequestOptions = {},
  ): Promise<ProxyResult> {
    return this.runWithRetry(
      (remainingMs) =>
        this.attemptOnce(
          method,
          path,
          body,
          signal,
          remainingMs,
          (res) => this.decodeJson(res),
          tokenOverride,
        ),
      path,
      signal,
      options.leaderGated === true,
    );
  }

  /**
   * The export document: the same leader-aware retry, but the body is handed back as text with
   * its content type. A non-2xx body is parsed best effort only to keep the `503 NOT_LEADER` /
   * `502` / `504` retry classification working; the caller still receives the raw text and
   * re-parses it to relay the JSON envelope.
   */
  async requestText(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    tokenOverride?: string,
    options: ControlPlaneRequestOptions = {},
  ): Promise<TextResponse> {
    return this.runWithRetry(
      (remainingMs) =>
        this.attemptOnce(
          method,
          path,
          body,
          signal,
          remainingMs,
          (res) => this.decodeText(res),
          tokenOverride,
        ),
      path,
      signal,
      options.leaderGated === true,
    );
  }

  /** The shared leader-aware retry loop (ADR-037) around one generic attempt. */
  private async runWithRetry<R>(
    attempt: (remainingMs: number) => Promise<AttemptOutcome<R>>,
    path: string,
    signal: AbortSignal | undefined,
    leaderGated = false,
  ): Promise<R> {
    const started = Date.now();
    const hardDeadline = started + this.upstreamTimeoutMs;
    const leaderDeadline = started + this.leaderBudgetMs;
    // The per-attempt ceiling belongs to the call, not to the failure class: every attempt is
    // clamped against this call's deadline. Only the retry *admission* below is class-gated.
    const attemptDeadline = leaderGated ? leaderDeadline : hardDeadline;
    // One final attempt per call: the schedule's last slot is inside the leaderless window, not
    // past it, so a `not-leader` refusal needs a later attempt that the schedule cannot provide.
    let finalAttemptUsed = false;
    for (let attemptNo = 1; ; attemptNo++) {
      if (signal?.aborted) {
        // The caller gave up between attempts: keep today's classification instead of issuing a
        // request that is already dead.
        rethrowUpstreamAbort(signal.reason, 'control-plane');
        throw BffError.upstreamError('Control plane unreachable', { path });
      }

      const outcome = await attempt(attemptDeadline - Date.now());
      if (outcome.kind === 'response') return outcome.result;

      // Only a `not-leader` refusal claimed nothing, so only it may spend the leader budget;
      // every other class on the same opted-in call is judged against the original budget.
      const retryDeadline =
        leaderGated && outcome.retry.class === 'not-leader' ? leaderDeadline : hardDeadline;
      // The schedule doubles as the attempt counter: one delay per retry, so `len + 1` attempts.
      const delay = this.retryDelaysMs[attemptNo - 1];
      if (delay !== undefined && retryDeadline - Date.now() >= delay + RETRY_BUDGET_MARGIN_MS) {
        await delayMs(delay);
        continue;
      }
      // The schedule is spent, or its next delay no longer fits. For a leader-gated `not-leader`
      // refusal that is not yet the end: the schedule's last attempt lands at 37 s, inside the
      // 40 s a hard kill can leave the pair leaderless, and a slow refusal can push it past that
      // point entirely. One final attempt is therefore issued inside whatever budget remains —
      // down to the 50 ms floor plus the margin — as late as the remainder funds
      // (`remaining − ceiling − margin`, never negative) and never later, so the call cannot
      // exceed the leader budget. `perAttemptTimeoutMs` then clamps its ceiling to that
      // remainder: 5 s when the schedule ended at 37 s, ~4.75 s for a refusal at 44.25 s. The
      // attempt is the last one (`finalAttemptUsed`).
      const remaining = retryDeadline - Date.now();
      if (
        !finalAttemptUsed &&
        leaderGated &&
        outcome.retry.class === 'not-leader' &&
        remaining >= MIN_ATTEMPT_MS + RETRY_BUDGET_MARGIN_MS
      ) {
        finalAttemptUsed = true;
        await delayMs(Math.max(0, remaining - this.retryPerAttemptMs - RETRY_BUDGET_MARGIN_MS));
        continue;
      }
      return this.exhaust(outcome.retry);
    }
  }

  /** One buffered attempt on a fresh dispatcher, classified for the retry loop. */
  private async attemptOnce<R>(
    method: string,
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    remainingMs: number,
    decode: Decoder<R>,
    tokenOverride?: string,
  ): Promise<AttemptOutcome<R>> {
    const perAttemptMs = perAttemptTimeoutMs(remainingMs, this.retryPerAttemptMs);
    const attemptController = new AbortController();
    const attemptTimer = setTimeout(() => {
      attemptController.abort(new UpstreamAttemptTimeoutError());
    }, perAttemptMs);
    const composed = signal
      ? AbortSignal.any([signal, attemptController.signal])
      : attemptController.signal;
    // A fresh dispatcher per attempt: its connection pool is empty, so the request opens a new
    // TCP connection and the Service can balance it to a different replica. The TLS connect
    // options ride along so a retry still trusts only the configured bundle (ADR-041).
    const agent = new Agent(this.connect ? { connect: this.connect } : {});
    try {
      let res: Response;
      try {
        res = await this.proxyRequest(method, path, body, composed, agent, tokenOverride);
      } catch (cause) {
        if (cause instanceof UpstreamAttemptTimeoutError) {
          // No answer at all. The pre-#329 outcome for an upstream that never replies is a
          // gateway timeout, so a spent budget must end there, not in a bogus non-JSON error.
          return this.retryWithoutAnswer(BffError.upstreamTimeout('control-plane'), 'transport');
        }
        rethrowUpstreamAbort(cause, 'control-plane');
        return this.retryWithoutAnswer(
          BffError.upstreamError('Control plane unreachable', {
            path,
            cause: cause instanceof Error ? cause.message : String(cause),
          }),
          'transport',
        );
      }

      let decoded: { result: R; notLeader: boolean };
      try {
        decoded = await decode(res);
      } catch (cause) {
        // The composed signal covers the body read too: a timeout or client disconnect that
        // lands mid-body must keep its timeout/502-vs-disconnect classification.
        if (cause instanceof UpstreamAttemptTimeoutError) {
          return this.retryWithoutAnswer(BffError.upstreamTimeout('control-plane'), 'transport');
        }
        rethrowUpstreamAbort(cause, 'control-plane');
        if (res.status === 502 || res.status === 504) {
          // A gateway's HTML error page is the same class of reply: retry it like the status.
          return this.retryWithoutAnswer(
            BffError.upstreamError('Control plane unreachable', { path, status: res.status }),
            'gateway',
          );
        }
        throw BffError.upstreamError('Control plane returned non-JSON response', {
          path,
          status: res.status,
        });
      }

      const { result } = decoded;
      if (res.status === 503 && decoded.notLeader) {
        return { kind: 'retry', retry: { lastResponse: result, error: null, class: 'not-leader' } };
      }
      if (res.status === 502 || res.status === 504) {
        return { kind: 'retry', retry: { lastResponse: result, error: null, class: 'gateway' } };
      }
      return { kind: 'response', result };
    } finally {
      clearTimeout(attemptTimer);
      await agent.close();
    }
  }

  /** JSON decoding, unchanged: 204/205 are bodyless; everything else is the contract envelope. */
  private async decodeJson(res: Response): Promise<{ result: ProxyResult; notLeader: boolean }> {
    // 204 and 205 responses are intentionally bodyless. Trying to decode them as JSON turns a
    // successful mutation into a spurious 502 at the BFF boundary.
    if (res.status === 204 || res.status === 205) {
      return { result: { status: res.status, data: undefined }, notLeader: false };
    }
    const data: unknown = await res.json();
    return {
      result: { status: res.status, data },
      notLeader: res.status === 503 && isNotLeaderBody(data),
    };
  }

  /** Text decoding: the raw body plus its content type, JSON-parsed only for classification. */
  private async decodeText(res: Response): Promise<{ result: TextResponse; notLeader: boolean }> {
    const body = await res.text();
    let notLeader = false;
    if (res.status === 503) {
      try {
        notLeader = isNotLeaderBody(JSON.parse(body));
      } catch {
        // Non-JSON 503: a plain retryable refusal, not a leader signal.
      }
    }
    return {
      result: { status: res.status, contentType: res.headers.get('content-type') ?? '', body },
      notLeader,
    };
  }

  /** A retryable failure with no upstream answer: `error` is terminal if the budget runs out. */
  private retryWithoutAnswer<R>(error: BffError, retryClass: RetryClass): AttemptOutcome<R> {
    return { kind: 'retry', retry: { lastResponse: null, error, class: retryClass } };
  }

  /** The budget is spent: hand back the last upstream answer, or throw its terminal error. */
  private exhaust<R>(retry: Retryable<R>): R {
    // Discriminate on `error`: `R` itself may be nullable, so `lastResponse` cannot narrow.
    if (retry.error === null) return retry.lastResponse;
    throw retry.error;
  }

  async listModels(state?: string, signal?: AbortSignal): Promise<ProxyResult> {
    const path = state ? `/api/v1/models?state=${encodeURIComponent(state)}` : '/api/v1/models';
    return this.request('GET', path, undefined, signal);
  }

  /** The export document as text; the BFF relays it with its content type. */
  async exportModels(format: 'json' | 'yaml', signal?: AbortSignal): Promise<TextResponse> {
    return this.requestText(
      'GET',
      `/api/v1/model-export?format=${encodeURIComponent(format)}`,
      undefined,
      signal,
    );
  }

  async startModelImport(body: unknown, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('POST', '/api/v1/model-imports', body, signal);
  }

  async listModelImports(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('GET', '/api/v1/model-imports', undefined, signal);
  }

  async getModelImport(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'GET',
      `/api/v1/model-imports/${encodeURIComponent(id)}`,
      undefined,
      signal,
    );
  }

  async getModel(name: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('GET', `/api/v1/models/${encodeURIComponent(name)}`, undefined, signal);
  }

  async deployModel(body: unknown, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('POST', '/api/v1/models', body, signal);
  }

  async updateModel(name: string, body: unknown, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('PUT', `/api/v1/models/${encodeURIComponent(name)}`, body, signal);
  }

  async deleteModel(name: string, force = false, signal?: AbortSignal): Promise<ProxyResult> {
    const query = force ? '?force=true' : '';
    return this.request(
      'DELETE',
      `/api/v1/models/${encodeURIComponent(name)}${query}`,
      undefined,
      signal,
    );
  }

  async sleepModel(name: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/models/${encodeURIComponent(name)}/sleep`,
      undefined,
      signal,
    );
  }

  async wakeModel(name: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/models/${encodeURIComponent(name)}/wake`,
      undefined,
      signal,
    );
  }

  async stopModel(name: string, force = false, signal?: AbortSignal): Promise<ProxyResult> {
    const query = force ? '?force=true' : '';
    return this.request(
      'POST',
      `/api/v1/models/${encodeURIComponent(name)}/stop${query}`,
      undefined,
      signal,
    );
  }

  async startModel(name: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/models/${encodeURIComponent(name)}/start`,
      undefined,
      signal,
    );
  }

  async createInstance(name: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/models/${encodeURIComponent(name)}/instances`,
      undefined,
      signal,
    );
  }

  async deleteInstance(
    name: string,
    instanceId: string,
    signal?: AbortSignal,
  ): Promise<ProxyResult> {
    return this.request(
      'DELETE',
      `/api/v1/models/${encodeURIComponent(name)}/instances/${encodeURIComponent(instanceId)}`,
      undefined,
      signal,
    );
  }

  async sleepInstance(
    name: string,
    instanceId: string,
    signal?: AbortSignal,
  ): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/models/${encodeURIComponent(name)}/instances/${encodeURIComponent(
        instanceId,
      )}/sleep`,
      undefined,
      signal,
    );
  }

  async wakeInstance(name: string, instanceId: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/models/${encodeURIComponent(name)}/instances/${encodeURIComponent(instanceId)}/wake`,
      undefined,
      signal,
    );
  }

  async moveInstance(
    name: string,
    instanceId: string,
    body: ControlPlaneComponents['schemas']['MoveModelInstanceRequest'],
    signal?: AbortSignal,
  ): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/models/${encodeURIComponent(name)}/instances/${encodeURIComponent(instanceId)}/move`,
      body,
      signal,
    );
  }

  async browseWeights(path?: string, signal?: AbortSignal): Promise<ProxyResult> {
    const qs = path ? `?path=${encodeURIComponent(path)}` : '';
    return this.request('GET', `/api/v1/weights${qs}`, undefined, signal);
  }

  async startWeightsPlacement(body: unknown, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('POST', '/api/v1/weights/placements', body, signal, this.weightsApiToken);
  }

  async listWeightsPlacements(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('GET', '/api/v1/weights/placements', undefined, signal);
  }

  async getWeightsPlacement(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'GET',
      `/api/v1/weights/placements/${encodeURIComponent(id)}`,
      undefined,
      signal,
    );
  }

  async cancelWeightsPlacement(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'DELETE',
      `/api/v1/weights/placements/${encodeURIComponent(id)}`,
      undefined,
      signal,
      this.weightsApiToken,
    );
  }

  async getWeightsProvenance(path: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'GET',
      `/api/v1/weights/provenance?path=${encodeURIComponent(path)}`,
      undefined,
      signal,
    );
  }

  async listWorkers(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('GET', '/api/v1/workers', undefined, signal);
  }

  async getWorker(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('GET', `/api/v1/workers/${encodeURIComponent(id)}`, undefined, signal);
  }

  async getClusterStatus(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('GET', '/api/v1/cluster/status', undefined, signal);
  }

  async getMemoryProfile(weightsPath: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'GET',
      `/api/v1/memory-profiles?weightsPath=${encodeURIComponent(weightsPath)}`,
      undefined,
      signal,
    );
  }

  async getClusterMemory(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('GET', '/api/v1/cluster/memory', undefined, signal);
  }

  /** ADR-045: rebalancing status. A read: any replica answers. */
  async getRebalancing(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('GET', '/api/v1/rebalancing', undefined, signal);
  }

  /**
   * Not leader-gated upstream. Idempotent, so the shared retry (timeout/502/504 and 503 NOT_LEADER)
   * is harmless; a 503 DATABASE_ERROR is returned as-is (not retried) — nothing was stored.
   */
  async setRebalancingMode(
    mode: ControlPlaneComponents['schemas']['RebalancingMode'],
    signal?: AbortSignal,
  ): Promise<ProxyResult> {
    const body: ControlPlaneComponents['schemas']['RebalancingModeUpdateRequest'] = { mode };
    return this.request('PUT', '/api/v1/rebalancing/mode', body, signal);
  }

  /**
   * Leader-gated upstream, bodyless. `request()` retries a 503 NOT_LEADER (ADR-037) and also
   * transport timeouts and 502/504; a retry after a committed first attempt surfaces as a 409
   * recommendation-not-proposed (same as moveInstance), corrected by the SPA's refetch. Being
   * leader-gated, a NOT_LEADER refusal may retry up to the leader budget (#447).
   */
  async applyRecommendation(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/rebalancing/recommendations/${encodeURIComponent(id)}/apply`,
      undefined,
      signal,
      undefined,
      LEADER_GATED,
    );
  }

  /** Leader-gated like apply: a `NOT_LEADER` refusal may retry up to the leader budget (#447). */
  async dismissRecommendation(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/rebalancing/recommendations/${encodeURIComponent(id)}/dismiss`,
      undefined,
      signal,
      undefined,
      LEADER_GATED,
    );
  }

  // Health probes are server-initiated (no browser client to disconnect), so they only need
  // the timeout — a hung control plane must not stall /readyz for undici's ~300 s default.
  async isHealthy(): Promise<boolean> {
    try {
      // The global fetch has no dispatcher of its own: without this the probe verifies against
      // system roots and a TLS-enabled control plane makes /readyz permanently false (ADR-041).
      const init: object = {
        signal: AbortSignal.timeout(this.upstreamTimeoutMs),
        ...(this.tlsDispatcher ? { dispatcher: this.tlsDispatcher } : {}),
      };
      const res = await fetch(`${this.baseUrl}/healthz`, init);
      return res.ok;
    } catch {
      return false;
    }
  }

  async listCatalog(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('GET', '/api/v1/catalog', undefined, signal);
  }

  async refreshCatalog(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('POST', '/api/v1/catalog/refresh', undefined, signal);
  }

  async importRunner(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/catalog/${encodeURIComponent(id)}/import`,
      undefined,
      signal,
    );
  }

  async uninstallRunner(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('DELETE', `/api/v1/catalog/${encodeURIComponent(id)}`, undefined, signal);
  }

  async listNotifications(
    limit?: number,
    offset?: number,
    signal?: AbortSignal,
  ): Promise<ProxyResult> {
    const params = new URLSearchParams();
    if (limit !== undefined) params.set('limit', String(limit));
    if (offset !== undefined) params.set('offset', String(offset));
    const qs = params.toString();
    return this.request('GET', `/api/v1/notifications${qs ? `?${qs}` : ''}`, undefined, signal);
  }

  async markNotificationRead(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'POST',
      `/api/v1/notifications/${encodeURIComponent(id)}/read`,
      undefined,
      signal,
    );
  }

  async markAllNotificationsRead(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('POST', '/api/v1/notifications/read-all', undefined, signal);
  }

  async removeNotification(id: string, signal?: AbortSignal): Promise<ProxyResult> {
    return this.request(
      'DELETE',
      `/api/v1/notifications/${encodeURIComponent(id)}`,
      undefined,
      signal,
    );
  }

  async clearAllNotifications(signal?: AbortSignal): Promise<ProxyResult> {
    return this.request('DELETE', '/api/v1/notifications', undefined, signal);
  }
}
