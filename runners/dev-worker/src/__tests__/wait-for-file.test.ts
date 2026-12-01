// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { waitForFile } from '../wait-for-file.js';

// Real timers on purpose: this exercises the helper's own poll loop against the real filesystem
// (a file appearing mid-wait), which fake timers cannot drive — the arrival is an fs event, not a
// scheduled callback. Worst case here is ~1 s.
describe('waitForFile (ADR-041 bounded injection wait)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'sardeenz-worker-wait-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('resolves immediately when there is nothing to wait for', async () => {
    await expect(waitForFile([], 50)).resolves.toBeUndefined();
  });

  it('resolves when the file appears shortly after the call', async () => {
    const path = join(dir, 'service-ca.crt');
    setTimeout(() => {
      void writeFile(path, 'pem');
    }, 50);

    await expect(waitForFile([path], 5_000)).resolves.toBeUndefined();
  });

  it('ignores a zero-byte file until content is written (ConfigMap injection)', async () => {
    const path = join(dir, 'service-ca.crt');
    await writeFile(path, '');
    setTimeout(() => {
      void writeFile(path, 'pem');
    }, 700);

    await expect(waitForFile([path], 5_000)).resolves.toBeUndefined();
  });

  it('throws naming the path and the bound when the file never appears', async () => {
    const path = join(dir, 'missing.crt');

    await expect(waitForFile([path], 300)).rejects.toThrow(
      new RegExp(`Timed out after 300 ms waiting for ${path.replaceAll('.', '\\.')}`),
    );
  });
});
