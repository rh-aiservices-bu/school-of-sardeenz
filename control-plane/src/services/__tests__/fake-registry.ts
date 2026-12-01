// One fake OCI registry for every control-plane service test (moved out of sif-importer.test.ts).
// The SIF importer and the weights artifact placer both speak the same v2 protocol: a manifest
// pinned by digest, one layer descriptor, and a blob streamed with a declared length.
import { createHash } from 'node:crypto';
import { Headers, Response, type BodyInit } from 'undici';
import { vi, type Mock } from 'vitest';

import type { FetchFn } from '../oci-registry.js';

export function sha256(contents: Uint8Array): string {
  return `sha256:${createHash('sha256').update(contents).digest('hex')}`;
}

export interface LayerDescriptorSpec {
  mediaType: string;
  size: number;
  digest: string;
}

/** An OCI image manifest carrying exactly `layers`, as the registry would serve it. */
export function ociManifest(layers: LayerDescriptorSpec[]): Buffer {
  return Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: {
        mediaType: 'application/vnd.oci.empty.v1+json',
        size: 2,
        digest: sha256(Buffer.from('{}')),
      },
      layers,
    }),
  );
}

export interface RegistryFixtureSpec {
  /** Layer bytes; hashed into the generated manifest's single layer. */
  layer: Buffer;
  mediaType: string;
  /** Full manifest override (digest-mismatch and multi-layer cases); pinned by digest as given. */
  manifest?: Buffer;
  /** Custom manifest body (wins over `manifest`), e.g. a stream that omits `content-length`. */
  manifestBody?: BodyInit;
  /** Override the manifests response `content-length` header. */
  manifestContentLength?: string;
  /** Override the blob response body (defaults to `layer`). */
  blob?: Buffer;
  /** Override the blobs response `content-length` header ('' omits it; default: body length). */
  blobContentLength?: string;
  /** Add a blobs response `content-encoding` header. */
  blobContentEncoding?: string;
  /** Stream the blob body in four chunks instead of one buffer. */
  chunked?: boolean;
  /** Custom blob body (wins over `blob`/`chunked`), e.g. a ReadableStream observing cancel(). */
  blobBody?: BodyInit;
  /** Override the manifest digest embedded in the reference (defaults to the real one). */
  referenceDigest?: string;
}

export interface RegistryFixture {
  blob: Buffer;
  manifest: Buffer;
  manifestDigest: string;
  reference: string;
  fetchFn: Mock<FetchFn>;
}

/**
 * `oras://registry.example/repository/artifact:test@sha256:<manifest digest>` plus a fetch that
 * serves the manifest at its pinned digest path and the layer at its blob path.
 */
export function registryFixture(spec: RegistryFixtureSpec): RegistryFixture {
  const manifest = spec.manifest ?? ociManifest([
    { mediaType: spec.mediaType, size: spec.layer.length, digest: sha256(spec.layer) },
  ]);
  const manifestDigest = sha256(manifest);
  const reference = `oras://registry.example/repository/artifact:test@${
    spec.referenceDigest ?? manifestDigest
  }`;
  const blob = spec.blob ?? spec.layer;

  const fetchFn = vi.fn((url: string) => {
    if (url.includes('/manifests/')) {
      const headers: Record<string, string> = {
        'content-type': 'application/vnd.oci.image.manifest.v1+json',
      };
      if (spec.manifestContentLength !== undefined) {
        headers['content-length'] = spec.manifestContentLength;
      }
      return Promise.resolve(
        new Response(spec.manifestBody ?? manifest, { status: 200, headers }),
      );
    }
    if (url.includes('/blobs/')) {
      const headers: Record<string, string> = {};
      const contentLength = spec.blobContentLength ?? String(blob.length);
      if (contentLength !== '') headers['content-length'] = contentLength;
      if (spec.blobContentEncoding !== undefined) {
        headers['content-encoding'] = spec.blobContentEncoding;
      }
      const body: BodyInit =
        spec.blobBody ??
        (spec.chunked
          ? (async function* () {
              await Promise.resolve();
              yield blob.subarray(0, blob.length / 4);
              yield blob.subarray(blob.length / 4, blob.length / 2);
              yield blob.subarray(blob.length / 2, (blob.length * 3) / 4);
              yield blob.subarray((blob.length * 3) / 4);
            })()
          : blob);
      return Promise.resolve(new Response(body, { status: 200, headers }));
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as unknown as Mock<FetchFn>;

  return { blob, manifest, manifestDigest, reference, fetchFn };
}

/** One header a fetch mock received (first call by default). */
export function headerOf(fetchFn: Mock<FetchFn>, name: string, call = 0): string | null {
  return new Headers(fetchFn.mock.calls[call]?.[1]?.headers).get(name);
}

/** The Authorization header a fetch mock received (first call by default). */
export function authorizationOf(fetchFn: Mock<FetchFn>, call = 0): string | null {
  return headerOf(fetchFn, 'authorization', call);
}
