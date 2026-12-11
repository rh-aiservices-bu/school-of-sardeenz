import { RebalancingMode } from '@sardeenz/types';

/** A value of the contract's `RebalancingMode` (`off | advisory | automatic`). */
export function isRebalancingMode(value: unknown): value is RebalancingMode {
  return typeof value === 'string' && (Object.values(RebalancingMode) as string[]).includes(value);
}

export interface Config {
  readonly listenAddr: string;
  readonly listenPort: number;
  /**
   * API-listener TLS (ADR-041). Both paths set → the `:3000` listener serves HTTPS; both empty →
   * plaintext (the development default). Set one and not the other is a load error. Paths only —
   * the files are read after the bounded injection wait (`index.ts`), never here.
   */
  readonly tlsCertPath: string;
  readonly tlsKeyPath: string;
  /**
   * PEM bundle trusted for platform Service TLS. Declared for #371 (I3, data-store clients);
   * **no consumer in I1** — nothing outside this config and its tests reads it.
   */
  readonly serviceCaPath: string;
  // Admin listener: /metrics (plus the /healthz + /readyz the kubelet probes use). Separate from
  // the API listener so a client admitted to the API port cannot scrape operational detail.
  readonly adminListenAddr: string;
  readonly adminListenPort: number;
  readonly logLevel: string;
  readonly redisUrl: string;
  readonly databaseUrl: string;
  readonly redisKeyPrefix: string;
  readonly leaseName: string;
  readonly leaseNamespace: string;
  readonly workerHeartbeatTimeoutSecs: number;
  readonly evictionMaxPerCycle: number;
  // Phase 5 (#276): elastic co-location oversubscription cap, integer percent of the device's
  // reported KV-pool totalBytes. 0 disables elastic headroom entirely (plain byte-fit only).
  readonly colocationMaxPoolHeadroomPercent: number;
  // Phase 5 (#277): shared-pool pressure response knobs (see poolPressure*Env below).
  readonly poolPressureEnabled: boolean;
  readonly poolPressureThresholdPercent: number;
  readonly poolPressureReleaseTargetPercent: number;
  readonly poolPressureDebounceTicks: number;
  // Automatic GPU rebalancing (ADR-045, M29). Only the default mode is boot-time here; the
  // effective mode is the runtime setting (`rebalancing.mode` in Postgres). #420/#421 add the
  // policy thresholds, cooldowns and breaker knobs below.
  /** `SARDEENZ_REBALANCE_DEFAULT_MODE`: the mode used while no stored row exists. Default `off`. */
  readonly rebalanceDefaultMode: RebalancingMode;
  /** `SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT`: device-memory move threshold, integer 1-100 (default 80). */
  readonly rebalanceMemoryThresholdPercent: number;
  /** `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT`: integer 1-100, < memory threshold (default 70). */
  readonly rebalanceMemoryReleaseTargetPercent: number;
  /** `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT`: kvcached-pool move threshold, integer 1-100 (default 80);
   *  below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT while the pool-pressure stop is enabled. */
  readonly rebalancePoolThresholdPercent: number;
  /** `SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT`: integer 1-100, < pool threshold (default 70). */
  readonly rebalancePoolReleaseTargetPercent: number;
  /** `SARDEENZ_REBALANCE_DEBOUNCE_TICKS`: consecutive triggering leader ticks that open an episode, 1-60 (default 3). */
  readonly rebalanceDebounceTicks: number;
  /** `SARDEENZ_REBALANCE_MIN_ACTIVE_SECS`: minimum ACTIVE age of a move candidate, integer 0-86400 (default 300). */
  readonly rebalanceMinActiveSecs: number;
  /** `SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY`: dev only - lets a non-NVML (simulated/unknown) report
   *  count as observable. Default false; never set in deployment/**. */
  readonly rebalanceAllowSimulatedTelemetry: boolean;
  /** `SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS`: after a balancer move of a model reaches APPLIED, the model is not a candidate for this long. Integer 0-86400 (default 900; 0 disables). */
  readonly rebalanceModelCooldownSecs: number;
  /** `SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS`: after a balancer move FAILED, its (model, target device) pairs are excluded for this long (decision 3). Integer 0-86400 (default 1800; 0 disables). */
  readonly rebalanceFailureCooldownSecs: number;
  /** `SARDEENZ_REBALANCE_BREAKER_THRESHOLD`: consecutive FAILED system-initiated moves that open the breaker. Integer 1-100 (default 3). */
  readonly rebalanceBreakerThreshold: number;
  /** `SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS`: the breaker stays open this long after the last such failure. Integer 1-86400 (default 1800). */
  readonly rebalanceBreakerWindowSecs: number;
  readonly sleepTimeoutSecs: number;
  readonly wakeTimeoutSecs: number;
  readonly healthCheckIntervalSecs: number;
  readonly deployTimeoutSecs: number;
  readonly reconciliationIntervalSecs: number;
  /**
   * #241: consecutive recovery ticks a ledger row may stay unadoptable (its worker unreachable, its
   * runner ambiguous, or its model's protocol unresolvable) before the row is reported stalled —
   * one `RECOVERY_STALLED` cluster event and the `recovery_stalled` gauge. Integer 1–120, default
   * 10 (≈5 min at the 30 s reconciliation interval).
   */
  readonly recoveryStalledAfterTicks: number;
  /**
   * #403: consecutive completed discovery scans a worker's ACTIVE and STARTING instances — plus
   * the ERROR instances the reap already tracks for that worker — must stay absent from — absent
   * both from the worker pool and from the scan's `info` keys — before those instances are reaped
   * as belonging to a worker that vanished before discovery. Integer 1–60, default 3 (about 60–90 s
   * at the 30 s reconciliation interval, far above the ≤5 s a live worker needs to re-register a
   * lapsed `info` key).
   */
  readonly workerVanishedAfterTicks: number;
  /**
   * `SARDEENZ_MODEL_IMPORT_MAX_MODELS`: entries accepted in one import document. Integer 1–200,
   * default 50 — a bulk destructive job is deliberately bounded.
   */
  readonly modelImportMaxModels: number;
  /**
   * `SARDEENZ_MODEL_IMPORT_MAX_DOCUMENT_BYTES`: UTF-8 bytes accepted in one import document.
   * Integer 1024–1048576, default 1048576; the JSON-wrapped HTTP body is bounded at 4 MiB on
   * both hops, and the contract's `document.maxLength` is 1048576, so the knob can only tighten
   * the contract's cap — a larger value could never be carried.
   */
  readonly modelImportMaxDocumentBytes: number;
  // Runner catalog + SIF import
  readonly runnerCatalogUrl: string;
  readonly allowInsecureCatalog: boolean;
  readonly modulesDir: string;
  // Shared model-weights directory, browsed by the dashboard model-path picker.
  readonly weightsDir: string;
  readonly sifImporter: 'stub' | 'oras';
  readonly apptainerBin: string;
  readonly verifySif: boolean;
  readonly apiToken: string;
  readonly workerToken: string;
  /**
   * ADR-042/D10: the dedicated credential of the weights placement write routes. Only the
   * dashboard BFF holds it; a blank value (the dev escape hatch) makes every placement answer
   * `503 PLACEMENT_FAILED` instead of accepting anything.
   */
  readonly weightsApiToken: string;
  /** `SARDEENZ_WEIGHTS_PLACEMENT_TIMEOUT_SECS`: per-job pull+extract deadline, 1–86400. */
  readonly weightsPlacementTimeoutSecs: number;
  /** `SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES`: hard ceiling on the extracted byte count. */
  readonly weightsMaxUncompressedBytes?: number;
}

export function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`Required environment variable ${name} is not set`);
  }
  return value;
}

function optionalEnv(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

/** Read `name`, falling back to a legacy env var name, then to a literal default. */
function optionalEnvWithLegacy(name: string, legacyName: string, fallback: string): string {
  return process.env[name] ?? process.env[legacyName] ?? fallback;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new Error(`Environment variable ${name} must be an integer, got: ${raw}`);
  }
  return parsed;
}

/** Split a `host:port` listen address, defaulting the port for a colon-less address. */
function splitListenAddr(raw: string, defaultPort: string): [string | undefined, string] {
  return raw.includes(':')
    ? [raw.slice(0, raw.lastIndexOf(':')), raw.slice(raw.lastIndexOf(':') + 1)]
    : [raw, defaultPort];
}

/**
 * Listen-port validation. The port is the substring after the last ':' of the listen address,
 * not its own environment variable, so intEnv (which reads process.env by name) cannot be
 * reused. Fail loudly at loadConfig, like the other numeric knobs: parseInt would read '3100abc'
 * as 3100 and leave NaN for a trailing ':' — either value only surfaces at app.listen as an
 * opaque bind error.
 */
function parseListenPort(portRaw: string, listenAddr: string, envLabel: string): number {
  // Strict integer syntax: same posture as colocationMaxPoolHeadroomPercentEnv — '3100.5' and
  // '-1' are operator mistakes, not values to truncate or accept.
  const parsed = /^\d+$/.test(portRaw.trim()) ? parseInt(portRaw.trim(), 10) : NaN;
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Environment variable ${envLabel} must have an integer port between 1 and 65535, got: ${listenAddr}`,
    );
  }
  return parsed;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

/**
 * ADR-042: a hard ceiling on the extracted bytes, on top of the fixed 4x-the-layer bound. Strict
 * integer syntax — `parseInt` would silently truncate '1.5e9' to 1 and a hard ceiling that came
 * from a mistyped value is worse than a boot error.
 */
function weightsMaxUncompressedBytesEnv(): number | undefined {
  const raw = process.env['SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES'];
  if (raw === undefined || raw === '') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Environment variable SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES must be a positive integer byte count, got: ${raw}`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Environment variable SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES must be a positive integer byte count, got: ${raw}`,
    );
  }
  return parsed;
}

function sifImporterEnv(): 'stub' | 'oras' {
  const value = optionalEnv('SARDEENZ_SIF_IMPORTER', 'oras');
  if (value !== 'stub' && value !== 'oras') {
    throw new Error(
      `Environment variable SARDEENZ_SIF_IMPORTER must be "oras" or "stub", got: ${value}`,
    );
  }
  return value;
}

/**
 * Phase 5 (#276) oversubscription cap: integer percent of the device's reported KV-pool
 * totalBytes; 0 disables elastic headroom entirely (plain byte-fit). The spec's domain is
 * 0–100 — outside it the safety cap stops bounding oversubscription (>100 grants a multiple
 * of the pool total as headroom) or silently disables it (negative / 0.x). Same posture as
 * SARDEENZ_SIF_IMPORTER: fail loudly at boot instead of silently honoring a mistyped value.
 */
function colocationMaxPoolHeadroomPercentEnv(): number {
  const raw = process.env['SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT'];
  if (raw === undefined) return 50;
  // Strict integer syntax: parseInt would truncate '0.5' to 0 (silently disabling the cap),
  // and the spec's domain is an integer percent — reject anything else loudly.
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < 0 || parsed > 100) {
    throw new Error(
      `Environment variable SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT must be an integer percent between 0 and 100, got: ${raw}`,
    );
  }
  return parsed;
}

/**
 * Phase 5 (#277) shared-pool pressure knobs. Threshold/release-target are integer percents
 * (both 1–100, per the spec's knob table; release target validated below threshold at load — a
 * release target at or above the trigger threshold would leave every response wave short of
 * relieving the pressure it just reacted to). Debounce is an integer 1–60 (0 would act on the
 * first single-tick spike, defeating the debounce-heavy default posture; the upper bound keeps
 * a fat-fingered value from silently disabling the response entirely). Same posture as
 * SARDEENZ_SIF_IMPORTER / SARDEENZ_COLOCATION_MAX_POOL_HEADROOM_PERCENT: fail loudly at boot
 * instead of silently honoring a mistyped value.
 */
function poolPressureThresholdPercentEnv(): number {
  const raw = process.env['SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT'];
  if (raw === undefined) return 90;
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 100) {
    throw new Error(
      `Environment variable SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT must be an integer percent between 1 and 100, got: ${raw}`,
    );
  }
  return parsed;
}

function poolPressureReleaseTargetPercentEnv(): number {
  const raw = process.env['SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT'];
  if (raw === undefined) return 75;
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 100) {
    throw new Error(
      `Environment variable SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT must be an integer percent between 1 and 100, got: ${raw}`,
    );
  }
  return parsed;
}

/**
 * ADR-045 Decision 7: the mode in effect while no `rebalancing.mode` row is stored. Exact,
 * case-sensitive match; an unrecognised (or empty) value fails loudly at boot, like
 * SARDEENZ_SIF_IMPORTER.
 */
function rebalanceDefaultModeEnv(): RebalancingMode {
  const raw = process.env['SARDEENZ_REBALANCE_DEFAULT_MODE'];
  if (raw === undefined) return RebalancingMode.off;
  if (!isRebalancingMode(raw)) {
    throw new Error(
      `Environment variable SARDEENZ_REBALANCE_DEFAULT_MODE must be "off", "advisory" or "automatic", got: ${raw}`,
    );
  }
  return raw;
}

function poolPressureDebounceTicksEnv(): number {
  const raw = process.env['SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS'];
  if (raw === undefined) return 3;
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 60) {
    throw new Error(
      `Environment variable SARDEENZ_POOL_PRESSURE_DEBOUNCE_TICKS must be an integer between 1 and 60, got: ${raw}`,
    );
  }
  return parsed;
}

/**
 * ADR-045 (#420) policy knobs: strict integer syntax (parseInt would truncate '0.5'), bounded domain,
 * fail loudly at boot - the posture of the SARDEENZ_POOL_PRESSURE_* readers above.
 */
function boundedIntEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
  domain: string,
): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < min || parsed > max) {
    throw new Error(`Environment variable ${name} must be ${domain}, got: ${raw}`);
  }
  return parsed;
}

/**
 * #241: consecutive recovery ticks before a ledger row is reported stalled. Default 10 — five
 * minutes at the 30 s reconciliation interval, long enough that a late heartbeat or a restarted
 * worker never trips it, short enough that a genuinely gone worker surfaces within a coffee break.
 */
function recoveryStalledAfterTicksEnv(): number {
  const raw = process.env['SARDEENZ_RECOVERY_STALLED_TICKS'];
  if (raw === undefined) return 10;
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 120) {
    throw new Error(
      `Environment variable SARDEENZ_RECOVERY_STALLED_TICKS must be an integer between 1 and 120, got: ${raw}`,
    );
  }
  return parsed;
}

/**
 * #403: consecutive completed discovery scans a worker must stay absent from (both the pool and
 * the scanned `info` keys) before its ACTIVE and STARTING instances — and the ERROR instances the
 * reap already tracks for it — are reaped. Default 3 —
 * three consecutive scans, about 60–90 s at the 30 s reconciliation interval depending on where the
 * absence starts relative to the next tick, far above the ≤5 s a live worker needs to re-register a
 * lapsed `info` key (registration.ts), so a transient key loss can never cost a live worker its
 * instances.
 *
 * The minimum of 1 removes that confirmation margin: a single completed scan then authorizes the
 * reap and its ledger-row deletion, so 1 is for debugging only — never a production setting.
 */
function workerVanishedAfterTicksEnv(): number {
  const raw = process.env['SARDEENZ_WORKER_VANISHED_AFTER_TICKS'];
  if (raw === undefined) return 3;
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 60) {
    throw new Error(
      `Environment variable SARDEENZ_WORKER_VANISHED_AFTER_TICKS must be an integer between 1 and 60, got: ${raw}`,
    );
  }
  return parsed;
}

/** `SARDEENZ_MODEL_IMPORT_MAX_MODELS`: entries per import document, 1–200 (default 50). */
function modelImportMaxModelsEnv(): number {
  const raw = process.env['SARDEENZ_MODEL_IMPORT_MAX_MODELS'];
  if (raw === undefined) return 50;
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < 1 || parsed > 200) {
    throw new Error(
      `Environment variable SARDEENZ_MODEL_IMPORT_MAX_MODELS must be an integer between 1 and 200, got: ${raw}`,
    );
  }
  return parsed;
}

/**
 * `SARDEENZ_MODEL_IMPORT_MAX_DOCUMENT_BYTES`: UTF-8 bytes per import document, 1024–1048576
 * (default 1048576). The ceiling is the contract's `document.maxLength`: the body carrying it is
 * JSON-escaped and bounded at 4 MiB on both hops, so a larger configured value could never be
 * transmitted — and a body the transport itself rejects would surface as a bare 413.
 */
function modelImportMaxDocumentBytesEnv(): number {
  const raw = process.env['SARDEENZ_MODEL_IMPORT_MAX_DOCUMENT_BYTES'];
  if (raw === undefined) return 1_048_576;
  const parsed = /^-?\d+$/.test(raw.trim()) ? parseInt(raw, 10) : NaN;
  if (Number.isNaN(parsed) || parsed < 1024 || parsed > 1_048_576) {
    throw new Error(
      `Environment variable SARDEENZ_MODEL_IMPORT_MAX_DOCUMENT_BYTES must be an integer between 1024 and 1048576, got: ${raw}`,
    );
  }
  return parsed;
}

const DEFAULT_CATALOG_URL =
  'https://raw.githubusercontent.com/rh-aiservices-bu/school-of-sardeenz/refs/heads/main/runners.yaml';

export function loadConfig(): Config {
  // Renamed from SARDEENZ_LISTEN_ADDR (which the proxy also reads) so a single shared
  // .env can set the proxy and control-plane ports independently; legacy name still honored.
  const listenAddr = optionalEnvWithLegacy(
    'SARDEENZ_CONTROL_PLANE_LISTEN_ADDR',
    'SARDEENZ_LISTEN_ADDR',
    '0.0.0.0:3000',
  );
  const [host, portStr] = splitListenAddr(listenAddr, '3000');
  const listenPort = parseListenPort(
    portStr,
    listenAddr,
    'SARDEENZ_CONTROL_PLANE_LISTEN_ADDR (or the legacy SARDEENZ_LISTEN_ADDR)',
  );

  // The scrape/probe surface is separate from the API surface: a client admitted to the API port
  // (proxy, dashboard BFF, anything else the NetworkPolicy lets in) must not be able to read
  // operational detail. Same address-knob shape as the proxy's SARDEENZ_ADMIN_ADDR. Both ports
  // resolve before the collision check — same fail-at-boot posture as the pool-pressure
  // cross-check below; binding them would otherwise only surface as an opaque EADDRINUSE.
  const adminRaw = optionalEnv('SARDEENZ_CONTROL_PLANE_ADMIN_ADDR', '0.0.0.0:3001');
  const [adminHost, adminPortStr] = splitListenAddr(adminRaw, '3001');
  const adminListenPort = parseListenPort(
    adminPortStr,
    adminRaw,
    'SARDEENZ_CONTROL_PLANE_ADMIN_ADDR',
  );
  if (adminListenPort === listenPort) {
    throw new Error(
      `SARDEENZ_CONTROL_PLANE_ADMIN_ADDR must not bind the same port as SARDEENZ_CONTROL_PLANE_LISTEN_ADDR (both resolved to ${adminListenPort})`,
    );
  }

  // API-listener TLS (ADR-041): the pair is all-or-nothing. Half a pair would mean a listener
  // that silently stays plaintext (only the key) or one that cannot start (only the cert), so it
  // is a boot error naming both variables. No file IO here: the files are read after the bounded
  // injection wait in `index.ts`, so a not-yet-injected Secret never crash-loops at config load.
  const tlsCertPath = optionalEnv('SARDEENZ_CONTROL_PLANE_TLS_CERT_PATH', '');
  const tlsKeyPath = optionalEnv('SARDEENZ_CONTROL_PLANE_TLS_KEY_PATH', '');
  if (Boolean(tlsCertPath) !== Boolean(tlsKeyPath)) {
    throw new Error(
      'SARDEENZ_CONTROL_PLANE_TLS_CERT_PATH and SARDEENZ_CONTROL_PLANE_TLS_KEY_PATH must be set ' +
        `together (cert ${tlsCertPath ? 'set' : 'unset'}, key ${tlsKeyPath ? 'set' : 'unset'})`,
    );
  }

  // Fail closed: an empty token means the auth hook never registers (server.ts) and WorkerClient
  // sends no Authorization header. Booting with authentication silently disabled is the failure
  // mode this closes; the opt-out is an explicit dev-only decision, never a default.
  // Whitespace-only counts as missing (an operator-created Secret with a blank value must fail
  // loudly) but the stored value is never trimmed — the bearer comparison stays byte-exact.
  const apiToken = optionalEnv('SARDEENZ_API_TOKEN', '');
  const workerToken = optionalEnv('SARDEENZ_WORKER_TOKEN', '');
  // ADR-042: the third fail-closed token. Blank means the weights placement write routes answer
  // 503 rather than accept anything; the same dev escape hatch suppresses this startup throw.
  const weightsApiToken = optionalEnv('SARDEENZ_WEIGHTS_API_TOKEN', '');
  const missingTokens: string[] = [];
  if (!apiToken.trim()) missingTokens.push('SARDEENZ_API_TOKEN');
  if (!workerToken.trim()) missingTokens.push('SARDEENZ_WORKER_TOKEN');
  if (!weightsApiToken.trim()) missingTokens.push('SARDEENZ_WEIGHTS_API_TOKEN');
  if (missingTokens.length > 0 && !boolEnv('SARDEENZ_ALLOW_UNAUTHENTICATED_API', false)) {
    throw new Error(
      `${missingTokens.join(' and ')} must be set. ` +
        'Set SARDEENZ_ALLOW_UNAUTHENTICATED_API=true to run without authentication (dev only).',
    );
  }

  // Phase 5 (#277) shared-pool pressure response. Both percents resolve to their defaults
  // BEFORE the cross-check so the invariant also holds when only one of the two is set
  // (e.g. THRESHOLD=60 with the default target 75 would otherwise boot a wave that can never
  // relieve the band it fires in).
  const weightsPlacementTimeoutSecs = intEnv('SARDEENZ_WEIGHTS_PLACEMENT_TIMEOUT_SECS', 3600);
  if (weightsPlacementTimeoutSecs < 1 || weightsPlacementTimeoutSecs > 86_400) {
    throw new Error(
      `Environment variable SARDEENZ_WEIGHTS_PLACEMENT_TIMEOUT_SECS must be an integer between 1 and 86400, got: ${process.env['SARDEENZ_WEIGHTS_PLACEMENT_TIMEOUT_SECS']}`,
    );
  }

  const poolPressureThresholdPercent = poolPressureThresholdPercentEnv();
  const poolPressureReleaseTargetPercent = poolPressureReleaseTargetPercentEnv();
  if (poolPressureReleaseTargetPercent >= poolPressureThresholdPercent) {
    throw new Error(
      `SARDEENZ_POOL_PRESSURE_RELEASE_TARGET_PERCENT (${poolPressureReleaseTargetPercent}) must be below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT (${poolPressureThresholdPercent})`,
    );
  }

  // ADR-045 (#420): resolve to defaults BEFORE cross-checking (a lone THRESHOLD=65 must meet the default target 70).
  const poolPressureEnabled = boolEnv('SARDEENZ_POOL_PRESSURE_ENABLED', false);
  const percentDomain = 'an integer percent between 1 and 100';
  const rebalanceMemoryThresholdPercent = boundedIntEnv(
    'SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT',
    80,
    1,
    100,
    percentDomain,
  );
  const rebalanceMemoryReleaseTargetPercent = boundedIntEnv(
    'SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT',
    70,
    1,
    100,
    percentDomain,
  );
  const rebalancePoolThresholdPercent = boundedIntEnv(
    'SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT',
    80,
    1,
    100,
    percentDomain,
  );
  const rebalancePoolReleaseTargetPercent = boundedIntEnv(
    'SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT',
    70,
    1,
    100,
    percentDomain,
  );
  const rebalanceDebounceTicks = boundedIntEnv(
    'SARDEENZ_REBALANCE_DEBOUNCE_TICKS',
    3,
    1,
    60,
    'an integer between 1 and 60',
  );
  const rebalanceMinActiveSecs = boundedIntEnv(
    'SARDEENZ_REBALANCE_MIN_ACTIVE_SECS',
    300,
    0,
    86400,
    'an integer number of seconds between 0 and 86400',
  );
  const secsDomain = 'an integer number of seconds between 0 and 86400';
  const rebalanceModelCooldownSecs = boundedIntEnv(
    'SARDEENZ_REBALANCE_MODEL_COOLDOWN_SECS',
    900,
    0,
    86400,
    secsDomain,
  );
  const rebalanceFailureCooldownSecs = boundedIntEnv(
    'SARDEENZ_REBALANCE_FAILURE_COOLDOWN_SECS',
    1800,
    0,
    86400,
    secsDomain,
  );
  const rebalanceBreakerThreshold = boundedIntEnv(
    'SARDEENZ_REBALANCE_BREAKER_THRESHOLD',
    3,
    1,
    100,
    'an integer between 1 and 100',
  );
  const rebalanceBreakerWindowSecs = boundedIntEnv(
    'SARDEENZ_REBALANCE_BREAKER_WINDOW_SECS',
    1800,
    1,
    86400,
    'an integer number of seconds between 1 and 86400',
  );
  if (rebalanceMemoryReleaseTargetPercent >= rebalanceMemoryThresholdPercent) {
    throw new Error(
      `SARDEENZ_REBALANCE_MEMORY_RELEASE_TARGET_PERCENT (${rebalanceMemoryReleaseTargetPercent}) must be below SARDEENZ_REBALANCE_MEMORY_THRESHOLD_PERCENT (${rebalanceMemoryThresholdPercent})`,
    );
  }
  if (rebalancePoolReleaseTargetPercent >= rebalancePoolThresholdPercent) {
    throw new Error(
      `SARDEENZ_REBALANCE_POOL_RELEASE_TARGET_PERCENT (${rebalancePoolReleaseTargetPercent}) must be below SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT (${rebalancePoolThresholdPercent})`,
    );
  }
  // A move must get its chance before ADR-029's drain-free stop fires (ADR-045 D2/D6).
  if (poolPressureEnabled && rebalancePoolThresholdPercent >= poolPressureThresholdPercent) {
    throw new Error(
      `SARDEENZ_REBALANCE_POOL_THRESHOLD_PERCENT (${rebalancePoolThresholdPercent}) must be below SARDEENZ_POOL_PRESSURE_THRESHOLD_PERCENT (${poolPressureThresholdPercent}) while SARDEENZ_POOL_PRESSURE_ENABLED is on`,
    );
  }

  return {
    listenAddr: host ?? '0.0.0.0',
    listenPort,
    tlsCertPath,
    tlsKeyPath,
    serviceCaPath: optionalEnv('SARDEENZ_SERVICE_CA_PATH', ''),
    adminListenAddr: adminHost ?? '0.0.0.0',
    adminListenPort,
    logLevel: optionalEnv('SARDEENZ_LOG_LEVEL', 'info'),
    redisUrl: optionalEnv('SARDEENZ_REDIS_URL', 'redis://localhost:6379'),
    databaseUrl: optionalEnv(
      'SARDEENZ_DATABASE_URL',
      'postgresql://sardeenz:sardeenz@localhost:5432/sardeenz',
    ),
    redisKeyPrefix: optionalEnv('SARDEENZ_REDIS_KEY_PREFIX', 'sardeenz'),
    leaseName: optionalEnv('SARDEENZ_LEASE_NAME', 'sardeenz-control-plane'),
    leaseNamespace: optionalEnv('SARDEENZ_LEASE_NAMESPACE', 'default'),
    workerHeartbeatTimeoutSecs: intEnv('SARDEENZ_WORKER_HEARTBEAT_TIMEOUT_SECS', 30),
    evictionMaxPerCycle: intEnv('SARDEENZ_EVICTION_MAX_PER_CYCLE', 3),
    // Phase 5 (#276) oversubscription cap: percent of the device's reported KV-pool totalBytes.
    // Decision 2026-11-13: default 50; 0 disables elastic headroom entirely (plain byte-fit).
    colocationMaxPoolHeadroomPercent: colocationMaxPoolHeadroomPercentEnv(),
    // Off by default until the on-cluster pressure behaviour is proven (the deployment
    // manifest pins the knob so operators can see and flip it).
    poolPressureEnabled,
    poolPressureThresholdPercent,
    poolPressureReleaseTargetPercent,
    poolPressureDebounceTicks: poolPressureDebounceTicksEnv(),
    // ADR-045: default `off`, so an upgrade changes no behaviour.
    rebalanceDefaultMode: rebalanceDefaultModeEnv(),
    rebalanceMemoryThresholdPercent,
    rebalanceMemoryReleaseTargetPercent,
    rebalancePoolThresholdPercent,
    rebalancePoolReleaseTargetPercent,
    rebalanceDebounceTicks,
    rebalanceMinActiveSecs,
    rebalanceAllowSimulatedTelemetry: boolEnv(
      'SARDEENZ_REBALANCE_ALLOW_SIMULATED_TELEMETRY',
      false,
    ), // dev only - never in deployment/**
    rebalanceModelCooldownSecs,
    rebalanceFailureCooldownSecs,
    rebalanceBreakerThreshold,
    rebalanceBreakerWindowSecs,
    sleepTimeoutSecs: intEnv('SARDEENZ_SLEEP_TIMEOUT_SECS', 300),
    wakeTimeoutSecs: intEnv('SARDEENZ_WAKE_TIMEOUT_SECS', 300),
    healthCheckIntervalSecs: intEnv('SARDEENZ_HEALTH_CHECK_INTERVAL_SECS', 10),
    // 15 min by default — large models can take several minutes to load weights + allocate KV
    // cache. Override with SARDEENZ_DEPLOY_TIMEOUT_SECS for exceptionally large models.
    deployTimeoutSecs: intEnv('SARDEENZ_DEPLOY_TIMEOUT_SECS', 900),
    reconciliationIntervalSecs: intEnv('SARDEENZ_RECONCILIATION_INTERVAL_SECS', 30),
    recoveryStalledAfterTicks: recoveryStalledAfterTicksEnv(),
    workerVanishedAfterTicks: workerVanishedAfterTicksEnv(),
    modelImportMaxModels: modelImportMaxModelsEnv(),
    modelImportMaxDocumentBytes: modelImportMaxDocumentBytesEnv(),
    runnerCatalogUrl: optionalEnv('SARDEENZ_RUNNER_CATALOG_URL', DEFAULT_CATALOG_URL),
    // Plaintext http:// catalog sources are rejected by default (see CatalogService); this is an
    // explicit opt-in for trusted-network / dev setups that can't use https.
    allowInsecureCatalog: boolEnv('SARDEENZ_ALLOW_INSECURE_CATALOG', false),
    modulesDir: optionalEnv('SARDEENZ_MODULES_DIR', '/modules'),
    // Same var the worker reads; the control plane must have the weights volume mounted to browse it.
    weightsDir: optionalEnv('SARDEENZ_WEIGHTS_DIR', '/weights'),
    // Imports must produce a runnable artifact by default. The placeholder is an explicit test/dev
    // opt-in so a missing or misspelled setting can never masquerade as a successful real import.
    sifImporter: sifImporterEnv(),
    apptainerBin: optionalEnv('SARDEENZ_APPTAINER_BIN', 'apptainer'),
    verifySif: boolEnv('SARDEENZ_VERIFY_SIF', true),
    apiToken,
    workerToken,
    weightsApiToken,
    weightsPlacementTimeoutSecs,
    weightsMaxUncompressedBytes: weightsMaxUncompressedBytesEnv(),
  };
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
