import type { DevWorkerConfig } from './config.js';
import { createRunnerStub } from './runner-stub/server.js';
import type {
  LaunchHandle,
  LaunchHandleSink,
  LaunchSpec,
  LogSink,
  RunnerLauncher,
} from './launcher.js';
import { RunnerPodLog, type PodLogWriter } from './runner-pod-log.js';

// Dev launcher: starts an in-process Fastify stub that fakes an engine runner (Phase 3.6).
// No child process, no SIF — purely local. Cheap enough to start concurrently.
export class StubLauncher implements RunnerLauncher {
  readonly serializeColdStarts = false;

  constructor(
    private readonly config: DevWorkerConfig,
    private readonly podLogWriter?: PodLogWriter,
  ) {}

  async start(
    spec: LaunchSpec,
    onLog?: LogSink,
    onStartupComplete?: () => void,
    _onExit?: () => void,
    onLaunchHandle?: LaunchHandleSink,
  ): Promise<LaunchHandle> {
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
    });

    // The stub runs in-process, so no capture plumbing needed — the log sink is called directly.
    // onStartupComplete fires when the simulated startup finishes (state → READY), mirroring the
    // real launcher, so the manager ends/seals the launch-log stream at the same lifecycle point.
    // Pod-log mirror (#437), same as the ApptainerLauncher: the stub's simulated startup lines also
    // reach the worker's stdout when SARDEENZ_RUNNER_LOGS_TO_STDOUT is on. The stub prints nothing
    // after startup (its Fastify logger is off), so there is no runtime output to mirror. The stub's
    // sink is line-oriented (one complete line per call), hence the flush after each write.
    const podLog =
      this.config.mirrorRunnerLogs === false
        ? undefined
        : new RunnerPodLog(spec.runnerId, spec.modelName, this.podLogWriter);
    const sink: LogSink | undefined = podLog
      ? (stream, content) => {
          podLog.write(stream, content);
          podLog.flush(stream);
          onLog?.(stream, content);
        }
      : onLog;

    const handle: LaunchHandle = {
      host: this.config.advertiseHost,
      port: spec.port,
      enginePort: spec.port,
      stop: () => stub.stop(),
    };
    onLaunchHandle?.(handle);
    await stub.start(sink, onStartupComplete);

    // The stub is a single Fastify server: it serves both the runner-contract management API and
    // the OpenAI `/v1/*` inference routes on `spec.port`. Report the engine port as the same port
    // (the allocated `spec.enginePort` of the pair is left unused) so the proxy targets this server.
    return handle;
  }
}
