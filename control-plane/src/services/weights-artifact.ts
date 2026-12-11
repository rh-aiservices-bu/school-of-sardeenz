import { parseOrasReference, RegistryClient } from './oci-registry.js';
import {
  extractWeightsLayer,
  MAX_WEIGHTS_ENTRIES,
  WEIGHTS_UNCOMPRESSED_RATIO,
  type WeightsExtractResult,
} from './weights-extract.js';

// Pull side of the weights placement path (ADR-042): a digest-pinned single-layer OCI artifact
// whose layer is a tar (optionally gzip) archive of one model directory. The bytes are hashed and
// length-checked by the registry client while they stream into the hardened extractor, so nothing
// unpinned ever reaches the staging directory.

export const WEIGHTS_LAYER_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/vnd.oci.image.layer.v1.tar',
  'application/vnd.oci.image.layer.v1.tar+gzip',
]);

export interface PlaceWeightsArtifactOptions {
  reference: string;
  stagingDir: string;
  timeoutMs: number;
  /** `SARDEENZ_WEIGHTS_MAX_UNCOMPRESSED_BYTES`: a hard ceiling on top of the 4x layer bound. */
  maxUncompressedBytes?: number;
  signal: AbortSignal;
  onProgress: (percentComplete: number) => void;
}

export interface PlacedWeightsArtifact extends WeightsExtractResult {
  /** The single layer's digest (the bytes on disk); the reference carries the manifest digest. */
  digest: string;
}

export interface WeightsArtifactPlacer {
  place(opts: PlaceWeightsArtifactOptions): Promise<PlacedWeightsArtifact>;
}

export class WeightsArtifactService implements WeightsArtifactPlacer {
  private readonly client: RegistryClient;

  constructor(client: RegistryClient = new RegistryClient()) {
    this.client = client;
  }

  async place(opts: PlaceWeightsArtifactOptions): Promise<PlacedWeightsArtifact> {
    // Refused before any network call: a mutable tag would let the artifact change after review.
    const ref = parseOrasReference(opts.reference, 'Weights reference');

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`timed out after ${opts.timeoutMs}ms`)),
      opts.timeoutMs,
    );
    timer.unref();
    const signal = AbortSignal.any([opts.signal, controller.signal]);
    const client = this.client;

    try {
      opts.onProgress(1);
      const layer = await client.resolveLayer(ref, WEIGHTS_LAYER_MEDIA_TYPES, signal);
      opts.onProgress(5);

      const ratioBound = layer.size * WEIGHTS_UNCOMPRESSED_RATIO;
      const limit = Math.min(ratioBound, opts.maxUncompressedBytes ?? ratioBound);

      async function* tracked(): AsyncGenerator<Uint8Array, void, undefined> {
        const chunks = client.blobChunks(ref, layer, signal, (received, total) => {
          opts.onProgress(Math.min(79, 1 + Math.floor((received / total) * 78)));
        });
        for await (const chunk of chunks) yield chunk;
        // Bytes done: everything after this point is the EXTRACTING band of the status.
        opts.onProgress(80);
      }

      const { entries, bytes } = await extractWeightsLayer(
        tracked(),
        opts.stagingDir,
        { maxEntries: MAX_WEIGHTS_ENTRIES, maxUncompressedBytes: limit },
        signal,
      );
      opts.onProgress(99);
      return { digest: layer.digest, entries, bytes };
    } catch (error) {
      // Timeout and cancel are distinguished by the abort reason's identity (see
      // weights-placement.ts): the timeout aborts with the `timed out after …` Error, the job
      // cancel with its own marker.
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error('Weights artifact pull aborted');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
