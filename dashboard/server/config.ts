export type AuthMode = 'none' | 'simple' | 'oauth';

export interface Config {
  readonly listenAddr: string;
  readonly listenPort: number;
  readonly logLevel: string;
  readonly controlPlaneUrl: string;
  /**
   * PEM bundle trusted for the control-plane API's TLS certificate (ADR-041). Required when
   * `controlPlaneUrl` is `https://`; ignored for `http://`.
   */
  readonly serviceCaPath: string;
  readonly redisUrl: string;
  readonly redisKeyPrefix: string;
  readonly prometheusUrl: string;
  /** Path to a bearer token file sent as `Authorization` on every Prometheus request (re-read per request). */
  readonly prometheusBearerTokenPath: string;
  /** Path to a PEM CA bundle used to validate the Prometheus TLS endpoint (e.g. an OpenShift service-CA cert). */
  readonly prometheusCaPath: string;
  /** Namespace sent as the `namespace` query parameter on every Prometheus request (Thanos Querier tenancy). */
  readonly prometheusTenantNamespace: string;
  readonly inferenceUrl: string;
  /** GitHub repo API URL for sidebar star/fork counts. Empty string disables the lookup. */
  readonly repoStatsUrl: string;
  readonly maxConcurrentInferenceRequestsPerUser: number;
  /** Timeout (ms) for the BFF's buffered JSON upstream calls (control plane, Prometheus,
   *  inference health probe). Streaming routes are exempt.
   *
   *  Invariant: this value must exceed the longest bounded upstream operation it drives — the
   *  control plane's own catalog-source fetch bound (15 s, `FETCH_TIMEOUT_MS` in
   *  `control-plane/src/services/catalog-service.ts`), which `POST /api/v1/catalog/refresh`
   *  awaits before replying. A caller timeout equal to the operation it drives aborts every
   *  slow-but-valid run at the boundary: the control plane finishes, the BFF has already 504'd. */
  readonly upstreamTimeoutMs: number;
  /** Leader-refusal retry budget for the leader-gated rebalancing mutations (ms; #447, ADR-037). On
   *  those two calls a `not-leader` refusal is retried until this budget is nearly spent — the shared
   *  schedule's attempts at 0/2/7/17/37 s, then one final attempt inside whatever remains (down to
   *  the 50 ms floor plus the margin), as late as the remainder funds, with its ceiling clamped to
   *  that remainder — so the total wait is bounded by this value and never exceeds it (50 s at the
   *  default); every other call and every other retry class keeps `upstreamTimeoutMs`. Each attempt's
   *  ceiling is `max(50 ms, min(5 s, remaining − 1 s))`. Recommended value: 50 000 — the 40 s
   *  leaderless upper bound (30 s lease + one 10 s renew tick) plus one 5 s attempt, with enough
   *  slack that the final attempt starts after the bound and keeps a usable ceiling. A 45 000
   *  budget would start that attempt at 39 s, before the bound, and a very late one can be left
   *  only the 50 ms floor. The ingress read timeout in front of the BFF must exceed the budget.
   *  Nothing enforces either bound — any positive integer loads; the one enforced rule is the
   *  effective value's `max(upstreamTimeoutMs, this)`. */
  readonly leaderRetryBudgetMs: number;
  readonly authMode: AuthMode;
  readonly adminUsername: string;
  readonly adminPassword: string;
  readonly jwtSecret: string;
  readonly jwtExpirationHours: number;
  readonly oauthClientId: string;
  readonly oauthClientSecret: string;
  readonly oauthIssuerUrl: string;
  readonly k8sApiUrl: string;
  /** ServiceAccount bearer token override for local development. */
  readonly serviceAccountToken?: string;
  /** Path to the projected ServiceAccount token in a Kubernetes Pod. */
  readonly serviceAccountTokenPath?: string;
  readonly namespace: string;
  readonly controlPlaneApiToken: string;
  /** ADR-042/D10: the weights placement writer credential (`SARDEENZ_WEIGHTS_API_TOKEN`).
   *  Held server-side only and sent **only** on the placement write calls; the shared
   *  `SARDEENZ_API_TOKEN` keeps read-only access to the weights routes. */
  readonly weightsApiToken: string;
  /** Optional static inference API key for the proxy (`SARDEENZ_INFERENCE_API_KEY`, #332).
   *  Held server-side only; never sent to the browser. Raw Secret value — it may be the proxy's
   *  comma-separated rotation list, from which `InferenceClient` presents the first key. Empty =
   *  proxy key disabled. */
  readonly inferenceApiKey?: string;
  readonly publicUrl: string;
}

function optionalEnv(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

function positiveSafeIntegerEnv(name: string, fallback: number): number {
  const value = optionalEnv(name, String(fallback));
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return parsed;
}

export function loadConfig(): Config {
  const listenAddr = optionalEnv('SARDEENZ_BFF_LISTEN_ADDR', '0.0.0.0:4000');
  const [host, portStr] = listenAddr.includes(':')
    ? [
        listenAddr.slice(0, listenAddr.lastIndexOf(':')),
        listenAddr.slice(listenAddr.lastIndexOf(':') + 1),
      ]
    : [listenAddr, '4000'];

  const authMode = optionalEnv('AUTH_MODE', 'none') as AuthMode;
  if (!['none', 'simple', 'oauth'].includes(authMode)) {
    throw new Error(`Invalid AUTH_MODE: ${authMode}. Must be none, simple, or oauth.`);
  }

  // TLS is chosen by the URL scheme, and there is no silent downgrade (ADR-041): an https URL
  // without a CA bundle would otherwise verify against system roots and fail at the first
  // request, so it is a boot error instead. A plaintext URL ignores the knob entirely.
  const controlPlaneUrl = optionalEnv('SARDEENZ_CONTROL_PLANE_URL', 'http://localhost:3000');
  const serviceCaPath = optionalEnv('SARDEENZ_SERVICE_CA_PATH', '');
  if (controlPlaneUrl.startsWith('https://') && !serviceCaPath.trim()) {
    throw new Error(
      'SARDEENZ_CONTROL_PLANE_URL is https:// but SARDEENZ_SERVICE_CA_PATH is not set: refusing ' +
        'to start without a CA bundle (there is no plaintext or system-root fallback; ADR-041)',
    );
  }

  return {
    listenAddr: host ?? '0.0.0.0',
    listenPort: parseInt(portStr ?? '4000', 10),
    logLevel: optionalEnv('SARDEENZ_LOG_LEVEL', 'info'),
    controlPlaneUrl,
    serviceCaPath,
    redisUrl: optionalEnv('SARDEENZ_REDIS_URL', 'redis://localhost:6379'),
    redisKeyPrefix: optionalEnv('SARDEENZ_REDIS_KEY_PREFIX', 'sardeenz'),
    prometheusUrl: optionalEnv('SARDEENZ_PROMETHEUS_URL', 'http://localhost:9090'),
    prometheusBearerTokenPath: optionalEnv('SARDEENZ_PROMETHEUS_BEARER_TOKEN_PATH', ''),
    prometheusCaPath: optionalEnv('SARDEENZ_PROMETHEUS_CA_PATH', ''),
    prometheusTenantNamespace: optionalEnv('SARDEENZ_PROMETHEUS_TENANT_NAMESPACE', ''),
    inferenceUrl: optionalEnv('SARDEENZ_INFERENCE_URL', 'http://localhost:8080'),
    repoStatsUrl: optionalEnv(
      'SARDEENZ_REPO_STATS_URL',
      'https://api.github.com/repos/rh-aiservices-bu/school-of-sardeenz',
    ),
    maxConcurrentInferenceRequestsPerUser: positiveSafeIntegerEnv(
      'SARDEENZ_BFF_MAX_CONCURRENT_INFERENCE_REQUESTS_PER_USER',
      4,
    ),
    upstreamTimeoutMs: positiveSafeIntegerEnv('SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS', 20_000),
    leaderRetryBudgetMs: positiveSafeIntegerEnv('SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS', 50_000),
    authMode,
    adminUsername: optionalEnv('ADMIN_USERNAME', 'admin'),
    adminPassword: optionalEnv('ADMIN_PASSWORD', ''),
    jwtSecret: optionalEnv('JWT_SECRET', ''),
    jwtExpirationHours: parseInt(optionalEnv('JWT_EXPIRATION_HOURS', '8'), 10),
    oauthClientId: optionalEnv('OAUTH_CLIENT_ID', 'sardeenz'),
    oauthClientSecret: optionalEnv('OAUTH_CLIENT_SECRET', ''),
    oauthIssuerUrl: optionalEnv('OAUTH_ISSUER_URL', ''),
    k8sApiUrl: optionalEnv('K8S_API_URL', ''),
    serviceAccountToken: optionalEnv('SERVICE_ACCOUNT_TOKEN', ''),
    serviceAccountTokenPath: optionalEnv(
      'SERVICE_ACCOUNT_TOKEN_PATH',
      '/var/run/secrets/kubernetes.io/serviceaccount/token',
    ),
    namespace: optionalEnv('NAMESPACE', 'sardeenz'),
    controlPlaneApiToken: optionalEnv('SARDEENZ_API_TOKEN', ''),
    weightsApiToken: optionalEnv('SARDEENZ_WEIGHTS_API_TOKEN', ''),
    inferenceApiKey: optionalEnv('SARDEENZ_INFERENCE_API_KEY', ''),
    publicUrl: optionalEnv('SARDEENZ_PUBLIC_URL', ''),
  };
}

/** TLS is chosen by the URL scheme, never by a flag (ADR-041). */
export function controlPlaneUsesTls(config: Pick<Config, 'controlPlaneUrl'>): boolean {
  return config.controlPlaneUrl.startsWith('https://');
}

/** The budget a leader-gated call may spend (ADR-037 decision 4, #447). Clamped up so a
 *  misconfiguration can never make these mutations shorter than `upstreamTimeoutMs`. */
export function effectiveLeaderRetryBudgetMs(
  config: Pick<Config, 'upstreamTimeoutMs' | 'leaderRetryBudgetMs'>,
): number {
  return Math.max(config.upstreamTimeoutMs, config.leaderRetryBudgetMs);
}

export interface AuthConfigLogger {
  warn: (msg: string) => void;
}

/**
 * Validate auth configuration for security. Must be called at startup.
 *
 * - Fails in production when AUTH_MODE=none (unauthenticated admin access).
 * - Fails when AUTH_MODE=simple but ADMIN_PASSWORD is empty/unset.
 * - Logs a prominent warning in development when AUTH_MODE=none.
 */
export function validateAuthConfig(config: Config, logger?: AuthConfigLogger): void {
  const isProduction = process.env['NODE_ENV'] === 'production';

  if (config.authMode === 'none') {
    if (isProduction) {
      throw new Error(
        'AUTH_MODE=none is not allowed in production. ' +
          'Set AUTH_MODE to "simple" or "oauth" and configure the required credentials. ' +
          'See docs/usage/deployment-security.md for details.',
      );
    }

    // Development/test: warn loudly
    const warn = logger?.warn ?? console.warn.bind(console);
    warn(
      '⚠ AUTH_MODE=none — all routes are unprotected. ' +
        'Do NOT expose this instance beyond a trusted development network.',
    );
  }

  if (config.authMode === 'simple' && !config.adminPassword) {
    throw new Error(
      'ADMIN_PASSWORD must be explicitly set and non-empty when AUTH_MODE=simple. ' +
        'An empty password would allow unauthenticated admin access.',
    );
  }

  if (config.authMode !== 'none' && !config.weightsApiToken.trim()) {
    throw new Error(
      'SARDEENZ_WEIGHTS_API_TOKEN must be explicitly set and non-empty when AUTH_MODE is not ' +
        '"none"; an empty value makes every weights placement fail with 503.',
    );
  }

  if (config.authMode === 'oauth') {
    const missing: string[] = [];
    if (!config.oauthClientId) missing.push('OAUTH_CLIENT_ID');
    if (!config.oauthClientSecret) missing.push('OAUTH_CLIENT_SECRET');
    if (!config.oauthIssuerUrl) missing.push('OAUTH_ISSUER_URL');
    if (!config.k8sApiUrl) missing.push('K8S_API_URL');
    if (!config.publicUrl) missing.push('SARDEENZ_PUBLIC_URL');

    if (missing.length > 0) {
      throw new Error(
        `AUTH_MODE=oauth requires the following environment variables to be set: ${missing.join(', ')}. ` +
          'See docs/usage/deployment-security.md for details.',
      );
    }
  }
}

export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return '(invalid URL)';
  }
}
