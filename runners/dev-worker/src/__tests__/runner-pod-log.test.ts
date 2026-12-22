import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  ApptainerLauncher,
  DEFAULT_APPTAINER_CONFIG,
  type ApptainerLauncherConfig,
  type ChildHandle,
  type HealthProbe,
} from '../apptainer-launcher.js';
import type { DevWorkerConfig } from '../config.js';
import type { LaunchSpec } from '../launcher.js';
import { RunnerLogBuffer } from '../runner-log-buffer.js';
import { MAX_PARTIAL_LINE, RunnerPodLog, isPodLogNoise } from '../runner-pod-log.js';
import { StubLauncher } from '../stub-launcher.js';

// #437 Part 1: runner stdout/stderr mirrored into the worker's own stdout (the pod log).

const UVICORN_HEALTH = 'INFO:     127.0.0.1:52012 - "GET /health HTTP/1.1" 200 OK';
const UVICORN_METRICS = 'INFO:     127.0.0.1:52014 - "GET /metrics HTTP/1.1" 200 OK';

describe('RunnerPodLog', () => {
  function make(): { log: RunnerPodLog; lines: string[] } {
    const lines: string[] = [];
    return { log: new RunnerPodLog('runner-1', 'llama', (l) => lines.push(l)), lines };
  }

  it('prefixes each line with runner id, model name and stream', () => {
    const { log, lines } = make();
    log.write('stdout', 'hello\n');
    log.write('stderr', 'Traceback (most recent call last):\n  File "x.py"\n');
    expect(lines).toEqual([
      '[runner runner-1 llama stdout] hello',
      '[runner runner-1 llama stderr] Traceback (most recent call last):',
      '[runner runner-1 llama stderr]   File "x.py"',
    ]);
  });

  it('buffers partial lines per stream across chunks and flushes the remainder', () => {
    const { log, lines } = make();
    log.write('stdout', 'par');
    log.write('stderr', 'err-');
    log.write('stdout', 'tial line\nnext');
    expect(lines).toEqual(['[runner runner-1 llama stdout] partial line']);
    log.write('stderr', 'line\n');
    expect(lines).toEqual([
      '[runner runner-1 llama stdout] partial line',
      '[runner runner-1 llama stderr] err-line',
    ]);
    log.flush();
    expect(lines.at(-1)).toBe('[runner runner-1 llama stdout] next');
    log.flush();
    expect(lines).toHaveLength(3);
  });

  it('drops control-endpoint polls and engine /metrics scrapes, keeps real output', () => {
    const { log, lines } = make();
    log.write(
      'stdout',
      [
        UVICORN_HEALTH,
        'INFO:     127.0.0.1:52013 - "GET /progress HTTP/1.1" 200 OK',
        UVICORN_METRICS,
        'INFO:     10.0.0.5:4000 - "POST /v1/chat/completions HTTP/1.1" 500 Internal Server Error',
        '',
      ].join('\n'),
    );
    expect(lines).toEqual([
      '[runner runner-1 llama stdout] INFO:     10.0.0.5:4000 - "POST /v1/chat/completions HTTP/1.1" 500 Internal Server Error',
    ]);
    expect(isPodLogNoise(UVICORN_METRICS)).toBe(true);
    expect(isPodLogNoise('torch.OutOfMemoryError: CUDA out of memory.')).toBe(false);
  });

  it('collapses carriage-return progress redraws and CRLF endings, skips blank lines', () => {
    const { log, lines } = make();
    log.write('stderr', '\rLoading  10%');
    log.write('stderr', '\rLoading  50%\rLoading 100%');
    log.write('stderr', '\n\ncrlf line\r\n');
    expect(lines).toEqual([
      '[runner runner-1 llama stderr] Loading 100%',
      '[runner runner-1 llama stderr] crlf line',
    ]);
  });

  it('bounds an unterminated line instead of growing without limit', () => {
    const { log, lines } = make();
    log.write('stdout', 'x'.repeat(MAX_PARTIAL_LINE + 1));
    expect(lines).toHaveLength(1);
    log.flush();
    expect(lines).toHaveLength(1);
  });
});

// A fake child whose stdio are real streams, so chunks reach the launcher's 'data'/'end' handlers.
class StdioChild extends EventEmitter implements ChildHandle {
  pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  kill = vi.fn(() => true);
}

function makeSpec(): LaunchSpec {
  return {
    runnerId: 'runner-abc',
    modelName: 'llama',
    modelPath: '/weights/llama',
    runnerType: 'vllm',
    runtimeModule: 'vllm-0.21',
    deviceType: 'CUDA',
    requiredMemory: 1024,
    tensorParallel: 1,
    devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
    port: 9101,
    enginePort: 9102,
    grpcPort: 9103,
    metricsPort: 9104,
  };
}

// Lets queued stream 'data'/'end' events run.
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function startApptainer(configOverrides: Partial<ApptainerLauncherConfig> = {}) {
  const child = new StdioChild();
  const podLines: string[] = [];
  const runtimeLines: string[] = [];
  const buffer = new RunnerLogBuffer();
  const spec = makeSpec();
  // Health stays STARTING until the test releases it, so startup output can be written first.
  let ready = false;
  const launcher = new ApptainerLauncher(
    { ...DEFAULT_APPTAINER_CONFIG, ...configOverrides },
    {
      spawn: () => child,
      runOnce: () => Promise.resolve(0),
      healthCheck: (): Promise<HealthProbe> =>
        Promise.resolve({ state: ready ? 'READY' : 'STARTING' }),
      sleep: () => tick(),
      now: () => 0,
      realpath: (path: string) => Promise.resolve(path),
      podLogWriter: (line) => podLines.push(line),
    },
  );
  const started = launcher.start(
    spec,
    (stream, content) => buffer.append(spec.runnerId, stream, content),
    () => buffer.markEnded(spec.runnerId),
    undefined,
    undefined,
    (stream, line) => runtimeLines.push(`${stream} ${line}`),
  );
  await tick();
  return {
    child,
    podLines,
    runtimeLines,
    buffer,
    becomeReady: async () => {
      ready = true;
      await started;
    },
  };
}

describe('ApptainerLauncher pod-log mirror', () => {
  it('mirrors startup and post-startup output with attribution; launch buffer stops at startup', async () => {
    const { child, podLines, buffer, becomeReady } = await startApptainer();

    child.stdout.write('INFO Starting vLLM engine\n');
    child.stdout.write(`${UVICORN_HEALTH}\n`);
    await tick();
    await becomeReady();
    expect(buffer.isEnded('runner-abc')).toBe(true);

    child.stderr.write('ERROR Engine core proc died\ntorch.OutOfMemoryError: CUDA ');
    child.stderr.write('out of memory\n');
    child.stdout.write(`${UVICORN_METRICS}\nINFO "POST /v1/completions HTTP/1.1" 500\n`);
    await tick();

    expect(podLines).toEqual([
      '[runner runner-abc llama stdout] INFO Starting vLLM engine',
      '[runner runner-abc llama stderr] ERROR Engine core proc died',
      '[runner runner-abc llama stderr] torch.OutOfMemoryError: CUDA out of memory',
      '[runner runner-abc llama stdout] INFO "POST /v1/completions HTTP/1.1" 500',
    ]);
    // Launch-log buffer unchanged: only the startup line, poll noise dropped, nothing after ready.
    expect(buffer.getBuffer('runner-abc').map((l) => l.content)).toEqual([
      'INFO Starting vLLM engine',
    ]);
  });

  it('flushes an unterminated final line when the stream ends', async () => {
    const { child, podLines, becomeReady } = await startApptainer();
    await becomeReady();
    child.stderr.write('RuntimeError: engine dead');
    await tick();
    expect(podLines).toEqual([]);
    child.stderr.end();
    await tick();
    expect(podLines).toEqual(['[runner runner-abc llama stderr] RuntimeError: engine dead']);
  });

  it('writes nothing to the pod log when mirroring is disabled, launch buffer still fed', async () => {
    const { child, podLines, buffer, becomeReady } = await startApptainer({
      mirrorRunnerLogs: false,
    });
    child.stdout.write('INFO Starting vLLM engine\n');
    await tick();
    await becomeReady();
    child.stderr.write('ERROR after startup\n');
    child.stderr.end();
    await tick();
    expect(podLines).toEqual([]);
    expect(buffer.getBuffer('runner-abc').map((l) => l.content)).toEqual([
      'INFO Starting vLLM engine',
    ]);
  });
});

describe('ApptainerLauncher runtime-log feed (#437 Part 2)', () => {
  it.each([true, false])(
    'feeds only post-startup whole lines, noise removed (mirrorRunnerLogs=%s)',
    async (mirrorRunnerLogs) => {
      const { child, runtimeLines, becomeReady } = await startApptainer({ mirrorRunnerLogs });
      child.stdout.write('INFO Starting vLLM engine\n');
      await tick();
      await becomeReady();

      child.stderr.write('ERROR request failed: ');
      child.stderr.write('CUDA out of memory\n');
      child.stdout.write(
        `${UVICORN_METRICS}\n${UVICORN_HEALTH}\nINFO "POST /v1/completions HTTP/1.1" 500\n`,
      );
      child.stderr.write('RuntimeError: engine dead');
      child.stderr.end();
      await tick();

      expect(runtimeLines).toEqual([
        'stderr ERROR request failed: CUDA out of memory',
        'stdout INFO "POST /v1/completions HTTP/1.1" 500',
        'stderr RuntimeError: engine dead',
      ]);
    },
  );
});

describe('StubLauncher pod-log mirror', () => {
  function stubConfig(mirrorRunnerLogs?: boolean): DevWorkerConfig {
    return {
      mode: 'stub',
      redisUrl: 'redis://localhost:6379',
      redisKeyPrefix: 'sardeenz',
      workerId: 'test-worker-0',
      workerPort: 0,
      advertiseHost: 'localhost',
      runnerPortStart: 0,
      maxRunners: 4,
      deviceCount: 1,
      deviceType: 'CUDA',
      deviceMemoryBytes: 24 * 1024 * 1024 * 1024,
      runnerType: 'vllm',
      startupDelayMs: 50,
      sleepDelayMs: 10,
      wakeDelayMs: 10,
      inferenceDelayMs: 10,
      heartbeatIntervalMs: 5000,
      mirrorRunnerLogs,
      apptainer: { ...DEFAULT_APPTAINER_CONFIG },
      workerToken: '',
      catalogUrl: '',
      serviceCaPath: '',
      allowInsecureCatalog: false,
    };
  }

  it.each([
    [undefined, true],
    [false, false],
  ])('mirrors simulated startup lines (mirrorRunnerLogs=%s)', async (flag, expectMirrored) => {
    const podLines: string[] = [];
    const launchLines: string[] = [];
    const launcher = new StubLauncher(stubConfig(flag), (l) => podLines.push(l));
    let startupComplete!: () => void;
    const completed = new Promise<void>((resolve) => (startupComplete = resolve));
    const handle = await launcher.start(
      { ...makeSpec(), port: 0 },
      (_s, content) => launchLines.push(content),
      startupComplete,
    );
    try {
      await completed;
      expect(launchLines.length).toBeGreaterThan(0);
      if (expectMirrored) {
        expect(podLines).toEqual(
          launchLines.map((content) => `[runner runner-abc llama stdout] ${content}`),
        );
      } else {
        expect(podLines).toEqual([]);
      }
    } finally {
      await handle.stop();
    }
  });
});
