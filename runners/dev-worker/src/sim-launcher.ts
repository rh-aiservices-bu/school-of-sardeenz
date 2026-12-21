// SimLauncher — GPU-less simulation via llm-d-inference-sim (ghcr.io/llm-d/llm-d-inference-sim).
//
// VRAM figures stay stub-fabricated (runner-stub/routes/memory.ts); the simulator provides only
// inference (text/streaming/tokens) — no sleep/wake/metrics/gRPC beyond the /health readiness
// probe. grpcPort/metricsPort from the 4-port block are reserved but unused (sim's gRPC if any
// sits on enginePort; stub /metrics stays the scrape target).

import { spawn as nodeSpawn } from 'node:child_process';

import type { DevWorkerConfig } from './config.js';
import { createRunnerStub, type RunnerStub } from './runner-stub/server.js';
import type {
  LaunchHandle,
  LaunchHandleSink,
  LaunchSpec,
  LogSink,
  RunnerLauncher,
  RuntimeLogSink,
} from './launcher.js';
import { RunnerLineSplitter, podLogSink, type PodLogWriter } from './runner-pod-log.js';

/**
 * Minimal child-process surface the launcher relies on — same shape as
 * apptainer-launcher.ts:ChildHandle so fakes are interchangeable.
 */
export interface ChildHandle {
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  readonly stdout?: NodeJS.ReadableStream;
  readonly stderr?: NodeJS.ReadableStream;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: () => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
}

export type SpawnFn = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
) => ChildHandle;

/** Probe a runner's /health — null while unreachable/not-ok yet. */
export interface HealthProbe {
  state: string;
  message?: string;
}
export type HealthCheckFn = (url: string, signal: AbortSignal) => Promise<HealthProbe | null>;
export type SleepFn = (ms: number) => Promise<void>;
export type NowFn = () => number;

export interface SimLauncherDeps {
  spawn?: SpawnFn;
  healthCheck?: HealthCheckFn;
  sleep?: SleepFn;
  now?: NowFn;
  podLogWriter?: PodLogWriter;
}

// Re-export defaultHealthCheck shape for consistency with ApptainerLauncher consumers.
const defaultSpawn: SpawnFn = (command, args, options) =>
  nodeSpawn(command, args, { env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });

const defaultHealthCheck: HealthCheckFn = async (url, signal) => {
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) return null;
    // llm-d sim /health returns 200 with empty body — any 2xx means healthy.
    // Try parsing Sardeenz shim {state} as fallback (never expected from sim).
    try {
      const text = await res.text();
      if (!text) return { state: 'READY' };
      const body = JSON.parse(text) as { state?: string; message?: string };
      if (body.state) return { state: body.state, message: body.message };
      return { state: 'READY' };
    } catch {
      // Non-JSON 2xx body — still healthy for sim probe.
      return { state: 'READY' };
    }
  } catch {
    return null;
  }
};

const defaultSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class SimLauncher implements RunnerLauncher {
  readonly serializeColdStarts = false;

  private readonly spawn: SpawnFn;
  private readonly healthCheck: HealthCheckFn;
  private readonly sleep: SleepFn;
  private readonly now: NowFn;
  private readonly podLogWriter?: PodLogWriter;
  private readonly simBin: string;
  private readonly simArgs: string[];
  private readonly healthTimeoutMs: number;
  private readonly healthIntervalMs: number;
  private readonly healthProbeTimeoutMs: number;
  private readonly stopGraceMs: number;

  constructor(
    private readonly config: DevWorkerConfig,
    deps: SimLauncherDeps = {},
  ) {
    this.spawn = deps.spawn ?? defaultSpawn;
    this.healthCheck = deps.healthCheck ?? defaultHealthCheck;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? (() => Date.now());
    this.podLogWriter = deps.podLogWriter;
    this.simBin = config.sim?.simBin ?? 'llm-d-inference-sim';
    this.simArgs = config.sim?.simArgs ?? [];
    this.healthTimeoutMs = config.apptainer.healthTimeoutMs;
    this.healthIntervalMs = config.apptainer.healthIntervalMs;
    // healthProbeTimeoutMs falls back to 5s like ApptainerLauncher when not set on ApptainerConfig
    this.healthProbeTimeoutMs = config.apptainer.healthProbeTimeoutMs ?? 5_000;
    this.stopGraceMs = config.apptainer.stopGraceMs;
  }

  async start(
    spec: LaunchSpec,
    onLog?: LogSink,
    onStartupComplete?: () => void,
    _onExit?: () => void,
    onLaunchHandle?: LaunchHandleSink,
    onRuntimeLog?: RuntimeLogSink,
  ): Promise<LaunchHandle> {
    // 1) Management stub (no inference routes) — handles health/sleep/wake/progress/memory/capabilities.
    const stub = createRunnerStub({
      port: spec.port,
      modelName: spec.modelName,
      workerId: this.config.workerId,
      runnerType: spec.runnerType || this.config.runnerType,
      deviceType: spec.deviceType || this.config.deviceType,
      requiredMemory: spec.requiredMemory,
      devices: spec.devices,
      deviceMemoryTotalBytes: this.config.deviceMemoryBytes,
      startupDelayMs: this.config.startupDelayMs,
      sleepDelayMs: this.config.sleepDelayMs,
      wakeDelayMs: this.config.wakeDelayMs,
      inferenceDelayMs: this.config.inferenceDelayMs,
      serveInference: false,
    });

    // Wire stub log splitter + pod mirror + runtime log (same shape as stub-launcher.ts)
    const podLine =
      this.config.mirrorRunnerLogs === false
        ? undefined
        : podLogSink(spec.runnerId, spec.modelName, this.podLogWriter);
    let started = false;
    const lines = new RunnerLineSplitter((stream, line) => {
      podLine?.(stream, line);
      if (started) onRuntimeLog?.(stream, line);
    });
    const writeLine = (stream: 'stdout' | 'stderr', content: string): void => {
      lines.write(stream, content);
      lines.flush(stream);
    };
    const stubSink: LogSink = (stream, content) => {
      writeLine(stream, content);
      onLog?.(stream, content);
    };
    const startupComplete = (): void => {
      started = true;
      onStartupComplete?.();
    };

    // 2) Spawn sim child — binary on PATH or absolute simBin.
    const simArgv = ['--model', spec.modelName, '--port', String(spec.enginePort), ...this.simArgs];
    let child: ChildHandle;
    // Minimal env for the sim child — do not leak worker token / Redis credentials.
    const cleanEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG,
    };
    try {
      child = this.spawn(this.simBin, simArgv, { env: cleanEnv });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        await stub.stop().catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Failed to start inference simulator (SARDEENZ_INFERENCE_SIM_BIN="${this.simBin}"): ${msg}`,
        );
      }
      await stub.stop().catch(() => {});
      throw err;
    }

    let capturing = true;
    const handleSimOutput = (stream: 'stdout' | 'stderr', chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      lines.write(stream, text);
      lines.flush(stream);
      if (capturing) onLog?.(stream, text);
    };
    const attachChildStream = (stream: ChildHandle['stdout'], name: 'stdout' | 'stderr'): void => {
      if (!stream || typeof (stream as { on?: unknown }).on !== 'function') return;
      (stream as { on(event: string, fn: (c: Buffer) => void): void }).on('data', (c: Buffer) => handleSimOutput(name, c));
    };
    const attachChildEnd = (stream: ChildHandle['stdout'], name: 'stdout' | 'stderr'): void => {
      if (!stream || typeof (stream as { on?: unknown }).on !== 'function') return;
      (stream as { on(event: string, fn: () => void): void }).on('end', () => lines.flush(name));
    };
    attachChildStream(child.stdout, 'stdout');
    attachChildStream(child.stderr, 'stderr');
    if (lines) {
      attachChildEnd(child.stdout, 'stdout');
      attachChildEnd(child.stderr, 'stderr');
    }

    // Track child exit state — also capture ENOENT for diagnostic message.
    let exited = false;
    let spawnError: NodeJS.ErrnoException | undefined;
    child.once('exit', () => { exited = true; });
    child.once('error', (err: NodeJS.ErrnoException) => { exited = true; spawnError = err; });

    // 3) Build handle (includes pid/isAlive for RunnerManager attribution) and fire onLaunchHandle
    // before stub start completes — matches StubLauncher ordering.
    const handle: LaunchHandle = {
      host: this.config.advertiseHost,
      port: spec.port,
      enginePort: spec.enginePort,
      grpcPort: spec.grpcPort,
      metricsPort: spec.metricsPort,
      pid: child.pid,
      isAlive: () => !exited,
      stop: () => this.stopChild(child, stub, () => exited),
    };
    onLaunchHandle?.(handle);

    let stubError: unknown;
    const stubStarted = stub.start(stubSink, startupComplete, writeLine).catch((e) => { stubError = e; });

    // Wire crash reaper early — before health poll so exits in the startup window are caught.
    let healthy = false;
    if (_onExit) {
      const reaper = (): void => { if (healthy) _onExit(); };
      child.once('exit', reaper);
      child.once('error', reaper);
    }

    try {
      await this.waitUntilHealthy(spec.enginePort, () => exited);
      healthy = true;
      if (exited && _onExit) _onExit();
    } catch (err) {
      if (spawnError?.code === 'ENOENT') {
        await stub.stop().catch(() => {});
        throw new Error(
          `Failed to start inference simulator (SARDEENZ_INFERENCE_SIM_BIN="${this.simBin}"): ${spawnError.message ?? String(spawnError)}`,
        );
      }
      if (!exited) await this.stopChild(child, stub, () => exited).catch(() => {});
      else await stub.stop().catch(() => {});
      throw err;
    }

    await stubStarted;
    if (stubError) {
      await this.stopChild(child, stub, () => exited).catch(() => {});
      throw stubError as Error;
    }

    if (!started) {
      started = true;
      onStartupComplete?.();
    }
    capturing = false;

    return handle;
  }

  private async waitUntilHealthy(port: number, hasExited: () => boolean): Promise<void> {
    const url = `http://127.0.0.1:${port}/health`;
    const deadline = this.now() + this.healthTimeoutMs;
    while (this.now() < deadline) {
      if (hasExited()) {
        throw new Error(`Runner engine on :${port} exited before becoming healthy`);
      }
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const probe = await Promise.race([
        this.healthCheck(url, controller.signal),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(null);
          }, this.healthProbeTimeoutMs);
        }),
      ]);
      clearTimeout(timer);
      controller.abort();
      if (probe) {
        if (probe.state === 'READY') return;
        if (probe.state === 'ERROR') {
          throw new Error(
            `Runner engine on :${port} reported ERROR while starting` +
              (probe.message ? `: ${probe.message}` : ''),
          );
        }
      }
      if (hasExited()) {
        throw new Error(`Runner engine on :${port} exited before becoming healthy`);
      }
      await this.sleep(this.healthIntervalMs);
    }
    throw new Error(
      `Runner engine on :${port} did not become healthy within ${this.healthTimeoutMs}ms`,
    );
  }

  private stopChild(
    child: ChildHandle,
    stub: RunnerStub,
    hasExited: () => boolean,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (hasExited()) {
        // Child already gone — still close the management stub.
        stub.stop().then(resolve, resolve);
        return;
      }
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        clearTimeout(backstopTimer);
        stub.stop().then(resolve, resolve);
      };
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore — child may have exited */ }
      }, this.stopGraceMs);
      if (typeof (killTimer as NodeJS.Timeout & { unref?: () => void }).unref === 'function') {
        (killTimer as NodeJS.Timeout & { unref: () => void }).unref();
      }
      const backstopTimer = setTimeout(finish, this.stopGraceMs + 5_000);
      child.once('exit', finish);
      child.once('error', finish);
      try {
        child.kill('SIGTERM');
      } catch (err) {
        done = true;
        clearTimeout(killTimer);
        clearTimeout(backstopTimer);
        stub.stop().catch(() => {});
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

export { defaultHealthCheck };
