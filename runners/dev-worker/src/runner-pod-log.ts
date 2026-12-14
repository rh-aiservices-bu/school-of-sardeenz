import { isPollNoise, type LogStream } from './runner-log-buffer.js';

// Mirrors a runner's stdout/stderr into the worker process's own stdout (#437), so `oc logs` on
// the worker pod — and cluster log collection — shows engine output for the runner's whole life,
// not only while it starts. This is independent of the launch-log buffer (RunnerLogBuffer), which
// still stops at startup and is sealed for "View starting logs".
//
// Line format, one per runner output line, in the worker's `[worker] …` plain-text style:
//   [runner <runnerId> <modelName> <stdout|stderr>] <line>

/** Writes one finished pod-log line (no trailing newline). Defaults to console.log. */
export type PodLogWriter = (line: string) => void;

const defaultWriter: PodLogWriter = (line) => console.log(line);

// The shim answers every control-plane `/health` poll by scraping the engine's Prometheus
// `/metrics`, so the engine's access log carries one `GET /metrics` line per poll for as long as the
// runner lives. Harmless during the short launch window (the launch-log filter leaves it alone),
// but a standing per-poll line per runner in the pod log, so the mirror drops it as well.
const ENGINE_SCRAPE_NOISE_RE = /-\s+"(?:GET|HEAD)\s+\/metrics\b/;

// A runner that prints without ever writing a newline must not grow the worker's memory without
// bound: a partial line longer than this is emitted as-is.
export const MAX_PARTIAL_LINE = 64 * 1024;

/** True for a line the pod-log mirror drops: control-endpoint polls and engine /metrics scrapes. */
export function isPodLogNoise(line: string): boolean {
  return isPollNoise(line) || ENGINE_SCRAPE_NOISE_RE.test(line);
}

// Progress bars (tqdm during weight loading) redraw with `\r` and no `\n`; keep only the latest
// redraw, as a terminal would show it. Also strips the `\r` of a CRLF line ending.
function collapseCarriageReturns(text: string): string {
  if (!text.includes('\r')) return text;
  const segments = text.split('\r').filter((s) => s.length > 0);
  return segments.length > 0 ? segments[segments.length - 1] : '';
}

/** Receives one complete, filtered runner output line (no trailing newline). */
export type LineSink = (stream: LogStream, line: string) => void;

// Re-assembles raw stdio chunks into whole lines and hands each non-noise line to `onLine`. Shared
// by the pod-log mirror below and the runtime-log buffer (#437 Part 2), so both see exactly the
// same lines.
export class RunnerLineSplitter {
  private readonly partial: Record<LogStream, string> = { stdout: '', stderr: '' };

  constructor(private readonly onLine: LineSink) {}

  // Accepts one raw stdio chunk. Chunks do not align with lines: complete lines are emitted, the
  // unterminated tail is held per stream until its newline arrives or flush() is called.
  write(stream: LogStream, chunk: string): void {
    const lines = (this.partial[stream] + chunk).split('\n');
    let tail = collapseCarriageReturns(lines.pop() ?? '');
    for (const line of lines) this.emit(stream, line);
    if (tail.length > MAX_PARTIAL_LINE) {
      this.emit(stream, tail);
      tail = '';
    }
    this.partial[stream] = tail;
  }

  // Emits a held partial line (the stream ended, or the producer is line-oriented). With no
  // argument, flushes both streams.
  flush(stream?: LogStream): void {
    for (const s of stream ? [stream] : (['stdout', 'stderr'] as const)) {
      const tail = this.partial[s];
      this.partial[s] = '';
      if (tail.length > 0) this.emit(s, tail);
    }
  }

  private emit(stream: LogStream, raw: string): void {
    const line = collapseCarriageReturns(raw);
    if (line.trim().length === 0 || isPodLogNoise(line)) return;
    this.onLine(stream, line);
  }
}

/** The pod-log line sink: prefixes each line with runner id, model name and stream. */
export function podLogSink(
  runnerId: string,
  modelName: string,
  writer: PodLogWriter = defaultWriter,
): LineSink {
  const prefix: Record<LogStream, string> = {
    stdout: `[runner ${runnerId} ${modelName} stdout] `,
    stderr: `[runner ${runnerId} ${modelName} stderr] `,
  };
  return (stream, line) => writer(prefix[stream] + line);
}

/** A line splitter that writes to the pod log. */
export class RunnerPodLog extends RunnerLineSplitter {
  constructor(runnerId: string, modelName: string, writer: PodLogWriter = defaultWriter) {
    super(podLogSink(runnerId, modelName, writer));
  }
}
