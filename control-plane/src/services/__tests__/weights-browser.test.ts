// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as fsPromises from 'node:fs/promises';
import { chmod, mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WeightsManifestHintsFormat } from '@sardeenz/types';
import {
  MAX_LISTING_SCAN_FILES,
  MAX_SIZE_SCAN_FILES,
  scanEntrySize,
  WeightsBrowserService,
} from '../weights-browser.js';
import { ControlPlaneError } from '../../errors.js';

// Records every readdir()/lstat() the scan issues while still running the real call, so the cost
// bound is proven by call counts and paths instead of wall-clock timing.
// `failReaddirFor` makes the recording readdir reject for exactly one path, so the
// per-entry unreadable fallback is exercised without chmod (unreliable as root).
const fsCalls = vi.hoisted(() => ({
  readdir: [] as string[],
  lstat: [] as string[],
  failReaddirFor: null as string | null,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return {
    ...actual,
    readdir: (async (
      path: Parameters<typeof actual.readdir>[0],
      options?: Parameters<typeof actual.readdir>[1],
    ) => {
      fsCalls.readdir.push(String(path));
      if (fsCalls.failReaddirFor !== null && String(path) === fsCalls.failReaddirFor) {
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(path)}'`), {
          code: 'EACCES',
        });
      }
      return actual.readdir(path, options as never);
    }) as typeof actual.readdir,
    lstat: (async (path: Parameters<typeof actual.lstat>[0]) => {
      fsCalls.lstat.push(String(path));
      return actual.lstat(path);
    }) as typeof actual.lstat,
  };
});

const logger = { error: vi.fn() };

describe('WeightsBrowserService', () => {
  let root: string;
  let svc: WeightsBrowserService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sardeenz-weights-'));
    // Layout:
    //   org-a/model-x/(config.json)       -> model dir
    //   org-a/model-y/(model.safetensors) -> model dir
    //   org-a/scratch/                     -> plain dir
    //   .hidden/                           -> ignored
    await mkdir(join(root, 'org-a', 'model-x'), { recursive: true });
    await writeFile(join(root, 'org-a', 'model-x', 'config.json'), '{}');
    await mkdir(join(root, 'org-a', 'model-y'), { recursive: true });
    await writeFile(join(root, 'org-a', 'model-y', 'model.safetensors'), 'x');
    await mkdir(join(root, 'org-a', 'scratch'), { recursive: true });
    await mkdir(join(root, 'org-a', 'model-z'), { recursive: true });
    await writeFile(join(root, 'org-a', 'model-z', 'model-settings.json'), '{}');
    await mkdir(join(root, '.hidden'), { recursive: true });
    svc = new WeightsBrowserService(root, logger);
    fsCalls.readdir.length = 0;
    fsCalls.lstat.length = 0;
    fsCalls.failReaddirFor = null;
    logger.error.mockClear();
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('lists top-level subdirectories, skipping hidden ones', async () => {
    const listing = await svc.list();
    expect(listing.relativePath).toBe('');
    expect(listing.entries.map((e) => e.name)).toEqual(['org-a']);
    expect(listing.entries[0]?.isModelDir).toBe(false);
  });

  it('flags directories that contain model files', async () => {
    const listing = await svc.list('org-a');
    const byName = Object.fromEntries(listing.entries.map((e) => [e.name, e]));
    expect(byName['model-x']?.isModelDir).toBe(true); // config.json
    expect(byName['model-y']?.isModelDir).toBe(true); // *.safetensors
    expect(byName['model-z']?.isModelDir).toBe(true); // model-settings.json (MLServer)
    expect(byName['scratch']).toMatchObject({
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
    });
  });

  it('returns absolute, selectable paths for entries', async () => {
    const listing = await svc.list('org-a');
    const modelX = listing.entries.find((e) => e.name === 'model-x');
    expect(modelX?.path).toBe(join(root, 'org-a', 'model-x'));
  });

  it('rejects paths that escape the weights root', async () => {
    await expect(svc.list('../etc')).rejects.toBeInstanceOf(ControlPlaneError);
    await expect(svc.list('org-a/../../..')).rejects.toBeInstanceOf(ControlPlaneError);
    // An absolute path must not override the root either.
    await expect(svc.list('/etc')).rejects.toBeInstanceOf(ControlPlaneError);
  });

  it('returns an empty listing for a missing directory rather than throwing', async () => {
    const listing = await svc.list('does-not-exist');
    expect(listing.entries).toEqual([]);
  });

  it('returns an empty listing when the weights root does not exist', async () => {
    const missing = new WeightsBrowserService(join(root, 'nope'), logger);
    const listing = await missing.list();
    expect(listing.entries).toEqual([]);
  });

  it('stays inside the depth cap and reports a lower bound', async () => {
    const deep = join(root, 'org-a', 'model-deep');
    await mkdir(join(deep, 'a', 'b', 'c', 'd', 'e'), { recursive: true });
    await writeFile(join(deep, 'config.json'), '{}');
    await writeFile(join(deep, 'a', 'b', 'c', 'd', 'keep.safetensors'), 'keep');
    await writeFile(join(deep, 'a', 'b', 'c', 'd', 'e', 'deep.safetensors'), 'deepdeep');

    const entry = (await svc.list('org-a')).entries.find((e) => e.name === 'model-deep');

    // config.json (2 B) + keep.safetensors (4 B); the file one level deeper is never counted.
    expect(entry?.sizeBytes).toBe(2 + 4);
    expect(entry?.fileCount).toBe(2);
    expect(entry?.sizeCapped).toBe(true);
    const unopened = join(deep, 'a', 'b', 'c', 'd', 'e');
    expect(fsCalls.lstat.some((path) => path.startsWith(unopened + '/'))).toBe(false);
    expect(fsCalls.readdir).not.toContain(unopened);
  });

  it('stops at the file-count cap', async () => {
    const many = join(root, 'org-a', 'model-many');
    await mkdir(many);
    await Promise.all(
      Array.from({ length: MAX_SIZE_SCAN_FILES + 1 }, (_, i) =>
        writeFile(join(many, `f${i}.safetensors`), ''),
      ),
    );

    const entry = (await svc.list('org-a')).entries.find((e) => e.name === 'model-many');

    expect(entry?.fileCount).toBe(MAX_SIZE_SCAN_FILES);
    expect(entry?.sizeCapped).toBe(true);
    expect(entry?.sizeBytes).toBe(0);
    // One lstat per counted file and not one more — the cap stops the walk.
    expect(fsCalls.lstat.filter((path) => path.startsWith(many + '/'))).toHaveLength(
      MAX_SIZE_SCAN_FILES,
    );
  }, 30_000);

  it('sums nested regular files within the cap', async () => {
    const modelX = join(root, 'org-a', 'model-x');
    await writeFile(join(modelX, 'model-00001-of-00002.safetensors'), 'a'.repeat(100));
    await writeFile(join(modelX, 'model-00002-of-00002.safetensors'), 'b'.repeat(200));
    await mkdir(join(modelX, 'nested'));
    await writeFile(join(modelX, 'nested', 'blob.bin'), Buffer.alloc(1024 * 1024));

    const entry = (await svc.list('org-a')).entries.find((e) => e.name === 'model-x');

    expect(entry?.sizeBytes).toBe(2 + 100 + 200 + 1024 * 1024);
    expect(entry?.fileCount).toBe(4);
    expect(entry?.sizeCapped).toBe(false);
  });

  it('fills relativePath with posix separators and no leading slash', async () => {
    const entry = (await svc.list('org-a')).entries.find((e) => e.name === 'model-x');

    expect(entry?.relativePath).toBe('org-a/model-x');
  });

  it('classifies markers from the immediate listing only', async () => {
    const nestedOnly = join(root, 'org-a', 'nested-only');
    await mkdir(join(nestedOnly, 'nested'), { recursive: true });
    await writeFile(join(nestedOnly, 'nested', 'config.json'), '{}');

    const entry = (await svc.list('org-a')).entries.find((e) => e.name === 'nested-only');

    expect(entry?.isModelDir).toBe(false);
    expect(entry?.manifestHints).toEqual({
      format: WeightsManifestHintsFormat.none,
      sharded: false,
      hasConfig: false,
      hasTokenizer: false,
    });
    // The size walk still counts the nested file — hints are filename-only, sizes are not.
    expect(entry?.sizeBytes).toBe(2);
    expect(entry?.fileCount).toBe(1);
  });

  it('does not treat a directory named like a marker as a marker', async () => {
    const dirNamedMarker = join(root, 'org-a', 'dir-named-marker');
    await mkdir(join(dirNamedMarker, 'config.json'), { recursive: true });
    await writeFile(join(dirNamedMarker, 'config.json', 'weights.safetensors'), 'x');
    await mkdir(join(dirNamedMarker, 'model.safetensors'));
    await mkdir(join(dirNamedMarker, 'x.index.json'));

    const entry = (await svc.list('org-a')).entries.find((e) => e.name === 'dir-named-marker');

    expect(entry?.isModelDir).toBe(false);
    expect(entry?.manifestHints).toEqual({
      format: WeightsManifestHintsFormat.none,
      sharded: false,
      hasConfig: false,
      hasTokenizer: false,
    });
    // The size walk still counts the directory's own files — hints are file-name-only.
    expect(entry?.sizeBytes).toBe(1);
    expect(entry?.fileCount).toBe(1);
  });

  it('does not treat .bin as a marker but does treat .bst', async () => {
    const binOnly = join(root, 'org-a', 'bin-only');
    await mkdir(binOnly);
    await writeFile(join(binOnly, 'pytorch_model.bin'), 'x');
    const bstOnly = join(root, 'org-a', 'bst-only');
    await mkdir(bstOnly);
    await writeFile(join(bstOnly, 'model.bst'), 'x');

    const byName = Object.fromEntries(
      (await svc.list('org-a')).entries.map((entry) => [entry.name, entry]),
    );

    expect(byName['bin-only']?.isModelDir).toBe(false);
    expect(byName['bin-only']?.manifestHints.format).toBe('none');
    expect(byName['bst-only']?.isModelDir).toBe(true);
    expect(byName['bst-only']?.manifestHints.format).toBe('other');
  });

  it('counts zero-byte files and does not follow symlinked files', async () => {
    const modelSym = join(root, 'org-a', 'model-sym');
    await mkdir(modelSym);
    await writeFile(join(modelSym, 'config.json'), '{}');
    await writeFile(join(modelSym, 'empty.safetensors'), '');
    const targets = join(root, 'org-a', 'targets');
    await mkdir(targets);
    await writeFile(join(targets, 'big.safetensors'), Buffer.alloc(2048));
    await symlink(join(targets, 'big.safetensors'), join(modelSym, 'link.safetensors'));

    const entry = (await svc.list('org-a')).entries.find((e) => e.name === 'model-sym');

    expect(entry?.fileCount).toBe(2);
    expect(entry?.sizeBytes).toBe(2);
    expect(fsCalls.lstat.some((path) => path.endsWith('link.safetensors'))).toBe(false);
  });

  it('measures every entry exactly under the request-wide budget', async () => {
    const listing = await svc.list('org-a');
    const byName = Object.fromEntries(listing.entries.map((e) => [e.name, e]));

    expect(byName['model-x']).toMatchObject({ sizeBytes: 2, fileCount: 1, sizeCapped: false });
    expect(byName['model-y']).toMatchObject({ sizeBytes: 1, fileCount: 1, sizeCapped: false });
    expect(byName['model-z']).toMatchObject({ sizeBytes: 2, fileCount: 1, sizeCapped: false });
    expect(byName['scratch']).toMatchObject({ sizeBytes: 0, fileCount: 0, sizeCapped: false });
    // The request-wide budget did not truncate anything: each file got exactly one lstat.
    expect(fsCalls.lstat).toHaveLength(3);
  });

  it('shares one measurement budget across entries and flags the capped walk', async () => {
    const first = join(root, 'budget', 'first');
    const second = join(root, 'budget', 'second');
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    await writeFile(join(first, 'a.safetensors'), 'aa');
    await writeFile(join(first, 'b.safetensors'), 'bb');
    await writeFile(join(second, 'c.safetensors'), 'c');
    await writeFile(join(second, 'd.safetensors'), 'd');
    await writeFile(join(second, 'e.safetensors'), 'e');

    const budget = { remaining: 3 };
    const firstScan = await scanEntrySize(
      first,
      await readdir(first, { withFileTypes: true }),
      logger,
      budget,
    );
    const secondScan = await scanEntrySize(
      second,
      await readdir(second, { withFileTypes: true }),
      logger,
      budget,
    );

    expect(firstScan).toEqual({ sizeBytes: 4, fileCount: 2, sizeCapped: false });
    // Three files of budget were available overall; the second walk got the last one and stopped.
    expect(secondScan).toEqual({ sizeBytes: 1, fileCount: 1, sizeCapped: true });
    expect(budget.remaining).toBe(0);
    // Five files exist, three were measured — the cap is shared, not per entry.
    expect(
      fsCalls.lstat.filter((path) => path.startsWith(join(root, 'budget') + '/')),
    ).toHaveLength(3);
  });

  it('reports an unmeasured entry when the request budget is already spent', async () => {
    const dir = join(root, 'budget-zero');
    await mkdir(dir);
    await writeFile(join(dir, 'x.safetensors'), 'x');
    const immediate = await readdir(dir, { withFileTypes: true });

    const scan = await scanEntrySize(dir, immediate, logger, { remaining: 0 });

    expect(scan).toEqual({ sizeBytes: 0, fileCount: 0, sizeCapped: true });
    expect(fsCalls.lstat.some((path) => path.startsWith(dir + '/'))).toBe(false);
  });

  it('never debits a file past a spent budget when walks overlap', async () => {
    // Two walks in flight (a slice of the 4-way pool), two files of budget. The first walk
    // debits its first file during its synchronous start, the second walk then spends the
    // last unit; when the first walk resumes it must stop BEFORE debiting, not after.
    const longer = join(root, 'budget-overlap', 'longer');
    const shorter = join(root, 'budget-overlap', 'shorter');
    await mkdir(longer, { recursive: true });
    await mkdir(shorter, { recursive: true });
    await writeFile(join(longer, 'a.safetensors'), 'aa');
    await writeFile(join(longer, 'b.safetensors'), 'bb');
    await writeFile(join(shorter, 'c.safetensors'), 'c');

    // Read both listings first: an await between the two scanEntrySize calls would let the
    // first walk resume (and spend its second file) before the second walk even starts.
    const longerImmediate = await readdir(longer, { withFileTypes: true });
    const shorterImmediate = await readdir(shorter, { withFileTypes: true });
    const budget = { remaining: 2 };
    const scans = await Promise.all([
      scanEntrySize(longer, longerImmediate, logger, budget),
      scanEntrySize(shorter, shorterImmediate, logger, budget),
    ]);

    expect(budget.remaining).toBe(0);
    expect(
      fsCalls.lstat.filter((path) => path.startsWith(join(root, 'budget-overlap') + '/')),
    ).toHaveLength(2);
    expect(scans).toEqual([
      { sizeBytes: 2, fileCount: 1, sizeCapped: true },
      { sizeBytes: 1, fileCount: 1, sizeCapped: true },
    ]);
  });

  it('never measures more than the request-wide budget across one listing', async () => {
    // 8 entries × 2600 files = 20800 regular files: more than the 20000-file budget, and both
    // 4-entry batches are wide enough that the budget runs out with several walks in flight.
    const filesPerEntry = 2600;
    for (let e = 0; e < 8; e += 1) {
      const dir = join(root, 'budget-listing', `bulk-${e}`);
      await mkdir(dir, { recursive: true });
      // Batched so setup does not queue twenty thousand descriptors at once.
      for (let start = 0; start < filesPerEntry; start += 500) {
        await Promise.all(
          Array.from({ length: Math.min(500, filesPerEntry - start) }, (_, i) =>
            writeFile(join(dir, `f${start + i}.safetensors`), ''),
          ),
        );
      }
    }

    const listing = await svc.list('budget-listing');

    // One lstat per measured file, and the request-wide budget is a hard ceiling on both.
    expect(fsCalls.lstat.length).toBeLessThanOrEqual(MAX_LISTING_SCAN_FILES);
    expect(fsCalls.lstat).toHaveLength(MAX_LISTING_SCAN_FILES);
    expect(listing.entries.reduce((sum, entry) => sum + entry.fileCount, 0)).toBe(
      MAX_LISTING_SCAN_FILES,
    );
    expect(listing.entries.some((entry) => entry.sizeCapped)).toBe(true);
  }, 60_000);

  it('flags an unreadable entry as capped instead of reporting an exact empty total', async () => {
    const unreadable = join(root, 'org-a', 'unreadable');
    await mkdir(unreadable);
    await writeFile(join(unreadable, 'model.safetensors'), 'x');
    fsCalls.failReaddirFor = join(await realpath(root), 'org-a', 'unreadable');

    const entry = (await svc.list('org-a')).entries.find((e) => e.name === 'unreadable');

    // Nothing was measured, so the zeroes are a lower bound: the entry is flagged, never exact.
    expect(entry).toMatchObject({
      isModelDir: false,
      sizeBytes: 0,
      fileCount: 0,
      sizeCapped: true,
      manifestHints: {
        format: WeightsManifestHintsFormat.none,
        sharded: false,
        hasConfig: false,
        hasTokenizer: false,
      },
    });
    expect(fsCalls.lstat.some((path) => path.startsWith(unreadable + '/'))).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ dir: fsCalls.failReaddirFor }),
      'Failed to scan weights directory entry',
    );
  });

  it('flags a nested unreadable directory as capped while keeping the files it measured', async () => {
    const entryDir = join(root, 'org-a', 'nested-hole');
    const blocked = join(entryDir, 'blocked');
    await mkdir(blocked, { recursive: true });
    await mkdir(join(entryDir, 'readable'));
    await writeFile(join(entryDir, 'a.safetensors'), 'aa');
    await writeFile(join(entryDir, 'readable', 'b.safetensors'), 'bbb');
    await writeFile(join(blocked, 'c.safetensors'), 'cccc');

    // The entry's own readdir succeeds, so only the nested walk can fail. As root (CI containers)
    // chmod cannot make the directory unreadable; fall back to the recording readdir mock, which
    // rejects for exactly this path. Locally (non-root) the kernel refuses the readdir itself.
    const realBlocked = join(await realpath(root), 'org-a', 'nested-hole', 'blocked');
    const asRoot = process.getuid?.() === 0;
    if (asRoot) fsCalls.failReaddirFor = realBlocked;
    else await chmod(blocked, 0o000);

    try {
      const entry = (await svc.list('org-a')).entries.find((e) => e.name === 'nested-hole');

      // The readable subtree is measured exactly; the blocked one is silently omitted, so the
      // totals are a lower bound and the entry is flagged instead of presented as exact.
      expect(entry).toMatchObject({ sizeBytes: 5, fileCount: 2, sizeCapped: true });
      expect(fsCalls.lstat.some((path) => path.endsWith('c.safetensors'))).toBe(false);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ dir: realBlocked }),
        'Failed to read weights directory while sizing',
      );
    } finally {
      if (!asRoot) await chmod(blocked, 0o700);
    }
  });

  it('refuses a symlink that resolves outside the weights root', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'sardeenz-weights-outside-'));
    try {
      await mkdir(join(outside, 'etc'), { recursive: true });
      await writeFile(join(outside, 'etc', 'passwd'), 'x');
      await symlink(outside, join(root, 'escape'));

      await expect(svc.list('escape/etc')).rejects.toBeInstanceOf(ControlPlaneError);
      // The symlink is not a directory, so it is never offered for descent…
      const listing = await svc.list();
      expect(listing.entries.map((e) => e.name)).not.toContain('escape');
      // …and descending through it is refused as well.
      await expect(svc.list('escape')).rejects.toBeInstanceOf(ControlPlaneError);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('descends a symlink that resolves inside the root, keeping the requested namespace', async () => {
    await symlink(join(root, 'org-a'), join(root, 'alias'));

    const listing = await svc.list('alias');

    expect(listing.root).toBe(root);
    expect(listing.path).toBe(join(root, 'alias'));
    expect(listing.relativePath).toBe('alias');
    const modelX = listing.entries.find((e) => e.name === 'model-x');
    expect(modelX?.path).toBe(join(root, 'alias', 'model-x'));
    expect(modelX?.relativePath).toBe('alias/model-x');
    expect(modelX?.isModelDir).toBe(true);
  });

  it(
    'staging-dir-adds-no-entries-and-no-stats',
    async () => {
      // The placement staging area (ADR-042) can hold thousands of extraction entries; the
      // dot-directory filter runs before the scan queue, so none of them is ever stat'ed.
      const staging = join(root, '.staging');
      await mkdir(staging, { recursive: true });
      for (let start = 0; start < 10_000; start += 500) {
        await Promise.all(
          Array.from({ length: 500 }, (_, offset) => writeFile(join(staging, `f${start + offset}`), '')),
        );
      }
      await mkdir(join(root, 'real'), { recursive: true });
      await writeFile(join(root, 'real', 'config.json'), '{}');
      fsCalls.readdir.length = 0;
      fsCalls.lstat.length = 0;
      logger.error.mockClear();

      const listing = await svc.list();

      expect(listing.entries.map((entry) => entry.name)).toEqual(['org-a', 'real']);
      expect(listing.entries.some((entry) => entry.name === '.staging')).toBe(false);
      expect(listing.entries.find((entry) => entry.name === 'real')).toMatchObject({
        isModelDir: true,
        fileCount: 1,
        sizeBytes: 2,
        sizeCapped: false,
      });
      expect(fsCalls.readdir.some((path) => path.includes('.staging'))).toBe(false);
      expect(fsCalls.lstat.some((path) => path.includes('.staging'))).toBe(false);
      expect(logger.error).not.toHaveBeenCalled();
    },
    30_000,
  );

  it('lists normally when the weights root itself is a symlink', async () => {
    const linkedRoot = join(root, 'linked-root');
    await symlink(join(root, 'org-a'), linkedRoot);
    const linked = new WeightsBrowserService(linkedRoot, logger);

    const listing = await linked.list();

    expect(listing.root).toBe(linkedRoot);
    expect(listing.path).toBe(linkedRoot);
    const modelX = listing.entries.find((e) => e.name === 'model-x');
    expect(modelX?.isModelDir).toBe(true);
    expect(modelX?.path).toBe(join(linkedRoot, 'model-x'));
  });
});
