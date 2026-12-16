// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  effectiveLeaderRetryBudgetMs,
  loadConfig,
  validateAuthConfig,
  controlPlaneUsesTls,
} from '../config.js';
import type { Config, AuthConfigLogger } from '../config.js';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    listenAddr: '0.0.0.0',
    listenPort: 4000,
    logLevel: 'info',
    controlPlaneUrl: 'http://localhost:3000',
    serviceCaPath: '',
    redisUrl: 'redis://localhost:6379',
    redisKeyPrefix: 'sardeenz',
    prometheusUrl: 'http://localhost:9090',
    prometheusBearerTokenPath: '',
    prometheusCaPath: '',
    prometheusTenantNamespace: '',
    inferenceUrl: 'http://localhost:8080',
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
    weightsApiToken: 'test-weights-token',
    publicUrl: '',
    repoStatsUrl: '',
    ...overrides,
  };
}

function makeLogger(): AuthConfigLogger & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    warn: (msg: string) => calls.push(msg),
  };
}

/* ------------------------------------------------------------------ */
/* validateAuthConfig                                                  */
/* ------------------------------------------------------------------ */

describe('validateAuthConfig', () => {
  const originalEnv = process.env['NODE_ENV'];

  afterEach(() => {
    // Restore NODE_ENV after each test
    if (originalEnv === undefined) {
      delete process.env['NODE_ENV'];
    } else {
      process.env['NODE_ENV'] = originalEnv;
    }
  });

  // ---- AUTH_MODE=none in production ----

  it('throws when AUTH_MODE=none in production', () => {
    process.env['NODE_ENV'] = 'production';
    const config = makeConfig({ authMode: 'none' });

    expect(() => validateAuthConfig(config)).toThrow('AUTH_MODE=none is not allowed in production');
  });

  it('includes remediation guidance in the production error', () => {
    process.env['NODE_ENV'] = 'production';
    const config = makeConfig({ authMode: 'none' });

    expect(() => validateAuthConfig(config)).toThrow('Set AUTH_MODE to "simple" or "oauth"');
  });

  // ---- AUTH_MODE=none in development ----

  it('does not throw when AUTH_MODE=none in development', () => {
    process.env['NODE_ENV'] = 'development';
    const config = makeConfig({ authMode: 'none' });
    const logger = makeLogger();

    expect(() => validateAuthConfig(config, logger)).not.toThrow();
  });

  it('logs a warning when AUTH_MODE=none in development', () => {
    process.env['NODE_ENV'] = 'development';
    const config = makeConfig({ authMode: 'none' });
    const logger = makeLogger();

    validateAuthConfig(config, logger);

    expect(logger.calls).toHaveLength(1);
    expect(logger.calls[0]).toContain('AUTH_MODE=none');
    expect(logger.calls[0]).toContain('unprotected');
  });

  it('logs a warning when AUTH_MODE=none and NODE_ENV is unset', () => {
    delete process.env['NODE_ENV'];
    const config = makeConfig({ authMode: 'none' });
    const logger = makeLogger();

    validateAuthConfig(config, logger);

    expect(logger.calls).toHaveLength(1);
    expect(logger.calls[0]).toContain('AUTH_MODE=none');
  });

  // ---- AUTH_MODE=simple with empty password ----

  it('throws when AUTH_MODE=simple and ADMIN_PASSWORD is empty string', () => {
    process.env['NODE_ENV'] = 'development';
    const config = makeConfig({ authMode: 'simple', adminPassword: '' });

    expect(() => validateAuthConfig(config)).toThrow(
      'ADMIN_PASSWORD must be explicitly set and non-empty',
    );
  });

  it('throws when AUTH_MODE=simple and ADMIN_PASSWORD is empty in production', () => {
    process.env['NODE_ENV'] = 'production';
    const config = makeConfig({ authMode: 'simple', adminPassword: '' });

    expect(() => validateAuthConfig(config)).toThrow(
      'ADMIN_PASSWORD must be explicitly set and non-empty',
    );
  });

  // ---- AUTH_MODE=simple with valid password ----

  it('passes when AUTH_MODE=simple and ADMIN_PASSWORD is set', () => {
    process.env['NODE_ENV'] = 'production';
    const config = makeConfig({ authMode: 'simple', adminPassword: 'my-secret' });

    expect(() => validateAuthConfig(config)).not.toThrow();
  });

  it('does not log warnings when AUTH_MODE=simple with valid password', () => {
    process.env['NODE_ENV'] = 'development';
    const config = makeConfig({ authMode: 'simple', adminPassword: 'my-secret' });
    const logger = makeLogger();

    validateAuthConfig(config, logger);

    expect(logger.calls).toHaveLength(0);
  });

  // ---- AUTH_MODE=oauth ----

  function makeOauthConfig(overrides: Partial<Config> = {}): Config {
    return makeConfig({
      authMode: 'oauth',
      oauthClientId: 'sardeenz',
      oauthClientSecret: 'oauth-secret',
      oauthIssuerUrl: 'https://issuer.example.com',
      k8sApiUrl: 'https://kubernetes.default.svc',
      publicUrl: 'https://dashboard.example.com',
      ...overrides,
    });
  }

  it('passes when AUTH_MODE=oauth in production with all required vars set', () => {
    process.env['NODE_ENV'] = 'production';
    const config = makeOauthConfig();

    expect(() => validateAuthConfig(config)).not.toThrow();
  });

  it('does not log warnings when AUTH_MODE=oauth with all required vars set', () => {
    process.env['NODE_ENV'] = 'development';
    const config = makeOauthConfig();
    const logger = makeLogger();

    validateAuthConfig(config, logger);

    expect(logger.calls).toHaveLength(0);
  });

  it('throws when AUTH_MODE=oauth and OAUTH_CLIENT_ID is empty', () => {
    const config = makeOauthConfig({ oauthClientId: '' });

    expect(() => validateAuthConfig(config)).toThrow('OAUTH_CLIENT_ID');
  });

  it('throws when AUTH_MODE=oauth and OAUTH_CLIENT_SECRET is empty', () => {
    const config = makeOauthConfig({ oauthClientSecret: '' });

    expect(() => validateAuthConfig(config)).toThrow('OAUTH_CLIENT_SECRET');
  });

  it('throws when AUTH_MODE=oauth and OAUTH_ISSUER_URL is empty', () => {
    const config = makeOauthConfig({ oauthIssuerUrl: '' });

    expect(() => validateAuthConfig(config)).toThrow('OAUTH_ISSUER_URL');
  });

  it('throws when AUTH_MODE=oauth and SARDEENZ_PUBLIC_URL is empty', () => {
    const config = makeOauthConfig({ publicUrl: '' });

    expect(() => validateAuthConfig(config)).toThrow('SARDEENZ_PUBLIC_URL');
  });

  it('throws when AUTH_MODE=oauth and K8S_API_URL is empty', () => {
    const config = makeOauthConfig({ k8sApiUrl: '' });

    expect(() => validateAuthConfig(config)).toThrow('K8S_API_URL');
  });

  it('lists all missing oauth variables in a single error', () => {
    const config = makeOauthConfig({
      oauthClientId: '',
      oauthClientSecret: '',
      oauthIssuerUrl: '',
      k8sApiUrl: '',
      publicUrl: '',
    });

    expect(() => validateAuthConfig(config)).toThrow(
      /OAUTH_CLIENT_ID.*OAUTH_CLIENT_SECRET.*OAUTH_ISSUER_URL.*K8S_API_URL.*SARDEENZ_PUBLIC_URL/,
    );
  });
});

describe('validateAuthConfig — weights placement token (ADR-042)', () => {
  // The weights placement writer credential is fail-closed outside AUTH_MODE=none.
  it('missing-weights-token-refuses-start names the variable', () => {
    const config = makeConfig({
      authMode: 'simple',
      adminPassword: 'secret',
      weightsApiToken: '   ',
    });

    expect(() => validateAuthConfig(config, makeLogger())).toThrow(
      /SARDEENZ_WEIGHTS_API_TOKEN must be explicitly set and non-empty/,
    );
  });

  it('weights-token-present-starts', () => {
    const config = makeConfig({
      authMode: 'simple',
      adminPassword: 'secret',
      weightsApiToken: 'weights-secret',
    });

    expect(() => validateAuthConfig(config, makeLogger())).not.toThrow();
  });

  it('AUTH_MODE=none-starts-with-blank-token', () => {
    const config = makeConfig({ authMode: 'none', weightsApiToken: '' });

    expect(() => validateAuthConfig(config, makeLogger())).not.toThrow();
  });
});

/* ------------------------------------------------------------------ */
/* loadConfig — auth defaults                                          */
/* ------------------------------------------------------------------ */

describe('loadConfig auth defaults', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envVars = [
    'AUTH_MODE',
    'ADMIN_PASSWORD',
    'JWT_SECRET',
    'SARDEENZ_PUBLIC_URL',
    'SARDEENZ_INFERENCE_URL',
    'SARDEENZ_INFERENCE_API_KEY',
    'SARDEENZ_BFF_MAX_CONCURRENT_INFERENCE_REQUESTS_PER_USER',
    'SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS',
    'SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS',
    'SARDEENZ_PROMETHEUS_BEARER_TOKEN_PATH',
    'SARDEENZ_PROMETHEUS_CA_PATH',
    'SARDEENZ_PROMETHEUS_TENANT_NAMESPACE',
  ];

  beforeEach(() => {
    for (const key of envVars) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of envVars) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it('defaults AUTH_MODE to none', () => {
    const config = loadConfig();
    expect(config.authMode).toBe('none');
  });

  it('defaults ADMIN_PASSWORD to empty string', () => {
    const config = loadConfig();
    expect(config.adminPassword).toBe('');
  });

  it('reads AUTH_MODE from environment', () => {
    process.env['AUTH_MODE'] = 'simple';
    const config = loadConfig();
    expect(config.authMode).toBe('simple');
  });

  it('reads ADMIN_PASSWORD from environment', () => {
    process.env['ADMIN_PASSWORD'] = 'hunter2';
    const config = loadConfig();
    expect(config.adminPassword).toBe('hunter2');
  });

  it('defaults SARDEENZ_PUBLIC_URL to empty string', () => {
    const config = loadConfig();
    expect(config.publicUrl).toBe('');
  });

  it('reads SARDEENZ_PUBLIC_URL from environment', () => {
    process.env['SARDEENZ_PUBLIC_URL'] = 'https://dashboard.example.com';
    const config = loadConfig();
    expect(config.publicUrl).toBe('https://dashboard.example.com');
  });

  it('defaults the Prometheus auth/TLS/tenancy env vars to empty strings', () => {
    const config = loadConfig();
    expect(config.prometheusBearerTokenPath).toBe('');
    expect(config.prometheusCaPath).toBe('');
    expect(config.prometheusTenantNamespace).toBe('');
  });

  it('reads the Prometheus auth/TLS/tenancy env vars when set', () => {
    process.env['SARDEENZ_PROMETHEUS_BEARER_TOKEN_PATH'] =
      '/var/run/secrets/kubernetes.io/serviceaccount/token';
    process.env['SARDEENZ_PROMETHEUS_CA_PATH'] = '/etc/sardeenz/service-ca/service-ca.crt';
    process.env['SARDEENZ_PROMETHEUS_TENANT_NAMESPACE'] = 'sardeenz';
    const config = loadConfig();
    expect(config.prometheusBearerTokenPath).toBe(
      '/var/run/secrets/kubernetes.io/serviceaccount/token',
    );
    expect(config.prometheusCaPath).toBe('/etc/sardeenz/service-ca/service-ca.crt');
    expect(config.prometheusTenantNamespace).toBe('sardeenz');
  });

  it('rejects invalid AUTH_MODE values', () => {
    process.env['AUTH_MODE'] = 'kerberos';
    expect(() => loadConfig()).toThrow('Invalid AUTH_MODE: kerberos');
  });

  it('defaults SARDEENZ_INFERENCE_URL to http://localhost:8080', () => {
    const config = loadConfig();
    expect(config.inferenceUrl).toBe('http://localhost:8080');
  });

  it('reads SARDEENZ_INFERENCE_URL from environment', () => {
    process.env['SARDEENZ_INFERENCE_URL'] = 'http://proxy.example.com:8080';
    const config = loadConfig();
    expect(config.inferenceUrl).toBe('http://proxy.example.com:8080');
  });

  it('defaults SARDEENZ_INFERENCE_API_KEY to empty (proxy key disabled)', () => {
    expect(loadConfig().inferenceApiKey).toBe('');
  });

  it('reads SARDEENZ_INFERENCE_API_KEY from environment', () => {
    process.env['SARDEENZ_INFERENCE_API_KEY'] = 'shared-inference-key';
    expect(loadConfig().inferenceApiKey).toBe('shared-inference-key');
  });

  it('defaults the per-user inference concurrency cap to four', () => {
    expect(loadConfig().maxConcurrentInferenceRequestsPerUser).toBe(4);
  });

  it('reads a valid per-user inference concurrency cap from the environment', () => {
    process.env['SARDEENZ_BFF_MAX_CONCURRENT_INFERENCE_REQUESTS_PER_USER'] = '12';
    expect(loadConfig().maxConcurrentInferenceRequestsPerUser).toBe(12);
  });

  it.each(['0', '-1', '1.5', 'not-a-number', '', '9007199254740992'])(
    'rejects an invalid per-user inference concurrency cap of %j',
    (value) => {
      process.env['SARDEENZ_BFF_MAX_CONCURRENT_INFERENCE_REQUESTS_PER_USER'] = value;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_BFF_MAX_CONCURRENT_INFERENCE_REQUESTS_PER_USER must be a positive safe integer.',
      );
    },
  );

  it('defaults the upstream timeout to 20000', () => {
    expect(loadConfig().upstreamTimeoutMs).toBe(20_000);
  });

  it('reads a valid upstream timeout from the environment', () => {
    process.env['SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS'] = '20000';
    expect(loadConfig().upstreamTimeoutMs).toBe(20_000);
  });

  it.each(['0', '-1', '1.5', 'not-a-number', '', '9007199254740992'])(
    'rejects an invalid upstream timeout of %j',
    (value) => {
      process.env['SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS'] = value;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_BFF_UPSTREAM_TIMEOUT_MS must be a positive safe integer.',
      );
    },
  );

  it('defaults the leader retry budget to 50000', () => {
    expect(loadConfig().leaderRetryBudgetMs).toBe(50_000);
  });

  it('reads a valid leader retry budget from the environment', () => {
    process.env['SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS'] = '60000';
    expect(loadConfig().leaderRetryBudgetMs).toBe(60_000);
  });

  it.each(['0', '-1', '1.5', 'not-a-number', '', '9007199254740992'])(
    'rejects an invalid leader retry budget of %j',
    (value) => {
      process.env['SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS'] = value;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_BFF_LEADER_RETRY_BUDGET_MS must be a positive safe integer.',
      );
    },
  );
});

/* ------------------------------------------------------------------ */
/* loadConfig — control-plane TLS (ADR-041)                            */
/* ------------------------------------------------------------------ */

describe('loadConfig control-plane TLS', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envVars = ['SARDEENZ_CONTROL_PLANE_URL', 'SARDEENZ_SERVICE_CA_PATH'];

  beforeEach(() => {
    for (const key of envVars) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of envVars) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('defaults to a plaintext URL and an empty CA bundle', () => {
    const config = loadConfig();
    expect(config.controlPlaneUrl).toBe('http://localhost:3000');
    expect(config.serviceCaPath).toBe('');
  });

  it('reads both knobs when set', () => {
    process.env['SARDEENZ_CONTROL_PLANE_URL'] = 'https://sardeenz-control-plane.sardeenz.svc:3000';
    process.env['SARDEENZ_SERVICE_CA_PATH'] = '/etc/sardeenz/service-ca/service-ca.crt';
    const config = loadConfig();
    expect(config.controlPlaneUrl).toBe('https://sardeenz-control-plane.sardeenz.svc:3000');
    expect(config.serviceCaPath).toBe('/etc/sardeenz/service-ca/service-ca.crt');
  });

  it('rejects an https URL with no CA bundle (no system-root fallback)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_URL'] = 'https://sardeenz-control-plane.sardeenz.svc:3000';
    expect(() => loadConfig()).toThrow(/SARDEENZ_SERVICE_CA_PATH/);
  });

  it('rejects an https URL whose CA path is whitespace only', () => {
    process.env['SARDEENZ_CONTROL_PLANE_URL'] = 'https://sardeenz-control-plane.sardeenz.svc:3000';
    process.env['SARDEENZ_SERVICE_CA_PATH'] = '   ';
    expect(() => loadConfig()).toThrow(/SARDEENZ_SERVICE_CA_PATH/);
  });

  it('ignores a CA bundle when the URL is plaintext (dev default)', () => {
    process.env['SARDEENZ_SERVICE_CA_PATH'] = '/etc/sardeenz/service-ca/service-ca.crt';
    const config = loadConfig();
    expect(config.controlPlaneUrl).toBe('http://localhost:3000');
    expect(controlPlaneUsesTls(config)).toBe(false);
  });

  it('controlPlaneUsesTls is true only for an https:// URL', () => {
    expect(controlPlaneUsesTls({ controlPlaneUrl: 'https://cp.test:3000' })).toBe(true);
    expect(controlPlaneUsesTls({ controlPlaneUrl: 'http://cp.test:3000' })).toBe(false);
  });

  it('effectiveLeaderRetryBudgetMs clamps to the larger value', () => {
    expect(
      effectiveLeaderRetryBudgetMs({ upstreamTimeoutMs: 20_000, leaderRetryBudgetMs: 50_000 }),
    ).toBe(50_000);
    // A misconfiguration can only lengthen these two mutations, never shorten them.
    expect(
      effectiveLeaderRetryBudgetMs({ upstreamTimeoutMs: 60_000, leaderRetryBudgetMs: 50_000 }),
    ).toBe(60_000);
  });
});
