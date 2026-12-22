// Launch mode: 'stub' forks in-process runner stubs (dev, Phase 3.6); 'apptainer' execs engine
// SIFs off the shared module volume (prod, Phase 4). Both share registration/management/heartbeat.
export type WorkerMode = 'stub' | 'apptainer' | 'sim';

export interface SimConfig {
  simBin: string;
  simArgs: string[];
}

export interface ApptainerConfig {
  apptainerBin: string;
  modulesDir: string;
  weightsDir: string;
  scratchDir: string;
  binds: string[];
  runnerEntrypoint: string[];
  home: string;
  verifySif: boolean;
  healthTimeoutMs: number;
  healthIntervalMs: number;
  healthProbeTimeoutMs?: number;
  stopGraceMs: number;
  advertiseHost: string;
  mlserverParallelWorkers?: number;
  /** Mirror runner stdout/stderr to the worker's stdout (SARDEENZ_RUNNER_LOGS_TO_STDOUT). */
  mirrorRunnerLogs?: boolean;
}

export interface DevWorkerConfig {
  mode: WorkerMode;
  sim?: SimConfig;
  redisUrl: string;
  redisKeyPrefix: string;
  workerId: string;
  workerPort: number;
  advertiseHost: string;
  runnerPortStart: number;
  maxRunners: number;
  deviceCount: number;
  deviceType: string;
  deviceMemoryBytes: number;
  /** Runner families this generic worker can launch. `runnerType` remains the primary/default. */
  runnerTypes?: string[];
  runnerType: string;
  startupDelayMs: number;
  sleepDelayMs: number;
  wakeDelayMs: number;
  inferenceDelayMs: number;
  heartbeatIntervalMs: number;
  /**
   * Mirror every runner's stdout/stderr, startup and runtime, into the worker's own stdout (the
   * pod log), one attributed line per output line (#437). SARDEENZ_RUNNER_LOGS_TO_STDOUT, default
   * true. Absent means on; only an explicit `false` disables it.
   */
  mirrorRunnerLogs?: boolean;
  /**
   * Line cap of each running runner's runtime-log ring buffer, the replay behind the on-demand live
   * log view (#437 Part 2). SARDEENZ_RUNNER_RUNTIME_LOG_LINES, default 1000; 0 keeps no history
   * (a viewer then sees only lines produced while it is open). Absent means the default.
   */
  runtimeLogLines?: number;
  apptainer: ApptainerConfig;
  workerToken: string;
  catalogUrl: string;
  /**
   * PEM bundle trusted for platform Service TLS. Declared for #371 (I3, the Redis client);
   * **no consumer in I1**.
   */
  serviceCaPath: string;
  /** Opt-in for a plaintext http:// catalog (SARDEENZ_ALLOW_INSECURE_CATALOG, default false). */
  allowInsecureCatalog: boolean;
}

function envInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  if (isNaN(parsed)) {
    throw new Error(`Invalid integer for ${key}: ${raw}`);
  }
  return parsed;
}

function envStr(key: string, fallback: string): string {
  return process.env[key] ?? fallback;
}

function envBool(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

function envList(key: string, fallback: string[]): string[] {
  const raw = process.env[key];
  if (!raw) return fallback;
  return raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// Resolve the launch mode from `--mode <m>` / `--mode=<m>` (argv wins) then SARDEENZ_WORKER_MODE.
export function resolveMode(argv: string[] = process.argv.slice(2)): WorkerMode {
  let value: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode') value = argv[i + 1];
    else if (arg.startsWith('--mode=')) value = arg.slice('--mode='.length);
  }
  value = value ?? process.env.SARDEENZ_WORKER_MODE;
  if (value === 'apptainer' || value === 'stub' || value === 'sim') return value;
  if (value !== undefined) {
    throw new Error(`Invalid worker mode: ${value} (expected 'stub', 'apptainer' or 'sim')`);
  }
  return 'stub';
}

const GIB = 1024 * 1024 * 1024;

// Same source the control plane defaults to (control-plane/src/config.ts, DEFAULT_CATALOG_URL).
// The literal is duplicated on purpose: packages/utils is type-only by design, so there is no
// shared runtime constant to import. A stock deployment/ apply then gives the worker a catalog
// with no extra env (Phase 5 co-location needs the catalog's kvCacheElasticSharing flag, #289).
const DEFAULT_CATALOG_URL =
  'https://raw.githubusercontent.com/rh-aiservices-bu/school-of-sardeenz/refs/heads/main/runners.yaml';

export function loadConfig(): DevWorkerConfig {
  // The apptainer bind mounts, cache dir, and HOME all live under the weights/scratch dirs, so
  // derive their defaults from these rather than hard-coding /weights,/scratch. That way overriding
  // just the dirs (e.g. for local dev) also moves the binds + HOME; prod (/weights, /scratch) is
  // unchanged. SARDEENZ_APPTAINER_BINDS / SARDEENZ_APPTAINER_HOME still override explicitly.
  const weightsDir = envStr('SARDEENZ_WEIGHTS_DIR', '/weights');
  const scratchDir = envStr('SARDEENZ_SCRATCH_DIR', '/scratch');
  const legacyRunnerType = envStr('SARDEENZ_RUNNER_TYPE', 'vllm');
  const runnerTypes = [...new Set(envList('SARDEENZ_RUNNER_TYPES', [legacyRunnerType]))];

  // Same fail-closed gate as the control plane: the worker's routes gate on this token
  // (server.ts), so an empty value means the bearer hook never registers. Whitespace-only counts
  // as missing; the stored value is not trimmed, so the bearer comparison stays byte-exact.
  const workerToken = envStr('SARDEENZ_WORKER_TOKEN', '');
  if (!workerToken.trim() && !envBool('SARDEENZ_ALLOW_UNAUTHENTICATED_API', false)) {
    throw new Error(
      'SARDEENZ_WORKER_TOKEN must be set. ' +
        'Set SARDEENZ_ALLOW_UNAUTHENTICATED_API=true to run without authentication (dev only).',
    );
  }
  // Seeds the POST /runners entrypoint allowlist (#238) in every launch mode, so an unusable
  // (empty) vector must fail startup loudly instead of turning every start request into a 400.
  const runnerEntrypoint = envList('SARDEENZ_RUNNER_ENTRYPOINT', [
    'python3',
    '-m',
    'sardeenz_vllm_runner',
  ]);
  if (runnerEntrypoint.length === 0) {
    throw new Error(
      'SARDEENZ_RUNNER_ENTRYPOINT must resolve to a non-empty argv — it seeds the entrypoint ' +
        'allowlist that validates POST /runners ' +
        '(e.g. SARDEENZ_RUNNER_ENTRYPOINT="python3,-m,sardeenz_vllm_runner").',
    );
  }
  // Runtime engine output (errors, tracebacks, OOM) is otherwise visible nowhere once a runner has
  // started (#437); off only to quiet chatty per-request access logs under load.
  const mirrorRunnerLogs = envBool('SARDEENZ_RUNNER_LOGS_TO_STDOUT', true);
  // Fed whatever SARDEENZ_RUNNER_LOGS_TO_STDOUT says: that switch only concerns the pod log.
  const runtimeLogLines = envInt('SARDEENZ_RUNNER_RUNTIME_LOG_LINES', 1000);
  if (runtimeLogLines < 0) {
    throw new Error(
      `Invalid SARDEENZ_RUNNER_RUNTIME_LOG_LINES: ${runtimeLogLines} (expected 0 or more)`,
    );
  }
  return {
    mode: resolveMode(),
    sim: {
      simBin: envStr('SARDEENZ_INFERENCE_SIM_BIN', 'llm-d-inference-sim'),
      simArgs: envList('SARDEENZ_INFERENCE_SIM_ARGS', []),
    },
    redisUrl: envStr('SARDEENZ_REDIS_URL', 'redis://localhost:6379'),
    redisKeyPrefix: envStr('SARDEENZ_REDIS_KEY_PREFIX', 'sardeenz'),
    workerId: envStr('SARDEENZ_WORKER_ID', 'dev-worker-0'),
    workerPort: envInt('SARDEENZ_WORKER_PORT', 9100),
    advertiseHost: envStr('SARDEENZ_WORKER_ADVERTISE_HOST', 'localhost'),
    runnerPortStart: envInt('SARDEENZ_RUNNER_PORT_START', 9101),
    maxRunners: envInt('SARDEENZ_MAX_RUNNERS', 32),
    deviceCount: envInt('SARDEENZ_DEVICE_COUNT', 2),
    deviceType: envStr('SARDEENZ_DEVICE_TYPE', 'CUDA'),
    deviceMemoryBytes: envInt('SARDEENZ_DEVICE_MEMORY_GB', 24) * GIB,
    // Keep the singular field as the default used by old callers and the dev stub. In
    // multi-runner mode the first declared family is the default; every start request still
    // carries its actual runnerType and the Apptainer launcher uses that value.
    runnerType: runnerTypes[0],
    runnerTypes,
    startupDelayMs: envInt('SARDEENZ_STARTUP_DELAY_MS', 3000),
    sleepDelayMs: envInt('SARDEENZ_SLEEP_DELAY_MS', 500),
    wakeDelayMs: envInt('SARDEENZ_WAKE_DELAY_MS', 1500),
    inferenceDelayMs: envInt('SARDEENZ_INFERENCE_DELAY_MS', 200),
    heartbeatIntervalMs: envInt('SARDEENZ_HEARTBEAT_INTERVAL_MS', 5000),
    mirrorRunnerLogs,
    runtimeLogLines,
    apptainer: {
      apptainerBin: envStr('SARDEENZ_APPTAINER_BIN', 'apptainer'),
      modulesDir: envStr('SARDEENZ_MODULES_DIR', '/modules'),
      weightsDir,
      scratchDir,
      binds: envList('SARDEENZ_APPTAINER_BINDS', [weightsDir, scratchDir]),
      runnerEntrypoint,
      home: envStr('SARDEENZ_APPTAINER_HOME', `${scratchDir}/home`),
      verifySif: envBool('SARDEENZ_VERIFY_SIF', true),
      // 15 min by default — a large model's weight load + KV-cache alloc can take several minutes;
      // the worker keeps polling the runner's /health until then before declaring the start failed.
      healthTimeoutMs: envInt('SARDEENZ_HEALTH_TIMEOUT_MS', 900000),
      healthIntervalMs: envInt('SARDEENZ_HEALTH_INTERVAL_MS', 1000),
      // Larger than the in-SIF shim's own drain budget so the graceful stop (which reaps vLLM's
      // separate session) completes before the SIGKILL backstop — see apptainer-launcher.ts.
      stopGraceMs: envInt('SARDEENZ_STOP_GRACE_MS', 30000),
      advertiseHost: envStr('SARDEENZ_WORKER_ADVERTISE_HOST', 'localhost'),
      // Sardeenz already isolates one model per runner process. MLServer 1.7.1's optional child
      // inference pool also crashes under Python 3.12 + uvloop before it can load the model.
      mlserverParallelWorkers: envInt('SARDEENZ_MLSERVER_PARALLEL_WORKERS', 0),
      mirrorRunnerLogs,
    },
    workerToken,
    catalogUrl: envStr('SARDEENZ_RUNNER_CATALOG_URL', DEFAULT_CATALOG_URL),
    serviceCaPath: envStr('SARDEENZ_SERVICE_CA_PATH', ''),
    allowInsecureCatalog: envBool('SARDEENZ_ALLOW_INSECURE_CATALOG', false),
  };
}
