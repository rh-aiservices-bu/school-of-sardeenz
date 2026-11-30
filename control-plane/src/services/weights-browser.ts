import { lstat, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { WeightsManifestHintsFormat, type ControlPlaneComponents } from '@sardeenz/types';
import { ControlPlaneError } from '../errors.js';
import { isContainedIn } from '../utils/path-containment.js';

type WeightsListing = ControlPlaneComponents['schemas']['WeightsListing'];
type WeightsManifestHints = ControlPlaneComponents['schemas']['WeightsManifestHints'];

export interface WeightsBrowserLogger {
  error(obj: Record<string, unknown>, msg: string): void;
}

export const MAX_SIZE_SCAN_DEPTH = 4;
export const MAX_SIZE_SCAN_FILES = 5000;

/** Framework config filenames that mark a model directory, with the manifest hint each sets. */
const WEIGHTS_CONFIG_HINT_BY_NAME: Record<string, 'config' | 'tokenizer'> = {
  'config.json': 'config',
  'model-settings.json': 'config',
  'tokenizer.json': 'tokenizer',
  'tokenizer.model': 'tokenizer',
};

/** Framework config filenames that mark a model directory (immediate listing only). */
export const WEIGHTS_CONFIG_FILE_NAMES: readonly string[] = Object.keys(
  WEIGHTS_CONFIG_HINT_BY_NAME,
);

/** Allowed (loadable, non-pickle) weight formats — ADR-032 decision 6's format policy. */
export const ALLOWED_WEIGHT_EXTENSIONS = [
  '.safetensors',
  '.gguf',
  '.onnx',
  '.msgpack',
  '.h5',
  '.keras',
  '.npy',
  '.npz',
  '.bst',
] as const;

/** Refused (pickle-based) formats: refused by the weights policy, never model markers. */
export const REFUSED_WEIGHT_EXTENSIONS = ['.bin', '.pt', '.pth'] as const;

/** Sharded checkpoints carry a `<name>.index.json` weight map. */
export const INDEX_MANIFEST_RE = /\.index\.json$/i;

export interface WeightsEntryNamesScan {
  isModelDir: boolean;
  manifestHints: WeightsManifestHints;
}

export interface WeightsEntryScan extends WeightsEntryNamesScan {
  sizeBytes: number;
  fileCount: number;
  sizeCapped: boolean;
}

/**
 * Pure, immediate-listing-only classifier. `names` are the entry's own dirents. Only a regular
 * file is a marker: a directory (or symlink) that merely shares a marker's name is not, and a
 * marker inside a nested directory must NOT set isModelDir (ADR-032 "directly contains").
 * Filenames are matched case-insensitively and without touching the filesystem; a refused
 * (pickle) extension is never a marker.
 */
export function scanEntryNames(
  names: Array<{ name: string; isFile: boolean }>,
): WeightsEntryNamesScan {
  let isModelDir = false;
  let hasConfig = false;
  let hasTokenizer = false;
  let sharded = false;
  let hasSafetensors = false;
  let hasGguf = false;
  let hasOnnx = false;
  let hasOtherFormat = false;

  for (const { name, isFile } of names) {
    if (!isFile) continue;
    const lower = name.toLowerCase();
    if (Object.hasOwn(WEIGHTS_CONFIG_HINT_BY_NAME, lower)) {
      isModelDir = true;
      if (WEIGHTS_CONFIG_HINT_BY_NAME[lower] === 'config') hasConfig = true;
      else hasTokenizer = true;
    }
    if (INDEX_MANIFEST_RE.test(lower)) {
      sharded = true;
      isModelDir = true;
    }
    for (const ext of ALLOWED_WEIGHT_EXTENSIONS) {
      if (!lower.endsWith(ext)) continue;
      isModelDir = true;
      if (ext === '.safetensors') hasSafetensors = true;
      else if (ext === '.gguf') hasGguf = true;
      else if (ext === '.onnx') hasOnnx = true;
      else hasOtherFormat = true;
    }
  }

  // Format precedence: the most specific allowed format present, `other` for the rest.
  let format: WeightsManifestHints['format'] = WeightsManifestHintsFormat.none;
  if (hasSafetensors) format = WeightsManifestHintsFormat.safetensors;
  else if (hasGguf) format = WeightsManifestHintsFormat.gguf;
  else if (hasOnnx) format = WeightsManifestHintsFormat.onnx;
  else if (hasOtherFormat) format = WeightsManifestHintsFormat.other;

  return { isModelDir, manifestHints: { format, sharded, hasConfig, hasTokenizer } };
}

/** Bounded size/file walk from an entry whose immediate dirents were already read. */
export async function scanEntrySize(
  dir: string,
  immediate: readonly { name: string; isDirectory(): boolean; isFile(): boolean }[],
  logger: WeightsBrowserLogger,
): Promise<Pick<WeightsEntryScan, 'sizeBytes' | 'fileCount' | 'sizeCapped'>> {
  const acc = { sizeBytes: 0, fileCount: 0, sizeCapped: false };

  // Returns true when the file-count cap stopped the whole walk (every loop and caller checks it).
  const walk = async (
    current: string,
    depth: number,
    dirents?: readonly { name: string; isDirectory(): boolean; isFile(): boolean }[],
  ): Promise<boolean> => {
    let listing = dirents;
    if (!listing) {
      try {
        listing = await readdir(current, { withFileTypes: true });
      } catch (err) {
        logger.error(
          { dir: current, err: err instanceof Error ? err.message : String(err) },
          'Failed to read weights directory while sizing',
        );
        return false;
      }
    }

    for (const entry of listing) {
      if (entry.isFile()) {
        acc.fileCount += 1;
        const capped = acc.fileCount >= MAX_SIZE_SCAN_FILES;
        if (capped) acc.sizeCapped = true;
        const file = join(current, entry.name);
        try {
          const stats = await lstat(file);
          acc.sizeBytes += stats.size;
        } catch (err) {
          logger.error(
            { file, err: err instanceof Error ? err.message : String(err) },
            'Failed to stat weights file',
          );
        }
        if (capped) return true;
      } else if (entry.isDirectory()) {
        // A directory at the cap's deepest level is never opened; the totals become lower bounds.
        if (depth === MAX_SIZE_SCAN_DEPTH) {
          acc.sizeCapped = true;
          continue;
        }
        if (await walk(join(current, entry.name), depth + 1)) return true;
      }
      // Symlinks, sockets and fifos are ignored: never followed, never lstat'ed.
    }
    return false;
  };

  await walk(dir, 0, immediate);
  return { sizeBytes: acc.sizeBytes, fileCount: acc.fileCount, sizeCapped: acc.sizeCapped };
}

// Browses the shared model-weights directory (SARDEENZ_WEIGHTS_DIR) one level at a time so the
// dashboard can offer a folder picker and render the Weights page. Read-only; never writes.
//
// COST BOUND (the design constraint, ADR-032 amendment 5): listing a directory does one
// readdir() on it, then per entry one readdir() for markers/hints plus a bounded size walk —
// at most MAX_SIZE_SCAN_DEPTH directory levels below the entry and at most MAX_SIZE_SCAN_FILES
// regular files, one lstat() per counted file, symlinks never followed, no file contents read,
// no recursive du, and a per-request memo so the same absolute path is scanned once. When a cap
// stops the walk the totals are lower bounds and sizeCapped is true.
export class WeightsBrowserService {
  private readonly root: string;

  constructor(
    weightsDir: string,
    private readonly logger: WeightsBrowserLogger,
  ) {
    this.root = resolve(weightsDir);
  }

  // List the immediate subdirectories of `relativePath` (relative to the weights root). Throws
  // INVALID_REQUEST if the path escapes the root; a missing directory yields an empty listing.
  async list(relativePath = ''): Promise<WeightsListing> {
    const target = resolve(this.root, relativePath);
    if (target !== this.root && !isContainedIn(target, this.root)) {
      throw ControlPlaneError.invalidRequest(`Path escapes the weights root: ${relativePath}`);
    }

    let dirents;
    try {
      dirents = await readdir(target, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return {
          root: this.root,
          path: target,
          relativePath: relative(this.root, target),
          entries: [],
        };
      }
      this.logger.error(
        { dir: target, err: err instanceof Error ? err.message : String(err) },
        'Failed to list weights directory',
      );
      throw ControlPlaneError.invalidRequest(`Cannot read directory: ${relativePath || '.'}`);
    }

    const memo = new Map<string, Promise<WeightsEntryScan>>();
    const scan = (abs: string): Promise<WeightsEntryScan> => {
      const cached = memo.get(abs);
      if (cached) return cached;
      const pending = (async () => {
        let immediate;
        try {
          immediate = await readdir(abs, { withFileTypes: true });
        } catch (err) {
          this.logger.error(
            { dir: abs, err: err instanceof Error ? err.message : String(err) },
            'Failed to scan weights directory entry',
          );
          return {
            isModelDir: false,
            sizeBytes: 0,
            fileCount: 0,
            sizeCapped: false,
            manifestHints: {
              format: WeightsManifestHintsFormat.none,
              sharded: false,
              hasConfig: false,
              hasTokenizer: false,
            },
          } satisfies WeightsEntryScan;
        }
        const names = immediate.map((d) => ({ name: d.name, isFile: d.isFile() }));
        return {
          ...scanEntryNames(names),
          ...(await scanEntrySize(abs, immediate, this.logger)),
        };
      })();
      memo.set(abs, pending);
      return pending;
    };

    const subdirs = dirents.filter((d) => d.isDirectory() && !d.name.startsWith('.'));
    const entries = await Promise.all(
      subdirs.map(async (d) => {
        const abs = join(target, d.name);
        return {
          name: d.name,
          relativePath: relative(this.root, abs).split(sep).join('/'),
          path: abs,
          ...(await scan(abs)),
        };
      }),
    );
    entries.sort((a, b) => a.name.localeCompare(b.name));

    return { root: this.root, path: target, relativePath: relative(this.root, target), entries };
  }
}
