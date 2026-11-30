// @vitest-environment node
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as fsPromises from 'node:fs/promises';

import {
  ALLOWED_WEIGHT_EXTENSIONS,
  INDEX_MANIFEST_RE,
  REFUSED_WEIGHT_EXTENSIONS,
  WEIGHTS_CONFIG_FILE_NAMES,
  scanEntryNames,
} from '../weights-browser.js';
import { validateModelPath, type ValidateModelPathArgs } from '../weights-validation.js';

// Records every realpath() the service issues while still executing the real call, so the single
// CephFS retry is proven deterministically instead of raced against a sleep.
const fsCalls = vi.hoisted(() => ({ realpath: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return {
    ...actual,
    realpath: (async (path: string) => {
      fsCalls.realpath.push(path);
      return actual.realpath(path);
    }) as typeof actual.realpath,
  };
});

describe('validateModelPath', () => {
  let root: string;
  let outside: string;
  const logger = { warn: vi.fn() };

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'sardeenz-weights-validation-')));
    outside = await realpath(await mkdtemp(join(tmpdir(), 'sardeenz-outside-')));
    logger.warn.mockClear();
    fsCalls.realpath.length = 0;
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  function verdict(modelPath: string, over: Partial<ValidateModelPathArgs> = {}) {
    return validateModelPath({
      modelPath,
      weightsDir: root,
      checkContents: true,
      allowUnmarked: false,
      logger,
      retryDelayMs: 0,
      ...over,
    });
  }

  it('accepts a directory holding config.json', async () => {
    const model = join(root, 'model-a');
    await mkdir(model);
    await writeFile(join(model, 'config.json'), '{}');

    expect(await verdict(model)).toEqual({ outcome: 'ok' });
  });

  it('accepts a directory holding a .safetensors shard', async () => {
    const model = join(root, 'model-a');
    await mkdir(model);
    await writeFile(join(model, 'model-00001-of-00002.safetensors'), 'x');

    expect(await verdict(model)).toEqual({ outcome: 'ok' });
  });

  it('accepts a *.index.json-only directory', async () => {
    const model = join(root, 'model-a');
    await mkdir(model);
    await writeFile(join(model, 'pytorch_model.bin.index.json'), '{}');

    expect(await verdict(model)).toEqual({ outcome: 'ok' });
    // The classifier reports the same directory as sharded — one marker list for both callers.
    const immediate = scanEntryNames([{ name: 'pytorch_model.bin.index.json', isFile: true }]);
    expect(immediate.manifestHints.sharded).toBe(true);
    expect(immediate.isModelDir).toBe(true);
  });

  it('refuses an absent path and exercises the single retry (retryDelayMs: 0)', async () => {
    const absent = join(root, 'absent');
    const result = await verdict(absent);

    expect(result.outcome).toBe('refused');
    expect(result.outcome === 'refused' ? result.message : '').toMatch(
      /does not exist inside the weights directory/,
    );
    // Exactly two attempts: the first resolution, then the one retry — no third probe, no sleep.
    expect(fsCalls.realpath.filter((path) => path === absent)).toHaveLength(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('refuses an empty directory as marker-less', async () => {
    const model = join(root, 'empty');
    await mkdir(model);

    const result = await verdict(model);

    expect(result.outcome).toBe('refused');
    expect(result.outcome === 'refused' ? result.message : '').toMatch(
      /does not contain model weights/,
    );
  });

  it('refuses a directory holding only a directory named config.json', async () => {
    const model = join(root, 'dir-marker');
    await mkdir(join(model, 'config.json'), { recursive: true });

    const result = await verdict(model);

    expect(result.outcome).toBe('refused');
    expect(result.outcome === 'refused' ? result.message : '').toMatch(
      /does not contain model weights/,
    );
  });

  it('accepts a marker-less directory when the operator opted in', async () => {
    const model = join(root, 'empty');
    await mkdir(model);

    expect(await verdict(model, { allowUnmarked: true })).toEqual({ outcome: 'ok' });
  });

  it('refuses a .bin-only directory as marker-less', async () => {
    const model = join(root, 'pickled');
    await mkdir(model);
    await writeFile(join(model, 'pytorch_model.bin'), 'x');

    const result = await verdict(model);

    expect(result.outcome).toBe('refused');
    const message = result.outcome === 'refused' ? result.message : '';
    expect(message).toMatch(/does not contain model weights/);
    // Pickles are the separate #336 refusal; this message must not name them as an option.
    expect(message).not.toContain('.bin');
  });

  it('refuses a symlink escaping the weights root', async () => {
    await symlink(outside, join(root, 'escape'));

    const result = await verdict(join(root, 'escape'));

    expect(result.outcome).toBe('refused');
    expect(result.outcome === 'refused' ? result.message : '').toMatch(
      /resolves outside the weights directory/,
    );
  });

  it('accepts a symlink resolving inside the weights root', async () => {
    const model = join(root, 'model-a');
    await mkdir(model);
    await writeFile(join(model, 'config.json'), '{}');
    await symlink('model-a', join(root, 'alias'));

    expect(await verdict(join(root, 'alias'))).toEqual({ outcome: 'ok' });
  });

  it('refuses the weights root itself', async () => {
    const result = await verdict(root);

    expect(result.outcome).toBe('refused');
    expect(result.outcome === 'refused' ? result.message : '').toMatch(
      /resolves outside the weights directory/,
    );
  });

  it('skips with exactly one warn when the root is missing', async () => {
    const result = await verdict(join(root, 'm1'), { weightsDir: join(root, 'nope') });

    expect(result).toEqual({ outcome: 'skipped' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'weights-validation-skipped', stage: 'root' }),
      expect.any(String),
    );
  });

  it.skipIf(process.getuid?.() === 0)(
    'skips with exactly one warn when the root is unreadable (EACCES)',
    async () => {
      const unreadable = join(root, 'locked');
      await mkdir(unreadable);
      await chmod(unreadable, 0o000);
      try {
        const result = await verdict(join(unreadable, 'm1'), { weightsDir: unreadable });

        expect(result).toEqual({ outcome: 'skipped' });
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'weights-validation-skipped', stage: 'root' }),
          expect.any(String),
        );
      } finally {
        await chmod(unreadable, 0o755);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0)(
    'skips with a warn when the model path is unreadable (EACCES on the candidate)',
    async () => {
      const model = join(root, 'locked-model');
      await mkdir(model);
      await chmod(model, 0o000);
      try {
        const result = await verdict(model);

        expect(result).toEqual({ outcome: 'skipped' });
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ event: 'weights-validation-skipped', stage: 'candidate' }),
          expect.any(String),
        );
      } finally {
        await chmod(model, 0o755);
      }
    },
  );

  it('checkContents:false still refuses an absent path', async () => {
    const result = await verdict(join(root, 'absent'), {
      checkContents: false,
      allowUnmarked: true,
    });

    expect(result.outcome).toBe('refused');
    expect(result.outcome === 'refused' ? result.message : '').toMatch(/does not exist/);
  });

  it('checkContents:false accepts a marker-less directory', async () => {
    const model = join(root, 'empty');
    await mkdir(model);

    expect(await verdict(model, { checkContents: false, allowUnmarked: true })).toEqual({
      outcome: 'ok',
    });
  });

  it('keeps allowed and refused weight extensions disjoint', () => {
    const allowed = new Set<string>(ALLOWED_WEIGHT_EXTENSIONS);
    const refused = new Set<string>(REFUSED_WEIGHT_EXTENSIONS);
    const configNames = new Set<string>(WEIGHTS_CONFIG_FILE_NAMES);

    for (const ext of allowed) {
      expect(refused.has(ext)).toBe(false);
      expect(configNames.has(ext)).toBe(false);
    }
    expect([...refused].sort()).toEqual(['.bin', '.pt', '.pth']);

    // The full refused set from docs/usage/deployment-security.md's format table is never a
    // marker — the classifier must not revive a pickle because its name ends like a weight.
    const documentedRefused = ['.bin', '.pt', '.pth', '.ckpt', '.pkl', '.pickle', '.joblib'];
    for (const ext of documentedRefused) {
      const scan = scanEntryNames([{ name: `weights${ext}`, isFile: true }]);
      expect(scan.isModelDir).toBe(false);
      expect(scan.manifestHints.format).toBe('none');
    }

    // The allowed set is the table's Allowed column minus its "any .json" catch-all.
    expect([...allowed].sort()).toEqual(
      [
        '.safetensors',
        '.onnx',
        '.gguf',
        '.msgpack',
        '.h5',
        '.keras',
        '.npy',
        '.npz',
        '.bst',
      ].sort(),
    );
    expect(INDEX_MANIFEST_RE.test('model.safetensors.index.json')).toBe(true);
  });
});
