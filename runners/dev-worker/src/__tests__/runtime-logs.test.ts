import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import { createServer } from 'node:net';
import {
  MAX_RUNTIME_LOG_LINE_CHARS,
  RUNTIME_LOG_EXIT_GRACE_MS,
  RunnerManager,
} from '../runner-manager.js';
import { registerLogRoutes } from '../routes/logs.js';
import { StubLauncher } from '../stub-launcher.js';
import { DEFAULT_APPTAINER_CONFIG } from '../apptainer-launcher.js';
import type { WorkerRegistration } from '../registration.js';
import type { DevWorkerConfig } from '../config.js';
import type { LaunchHandle, LaunchSpec, RunnerLauncher, RuntimeLogSink } from '../launcher.js';

// #437 Part 2: the worker's bounded runtime-log buffer and its SSE route
// GET /runners/by-instance/:instanceId/runtime-logs.

function makeConfig(overrides: Partial<DevWorkerConfig> = {}): DevWorkerConfig {
  return {
    redisUrl: 'redis://localhost:6379',
    redisKeyPrefix: 'sardeenz',
    workerId: 'runtime-logs-worker',
    workerPort: 0,
    advertiseHost: 'localhost',
    runnerPortStart: 19700,
    maxRunners: 32,
    deviceCount: 2,
    deviceType: 'CUDA',
    deviceMemoryBytes: 24 * 1024 * 1024 * 1024,
    runnerType: 'vllm',
    startupDelayMs: 50,
    sleepDelayMs: 10,
    wakeDelayMs: 10,
    inferenceDelayMs: 1,
    heartbeatIntervalMs: 60000,
    mode: 'stub',
    apptainer: { ...DEFAULT_APPTAINER_CONFIG },
    workerToken: '',
    catalogUrl: '',
    serviceCaPath: '',
    allowInsecureCatalog: false,
    ...overrides,
  };
}

function makeRegistration(): WorkerRegistration {
  return {
    allocateMemory: () => {},
    freeMemory: () => {},
    pushMemoryReportOnce: () => {},
  } as unknown as WorkerRegistration;
}

interface Captured {
  runtime?: RuntimeLogSink;
  exit?: () => void;
}

// A launcher that writes one startup line, completes startup at once, and hands the test the
// runtime sink and the unexpected-exit callback so it can drive both.
function capturingLauncher(): { launcher: RunnerLauncher; captured: Map<string, Captured> } {
  const captured = new Map<string, Captured>();
  const launcher: RunnerLauncher = {
    serializeColdStarts: false,
    start: (spec: LaunchSpec, onLog, onStartupComplete, onExit, _onHandle, onRuntimeLog) => {
      onLog?.('stdout', 'INFO startup line\n');
      onStartupComplete?.();
      captured.set(spec.runnerId, { runtime: onRuntimeLog, exit: onExit });
      return Promise.resolve<LaunchHandle>({
        host: 'localhost',
        port: spec.port,
        enginePort: spec.enginePort,
        stop: () => Promise.resolve(),
      });
    },
  };
  return { launcher, captured };
}

function startParams(instanceId: string) {
  return {
    modelName: `model-${instanceId}`,
    instanceId,
    runnerType: 'vllm',
    modelPath: '/models/x',
    requiredMemory: 1024,
    tensorParallel: 1,
    devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
  };
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (received: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const decoder = new TextDecoder();
  let received = '';
  const deadline = Date.now() + timeoutMs;
  while (!predicate(received)) {
    if (Date.now() > deadline) throw new Error(`Timed out. Received:\n${received}`);
    const { value, done } = await reader.read();
    if (done) break;
    received += decoder.decode(value, { stream: true });
  }
  return received;
}

describe('GET /runners/by-instance/:instanceId/runtime-logs', () => {
  const { launcher, captured } = capturingLauncher();
  const manager = new RunnerManager(
    makeConfig({ runtimeLogLines: 3 }),
    makeRegistration(),
    launcher,
  );
  const server = Fastify({ logger: false });
  let baseUrl: string;

  beforeAll(async () => {
    registerLogRoutes(server, manager);
    baseUrl = await server.listen({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await manager.stopAll();
    await server.close();
  });

  const sinkFor = (runnerId: string): RuntimeLogSink => captured.get(runnerId)!.runtime!;

  it('answers 404 for an instance with no runner', async () => {
    const res = await fetch(`${baseUrl}/runners/by-instance/ghost/runtime-logs`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe('NOT_FOUND');
  });

  it('replays the newest capped lines, then streams live; the launch-log buffer is untouched', async () => {
    const { runnerId } = await manager.startRunner(startParams('inst-replay'));
    const sink = sinkFor(runnerId);
    for (const n of [1, 2, 3, 4]) sink('stdout', `runtime ${n}`);

    const res = await fetch(`${baseUrl}/runners/by-instance/inst-replay/runtime-logs`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();

    let received = await readUntil(reader, (r) => r.includes('runtime 4'));
    // Cap of 3: the oldest line was dropped.
    expect(received).not.toContain('runtime 1');
    expect(received).toContain('runtime 2');

    sink('stderr', 'Traceback (most recent call last):');
    received = await readUntil(reader, (r) => r.includes('Traceback'));
    expect(received).toContain('"stream":"stderr"');

    // The sealed launch-log buffer still holds only the startup output.
    expect(
      manager
        .getLogBuffer()
        .getBuffer(runnerId)
        .map((l) => l.content),
    ).toEqual(['INFO startup line']);
    expect(manager.getLogBuffer().isEnded(runnerId)).toBe(true);

    await reader.cancel();
    await manager.stopRunner(runnerId);
  });

  it('truncates an over-long line', async () => {
    const { runnerId } = await manager.startRunner(startParams('inst-long'));
    sinkFor(runnerId)('stdout', 'x'.repeat(MAX_RUNTIME_LOG_LINE_CHARS + 100));

    const [line] = manager.getRuntimeLogBuffer().getBuffer(runnerId);
    expect(line.content.length).toBeLessThan(MAX_RUNTIME_LOG_LINE_CHARS + 20);
    expect(line.content.endsWith('…[truncated]')).toBe(true);
    await manager.stopRunner(runnerId);
  });

  it('ends the stream when the runner stops, drops the buffer and refuses late lines', async () => {
    const { runnerId } = await manager.startRunner(startParams('inst-stop'));
    const sink = sinkFor(runnerId);
    sink('stdout', 'before stop');

    const res = await fetch(`${baseUrl}/runners/by-instance/inst-stop/runtime-logs`);
    const reader = res.body!.getReader();
    await readUntil(reader, (r) => r.includes('before stop'));

    await manager.stopRunner(runnerId);
    const received = await readUntil(reader, (r) => r.includes('event: end'));
    expect(received).toContain('event: end');

    sink('stdout', 'late line after the drop');
    expect(manager.getRuntimeLogBuffer().has(runnerId)).toBe(false);
    expect(manager.isRuntimeLogOpen(runnerId)).toBe(false);

    const after = await fetch(`${baseUrl}/runners/by-instance/inst-stop/runtime-logs`);
    expect(after.status).toBe(404);
  });
});

describe('runtime-log buffer after an unexpected exit', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps accepting the last lines for a grace period, then ends and drops', async () => {
    const { launcher, captured } = capturingLauncher();
    const manager = new RunnerManager(makeConfig(), makeRegistration(), launcher);
    const { runnerId } = await manager.startRunner(startParams('inst-crash'));
    const { runtime, exit } = captured.get(runnerId)!;
    const ended = vi.fn();
    manager.getRuntimeLogBuffer().onEnd(runnerId, ended);

    vi.useFakeTimers();
    exit!();
    // The pipe can still deliver the crash output after 'exit'.
    runtime!('stderr', 'RuntimeError: Engine core proc died unexpectedly');
    expect(
      manager
        .getRuntimeLogBuffer()
        .getBuffer(runnerId)
        .map((l) => l.content),
    ).toEqual(['RuntimeError: Engine core proc died unexpectedly']);
    expect(ended).not.toHaveBeenCalled();

    vi.advanceTimersByTime(RUNTIME_LOG_EXIT_GRACE_MS);
    expect(ended).toHaveBeenCalledOnce();
    expect(manager.isRuntimeLogOpen(runnerId)).toBe(false);
    expect(manager.getRuntimeLogBuffer().has(runnerId)).toBe(false);
  });
});

describe('runtime-log buffer with a failed launch', () => {
  it('has no runtime stream for an instance whose launch failed', async () => {
    const failing: RunnerLauncher = {
      serializeColdStarts: false,
      start: (_spec, onLog) => {
        onLog?.('stderr', 'ERROR model load failed\n');
        return Promise.reject(new Error('boom'));
      },
    };
    const manager = new RunnerManager(makeConfig(), makeRegistration(), failing);
    const server = Fastify({ logger: false });
    registerLogRoutes(server, manager);
    const baseUrl = await server.listen({ port: 0, host: '127.0.0.1' });
    try {
      await expect(manager.startRunner(startParams('inst-failed'))).rejects.toThrow('boom');
      // The sealed launch logs stay reachable; the runtime stream does not exist.
      expect((await fetch(`${baseUrl}/runners/by-instance/inst-failed/logs`)).status).toBe(200);
      expect((await fetch(`${baseUrl}/runners/by-instance/inst-failed/runtime-logs`)).status).toBe(
        404,
      );
    } finally {
      await server.close();
    }
  });
});

describe('StubLauncher runtime output (dev only)', () => {
  async function freePort(): Promise<number> {
    return new Promise((resolve) => {
      const srv = createServer();
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address() as { port: number };
        srv.close(() => resolve(port));
      });
    });
  }

  it('emits one access line per inference request after startup, to the runtime sink and pod log', async () => {
    const port = await freePort();
    const podLines: string[] = [];
    const runtimeLines: string[] = [];
    const launcher = new StubLauncher(makeConfig(), (l) => podLines.push(l));
    let startupComplete!: () => void;
    const completed = new Promise<void>((resolve) => (startupComplete = resolve));
    const handle = await launcher.start(
      {
        runnerId: 'runner-stub',
        modelName: 'stub-model',
        modelPath: '/models/x',
        runnerType: 'vllm',
        deviceType: 'CUDA',
        requiredMemory: 1024,
        tensorParallel: 1,
        devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
        port,
        enginePort: port,
        grpcPort: port + 1,
        metricsPort: port + 2,
      },
      undefined,
      startupComplete,
      undefined,
      undefined,
      (stream, line) => runtimeLines.push(`${stream} ${line}`),
    );
    try {
      await completed;
      await fetch(`http://127.0.0.1:${port}/health`);
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'stub-model', messages: [{ role: 'user', content: 'hi' }] }),
      });
      await res.text();

      await vi.waitFor(() => expect(runtimeLines).toHaveLength(1));
      expect(runtimeLines[0]).toMatch(
        /^stdout INFO: {5}\S+ - "POST \/v1\/chat\/completions HTTP\/1\.1" 200 \(runner-stub, model stub-model\)$/,
      );
      expect(podLines.at(-1)).toBe(
        `[runner runner-stub stub-model stdout] ${runtimeLines[0].slice('stdout '.length)}`,
      );
    } finally {
      await handle.stop();
    }
  });
});
