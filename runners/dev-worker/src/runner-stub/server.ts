import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { RunnerStateMachine } from './state.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerMemoryRoutes } from './routes/memory.js';
import { registerSleepRoutes } from './routes/sleep.js';
import { registerProgressRoutes } from './routes/progress.js';
import { registerCapabilitiesRoutes } from './routes/capabilities.js';
import { registerInferenceRoutes } from './routes/inference.js';
import { registerV2InferenceRoutes } from './routes/v2-inference.js';
import type { LogSink } from '../launcher.js';

// Dev-only: the authoritative protocol↔runnerType mapping lives in the catalog (control plane);
// the local stub only distinguishes the shipped engines. mlserver speaks KServe V2 (oip); all
// others OpenAI.
export function isOipRunnerType(runnerType: string): boolean {
  return runnerType === 'mlserver';
}

export interface RunnerStubConfig {
  port: number;
  modelName: string;
  workerId: string;
  runnerType: string;
  deviceType: string;
  requiredMemory: number;
  devices: { deviceIndex: number; deviceType: string }[];
  deviceMemoryTotalBytes: number;
  startupDelayMs: number;
  sleepDelayMs: number;
  wakeDelayMs: number;
  inferenceDelayMs: number;
  /**
   * When false the stub serves only the management API (health/sleep/wake/progress/capabilities)
   * and memory report — inference is handled by the external sim engine. Default true for
   * backward compat so plain `stub` mode still serves canned completions on the same port.
   */
  serveInference?: boolean;
}

export interface RunnerStubServer {
  addresses(): ReturnType<FastifyInstance['addresses']>;
  close(): Promise<void>;
  listen(opts: { port: number; host: string }): Promise<void>;
  addHook: FastifyInstance['addHook'];
}

export interface RunnerStub {
  server: RunnerStubServer;
  stateMachine: RunnerStateMachine;
  /**
   * `onRuntimeLog` (dev only, #437) receives one uvicorn-style access line per inference request
   * served after startup, so stub mode has runtime output for the pod log and the live log view.
   */
  start: (onLog?: LogSink, onStartupComplete?: () => void, onRuntimeLog?: LogSink) => Promise<void>;
  stop: () => Promise<void>;
}

export function createRunnerStub(config: RunnerStubConfig): RunnerStub {
  const stateMachine = new RunnerStateMachine();
  const server = Fastify({ logger: false });

  // Dev-only runtime output (#437): a real engine logs every request it serves; the stub's Fastify
  // logger is off, so emit one uvicorn-shaped access line per inference request once startup is
  // complete. Control-endpoint polls are not inference routes, so nothing is emitted for them.
  let runtimeLog: LogSink | undefined;
  server.addHook('onResponse', (req, reply, done) => {
    const path = req.url.split('?', 1)[0];
    if (runtimeLog && (path.startsWith('/v1/') || /^\/v2\/models\/[^/]+\/infer$/.test(path))) {
      runtimeLog(
        reply.statusCode >= 500 ? 'stderr' : 'stdout',
        `INFO:     ${req.ip} - "${req.method} ${path} HTTP/1.1" ${reply.statusCode} ` +
          `(runner-stub, model ${config.modelName})`,
      );
    }
    done();
  });

  registerHealthRoutes(server, stateMachine);
  registerMemoryRoutes(server, stateMachine, {
    requiredMemory: config.requiredMemory,
    devices: config.devices,
    deviceMemoryTotalBytes: config.deviceMemoryTotalBytes,
  });
  registerSleepRoutes(server, stateMachine, {
    sleepDelayMs: config.sleepDelayMs,
    wakeDelayMs: config.wakeDelayMs,
    requiredMemory: config.requiredMemory,
  });
  registerProgressRoutes(server, stateMachine);
  registerCapabilitiesRoutes(server, {
    runnerType: config.runnerType,
    deviceType: config.deviceType,
  });
  // Management-only mode for sim: the stub owns health/sleep/wake/progress on spec.port; the
  // sim binary owns inference on spec.enginePort. Skip both protocol families when
  // serveInference is false so neither /v1/* nor /v2/models/*/infer is registered.
  if (config.serveInference !== false) {
    if (isOipRunnerType(config.runnerType)) {
      registerV2InferenceRoutes(server, stateMachine, {
        modelName: config.modelName,
        workerId: config.workerId,
        inferenceDelayMs: config.inferenceDelayMs,
      });
    } else {
      registerInferenceRoutes(server, stateMachine, {
        modelName: config.modelName,
        workerId: config.workerId,
        inferenceDelayMs: config.inferenceDelayMs,
      });
    }
  }

  return {
    server: server as unknown as RunnerStubServer,
    stateMachine,
    async start(onLog?: LogSink, onStartupComplete?: () => void, onRuntimeLog?: LogSink) {
      await server.listen({ port: config.port, host: '0.0.0.0' });
      // simulateStartup resolves when the stub reaches READY (all startup log lines emitted), which
      // is the stub's "startup complete" — mirror the real launcher and notify then. Swallow a
      // rejection (e.g. the stub is destroyed mid-startup) so it never becomes an unhandled promise.
      void stateMachine.simulateStartup(config.startupDelayMs, onLog).then(
        () => {
          runtimeLog = onRuntimeLog;
          onStartupComplete?.();
        },
        () => {},
      );
    },
    async stop() {
      stateMachine.destroy();
      try { await server.close(); } catch { /* server may already be closed */ }
    },
  };
}
