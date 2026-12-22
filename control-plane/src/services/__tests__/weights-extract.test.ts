// @vitest-environment node
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  extractWeightsLayer,
  MAX_WEIGHTS_ENTRIES,
  type WeightsExtractLimits,
} from '../weights-extract.js';
import {
  ADVERSARIAL,
  BENIGN_TAR,
  gzip,
  gzipMultiMember,
  garbageAfterEndTar,
  manyEntriesTar,
  oversizedEntryTar,
  truncatedTar,
} from './tar-fixture.js';

const DEFAULT_LIMITS: WeightsExtractLimits = {
  maxEntries: MAX_WEIGHTS_ENTRIES,
  maxUncompressedBytes: 4 * 1024 * 1024,
};

describe('extractWeightsLayer', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sardeenz-weights-extract-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  let seq = 0;
  /** A fresh, empty staging directory per extraction: no cross-case filesystem state. */
  const makeDest = async (): Promise<string> => {
    seq += 1;
    const target = join(root, `staging-${seq}`);
    await mkdir(target);
    return target;
  };

  const extractInto = (
    target: string,
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    limits: Partial<WeightsExtractLimits> = {},
    signal: AbortSignal = new AbortController().signal,
  ) =>
    extractWeightsLayer(
      bytes instanceof Uint8Array ? Readable.from([bytes]) : bytes,
      target,
      { ...DEFAULT_LIMITS, ...limits },
      signal,
    );

  /** Rejected, and nothing appeared beside the staging directories (no escape ever completes). */
  const expectRejected = async (
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    pattern: RegExp,
    limits: Partial<WeightsExtractLimits> = {},
  ): Promise<string> => {
    const target = await makeDest();
    await expect(extractInto(target, bytes, limits)).rejects.toThrow(pattern);
    expect((await readdir(root)).every((name) => name.startsWith('staging-'))).toBe(true);
    return target;
  };

  it('happy-nested-files-modes extracts nested directories and files with 0644/0755', async () => {
    const target = await makeDest();
    const result = await extractInto(target, BENIGN_TAR);

    expect(result).toEqual({ entries: 5, bytes: 51 });
    expect((await readdir(target)).sort()).toEqual([
      'config.json',
      'model.safetensors.index.json',
      'sub',
    ]);
    expect(await readFile(join(target, 'sub', 'tokenizer.json'), 'utf8')).toBe('{"model":{}}');
    expect((await stat(join(target, 'sub'))).mode & 0o777).toBe(0o755);
    expect((await stat(join(target, 'config.json'))).mode & 0o777).toBe(0o644);
  });

  it('traversal refuses ../escape and writes nothing outside the staging dir', async () => {
    await expectRejected(ADVERSARIAL.traversal, /bad path "\..\/escape\.txt"/);
  });

  it('traversal-embedded refuses a/../../escape', async () => {
    await expectRejected(ADVERSARIAL.embeddedTraversal, /bad path/);
  });

  it('absolute refuses /etc/passwd', async () => {
    await expectRejected(ADVERSARIAL.absolute, /bad path "\/etc\/passwd"/);
  });

  it('dot-dot-only refuses a lone .. directory', async () => {
    await expectRejected(ADVERSARIAL.dotDotOnly, /bad path/);
  });

  it('symlink refuses symlink entries', async () => {
    await expectRejected(ADVERSARIAL.symlink, /bad type "symlink"/);
  });

  it('hardlink refuses hardlink entries', async () => {
    await expectRejected(ADVERSARIAL.hardlink, /bad type "link"/);
  });

  it('char-device refuses device entries', async () => {
    await expectRejected(ADVERSARIAL.charDevice, /bad type "character-device"/);
  });

  it('fifo refuses fifo entries', async () => {
    await expectRejected(ADVERSARIAL.fifo, /bad type "fifo"/);
  });

  it('linkname-on-regular-file refuses a PAX linkpath on a file entry', async () => {
    await expectRejected(ADVERSARIAL.linknameOnFile, /bad linkname "elsewhere"/);
  });

  it('duplicate-entry refuses a second entry with the same name and keeps the first', async () => {
    const target = await expectRejected(ADVERSARIAL.duplicate, /duplicate entry "a.txt"/);
    expect(await readFile(join(target, 'a.txt'), 'utf8')).toBe('first');
  });

  it('non-zero-dir-size refuses a directory that declares bytes', async () => {
    await expectRejected(ADVERSARIAL.nonZeroDirSize, /bad directory size 8/);
  });

  it('oversize-entry refuses a header over the byte budget before writing anything', async () => {
    const target = await expectRejected(oversizedEntryTar(2048), /uncompressed limit/, {
      maxUncompressedBytes: 1024,
    });
    expect(await readdir(target)).toEqual([]);
  });

  it('entry-count-bound refuses more than 10 000 entries', { timeout: 30_000 }, async () => {
    await expectRejected(manyEntriesTar(MAX_WEIGHTS_ENTRIES + 1), /10000-entry limit/);
  });

  it('truncated-header reports the parser error for a cut archive', async () => {
    await expectRejected(truncatedTar(), /Unexpected end of data/);
  });

  it('bad-checksum refuses a corrupted header checksum', async () => {
    await expectRejected(ADVERSARIAL.badChecksum, /Invalid tar header/);
  });

  it('garbage-after-end refuses a non-zero block after the end marker', async () => {
    await expectRejected(garbageAfterEndTar(), /Invalid tar header|Unexpected end of data/);
  });

  it('empty-archive refuses an archive with no entries', async () => {
    await expectRejected(ADVERSARIAL.empty, /artifact contains no entries/);
  });

  it('pax-long-name-accepted extracts a PAX path longer than the header field', async () => {
    const target = await makeDest();
    await extractInto(target, ADVERSARIAL.paxLongName);

    const dir = await readdir(target);
    expect(dir).toEqual(['d'.repeat(80)]);
    expect(await readdir(join(target, dir[0] ?? ''))).toEqual([`${'f'.repeat(120)}.json`]);
  });

  it('gnu-long-name-accepted extracts a GNU long-path entry', async () => {
    const target = await makeDest();
    await extractInto(target, ADVERSARIAL.gnuLongName);

    const dir = await readdir(target);
    expect(dir).toEqual(['e'.repeat(80)]);
    expect(await readdir(join(target, dir[0] ?? ''))).toEqual([`${'g'.repeat(120)}.json`]);
  });

  it('base256-size-accepted-within-bound extracts a base-256 encoded size', async () => {
    const target = await makeDest();
    const result = await extractInto(target, ADVERSARIAL.base256Size);

    expect(result).toEqual({ entries: 1, bytes: 5 });
    expect(await readFile(join(target, 'a.txt'), 'utf8')).toBe('five!');
  });

  it('concatenated-archive-bounded parses a second archive as more bounded entries', async () => {
    const target = await makeDest();
    expect((await extractInto(target, ADVERSARIAL.concatenated)).entries).toBe(2);

    await expectRejected(ADVERSARIAL.concatenated, /1-entry limit/, { maxEntries: 1 });
  });

  it('gzip-magic-sniffed decompresses by magic bytes, not by any declared type', async () => {
    const target = await makeDest();
    const result = await extractInto(target, gzip(BENIGN_TAR));

    expect(result.entries).toBe(5);
    expect(await readFile(join(target, 'config.json'), 'utf8')).toBe('{"model_type":"llama"}');
  });

  it('declared-gzip-plain-tar treats the declared media type as advisory (plain bytes)', async () => {
    // Extraction only sees bytes: a plain tar stays a plain tar even if the manifest said +gzip.
    const target = await makeDest();
    expect((await extractInto(target, BENIGN_TAR)).entries).toBe(5);
  });

  it('gzip-multi-member-bounded counts entries across concatenated gzip members', async () => {
    const members = gzipMultiMember(
      { name: 'a.txt', content: '1' },
      { name: 'b.txt', content: '2' },
    );
    const target = await makeDest();
    expect(await extractInto(target, members)).toEqual({ entries: 2, bytes: 2 });

    await expectRejected(members, /1-entry limit/, { maxEntries: 1 });
  });

  it('abort-signal-mid-stream rejects with the abort reason and stops writing', async () => {
    const controller = new AbortController();
    const source = (async function* () {
      await Promise.resolve();
      const half = Math.floor(BENIGN_TAR.length / 2);
      yield BENIGN_TAR.subarray(0, half);
      controller.abort(new Error('cancelled by test'));
      yield BENIGN_TAR.subarray(half);
    })();
    const target = await makeDest();

    await expect(extractInto(target, source, {}, controller.signal)).rejects.toThrow(
      'cancelled by test',
    );
    expect((await readdir(root)).every((name) => name.startsWith('staging-'))).toBe(true);
  });
});
