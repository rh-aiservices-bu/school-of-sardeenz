// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Headers, Response, type RequestInit } from 'undici';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  MAX_MANIFEST_BYTES,
  MAX_TOKEN_RESPONSE_BYTES,
  OCI_MANIFEST,
  parseOrasReference,
  registryUrl,
  RegistryClient,
  SIF_LAYER_MEDIA_TYPES,
  type FetchFn,
  type OciLayerDescriptor,
  type OrasReference,
} from '../oci-registry.js';
import { headerOf, ociManifest, registryFixture, sha256 } from './fake-registry.js';

const TAR_MEDIA_TYPE = 'application/vnd.oci.image.layer.v1.tar';
const SIF_MEDIA_TYPE = 'application/vnd.sylabs.sif.layer.v1.sif';

const SIGNAL = new AbortController().signal;

let authDir: string;

beforeAll(async () => {
  authDir = await mkdtemp(join(tmpdir(), 'sardeenz-registry-auth-'));
});

afterAll(async () => {
  await rm(authDir, { recursive: true, force: true });
});

/** A Docker auth file trusting the fixture registry with `basic` as its credential. */
async function authFileWithBasic(basic: string): Promise<string> {
  const path = join(authDir, `auth-${basic.replace(/[^a-zA-Z0-9]/g, '')}.json`);
  await writeFile(path, JSON.stringify({ auths: { 'registry.example': { auth: basic } } }));
  return path;
}

function clientFor(fetchFn: FetchFn, authFile?: string): RegistryClient {
  return new RegistryClient(authFile, fetchFn);
}

async function collect(
  client: RegistryClient,
  ref: OrasReference,
  layer: OciLayerDescriptor,
  onProgress?: (received: number, total: number) => void,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of client.blobChunks(ref, layer, SIGNAL, onProgress)) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

describe('parseOrasReference', () => {
  it('accepts a digest-pinned reference and strips the tag from the repository', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(parseOrasReference(`oras://registry.example/org/repo:tag@${digest}`)).toEqual({
      registry: 'registry.example',
      repository: 'org/repo',
      manifestDigest: digest,
    });
  });

  it('refuses a mutable tag and non-oras schemes', () => {
    for (const image of ['oras://registry.example/org/repo:tag', 'docker://r/x@sha256:' + 'a'.repeat(64)]) {
      expect(() => parseOrasReference(image)).toThrow(/digest-pinned ORAS reference/);
    }
    // The default subject keeps the SIF importer's caller-facing wording.
    expect(() => parseOrasReference('oras://registry.example/org/repo:tag')).toThrow(
      /^Catalog image is not a digest-pinned ORAS reference/,
    );
  });

  it('encodes each repository segment in the registry URL', () => {
    const ref = parseOrasReference(`oras://registry.example/org/repo@sha256:${'a'.repeat(64)}`);
    expect(registryUrl(ref, 'manifests', ref.manifestDigest)).toBe(
      `https://registry.example/v2/org/repo/manifests/${ref.manifestDigest}`,
    );
  });
});

describe('RegistryClient.resolveLayer', () => {
  it('resolve-happy returns the single layer descriptor', async () => {
    const fixture = registryFixture({ layer: Buffer.from('layer-bytes'), mediaType: TAR_MEDIA_TYPE });
    const ref = parseOrasReference(fixture.reference);

    const layer = await clientFor(fixture.fetchFn).resolveLayer(
      ref,
      new Set([TAR_MEDIA_TYPE]),
      SIGNAL,
    );

    expect(layer).toEqual({
      mediaType: TAR_MEDIA_TYPE,
      size: 11,
      digest: sha256(Buffer.from('layer-bytes')),
    });
    expect(headerOf(fixture.fetchFn, 'accept')).toBe(
      `${OCI_MANIFEST}, application/vnd.docker.distribution.manifest.v2+json`,
    );
  });

  it('manifest-digest-mismatch refuses a manifest that does not hash to the pinned digest', async () => {
    const layer = Buffer.from('layer-bytes');
    const good = registryFixture({ layer, mediaType: TAR_MEDIA_TYPE });
    const tampered = Buffer.from(good.manifest);
    tampered[tampered.length - 2] ^= 1;
    const fixture = registryFixture({
      layer,
      mediaType: TAR_MEDIA_TYPE,
      manifest: tampered,
      referenceDigest: good.manifestDigest,
    });

    await expect(
      clientFor(fixture.fetchFn).resolveLayer(
        parseOrasReference(fixture.reference),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(/manifest digest mismatch/);
  });

  it('manifest-oversize-content-length refuses a declared size over the cap before reading', async () => {
    const fixture = registryFixture({
      layer: Buffer.from('x'),
      mediaType: TAR_MEDIA_TYPE,
      manifestContentLength: String(MAX_MANIFEST_BYTES + 1),
    });

    await expect(
      clientFor(fixture.fetchFn).resolveLayer(
        parseOrasReference(fixture.reference),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(/safety limit/);
  });

  it('manifest-oversize-actual refuses a body over the cap', async () => {
    const huge = Buffer.alloc(MAX_MANIFEST_BYTES + 1, 0x20);
    const fixture = registryFixture({ layer: Buffer.from('x'), mediaType: TAR_MEDIA_TYPE, manifest: huge });

    await expect(
      clientFor(fixture.fetchFn).resolveLayer(
        parseOrasReference(fixture.reference),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(/safety limit/);
  });

  it('manifest-oversize-without-content-length stops reading at the cap', async () => {
    // 32 MiB available but no `content-length`: a buffered read would swallow all of it first.
    const chunk = Buffer.alloc(256 * 1024, 0x20);
    const maxChunks = 128;
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > maxChunks) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const fixture = registryFixture({
      layer: Buffer.from('x'),
      mediaType: TAR_MEDIA_TYPE,
      manifestBody: stream,
    });

    await expect(
      clientFor(fixture.fetchFn).resolveLayer(
        parseOrasReference(fixture.reference),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(/safety limit/);

    // One chunk past the cap, then the body is cancelled instead of drained.
    expect(pulls).toBeLessThanOrEqual(MAX_MANIFEST_BYTES / chunk.length + 2);
    expect(cancelled).toBe(true);
  });

  it('token-body-oversize refuses a token response over the cap', async () => {
    const basic = Buffer.from('robot:secret').toString('base64');
    const chunk = Buffer.alloc(8 * 1024, 0x20);
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < (MAX_TOKEN_RESPONSE_BYTES / chunk.length) * 2; index++) {
          controller.enqueue(chunk);
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchFn = vi.fn((url: string, init?: RequestInit) => {
      if (url.startsWith('https://auth.example/token')) {
        return Promise.resolve(
          new Response(stream, { headers: { 'content-type': 'application/json' } }),
        );
      }
      if (!new Headers(init?.headers).get('authorization')) {
        return Promise.resolve(
          new Response(null, {
            status: 401,
            headers: { 'www-authenticate': 'Bearer realm="https://auth.example/token"' },
          }),
        );
      }
      throw new Error('the manifest must not be requested');
    }) as unknown as FetchFn;

    await expect(
      clientFor(fetchFn, await authFileWithBasic(basic)).resolveLayer(
        parseOrasReference(`oras://registry.example/org/repo@sha256:${'a'.repeat(64)}`),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(`token response exceeds the ${MAX_TOKEN_RESPONSE_BYTES}-byte safety limit`);
    expect(cancelled).toBe(true);
  });

  it('two-layers-refused requires exactly one layer', async () => {
    const layer = Buffer.from('layer-bytes');
    const descriptor = { mediaType: TAR_MEDIA_TYPE, size: layer.length, digest: sha256(layer) };
    const fixture = registryFixture({
      layer,
      mediaType: TAR_MEDIA_TYPE,
      manifest: ociManifest([descriptor, descriptor]),
    });

    await expect(
      clientFor(fixture.fetchFn).resolveLayer(
        parseOrasReference(fixture.reference),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(/exactly one layer, found 2/);
  });

  it('media-type-set-enforced accepts only the media types the caller allows', async () => {
    const tarFixture = registryFixture({ layer: Buffer.from('x'), mediaType: TAR_MEDIA_TYPE });
    const sifFixture = registryFixture({ layer: Buffer.from('x'), mediaType: SIF_MEDIA_TYPE });

    await expect(
      clientFor(tarFixture.fetchFn).resolveLayer(
        parseOrasReference(tarFixture.reference),
        SIF_LAYER_MEDIA_TYPES,
        SIGNAL,
      ),
    ).rejects.toThrow(/media type is not accepted: application\/vnd\.oci\.image\.layer\.v1\.tar$/);

    await expect(
      clientFor(sifFixture.fetchFn).resolveLayer(
        parseOrasReference(sifFixture.reference),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(/media type is not accepted: application\/vnd\.sylabs\.sif\.layer\.v1\.sif/);

    await expect(
      clientFor(sifFixture.fetchFn).resolveLayer(
        parseOrasReference(sifFixture.reference),
        SIF_LAYER_MEDIA_TYPES,
        SIGNAL,
      ),
    ).resolves.toMatchObject({ mediaType: SIF_MEDIA_TYPE });
  });

  it('descriptor-invalid-size refuses a zero or non-integer size', async () => {
    const layer = Buffer.from('x');
    const fixture = registryFixture({
      layer,
      mediaType: TAR_MEDIA_TYPE,
      manifest: ociManifest([{ mediaType: TAR_MEDIA_TYPE, size: 0, digest: sha256(layer) }]),
    });

    await expect(
      clientFor(fixture.fetchFn).resolveLayer(
        parseOrasReference(fixture.reference),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(/invalid size/);
  });

  it('descriptor-invalid-digest refuses a non-sha256 descriptor digest', async () => {
    const fixture = registryFixture({
      layer: Buffer.from('x'),
      mediaType: TAR_MEDIA_TYPE,
      manifest: ociManifest([{ mediaType: TAR_MEDIA_TYPE, size: 1, digest: 'sha256:nope' }]),
    });

    await expect(
      clientFor(fixture.fetchFn).resolveLayer(
        parseOrasReference(fixture.reference),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(/invalid digest/);
  });

  it('bearer-challenge-retry fetches a token from the challenged realm and retries once', async () => {
    const layer = Buffer.from('layer-bytes');
    const descriptor = { mediaType: TAR_MEDIA_TYPE, size: layer.length, digest: sha256(layer) };
    const manifest = ociManifest([descriptor]);
    const basic = Buffer.from('robot:secret').toString('base64');
    const fetchFn = vi.fn((url: string, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get('authorization');
      if (url.startsWith('https://auth.example/token')) {
        expect(authorization).toBe(`Basic ${basic}`);
        return Promise.resolve(new Response(JSON.stringify({ token: 'pull-token' })));
      }
      if (authorization !== 'Bearer pull-token') {
        return Promise.resolve(
          new Response(null, {
            status: 401,
            headers: {
              'www-authenticate':
                'Bearer realm="https://auth.example/token",service="registry.example",scope="repository:org/repo:pull"',
            },
          }),
        );
      }
      return Promise.resolve(new Response(manifest));
    }) as unknown as FetchFn;

    const layerResult = await clientFor(fetchFn, await authFileWithBasic(basic)).resolveLayer(
      parseOrasReference(`oras://registry.example/org/repo@${sha256(manifest)}`),
      new Set([TAR_MEDIA_TYPE]),
      SIGNAL,
    );

    expect(layerResult.digest).toBe(descriptor.digest);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('insecure-realm-refused never sends credentials to a plaintext token service', async () => {
    const fetchFn = vi.fn(() =>
      Promise.resolve(
        new Response(null, {
          status: 401,
          headers: {
            'www-authenticate': 'Bearer realm="http://auth.example/token",service="registry.example"',
          },
        }),
      ),
    ) as unknown as FetchFn;

    await expect(
      clientFor(fetchFn).resolveLayer(
        parseOrasReference(`oras://registry.example/org/repo@sha256:${'a'.repeat(64)}`),
        new Set([TAR_MEDIA_TYPE]),
        SIGNAL,
      ),
    ).rejects.toThrow(/insecure token service/);
  });

  it('basic-challenge answers a Basic challenge with the mounted credential', async () => {
    const layer = Buffer.from('layer-bytes');
    const descriptor = { mediaType: TAR_MEDIA_TYPE, size: layer.length, digest: sha256(layer) };
    const manifest = ociManifest([descriptor]);
    const basic = Buffer.from('robot:secret').toString('base64');
    const fetchFn = vi.fn((_url: string, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get('authorization');
      if (authorization !== `Basic ${basic}`) {
        return Promise.resolve(
          new Response(null, {
            status: 401,
            headers: { 'www-authenticate': 'Basic realm="registry.example"' },
          }),
        );
      }
      return Promise.resolve(new Response(manifest));
    }) as unknown as FetchFn;

    const result = await clientFor(fetchFn, await authFileWithBasic(basic)).resolveLayer(
      parseOrasReference(`oras://registry.example/org/repo@${sha256(manifest)}`),
      new Set([TAR_MEDIA_TYPE]),
      SIGNAL,
    );

    expect(result.digest).toBe(descriptor.digest);
  });
});

describe('RegistryClient.blobChunks', () => {
  const layerBytes = Buffer.from('a-layer-payload');

  const setup = (spec: Parameters<typeof registryFixture>[0] = { layer: layerBytes, mediaType: TAR_MEDIA_TYPE }) => {
    const fixture = registryFixture(spec);
    return {
      ...fixture,
      ref: parseOrasReference(fixture.reference),
      descriptor: {
        mediaType: TAR_MEDIA_TYPE,
        size: spec.layer.length,
        digest: sha256(spec.layer),
      } satisfies OciLayerDescriptor,
    };
  };

  it('blobs-happy-chunked yields every chunk and verifies the digest', async () => {
    const { fetchFn, ref, descriptor } = setup({
      layer: layerBytes,
      mediaType: TAR_MEDIA_TYPE,
      chunked: true,
    });

    expect(await collect(clientFor(fetchFn), ref, descriptor)).toEqual(layerBytes);
    expect(headerOf(fetchFn, 'accept')).toBe('application/octet-stream');
    expect(headerOf(fetchFn, 'accept-encoding')).toBe('identity');
  });

  it('blob-size-mismatch refuses a content-length that disagrees with the descriptor', async () => {
    const { fetchFn, ref, descriptor } = setup({
      layer: layerBytes,
      mediaType: TAR_MEDIA_TYPE,
      blobContentLength: String(layerBytes.length + 1),
    });

    await expect(collect(clientFor(fetchFn), ref, descriptor)).rejects.toThrow(
      /blob size mismatch/,
    );
  });

  it('blob-content-encoding-refused refuses a transformed body', async () => {
    const { fetchFn, ref, descriptor } = setup({
      layer: layerBytes,
      mediaType: TAR_MEDIA_TYPE,
      blobContentEncoding: 'gzip',
    });

    await expect(collect(clientFor(fetchFn), ref, descriptor)).rejects.toThrow(
      /unsupported content encoding: gzip/,
    );
  });

  it('blob-oversize-abort refuses bytes past the declared size', async () => {
    const { fetchFn, ref, descriptor } = setup({
      layer: layerBytes,
      mediaType: TAR_MEDIA_TYPE,
      blob: Buffer.concat([layerBytes, Buffer.from('!')]),
      blobContentLength: '',
    });

    await expect(collect(clientFor(fetchFn), ref, descriptor)).rejects.toThrow(
      /exceeded its declared size/,
    );
  });

  it('blob-truncated refuses a body shorter than the descriptor', async () => {
    const { fetchFn, ref, descriptor } = setup({
      layer: layerBytes,
      mediaType: TAR_MEDIA_TYPE,
      blob: layerBytes.subarray(0, layerBytes.length - 3),
      blobContentLength: String(layerBytes.length),
    });

    await expect(collect(clientFor(fetchFn), ref, descriptor)).rejects.toThrow(/was truncated/);
  });

  it('blob-digest-mismatch refuses same-length bytes with another digest', async () => {
    const { fetchFn, ref, descriptor } = setup({
      layer: layerBytes,
      mediaType: TAR_MEDIA_TYPE,
      blob: Buffer.alloc(layerBytes.length, 0x62),
      blobContentLength: String(layerBytes.length),
    });

    await expect(collect(clientFor(fetchFn), ref, descriptor)).rejects.toThrow(
      /layer digest mismatch/,
    );
  });

  it('progress-reports-received-bytes reports monotonic byte counts ending at the size', async () => {
    const { fetchFn, ref, descriptor } = setup({ layer: layerBytes, mediaType: TAR_MEDIA_TYPE, chunked: true });
    const progress: Array<[number, number]> = [];

    await collect(clientFor(fetchFn), ref, descriptor, (received, total) =>
      progress.push([received, total]),
    );

    expect(progress.at(-1)).toEqual([layerBytes.length, layerBytes.length]);
    expect(progress.length).toBeGreaterThan(1);
    for (let index = 1; index < progress.length; index++) {
      expect(progress[index]?.[0]).toBeGreaterThan(progress[index - 1]?.[0] ?? 0);
    }
  });

  it('cancel-closes-body cancels the response body when the consumer stops early', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(layerBytes);
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetchFn, ref, descriptor } = setup({
      layer: layerBytes,
      mediaType: TAR_MEDIA_TYPE,
      blobBody: stream,
    });

    const generator = clientFor(fetchFn).blobChunks(ref, descriptor, SIGNAL);
    await generator.next();
    await generator.return();

    expect(cancelled).toBe(true);
  });
});
