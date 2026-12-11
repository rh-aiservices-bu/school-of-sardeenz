import { mkdir, open, type FileHandle } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { extract, type Header } from 'tar-stream';

// Hardened extraction sink for a model-directory tar layer (ADR-042). tar-stream is a parser only —
// it never touches the filesystem, follows no links and creates nothing — so every writing decision
// is made here, from the header, before bytes reach the disk: entry-type allowlist, path
// confinement, one namespace for files and directories (no overwrite, O_EXCL), and the two bounds
// (entry count, uncompressed bytes) from the spike's verdict.

/** DoS ceiling from the spike: the largest real model tree checked had 176 entries. */
export const MAX_WEIGHTS_ENTRIES = 10_000;
/** Uncompressed bound as a multiple of the layer's declared size (real ratio measured at 1.01). */
export const WEIGHTS_UNCOMPRESSED_RATIO = 4;

export interface WeightsExtractLimits {
  maxEntries: number;
  maxUncompressedBytes: number;
}

export interface WeightsExtractResult {
  entries: number;
  bytes: number;
}

type NextFn = (err?: Error | null) => void;

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted');
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
    offset += bytesWritten;
  }
}

/**
 * Normalise one archive entry name to a path relative to the staging root, refusing anything that
 * could escape it. A lone `.` (the `cd <modeldir> && oras push <ref> .` root entry) is the staging
 * root itself and is only legal for a directory.
 */
function normaliseEntryName(raw: string, type: 'file' | 'directory'): string {
  if (raw.includes('\0')) throw new Error('bad path: NUL byte');
  if (raw.startsWith('/')) throw new Error(`bad path "${raw}"`);
  const withoutDot = raw.startsWith('./') ? raw.slice(2) : raw;
  const segments: string[] = [];
  for (const segment of withoutDot.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') throw new Error(`bad path "${raw}"`);
    segments.push(segment);
  }
  const normalised = segments.join('/');
  if (normalised === '' && type === 'file') throw new Error(`bad path "${raw}"`);
  return normalised;
}

/** Read just enough of the source to test the gzip magic, then replay it. */
async function sniffGzip(
  source: AsyncIterable<Uint8Array>,
): Promise<{ gzip: boolean; input: Readable }> {
  const iterator = source[Symbol.asyncIterator]();
  const head: Uint8Array[] = [];
  let headLength = 0;
  while (headLength < 2) {
    const result = await iterator.next();
    if (result.done) break;
    head.push(result.value);
    headLength += result.value.length;
  }
  const headBuffer = Buffer.concat(head);
  const gzip = headBuffer.length >= 2 && headBuffer[0] === 0x1f && headBuffer[1] === 0x8b;
  const input = Readable.from(
    (async function* replay() {
      if (headBuffer.length > 0) yield headBuffer;
      for (;;) {
        const result = await iterator.next();
        if (result.done) return;
        yield result.value;
      }
    })(),
  );
  return { gzip, input };
}

/**
 * Extract one weights tar stream (plain or gzip — the gzip magic byte is authoritative, the
 * declared OCI media type is advisory) into `destDir`, or reject. Nothing is ever written outside
 * `destDir`; a rejected artifact leaves partial entries behind inside it and it is the caller's
 * job to remove the staging directory.
 */
export async function extractWeightsLayer(
  source: AsyncIterable<Uint8Array>,
  destDir: string,
  limits: WeightsExtractLimits,
  signal: AbortSignal,
): Promise<WeightsExtractResult> {
  const root = resolve(destDir);
  const { gzip, input } = await sniffGzip(source);
  const parser = extract();

  const seen = new Set<string>();
  let entries = 0;
  let declaredBytes = 0;
  let writtenBytes = 0;

  const targetFor = (name: string): string => {
    const target = name === '' ? root : join(root, name);
    const rel = relative(root, target);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`bad path "${name}"`);
    }
    return target;
  };

  const onEntry = async (
    header: Header,
    stream: AsyncIterable<Uint8Array>,
  ): Promise<void> => {
    if (signal.aborted) throw abortError(signal);
    entries += 1;
    if (entries > limits.maxEntries) {
      throw new Error(`artifact exceeds the ${limits.maxEntries}-entry limit`);
    }
    // Type first: a symlink/hardlink entry always carries a linkname, and "bad type" is the
    // accurate refusal. A regular file or directory with a linkname (PAX `linkpath`) is refused
    // by the next check.
    if (header.type !== 'file' && header.type !== 'directory') {
      throw new Error(`bad type "${String(header.type)}"`);
    }
    if (header.linkname) throw new Error(`bad linkname "${header.linkname}"`);
    if (header.type === 'directory' && header.size !== 0) {
      throw new Error(`bad directory size ${header.size}`);
    }

    const name = normaliseEntryName(header.name, header.type);
    const target = targetFor(name);
    const key = name === '' ? '.' : name.split(sep).join('/');
    if (seen.has(key)) throw new Error(`duplicate entry "${key}"`);
    seen.add(key);

    if (header.type === 'directory') {
      await mkdir(target, { recursive: true, mode: 0o755 });
      return;
    }

    declaredBytes += header.size;
    if (declaredBytes > limits.maxUncompressedBytes) {
      throw new Error(
        `artifact exceeds the ${limits.maxUncompressedBytes}-byte uncompressed limit`,
      );
    }

    await mkdir(dirname(target), { recursive: true, mode: 0o755 });
    const handle = await open(target, 'wx', 0o644);
    try {
      for await (const chunk of stream) {
        if (signal.aborted) throw abortError(signal);
        if (writtenBytes + chunk.length > limits.maxUncompressedBytes) {
          throw new Error(
            `artifact exceeds the ${limits.maxUncompressedBytes}-byte uncompressed limit`,
          );
        }
        await writeAll(handle, chunk);
        writtenBytes += chunk.length;
      }
    } finally {
      await handle.close();
    }
  };

  // tar-stream's entry stream is an async-iterable of Buffers at runtime; its published type
  // declares `IteratorResult<unknown>`, so the element type is asserted once here.
  parser.on('entry', (header: Header, stream, next: NextFn) => {
    // Exactly one `next()` per entry, ever: a second call would unlock the parser twice.
    let called = false;
    const finish = (err?: Error | null): void => {
      if (called) return;
      called = true;
      next(err);
    };
    void onEntry(header, stream as AsyncIterable<Uint8Array>).then(
      () => finish(),
      (err: unknown) => finish(err instanceof Error ? err : new Error(String(err))),
    );
  });

  if (gzip) {
    await pipeline(input, createGunzip(), parser);
  } else {
    await pipeline(input, parser);
  }

  if (entries === 0) throw new Error('artifact contains no entries');
  return { entries, bytes: writtenBytes };
}
