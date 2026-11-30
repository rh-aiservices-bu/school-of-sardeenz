import { lstat, readdir, realpath } from 'node:fs/promises';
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
/** Regular files measured per listing request, across all of its entries (ADR-032 amendment 5). */
export const MAX_LISTING_SCAN_FILES = 20000;

/** Entry scans run this many at a time so one request cannot fan out unboundedly. */
const ENTRY_SCAN_CONCURRENCY = 4;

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
  budget?: { remaining: number },
): Promise<Pick<WeightsEntryScan, 'sizeBytes' | 'fileCount' | 'sizeCapped'>> {
  // A request-wide budget already spent: classify the entry without measuring it.
  if (budget && budget.remaining <= 0) {
    return { sizeBytes: 0, fileCount: 0, sizeCapped: true };
  }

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
        // Unreadable is unmeasured: the omitted subtree makes the entry's totals lower bounds.
        acc.sizeCapped = true;
        return false;
      }
    }

    for (const entry of listing) {
      if (entry.isFile()) {
        // Stop BEFORE debiting when the request-wide budget is spent: with
        // ENTRY_SCAN_CONCURRENCY walks in flight, a check made after the debit lets every
        // in-flight walker lstat one file past MAX_LISTING_SCAN_FILES.
        if (budget && budget.remaining <= 0) {
          acc.sizeCapped = true;
          return true;
        }
        acc.fileCount += 1;
        if (budget) budget.remaining -= 1;
        // Either cap (this entry's 5000 files or the request-wide budget) ends the walk.
        const capped =
          acc.fileCount >= MAX_SIZE_SCAN_FILES || (budget !== undefined && budget.remaining <= 0);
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
// COST BOUND (the design constraint, ADR-032 amendment 5): listing a directory resolves both the
// requested path and the root through realpath(2) and re-checks containment, does one readdir()
// on the resolved directory, then per entry one readdir() for markers/hints plus a bounded size
// walk — at most MAX_SIZE_SCAN_DEPTH directory levels below the entry, at most MAX_SIZE_SCAN_FILES
// regular files per entry and MAX_LISTING_SCAN_FILES regular files per request across all entries,
// one lstat() per counted file, symlinks never followed, no file contents read, no recursive du,
// entry scans running ENTRY_SCAN_CONCURRENCY at a time, and a per-request memo keyed by real path
// so the same absolute path is scanned once. When a cap stops the walk, or a nested directory
// cannot be read, the totals are lower bounds and sizeCapped is true (an entry never measured — its
// directory unreadable, or its turn after the budget was spent — reports zeroes and sizeCapped:
// true).
export class WeightsBrowserService {
  private readonly root: string;

  constructor(
    weightsDir: string,
    private readonly logger: WeightsBrowserLogger,
  ) {
    this.root = resolve(weightsDir);
  }

  // List the immediate subdirectories of `relativePath` (relative to the weights root). Throws
  // INVALID_REQUEST if the path escapes the root syntactically or resolves outside it through a
  // symlink; a missing directory yields an empty listing.
  async list(relativePath = ''): Promise<WeightsListing> {
    const target = resolve(this.root, relativePath);
    if (target !== this.root && !isContainedIn(target, this.root)) {
      throw ControlPlaneError.invalidRequest(`Path escapes the weights root: ${relativePath}`);
    }

    // The syntactic check cannot see a symlink planted inside the root, so both sides are
    // resolved before anything is read. The response keeps the requested namespace
    // (`this.root` / `target`); only the filesystem work below uses the real paths.
    let realRoot: string;
    let realTarget: string;
    try {
      realRoot = await realpath(this.root);
      realTarget = await realpath(target);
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
        'Failed to resolve weights directory',
      );
      throw ControlPlaneError.invalidRequest(`Cannot read directory: ${relativePath || '.'}`);
    }
    if (realTarget !== realRoot && !isContainedIn(realTarget, realRoot)) {
      throw ControlPlaneError.invalidRequest(
        `Path resolves outside the weights root: ${relativePath}`,
      );
    }

    let dirents;
    try {
      dirents = await readdir(realTarget, { withFileTypes: true });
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
        { dir: realTarget, err: err instanceof Error ? err.message : String(err) },
        'Failed to list weights directory',
      );
      throw ControlPlaneError.invalidRequest(`Cannot read directory: ${relativePath || '.'}`);
    }

    // One measurement budget for the whole request, shared by every entry scan.
    const budget = { remaining: MAX_LISTING_SCAN_FILES };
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
            // Unreadable is unmeasured: zeroes are a lower bound, not an exact empty total.
            sizeCapped: true,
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
          ...(await scanEntrySize(abs, immediate, this.logger, budget)),
        };
      })();
      memo.set(abs, pending);
      return pending;
    };

    const subdirs = dirents.filter((d) => d.isDirectory() && !d.name.startsWith('.'));
    const entries: WeightsListing['entries'] = [];
    const queue = [...subdirs];
    const scanNext = async (): Promise<void> => {
      while (queue.length > 0) {
        const dirent = queue.shift();
        if (!dirent) break;
        const abs = join(target, dirent.name);
        entries.push({
          name: dirent.name,
          relativePath: relative(this.root, abs).split(sep).join('/'),
          path: abs,
          ...(await scan(join(realTarget, dirent.name))),
        });
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(ENTRY_SCAN_CONCURRENCY, subdirs.length) }, scanNext),
    );
    entries.sort((a, b) => a.name.localeCompare(b.name));

    return { root: this.root, path: target, relativePath: relative(this.root, target), entries };
  }
}
