// @vitest-environment node
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Response } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_MANIFEST_BYTES, RegistryClient, type FetchFn } from '../oci-registry.js';
import { WeightsArtifactService } from '../weights-artifact.js';
import { ociManifest, registryFixture, sha256, type RegistryFixtureSpec } from './fake-registry.js';
import { BENIGN_TAR, gzip, tar } from './tar-fixture.js';

const TAR_MEDIA_TYPE = 'application/vnd.oci.image.layer.v1.tar';
const TAR_GZIP_MEDIA_TYPE = 'application/vnd.oci.image.layer.v1.tar+gzip';

describe('WeightsArtifactService.place', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sardeenz-weights-artifact-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  let seq = 0;
  const makeStaging = async (): Promise<string> => {
    seq += 1;
    const staging = join(root, `staging-${seq}`);
    await mkdir(staging);
    return staging;
  };

  const place = (
    service: WeightsArtifactService,
    staging: string,
    overrides: Partial<{
      reference: string;
      timeoutMs: number;
      maxUncompressedBytes: number;
      signal: AbortSignal;
      onProgress: (percent: number) => void;
    }> = {},
  ) =>
    service.place({
      reference: overrides.reference ?? `oras://registry.example/org/repo@sha256:${'a'.repeat(64)}`,
      stagingDir: staging,
      timeoutMs: overrides.timeoutMs ?? 30_000,
      ...(overrides.maxUncompressedBytes !== undefined
        ? { maxUncompressedBytes: overrides.maxUncompressedBytes }
        : {}),
      signal: overrides.signal ?? new AbortController().signal,
      onProgress: overrides.onProgress ?? (() => {}),
    });

  const serviceFor = (spec: RegistryFixtureSpec) => {
    const fixture = registryFixture(spec);
    return {
      service: new WeightsArtifactService(new RegistryClient(undefined, fixture.fetchFn)),
      fixture,
    };
  };

  it('happy extracts the layer, reports its digest, and writes the files into staging', async () => {
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_MEDIA_TYPE,
      chunked: true,
    });
    const staging = await makeStaging();

    const placed = await place(service, staging, { reference: fixture.reference });

    expect(placed).toEqual({
      digest: sha256(BENIGN_TAR),
      entries: 5,
      bytes: 51,
    });
    expect((await readdir(staging)).sort()).toEqual([
      'config.json',
      'model.safetensors.index.json',
      'sub',
    ]);
    expect(await readFile(join(staging, 'config.json'), 'utf8')).toBe('{"model_type":"llama"}');
  });

  it('mutable-tag-refused refuses before any network call', async () => {
    const { service, fixture } = serviceFor({ layer: BENIGN_TAR, mediaType: TAR_MEDIA_TYPE });
    const staging = await makeStaging();

    await expect(
      place(service, staging, { reference: 'oras://registry.example/org/repo:latest' }),
    ).rejects.toThrow(/digest-pinned ORAS reference/);
    expect(fixture.fetchFn).not.toHaveBeenCalled();
  });

  it('manifest-digest-mismatch refuses a manifest that does not hash to the pinned digest', async () => {
    const layer = BENIGN_TAR;
    const good = registryFixture({ layer, mediaType: TAR_MEDIA_TYPE });
    const tampered = Buffer.from(good.manifest);
    tampered[tampered.length - 2] ^= 1;
    const { service, fixture } = serviceFor({
      layer,
      mediaType: TAR_MEDIA_TYPE,
      manifest: tampered,
      referenceDigest: good.manifestDigest,
    });
    const staging = await makeStaging();

    await expect(place(service, staging, { reference: fixture.reference })).rejects.toThrow(
      /manifest digest mismatch/,
    );
  });

  it('two-layers-refused refuses an artifact that is not single-layer', async () => {
    const descriptor = { mediaType: TAR_MEDIA_TYPE, size: BENIGN_TAR.length, digest: sha256(BENIGN_TAR) };
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_MEDIA_TYPE,
      manifest: ociManifest([descriptor, descriptor]),
    });
    const staging = await makeStaging();

    await expect(place(service, staging, { reference: fixture.reference })).rejects.toThrow(
      /exactly one layer, found 2/,
    );
  });

  it.each(['application/vnd.oci.image.layer.v1.tar+zstd', 'application/vnd.sylabs.sif.layer.v1.sif'])(
    'wrong-media-type refuses %s',
    async (mediaType) => {
      const { service, fixture } = serviceFor({ layer: BENIGN_TAR, mediaType });
      const staging = await makeStaging();

      await expect(place(service, staging, { reference: fixture.reference })).rejects.toThrow(
        /media type is not accepted/,
      );
      expect(await readdir(staging)).toEqual([]);
    },
  );

  it('tar-media-type-gzip-bytes-accepted sniffs the gzip magic, not the declared type', async () => {
    const { service, fixture } = serviceFor({
      layer: gzip(BENIGN_TAR),
      mediaType: TAR_MEDIA_TYPE,
    });
    const staging = await makeStaging();

    const placed = await place(service, staging, { reference: fixture.reference });

    expect(placed.entries).toBe(5);
    expect(await readFile(join(staging, 'config.json'), 'utf8')).toBe('{"model_type":"llama"}');
  });

  it('gzip-media-type-plain-tar-accepted extracts plain bytes declared as +gzip', async () => {
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_GZIP_MEDIA_TYPE,
    });
    const staging = await makeStaging();

    expect((await place(service, staging, { reference: fixture.reference })).entries).toBe(5);
  });

  it('blob-size-mismatch refuses a blob whose content-length disagrees with the descriptor', async () => {
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_MEDIA_TYPE,
      blobContentLength: String(BENIGN_TAR.length + 1),
    });
    const staging = await makeStaging();

    await expect(place(service, staging, { reference: fixture.reference })).rejects.toThrow(
      /blob size mismatch/,
    );
  });

  it('blob-truncated refuses a short blob', async () => {
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_MEDIA_TYPE,
      blob: BENIGN_TAR.subarray(0, BENIGN_TAR.length - 600),
      blobContentLength: String(BENIGN_TAR.length),
    });
    const staging = await makeStaging();

    await expect(place(service, staging, { reference: fixture.reference })).rejects.toThrow(
      /was truncated/,
    );
  });

  it('blob-digest-mismatch refuses same-length bytes with another digest', async () => {
    // Structurally a valid tar (one content byte flipped, same length), so the failure is the
    // digest check at the end of the stream — not the parser rejecting the bytes early.
    const tampered = Buffer.from(BENIGN_TAR);
    tampered[512 + 2] ^= 0x01;
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_MEDIA_TYPE,
      blob: tampered,
      blobContentLength: String(BENIGN_TAR.length),
    });
    const staging = await makeStaging();

    await expect(place(service, staging, { reference: fixture.reference })).rejects.toThrow(
      /layer digest mismatch/,
    );
  });

  it('content-encoding-gzip-on-blob-refused refuses a transformed blob', async () => {
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_MEDIA_TYPE,
      blobContentEncoding: 'gzip',
    });
    const staging = await makeStaging();

    await expect(place(service, staging, { reference: fixture.reference })).rejects.toThrow(
      /unsupported content encoding: gzip/,
    );
  });

  it('timeout-reports-timed-out-after maps the deadline to its reason', async () => {
    // A registry that never answers, only rejects when our own deadline aborts the signal.
    const hangingFetch = vi.fn(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const reason: unknown = init.signal?.reason;
              reject(reason instanceof Error ? reason : new Error('aborted'));
            },
            { once: true },
          );
        }),
    ) as unknown as FetchFn;
    const service = new WeightsArtifactService(new RegistryClient(undefined, hangingFetch));
    const staging = await makeStaging();

    await expect(
      place(service, staging, {
        reference: `oras://registry.example/org/repo@sha256:${'a'.repeat(64)}`,
        timeoutMs: 10,
      }),
    ).rejects.toThrow(/timed out after 10ms/);
  });

  it('cancel-mid-stream propagates the cancel reason', async () => {
    const controller = new AbortController();
    const body = (async function* () {
      await Promise.resolve();
      yield BENIGN_TAR.subarray(0, 512);
      controller.abort(new Error('cancel-reason'));
      yield BENIGN_TAR.subarray(512);
    })();
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_MEDIA_TYPE,
      blobBody: body,
    });
    const staging = await makeStaging();

    await expect(
      place(service, staging, { reference: fixture.reference, signal: controller.signal }),
    ).rejects.toThrow('cancel-reason');
  });

  it('manifest-oversize refuses a manifest over the 4 MiB cap', async () => {
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_MEDIA_TYPE,
      manifestContentLength: String(MAX_MANIFEST_BYTES + 1),
    });
    const staging = await makeStaging();

    await expect(place(service, staging, { reference: fixture.reference })).rejects.toThrow(
      /safety limit/,
    );
  });

  it('progress-hits-exactly-80-before-extract-finishes emits the byte-done boundary once', async () => {
    const { service, fixture } = serviceFor({
      layer: BENIGN_TAR,
      mediaType: TAR_MEDIA_TYPE,
      chunked: true,
    });
    const staging = await makeStaging();
    const progress: number[] = [];

    await place(service, staging, {
      reference: fixture.reference,
      onProgress: (percent) => progress.push(percent),
    });

    expect(progress[0]).toBe(1);
    expect(progress).toContain(5);
    expect(progress.filter((percent) => percent === 80)).toHaveLength(1);
    expect(progress.filter((percent) => percent === 99)).toHaveLength(1);
    expect(progress.indexOf(80)).toBeLessThan(progress.indexOf(99));
    expect(progress.some((percent) => percent > 5 && percent < 79)).toBe(true);
  });

  it('max-uncompressed-bytes-env-cap-honoured intersects the 4x bound with the env cap', async () => {
    const layer = tar([{ name: 'a.txt', content: Buffer.alloc(64, 0x61) }]);
    const { service, fixture } = serviceFor({ layer, mediaType: TAR_MEDIA_TYPE });
    const staging = await makeStaging();

    await expect(
      place(service, staging, { reference: fixture.reference, maxUncompressedBytes: 10 }),
    ).rejects.toThrow(/uncompressed limit/);
  });
});
