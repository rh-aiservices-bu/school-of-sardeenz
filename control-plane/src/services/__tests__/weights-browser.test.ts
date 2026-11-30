// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as fsPromises from 'node:fs/promises';
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WeightsManifestHintsFormat } from '@sardeenz/types';
import { MAX_SIZE_SCAN_FILES, scanEntrySize, WeightsBrowserService } from '../weights-browser.js';
import { ControlPlaneError } from '../../errors.js';

// Records every readdir()/lstat() the scan issues while still running the real call, so the cost
// bound is proven by call counts and paths instead of wall-clock timing.
const fsCalls = vi.hoisted(() => ({ readdir: [] as string[], lstat: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return {
    ...actual,
    readdir: (async (
      path: Parameters<typeof actual.readdir>[0],
      options?: Parameters<typeof actual.readdir>[1],
    ) => {
      fsCalls.readdir.push(String(path));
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
