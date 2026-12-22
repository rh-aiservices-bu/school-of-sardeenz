import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { loadConfig, resolveMode } from '../config.js';

describe('loadConfig', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'SARDEENZ_WORKER_TOKEN',
    'SARDEENZ_ALLOW_UNAUTHENTICATED_API',
    'SARDEENZ_RUNNER_ENTRYPOINT',
    'SARDEENZ_RUNNER_CATALOG_URL',
    'SARDEENZ_ALLOW_INSECURE_CATALOG',
    'SARDEENZ_SERVICE_CA_PATH',
    'SARDEENZ_RUNNER_LOGS_TO_STDOUT',
    'SARDEENZ_RUNNER_RUNTIME_LOG_LINES',
    'SARDEENZ_WORKER_MODE',
    'SARDEENZ_INFERENCE_SIM_BIN',
    'SARDEENZ_INFERENCE_SIM_ARGS',
  ];

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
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

  it('throws when SARDEENZ_WORKER_TOKEN is unset and the opt-out is absent', () => {
    expect(() => loadConfig()).toThrow(
      'SARDEENZ_WORKER_TOKEN must be set. ' +
        'Set SARDEENZ_ALLOW_UNAUTHENTICATED_API=true to run without authentication (dev only).',
    );
  });

  it('throws when SARDEENZ_WORKER_TOKEN is set to an empty string', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = '';
    expect(() => loadConfig()).toThrow('SARDEENZ_WORKER_TOKEN must be set.');
  });

  it('throws when SARDEENZ_WORKER_TOKEN is whitespace-only (#268)', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = ' \t ';
    expect(() => loadConfig()).toThrow('SARDEENZ_WORKER_TOKEN must be set.');
  });

  it('starts on a whitespace-only token with the dev opt-out (#268)', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = '   ';
    process.env['SARDEENZ_ALLOW_UNAUTHENTICATED_API'] = 'true';
    expect(loadConfig().workerToken).toBe('   ');
  });

  it('keeps a token with surrounding whitespace byte-exact (#268)', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = ' padded-token ';
    expect(loadConfig().workerToken).toBe(' padded-token ');
  });

  it('starts with SARDEENZ_ALLOW_UNAUTHENTICATED_API=true and no token', () => {
    process.env['SARDEENZ_ALLOW_UNAUTHENTICATED_API'] = 'true';
    expect(loadConfig().workerToken).toBe('');
  });

  it('starts with SARDEENZ_ALLOW_UNAUTHENTICATED_API=1 and no token', () => {
    process.env['SARDEENZ_ALLOW_UNAUTHENTICATED_API'] = '1';
    expect(loadConfig().workerToken).toBe('');
  });

  it('treats SARDEENZ_ALLOW_UNAUTHENTICATED_API=false like an absent opt-out', () => {
    process.env['SARDEENZ_ALLOW_UNAUTHENTICATED_API'] = 'false';
    expect(() => loadConfig()).toThrow(/SARDEENZ_ALLOW_UNAUTHENTICATED_API/);
  });

  it('starts when SARDEENZ_WORKER_TOKEN is set without the opt-out', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    expect(loadConfig().workerToken).toBe('test-worker-token');
  });

  it('refuses to start when SARDEENZ_RUNNER_ENTRYPOINT resolves to an empty argv (#238)', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_RUNNER_ENTRYPOINT'] = ',, '; // envList filters every segment out
    expect(() => loadConfig()).toThrow(/SARDEENZ_RUNNER_ENTRYPOINT/);
  });

  it('accepts a non-`-m` SARDEENZ_RUNNER_ENTRYPOINT override as a verbatim-only seed (#238)', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_RUNNER_ENTRYPOINT'] = 'python3,sardeenz_vllm_runner.py';
    expect(loadConfig().apptainer.runnerEntrypoint).toEqual(['python3', 'sardeenz_vllm_runner.py']);
  });

  it('defaults SARDEENZ_RUNNER_CATALOG_URL to the official catalog (#289)', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    expect(loadConfig().catalogUrl).toBe(
      'https://raw.githubusercontent.com/rh-aiservices-bu/school-of-sardeenz/refs/heads/main/runners.yaml',
    );
  });

  it('honours an explicit SARDEENZ_RUNNER_CATALOG_URL', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_RUNNER_CATALOG_URL'] = '/weights/runners.yaml';
    expect(loadConfig().catalogUrl).toBe('/weights/runners.yaml');
  });

  it('defaults SARDEENZ_ALLOW_INSECURE_CATALOG to false', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    expect(loadConfig().allowInsecureCatalog).toBe(false);
  });

  it('parses SARDEENZ_ALLOW_INSECURE_CATALOG=true', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_ALLOW_INSECURE_CATALOG'] = 'true';
    expect(loadConfig().allowInsecureCatalog).toBe(true);
    process.env['SARDEENZ_ALLOW_INSECURE_CATALOG'] = '0';
    expect(loadConfig().allowInsecureCatalog).toBe(false);
  });

  // Declared and plumbed for #371 (I3's Redis client); no consumer in I1 (ADR-041 decision 4).
  it('defaults SARDEENZ_SERVICE_CA_PATH to empty', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    expect(loadConfig().serviceCaPath).toBe('');
  });

  it('reads SARDEENZ_SERVICE_CA_PATH when set', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_SERVICE_CA_PATH'] = '/etc/sardeenz/service-ca/service-ca.crt';
    expect(loadConfig().serviceCaPath).toBe('/etc/sardeenz/service-ca/service-ca.crt');
  });

  it('defaults SARDEENZ_RUNNER_LOGS_TO_STDOUT to on, for both launchers', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    const config = loadConfig();
    expect(config.mirrorRunnerLogs).toBe(true);
    expect(config.apptainer.mirrorRunnerLogs).toBe(true);
  });

  it('disables runner log mirroring with SARDEENZ_RUNNER_LOGS_TO_STDOUT=false', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_RUNNER_LOGS_TO_STDOUT'] = 'false';
    const config = loadConfig();
    expect(config.mirrorRunnerLogs).toBe(false);
    expect(config.apptainer.mirrorRunnerLogs).toBe(false);
  });

  it('defaults SARDEENZ_RUNNER_RUNTIME_LOG_LINES to 1000 and reads an override', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    expect(loadConfig().runtimeLogLines).toBe(1000);
    process.env['SARDEENZ_RUNNER_RUNTIME_LOG_LINES'] = '0';
    expect(loadConfig().runtimeLogLines).toBe(0);
  });

  it('keeps the runtime-log buffer when the pod-log mirror is off', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_RUNNER_LOGS_TO_STDOUT'] = 'false';
    expect(loadConfig().runtimeLogLines).toBe(1000);
  });

  it('rejects a negative SARDEENZ_RUNNER_RUNTIME_LOG_LINES', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_RUNNER_RUNTIME_LOG_LINES'] = '-1';
    expect(() => loadConfig()).toThrow('Invalid SARDEENZ_RUNNER_RUNTIME_LOG_LINES');
  });

  it("parses SARDEENZ_WORKER_MODE=sim", () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_WORKER_MODE'] = 'sim';
    expect(loadConfig().mode).toBe('sim');
  });

  it('defaults SARDEENZ_INFERENCE_SIM_BIN to llm-d-inference-sim', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_WORKER_MODE'] = 'sim';
    expect(loadConfig().sim?.simBin).toBe('llm-d-inference-sim');
  });

  it('honours SARDEENZ_INFERENCE_SIM_BIN override', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_INFERENCE_SIM_BIN'] = '/opt/sim';
    expect(loadConfig().sim?.simBin).toBe('/opt/sim');
  });

  it('parses SARDEENZ_INFERENCE_SIM_ARGS comma-separated', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_INFERENCE_SIM_ARGS'] = '--mode=random,--seed=42';
    expect(loadConfig().sim?.simArgs).toEqual(['--mode=random', '--seed=42']);
  });

  it('parses SARDEENZ_INFERENCE_SIM_ARGS mixed comma+space', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_INFERENCE_SIM_ARGS'] = 'a, b  c';
    expect(loadConfig().sim?.simArgs).toEqual(['a', 'b', 'c']);
  });

  it('defaults SARDEENZ_INFERENCE_SIM_ARGS empty to []', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_INFERENCE_SIM_ARGS'] = '';
    expect(loadConfig().sim?.simArgs).toEqual([]);
  });

  it('documents comma-embedded value splits (#413)', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_INFERENCE_SIM_ARGS'] = '--failure-types=timeout,rate_limit';
    expect(loadConfig().sim?.simArgs).toEqual(['--failure-types=timeout', 'rate_limit']);
  });

  it('throws on invalid worker mode with updated message', () => {
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    process.env['SARDEENZ_WORKER_MODE'] = 'bad';
    expect(() => loadConfig()).toThrow("Invalid worker mode: bad (expected 'stub', 'apptainer' or 'sim')");
  });

  it('resolves --mode=sim argv over env stub', () => {
    process.env['SARDEENZ_WORKER_MODE'] = 'stub';
    expect(resolveMode(['--mode=sim'])).toBe('sim');
  });

  it('resolves --mode sim space form', () => {
    expect(resolveMode(['--mode', 'sim'])).toBe('sim');
  });
});
