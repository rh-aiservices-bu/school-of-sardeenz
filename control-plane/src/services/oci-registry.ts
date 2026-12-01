import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fetch, Headers, type RequestInit, type Response } from 'undici';

// Generic OCI registry plumbing, extracted from the SIF importer so the weights placement path
// (ADR-042) and the runner import share one reviewed client: digest-pinned reference parsing, the
// bearer/basic challenge dance against the mounted Docker auth file, a size-capped manifest fetch
// re-hashed against the pinned digest, and a streaming blob read that enforces the descriptor's
// length and digest before the consumer sees the last chunk. The sink — a file, a tar reader — is
// the caller's: this module never writes anything.

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface OrasReference {
  registry: string;
  repository: string;
  manifestDigest: string;
}

export interface OciLayerDescriptor {
  mediaType: string;
  size: number;
  digest: string;
}

export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
/** Cap on the token-service JSON body: a token response is a few hundred bytes. */
export const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
export const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
export const DOCKER_MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json';

// Moved verbatim from sif-importer.ts: the SIF layer media types the runner importer accepts.
export const SIF_LAYER_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/vnd.sylabs.sif.layer.v1.sif',
  // Historical Apptainer/Singularity prototype value (including its original typo).
  'appliciation/vnd.sylabs.sif.layer.tar',
]);

interface OciDescriptor {
  mediaType?: unknown;
  size?: unknown;
  digest?: unknown;
}

interface OciManifest {
  schemaVersion?: unknown;
  layers?: unknown;
}

interface RegistryCredential {
  auth?: string;
  username?: string;
  password?: string;
  identitytoken?: string;
}

interface DockerAuthFile {
  auths?: Record<string, RegistryCredential>;
}

/** Parse `oras://<registry>/<repo>[:tag]@sha256:<64 hex>`; refuses every other shape.
 *  `subject` names the caller's artifact in the refusal so the two callers (catalog image,
 *  weights reference) read correctly. */
export function parseOrasReference(image: string, subject = 'Catalog image'): OrasReference {
  const match = /^oras:\/\/([^/]+)\/(.+)@sha256:([a-fA-F0-9]{64})$/.exec(image);
  if (!match) {
    throw new Error(`${subject} is not a digest-pinned ORAS reference: ${image}`);
  }
  const [, registry, taggedRepository, digest] = match;
  if (
    !registry ||
    !taggedRepository ||
    !digest ||
    registry.includes('@') ||
    /[\s/?#]/.test(registry)
  ) {
    throw new Error(`Invalid ORAS reference: ${image}`);
  }
  const lastSlash = taggedRepository.lastIndexOf('/');
  const lastColon = taggedRepository.lastIndexOf(':');
  const repository =
    lastColon > lastSlash ? taggedRepository.slice(0, lastColon) : taggedRepository;
  if (!repository || repository.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`Invalid ORAS repository: ${image}`);
  }
  return { registry, repository, manifestDigest: `sha256:${digest.toLowerCase()}` };
}

export function registryUrl(
  ref: OrasReference,
  kind: 'manifests' | 'blobs',
  digest: string,
): string {
  const repository = ref.repository.split('/').map(encodeURIComponent).join('/');
  return `https://${ref.registry}/v2/${repository}/${kind}/${digest}`;
}

function parseBearerChallenge(
  challenge: string,
): { realm: string; params: URLSearchParams } | null {
  const scheme = /^Bearer\s+/i.exec(challenge);
  if (!scheme) return null;
  const values = new Map<string, string>();
  const paramsPart = challenge.slice(scheme[0].length);
  for (const match of paramsPart.matchAll(/([a-zA-Z][a-zA-Z0-9_-]*)="([^"]*)"/g)) {
    values.set(match[1].toLowerCase(), match[2]);
  }
  const realm = values.get('realm');
  if (!realm) return null;
  const params = new URLSearchParams();
  for (const key of ['service', 'scope'] as const) {
    const value = values.get(key);
    if (value) params.set(key, value);
  }
  return { realm, params };
}

function decodeBasicCredential(credential: RegistryCredential): string | undefined {
  if (credential.auth) return credential.auth;
  if (credential.username != null && credential.password != null) {
    return Buffer.from(`${credential.username}:${credential.password}`).toString('base64');
  }
  return undefined;
}

/**
 * Read a response body into memory under a hard byte cap enforced while it streams — a registry
 * that omits `content-length` cannot make the caller buffer an unbounded body. The body is
 * cancelled as soon as the cap is crossed (and on any read error).
 */
async function readBodyCapped(
  response: Response,
  cap: number,
  subject: string,
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  try {
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > cap) {
        throw new Error(`${subject} exceeds the ${cap}-byte safety limit`);
      }
      chunks.push(chunk);
    }
    complete = true;
  } finally {
    if (!complete) await response.body.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}

export class RegistryClient {
  private authFilePromise?: Promise<DockerAuthFile>;

  constructor(
    private readonly authFile?: string,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  private async auth(): Promise<DockerAuthFile> {
    if (!this.authFilePromise) {
      const path = this.authFile ?? process.env.APPTAINER_AUTH_FILE;
      this.authFilePromise = path
        ? readFile(path, 'utf8').then((contents) => JSON.parse(contents) as DockerAuthFile)
        : Promise.resolve({});
    }
    return this.authFilePromise;
  }

  private async credentialFor(registry: string): Promise<RegistryCredential | undefined> {
    const { auths = {} } = await this.auth();
    return (
      auths[registry] ??
      auths[`https://${registry}`] ??
      auths[`https://${registry}/v1/`] ??
      auths[`https://${registry}/v2/`]
    );
  }

  private async bearerToken(
    ref: OrasReference,
    challenge: { realm: string; params: URLSearchParams },
    signal: AbortSignal,
  ): Promise<string> {
    const scope = challenge.params.get('scope') ?? `repository:${ref.repository}:pull`;
    const tokenUrl = new URL(challenge.realm);
    if (tokenUrl.protocol !== 'https:') {
      throw new Error(`Registry ${ref.registry} requested an insecure token service`);
    }
    for (const [key, value] of challenge.params) tokenUrl.searchParams.set(key, value);
    tokenUrl.searchParams.set('scope', scope);

    const headers = new Headers({ Accept: 'application/json' });
    const credential = await this.credentialFor(ref.registry);
    const basic = credential && decodeBasicCredential(credential);
    if (basic) headers.set('Authorization', `Basic ${basic}`);
    else if (credential?.identitytoken) {
      headers.set('Authorization', `Bearer ${credential.identitytoken}`);
    }

    const response = await this.fetchFn(tokenUrl.toString(), { headers, signal });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Registry token request failed with HTTP ${response.status}`);
    }
    const bytes = await readBodyCapped(
      response,
      MAX_TOKEN_RESPONSE_BYTES,
      'Registry token response',
    );
    const body = JSON.parse(bytes.toString('utf8')) as {
      token?: unknown;
      access_token?: unknown;
    };
    const token =
      typeof body.token === 'string'
        ? body.token
        : typeof body.access_token === 'string'
          ? body.access_token
          : undefined;
    if (!token) throw new Error('Registry token response did not contain a token');
    return token;
  }

  private async registryFetch(
    ref: OrasReference,
    url: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<Response> {
    const request = async (authorization?: string): Promise<Response> => {
      const headers = new Headers(init.headers);
      if (authorization) headers.set('Authorization', authorization);
      return this.fetchFn(url, { ...init, headers, signal });
    };

    const response = await request();
    if (response.status !== 401) return response;

    const challengeHeader = response.headers.get('www-authenticate') ?? '';
    await response.body?.cancel();
    const bearer = parseBearerChallenge(challengeHeader);
    if (bearer) {
      const token = await this.bearerToken(ref, bearer, signal);
      return request(`Bearer ${token}`);
    }
    if (/^Basic(?:\s|$)/i.test(challengeHeader)) {
      const credential = await this.credentialFor(ref.registry);
      const basic = credential && decodeBasicCredential(credential);
      if (basic) return request(`Basic ${basic}`);
    }
    return response;
  }

  /**
   * Resolve the manifest pinned by `ref.manifestDigest` and return its single layer, refusing any
   * other layer count or a media type outside `mediaTypes`.
   */
  async resolveLayer(
    ref: OrasReference,
    mediaTypes: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<OciLayerDescriptor> {
    const response = await this.registryFetch(
      ref,
      registryUrl(ref, 'manifests', ref.manifestDigest),
      { headers: { Accept: `${OCI_MANIFEST}, ${DOCKER_MANIFEST}` } },
      signal,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`OCI manifest request failed with HTTP ${response.status}`);
    }
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_MANIFEST_BYTES) {
      await response.body?.cancel();
      throw new Error(`OCI manifest exceeds the ${MAX_MANIFEST_BYTES}-byte safety limit`);
    }
    // The declared length is advisory: the cap is enforced while the body streams too.
    const bytes = await readBodyCapped(response, MAX_MANIFEST_BYTES, 'OCI manifest');
    const actualDigest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (actualDigest !== ref.manifestDigest) {
      throw new Error(
        `OCI manifest digest mismatch: expected ${ref.manifestDigest}, received ${actualDigest}`,
      );
    }

    let manifest: OciManifest;
    try {
      manifest = JSON.parse(bytes.toString('utf8')) as OciManifest;
    } catch {
      throw new Error('OCI manifest response was not valid JSON');
    }
    if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.layers)) {
      throw new Error('OCI response is not a version 2 image manifest');
    }
    if (manifest.layers.length !== 1) {
      throw new Error(
        `OCI artifact must contain exactly one layer, found ${manifest.layers.length}`,
      );
    }
    const layer = manifest.layers[0] as OciDescriptor;
    if (typeof layer.mediaType !== 'string' || !mediaTypes.has(layer.mediaType)) {
      throw new Error(`OCI layer media type is not accepted: ${String(layer.mediaType)}`);
    }
    if (typeof layer.size !== 'number' || !Number.isSafeInteger(layer.size) || layer.size <= 0) {
      throw new Error('OCI layer descriptor has an invalid size');
    }
    if (typeof layer.digest !== 'string' || !/^sha256:[a-fA-F0-9]{64}$/.test(layer.digest)) {
      throw new Error('OCI layer descriptor has an invalid digest');
    }
    return {
      mediaType: layer.mediaType,
      size: layer.size,
      digest: layer.digest.toLowerCase(),
    };
  }

  /**
   * Stream the layer's bytes, enforcing the descriptor on the way: the server's `content-length`
   * must agree, `content-encoding` must be identity, no chunk may overshoot, and at the end the
   * byte count and the sha256 of everything yielded must match. A generator that is not consumed to
   * the end (a parser that stops early, or a rejecting sink) cancels the response body.
   */
  async *blobChunks(
    ref: OrasReference,
    layer: OciLayerDescriptor,
    signal: AbortSignal,
    onProgress?: (received: number, total: number) => void,
  ): AsyncGenerator<Uint8Array, void, undefined> {
    const size = layer.size;
    const digest = layer.digest;
    const response = await this.registryFetch(
      ref,
      registryUrl(ref, 'blobs', digest),
      { headers: { Accept: 'application/octet-stream', 'Accept-Encoding': 'identity' } },
      signal,
    );
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`OCI blob request failed with HTTP ${response.status}`);
    }
    const contentLength = response.headers.get('content-length');
    if (contentLength != null && Number(contentLength) !== size) {
      await response.body.cancel();
      throw new Error(
        `OCI blob size mismatch: expected ${size} bytes, server reported ${contentLength}`,
      );
    }
    const contentEncoding = response.headers.get('content-encoding');
    if (contentEncoding && contentEncoding !== 'identity') {
      await response.body.cancel();
      throw new Error(`OCI blob returned unsupported content encoding: ${contentEncoding}`);
    }

    const hash = createHash('sha256');
    let received = 0;
    let complete = false;
    try {
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        received += chunk.length;
        if (received > size) {
          throw new Error(`OCI blob exceeded its declared size of ${size} bytes`);
        }
        hash.update(chunk);
        // Progress before the yield: backpressure belongs to the consumer.
        onProgress?.(received, size);
        yield chunk;
      }
      complete = true;
    } finally {
      // Not fully consumed (consumer broke out, or threw): release the connection.
      if (!complete) await response.body.cancel().catch(() => {});
    }
    if (received !== size) {
      throw new Error(`OCI blob was truncated: expected ${size} bytes, received ${received}`);
    }
    const actualDigest = `sha256:${hash.digest('hex')}`;
    if (actualDigest !== digest) {
      throw new Error(`OCI layer digest mismatch: expected ${digest}, received ${actualDigest}`);
    }
  }
}
