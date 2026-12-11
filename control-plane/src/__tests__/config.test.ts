import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { loadConfig, redactUrl } from '../config.js';

describe('loadConfig', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'SARDEENZ_CONTROL_PLANE_LISTEN_ADDR',
    'SARDEENZ_CONTROL_PLANE_ADMIN_ADDR',
    'SARDEENZ_LISTEN_ADDR',
    'SARDEENZ_LOG_LEVEL',
    'SARDEENZ_REDIS_URL',
    'SARDEENZ_DATABASE_URL',
    'SARDEENZ_REDIS_KEY_PREFIX',
    'SARDEENZ_EVICTION_MAX_PER_CYCLE',
    'SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT',
    'SARDEENZ_POOL_PRESSURE_ENABLED',
    'SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT',
    'SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT',
    'SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS',
    'SARDEENZ_REBALANCE_DEFAULT_MODE',
    'SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT',
    'SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT',
    'SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT',
    'SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT',
    'SARDEENZ_REBALANCE_DEBOUNCE_TICKS',
    'SARDEENZ_REBALANCE_MIN_ACTIVE_SECS',
    'SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS',
    'SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS',
    'SARDEENZ_REBALANCE_BREAKER_THRESHOLD',
    'SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS',
    'SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY',
    'SARDEENZ_WORKER_VANISHED_AFTER_TICKS',
    'SARDEENZ_MODEL_IMPORT_MAX_MODELS',
    'SARDEENZ_MODEL_IMPORT_MAX_DOCUMENT_BYTES',
    'SARDEENZ_SLEEP_TIMEOUT_SECS',
    'SARDEENZ_SIF_IMPORTER',
    'SARDEENZ_API_TOKEN',
    'SARDEENZ_WORKER_TOKEN',
    'SARDEENZ_WEIGHTS_API_TOKEN',
    'SARDEENZ_WEIGHTS_PLACEMENT_TIMEOUT_SECS',
    'SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES',
    'SARDEENZ_ALLOW_UNAUTHENTICATED_API',
    'SARDEENZ_CONTROL_PLANE_TLS_CERT_PATH',
    'SARDEENZ_CONTROL_PLANE_TLS_KEY_PATH',
    'SARDEENZ_SERVICE_CA_PATH',
  ];

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    // Default fixture: the shape every in-cluster deployment runs — both tokens set, no opt-out.
    process.env['SARDEENZ_API_TOKEN'] = 'test-api-token';
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_WEIGHTS_API_TOKEN'] = 'test-weights-token';
  });

  afterEach(() => {
    for (const key of envKeys) {
      if (savedEnv[key] !== undefined) {
        process.env[key] = savedEnv[key];
      } else {
        delete process.env[key];
      }
    }
  });

  it('uses defaults when no configuration env vars are set', () => {
    const config = loadConfig();
    expect(config.listenAddr).toBe('0.0.0.0');
    expect(config.listenPort).toBe(3000);
    expect(config.adminListenAddr).toBe('0.0.0.0');
    expect(config.adminListenPort).toBe(3001);
    expect(config.logLevel).toBe('info');
    expect(config.redisKeyPrefix).toBe('sardeenz');
    expect(config.evictionMaxPerCycle).toBe(3);
    expect(config.sifImporter).toBe('oras');
  });

  it('reads SARDEENZ_CONTROL_PLANE_LISTEN_ADDR from env', () => {
    process.env['SARDEENZ_CONTROL_PLANE_LISTEN_ADDR'] = '127.0.0.1:3100';
    const config = loadConfig();
    expect(config.listenAddr).toBe('127.0.0.1');
    expect(config.listenPort).toBe(3100);
  });

  it('falls back to the legacy SARDEENZ_LISTEN_ADDR', () => {
    process.env['SARDEENZ_LISTEN_ADDR'] = '127.0.0.1:3200';
    const config = loadConfig();
    expect(config.listenPort).toBe(3200);
  });

  it('prefers SARDEENZ_CONTROL_PLANE_LISTEN_ADDR over the legacy name', () => {
    process.env['SARDEENZ_CONTROL_PLANE_LISTEN_ADDR'] = '127.0.0.1:3100';
    process.env['SARDEENZ_LISTEN_ADDR'] = '127.0.0.1:3200';
    const config = loadConfig();
    expect(config.listenPort).toBe(3100);
  });

  it('defaults the listen port to 3000 for a colon-less address (#258)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_LISTEN_ADDR'] = '127.0.0.1';
    const config = loadConfig();
    expect(config.listenAddr).toBe('127.0.0.1');
    expect(config.listenPort).toBe(3000);
  });

  it('keeps a bracketed IPv6 host with an explicit port working (#258)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_LISTEN_ADDR'] = '[::1]:3100';
    const config = loadConfig();
    expect(config.listenAddr).toBe('[::1]');
    expect(config.listenPort).toBe(3100);
  });

  it('reads SARDEENZ_CONTROL_PLANE_ADMIN_ADDR from env (#135)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_ADMIN_ADDR'] = '127.0.0.1:3999';
    const config = loadConfig();
    expect(config.adminListenAddr).toBe('127.0.0.1');
    expect(config.adminListenPort).toBe(3999);
  });

  it('defaults the admin port to 3001 for a colon-less address (#135)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_ADMIN_ADDR'] = '127.0.0.1';
    const config = loadConfig();
    expect(config.adminListenAddr).toBe('127.0.0.1');
    expect(config.adminListenPort).toBe(3001);
  });

  it('rejects an invalid admin port (#135)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_ADMIN_ADDR'] = '0.0.0.0:abc';
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_CONTROL_PLANE_ADMIN_ADDR must have an integer port between 1 and 65535',
    );
  });

  it('rejects an admin port colliding with the API port (#135)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_LISTEN_ADDR'] = '0.0.0.0:3000';
    process.env['SARDEENZ_CONTROL_PLANE_ADMIN_ADDR'] = '0.0.0.0:3000';
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_CONTROL_PLANE_ADMIN_ADDR must not bind the same port as SARDEENZ_CONTROL_PLANE_LISTEN_ADDR (both resolved to 3000)',
    );
  });

  it.each(['0.0.0.0:abc', '0.0.0.0:', ':0', ':65536', '0.0.0.0:-1', '0.0.0.0:3100.5'])(
    'rejects SARDEENZ_CONTROL_PLANE_LISTEN_ADDR=%s instead of booting an invalid port (#258)',
    (raw) => {
      process.env['SARDEENZ_CONTROL_PLANE_LISTEN_ADDR'] = raw;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_CONTROL_PLANE_LISTEN_ADDR (or the legacy SARDEENZ_LISTEN_ADDR) must have an integer port between 1 and 65535',
      );
    },
  );

  it('rejects an invalid port on the legacy SARDEENZ_LISTEN_ADDR too (#258)', () => {
    process.env['SARDEENZ_LISTEN_ADDR'] = '127.0.0.1:0';
    expect(() => loadConfig()).toThrow(
      'Environment variable SARDEENZ_CONTROL_PLANE_LISTEN_ADDR (or the legacy SARDEENZ_LISTEN_ADDR) must have an integer port between 1 and 65535',
    );
  });

  it('reads SARDEENZ_LOG_LEVEL from env', () => {
    process.env['SARDEENZ_LOG_LEVEL'] = 'debug';
    const config = loadConfig();
    expect(config.logLevel).toBe('debug');
  });

  it('reads integer env vars', () => {
    process.env['SARDEENZ_EVICTION_MAX_PER_CYCLE'] = '10';
    const config = loadConfig();
    expect(config.evictionMaxPerCycle).toBe(10);
  });

  it('defaults the co-location headroom cap to 50 percent (#276)', () => {
    const config = loadConfig();
    expect(config.colocationMaxPoolHeadroomPercent).toBe(50);
  });

  it.each([
    ['0', 0],
    ['100', 100],
    ['75', 75],
  ])('accepts SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT=%s as %d (#276)', (raw, expected) => {
    process.env['SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT'] = raw;
    expect(loadConfig().colocationMaxPoolHeadroomPercent).toBe(expected);
  });

  it.each(['101', '500', '-1', '0.5', 'fifty', ''])(
    'rejects SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT=%s instead of silently mis-capping (#276)',
    (raw) => {
      process.env['SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT'] = raw;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT must be an integer percent between 0 and 100',
      );
    },
  );

  // Phase 5 (#277) shared-pool pressure knobs: defaults, overrides, and the boot-time
  // validators (the only thing keeping a response wave from being sized against a target it
  // can never reach, or a '0.5' from being truncated into a valid percent).
  it('defaults the pool-pressure knobs to false/90/75/3 (#277)', () => {
    const config = loadConfig();
    expect(config.poolPressureEnabled).toBe(false);
    expect(config.poolPressureThresholdPercent).toBe(90);
    expect(config.poolPressureReleaseTargetPercent).toBe(75);
    expect(config.poolPressureDebounceTicks).toBe(3);
  });

  it('reads the pool-pressure knobs from env (#277)', () => {
    process.env['SARDEENZ_POOL_PRESSURE_ENABLED'] = 'true';
    process.env['SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT'] = '80';
    process.env['SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT'] = '50';
    process.env['SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS'] = '5';
    // The rebalance pool threshold (default 80) must sit below the enabled pool-pressure threshold.
    process.env['SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT'] = '70';
    process.env['SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT'] = '60';
    const config = loadConfig();
    expect(config.poolPressureEnabled).toBe(true);
    expect(config.poolPressureThresholdPercent).toBe(80);
    expect(config.poolPressureReleaseTargetPercent).toBe(50);
    expect(config.poolPressureDebounceTicks).toBe(5);
  });

  it.each(['0', '101', '0.5', 'fifty', ''])(
    'rejects SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT=%s instead of silently mis-sizing the trigger (#277)',
    (raw) => {
      process.env['SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT'] = raw;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT must be an integer percent between 1 and 100',
      );
    },
  );

  it('rejects SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT at or above THRESHOLD_PERCENT (#277)', () => {
    process.env['SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT'] = '60';
    process.env['SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT'] = '60';
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT (60) must be below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT (60)',
    );
  });

  it('rejects a release target above the threshold (#277)', () => {
    process.env['SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT'] = '60';
    process.env['SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT'] = '95';
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT (95) must be below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT (60)',
    );
  });

  it('rejects THRESHOLD below the DEFAULT release target when only THRESHOLD is set (#277 cross-check)', () => {
    // Regression pin for the default-then-validate order: THRESHOLD=60 + unset target (75)
    // must fail at boot, not boot with a wave that can never relieve the band it fires in.
    process.env['SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT'] = '60';
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT (75) must be below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT (60)',
    );
  });

  it('rejects an out-of-domain SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT (#277)', () => {
    process.env['SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT'] = '0';
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT must be an integer percent between 1 and 100',
    );
  });

  it.each(['0', '61', '-1'])(
    'rejects SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS=%s (0 acts on a single-tick spike, >60 silently disables) (#277)',
    (raw) => {
      process.env['SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS'] = raw;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS must be an integer between 1 and 60',
      );
    },
  );

  // ADR-045 (#420) rebalance policy knobs.
  it('defaults the rebalance policy knobs (#420)', () => {
    const config = loadConfig();
    expect(config.rebalanceMemoryThresholdPercent).toBe(80);
    expect(config.rebalanceMemoryReleaseTargetPercent).toBe(70);
    expect(config.rebalancePoolThresholdPercent).toBe(80);
    expect(config.rebalancePoolReleaseTargetPercent).toBe(70);
    expect(config.rebalanceDebounceTicks).toBe(3);
    expect(config.rebalanceMinActiveSecs).toBe(300);
    expect(config.rebalanceAllowSimulatedTelemetry).toBe(false);
  });

  it('reads the rebalance policy knobs from env (#420)', () => {
    process.env['SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT'] = '90';
    process.env['SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT'] = '60';
    process.env['SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT'] = '85';
    process.env['SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT'] = '55';
    process.env['SARDEENZ_REBALANCE_DEBOUNCE_TICKS'] = '5';
    process.env['SARDEENZ_REBALANCE_MIN_ACTIVE_SECS'] = '0';
    process.env['SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY'] = 'true';
    const config = loadConfig();
    expect(config.rebalanceMemoryThresholdPercent).toBe(90);
    expect(config.rebalanceMemoryReleaseTargetPercent).toBe(60);
    expect(config.rebalancePoolThresholdPercent).toBe(85);
    expect(config.rebalancePoolReleaseTargetPercent).toBe(55);
    expect(config.rebalanceDebounceTicks).toBe(5);
    expect(config.rebalanceMinActiveSecs).toBe(0);
    expect(config.rebalanceAllowSimulatedTelemetry).toBe(true);
  });

  it('defaults the cooldown/breaker knobs (#421)', () => {
    const config = loadConfig();
    expect(config.rebalanceModelCooldownSecs).toBe(900);
    expect(config.rebalanceFailureCooldownSecs).toBe(1800);
    expect(config.rebalanceBreakerThreshold).toBe(3);
    expect(config.rebalanceBreakerWindowSecs).toBe(1800);
  });

  it('reads the cooldown/breaker knobs from env (#421)', () => {
    process.env['SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS'] = '0';
    process.env['SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS'] = '86400';
    process.env['SARDEENZ_REBALANCE_BREAKER_THRESHOLD'] = '100';
    process.env['SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS'] = '1';
    const config = loadConfig();
    expect(config.rebalanceModelCooldownSecs).toBe(0);
    expect(config.rebalanceFailureCooldownSecs).toBe(86400);
    expect(config.rebalanceBreakerThreshold).toBe(100);
    expect(config.rebalanceBreakerWindowSecs).toBe(1);
  });

  describe.each([
    ['SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS', ['-1', '86401', '0.5', 'abc']],
    ['SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS', ['-1', '86401', '1.5', 'abc']],
    ['SARDEENZ_REBALANCE_BREAKER_THRESHOLD', ['0', '101', '-1', 'abc']],
    ['SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS', ['0', '86401', '-1', 'abc']],
  ] as const)('%s (#421)', (name, bad) => {
    it.each(bad)('rejects %j', (raw) => {
      process.env[name] = raw;
      expect(() => loadConfig()).toThrow(`${name} must be`);
    });
  });

  describe.each([
    'SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT',
    'SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT',
    'SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT',
    'SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT',
  ])('%s (#420)', (name) => {
    it.each(['0', '101', '0.5', 'fifty', ''])('rejects %j', (raw) => {
      process.env[name] = raw;
      expect(() => loadConfig()).toThrow(`${name} must be an integer percent between 1 and 100`);
    });
  });

  it.each(['0', '61', '-1', '1.5', 'x'])(
    'rejects SARDEENZ_REBALANCE_DEBOUNCE_TICKS=%s (#420)',
    (raw) => {
      process.env['SARDEENZ_REBALANCE_DEBOUNCE_TICKS'] = raw;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_REBALANCE_DEBOUNCE_TICKS must be an integer between 1 and 60',
      );
    },
  );

  it.each(['-1', '0.5', 'x', '86401'])(
    'rejects SARDEENZ_REBALANCE_MIN_ACTIVE_SECS=%s (#420)',
    (raw) => {
      process.env['SARDEENZ_REBALANCE_MIN_ACTIVE_SECS'] = raw;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_REBALANCE_MIN_ACTIVE_SECS must be an integer number of seconds between 0 and 86400',
      );
    },
  );

  it.each([
    ['MEMORY', '70', '70'],
    ['MEMORY', '70', '75'],
    ['POOL', '70', '70'],
    ['POOL', '70', '75'],
  ])(
    'rejects a %s release target at or above its threshold (%s/%s) (#420)',
    (kind, release, threshold) => {
      process.env[`SARDEENZ_REBALANCE_${kind}_RELEASE_TARGET_PERCENT`] = release;
      process.env[`SARDEENZ_REBALANCE_${kind}_THRESHOLD_PERCENT`] =
        threshold === '75' ? '65' : threshold;
      expect(() => loadConfig()).toThrow(
        `SARDEENZ_REBALANCE_${kind}_RELEASE_TARGET_PERCENT (${release}) must be below SARDEENZ_REBALANCE_${kind}_THRESHOLD_PERCENT`,
      );
    },
  );

  it('rejects a lone threshold below the DEFAULT release target (#420 cross-check order)', () => {
    process.env['SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT'] = '65';
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT (70) must be below SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT (65)',
    );
  });

  it('rejects the rebalance pool threshold at or above the pool-pressure threshold while the stop is enabled (#420)', () => {
    process.env['SARDEENZ_POOL_PRESSURE_ENABLED'] = 'true';
    process.env['SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT'] = '80';
    process.env['SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT'] = '80';
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT (80) must be below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT (80) while SARDEENZ_POOL_PRESSURE_ENABLED is on',
    );
  });

  it('boots with equal pool thresholds when the pool-pressure stop is disabled (#420)', () => {
    process.env['SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT'] = '80';
    process.env['SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT'] = '80';
    expect(() => loadConfig()).not.toThrow();
  });

  it('boots when the rebalance pool threshold is below the enabled pool-pressure threshold (#420)', () => {
    process.env['SARDEENZ_POOL_PRESSURE_ENABLED'] = 'true';
    process.env['SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT'] = '90';
    process.env['SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT'] = '80';
    expect(() => loadConfig()).not.toThrow();
  });

  it('defaults SARDEENZ_REBALANCE_DEFAULT_MODE to off (#417)', () => {
    expect(loadConfig().rebalanceDefaultMode).toBe('off');
  });

  it.each(['off', 'advisory', 'automatic'])(
    'accepts SARDEENZ_REBALANCE_DEFAULT_MODE=%s (#417)',
    (raw) => {
      process.env['SARDEENZ_REBALANCE_DEFAULT_MODE'] = raw;
      expect(loadConfig().rebalanceDefaultMode).toBe(raw);
    },
  );

  it.each(['Advisory', 'on', ''])(
    'rejects SARDEENZ_REBALANCE_DEFAULT_MODE=%j instead of guessing a mode (#417)',
    (raw) => {
      process.env['SARDEENZ_REBALANCE_DEFAULT_MODE'] = raw;
      expect(() => loadConfig()).toThrow('SARDEENZ_REBALANCE_DEFAULT_MODE must be');
    },
  );

  it('defaults the vanished-worker confirmation window to 3 ticks (#403)', () => {
    expect(loadConfig().workerVanishedAfterTicks).toBe(3);
  });

  it('reads SARDEENZ_WORKER_VANISHED_AFTER_TICKS (#403)', () => {
    process.env['SARDEENZ_WORKER_VANISHED_AFTER_TICKS'] = '7';
    expect(loadConfig().workerVanishedAfterTicks).toBe(7);
  });

  it.each(['0', '-1', '0.5', 'fifty', ''])(
    'rejects SARDEENZ_WORKER_VANISHED_AFTER_TICKS=%s instead of reaping on bad evidence (#403)',
    (raw) => {
      process.env['SARDEENZ_WORKER_VANISHED_AFTER_TICKS'] = raw;
      expect(() => loadConfig()).toThrow(
        'SARDEENZ_WORKER_VANISHED_AFTER_TICKS must be an integer between 1 and 60',
      );
    },
  );

  it('defaults the import document cap to the contract maximum (1 MiB)', () => {
    expect(loadConfig().modelImportMaxDocumentBytes).toBe(1_048_576);
  });

  it('refuses an import document cap the transport could never carry', () => {
    // The JSON-wrapped body is bounded at 4 MiB on both hops and the contract caps `document` at
    // 1048576 bytes: a larger configured value would only turn a document error into a
    // transport 413.
    process.env['SARDEENZ_MODEL_IMPORT_MAX_DOCUMENT_BYTES'] = '16777216';
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_MODEL_IMPORT_MAX_DOCUMENT_BYTES must be an integer between 1024 and 1048576',
    );
  });

  it('allows the placeholder importer only when explicitly requested', () => {
    process.env['SARDEENZ_SIF_IMPORTER'] = 'stub';
    expect(loadConfig().sifImporter).toBe('stub');
  });

  it('rejects an invalid importer instead of silently selecting the placeholder', () => {
    process.env['SARDEENZ_SIF_IMPORTER'] = 'oraz';
    expect(() => loadConfig()).toThrow(
      'Environment variable SARDEENZ_SIF_IMPORTER must be "oras" or "stub", got: oraz',
    );
  });

  it('throws when both tokens are unset and the opt-out is absent', () => {
    delete process.env['SARDEENZ_API_TOKEN'];
    delete process.env['SARDEENZ_WORKER_TOKEN'];
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_API_TOKEN and SARDEENZ_WORKER_TOKEN must be set. ' +
        'Set SARDEENZ_ALLOW_UNAUTHENTICATED_API=true to run without authentication (dev only).',
    );
  });

  it('throws when only SARDEENZ_API_TOKEN is set and the opt-out is absent', () => {
    delete process.env['SARDEENZ_WORKER_TOKEN'];
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_WORKER_TOKEN must be set. ' +
        'Set SARDEENZ_ALLOW_UNAUTHENTICATED_API=true to run without authentication (dev only).',
    );
  });

  it('throws when only SARDEENZ_WORKER_TOKEN is set and the opt-out is absent', () => {
    delete process.env['SARDEENZ_API_TOKEN'];
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_API_TOKEN must be set. ' +
        'Set SARDEENZ_ALLOW_UNAUTHENTICATED_API=true to run without authentication (dev only).',
    );
  });

  it('throws when SARDEENZ_API_TOKEN is set to an empty string', () => {
    process.env['SARDEENZ_API_TOKEN'] = '';
    expect(() => loadConfig()).toThrow('SARDEENZ_API_TOKEN must be set.');
  });

  it('throws when SARDEENZ_WORKER_TOKEN is set to an empty string', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = '';
    expect(() => loadConfig()).toThrow('SARDEENZ_WORKER_TOKEN must be set.');
  });

  it('throws when SARDEENZ_API_TOKEN is whitespace-only (#268)', () => {
    process.env['SARDEENZ_API_TOKEN'] = ' \t ';
    expect(() => loadConfig()).toThrow('SARDEENZ_API_TOKEN must be set.');
  });

  it('throws when SARDEENZ_WORKER_TOKEN is whitespace-only (#268)', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = '   ';
    expect(() => loadConfig()).toThrow('SARDEENZ_WORKER_TOKEN must be set.');
  });

  it('starts on a whitespace-only token with the dev opt-out (#268)', () => {
    process.env['SARDEENZ_API_TOKEN'] = '   ';
    process.env['SARDEENZ_WORKER_TOKEN'] = '   ';
    process.env['SARDEENZ_ALLOW_UNAUTHENTICATED_API'] = 'true';
    expect(loadConfig().apiToken).toBe('   ');
  });

  it('keeps a token with surrounding whitespace byte-exact (#268)', () => {
    process.env['SARDEENZ_API_TOKEN'] = ' padded-token ';
    expect(loadConfig().apiToken).toBe(' padded-token ');
  });

  it('starts when both tokens are set without the opt-out', () => {
    const config = loadConfig();
    expect(config.apiToken).toBe('test-api-token');
    expect(config.workerToken).toBe('test-worker-token');
  });

  it('starts with SARDEENZ_ALLOW_UNAUTHENTICATED_API=true and both tokens unset', () => {
    delete process.env['SARDEENZ_API_TOKEN'];
    delete process.env['SARDEENZ_WORKER_TOKEN'];
    process.env['SARDEENZ_ALLOW_UNAUTHENTICATED_API'] = 'true';
    const config = loadConfig();
    expect(config.apiToken).toBe('');
    expect(config.workerToken).toBe('');
  });

  it('starts with SARDEENZ_ALLOW_UNAUTHENTICATED_API=1 and both tokens unset', () => {
    delete process.env['SARDEENZ_API_TOKEN'];
    delete process.env['SARDEENZ_WORKER_TOKEN'];
    process.env['SARDEENZ_ALLOW_UNAUTHENTICATED_API'] = '1';
    expect(loadConfig().workerToken).toBe('');
  });

  it('treats SARDEENZ_ALLOW_UNAUTHENTICATED_API=false like an absent opt-out', () => {
    delete process.env['SARDEENZ_API_TOKEN'];
    delete process.env['SARDEENZ_WORKER_TOKEN'];
    process.env['SARDEENZ_ALLOW_UNAUTHENTICATED_API'] = 'false';
    expect(() => loadConfig()).toThrow(/SARDEENZ_ALLOW_UNAUTHENTICATED_API/);
  });

  // API-listener TLS (ADR-041): paths are stored, never read here; the pair is all-or-nothing.
  it('defaults the TLS cert/key paths and the service CA to empty (plaintext dev)', () => {
    const config = loadConfig();
    expect(config.tlsCertPath).toBe('');
    expect(config.tlsKeyPath).toBe('');
    expect(config.serviceCaPath).toBe('');
  });

  it('stores both TLS paths when both are set (ADR-041)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_TLS_CERT_PATH'] = '/etc/sardeenz/tls/tls.crt';
    process.env['SARDEENZ_CONTROL_PLANE_TLS_KEY_PATH'] = '/etc/sardeenz/tls/tls.key';
    const config = loadConfig();
    expect(config.tlsCertPath).toBe('/etc/sardeenz/tls/tls.crt');
    expect(config.tlsKeyPath).toBe('/etc/sardeenz/tls/tls.key');
  });

  it('rejects a cert without a key (ADR-041)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_TLS_CERT_PATH'] = '/etc/sardeenz/tls/tls.crt';
    expect(() => loadConfig()).toThrow(/must be set together/);
    expect(() => loadConfig()).toThrow(/SARDEENZ_CONTROL_PLANE_TLS_KEY_PATH/);
  });

  it('rejects a key without a cert (ADR-041)', () => {
    process.env['SARDEENZ_CONTROL_PLANE_TLS_KEY_PATH'] = '/etc/sardeenz/tls/tls.key';
    expect(() => loadConfig()).toThrow(/must be set together/);
    expect(() => loadConfig()).toThrow(/SARDEENZ_CONTROL_PLANE_TLS_CERT_PATH/);
  });

  it('reads SARDEENZ_SERVICE_CA_PATH when set (dead wiring until #371)', () => {
    process.env['SARDEENZ_SERVICE_CA_PATH'] = '/etc/sardeenz/service-ca/service-ca.crt';
    expect(loadConfig().serviceCaPath).toBe('/etc/sardeenz/service-ca/service-ca.crt');
  });

  // ADR-042: the third fail-closed token, its dev escape hatch, and the two placement knobs.
  it('throws-when-weights-token-unset names the missing variable (#372)', () => {
    delete process.env['SARDEENZ_WEIGHTS_API_TOKEN'];
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_WEIGHTS_API_TOKEN must be set. ' +
        'Set SARDEENZ_ALLOW_UNAUTHENTICATED_API=true to run without authentication (dev only).',
    );
  });

  it('throws-when-weights-token-blank treats an empty Secret value as missing (#372)', () => {
    process.env['SARDEENZ_WEIGHTS_API_TOKEN'] = '';
    expect(() => loadConfig()).toThrow('SARDEENZ_WEIGHTS_API_TOKEN must be set.');
  });

  it('throws-when-weights-token-whitespace treats a whitespace value as missing (#372)', () => {
    process.env['SARDEENZ_WEIGHTS_API_TOKEN'] = ' \t ';
    expect(() => loadConfig()).toThrow('SARDEENZ_WEIGHTS_API_TOKEN must be set.');
  });

  it('starts-with-opt-out-and-blank-weights-token keeps the token empty (#372)', () => {
    delete process.env['SARDEENZ_WEIGHTS_API_TOKEN'];
    process.env['SARDEENZ_ALLOW_UNAUTHENTICATED_API'] = 'true';

    const config = loadConfig();

    expect(config.weightsApiToken).toBe('');
    expect(config.apiToken).toBe('test-api-token');
  });

  it('keeps-padded-weights-token-byte-exact leaves the stored value untouched (#372)', () => {
    process.env['SARDEENZ_WEIGHTS_API_TOKEN'] = ' padded-weights ';
    expect(loadConfig().weightsApiToken).toBe(' padded-weights ');
  });

  it('weights-placement-timeout-defaults-to-3600 (#372)', () => {
    expect(loadConfig().weightsPlacementTimeoutSecs).toBe(3600);
  });

  it('weights-placement-timeout-rejects-zero-negative-junk (#372)', () => {
    for (const raw of ['0', '-5', '86401', 'junk']) {
      process.env['SARDEENZ_WEIGHTS_PLACEMENT_TIMEOUT_SECS'] = raw;
      expect(() => loadConfig()).toThrow(/SARDEENZ_WEIGHTS_PLACEMENT_TIMEOUT_SECS/);
    }
  });

  it('max-uncompressed-bytes-unset-undefined is the 4x-the-layer default (#372)', () => {
    expect(loadConfig().weightsMaxUncompressedBytes).toBeUndefined();
  });

  it('max-uncompressed-bytes-parses (#372)', () => {
    process.env['SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES'] = '1073741824';
    expect(loadConfig().weightsMaxUncompressedBytes).toBe(1073741824);
  });

  it('max-uncompressed-bytes-rejects-junk instead of silently truncating (#372)', () => {
    for (const raw of ['0', '-1', 'abc', '1.5', '1e9']) {
      process.env['SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES'] = raw;
      expect(() => loadConfig()).toThrow(/SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES/);
    }
  });
});

describe('redactUrl', () => {
  it('masks password in URL', () => {
    const result = redactUrl('redis://user:secret@localhost:6379/0');
    expect(result).toContain('***');
    expect(result).not.toContain('secret');
  });

  it('passes through URLs without password', () => {
    const result = redactUrl('redis://localhost:6379');
    expect(result).not.toContain('***');
  });

  it('returns (invalid URL) for non-URLs', () => {
    const result = redactUrl('not-a-url');
    expect(result).toBe('(invalid URL)');
  });
});
