import { spawn } from 'node:child_process';
import { open, writeFile } from 'node:fs/promises';
import { fetch } from 'undici';
import type { CatalogEntry } from './catalog-service.js';
import {
  parseOrasReference,
  RegistryClient,
  SIF_LAYER_MEDIA_TYPES,
  type FetchFn,
} from './oci-registry.js';

export type { FetchFn } from './oci-registry.js';

// A SifImporter leaves a valid SIF at `tmpPath` (the caller renames it atomically onto the module
// store). Pluggable so the control plane stays runtime-agnostic: OrasImporter for real deployments
// (K8s or Podman/VM), StubImporter for local dev/CI where apptainer isn't installed.
export interface ImportOptions {
  tmpPath: string;
  onProgress: (percentComplete: number) => void;
}

export interface SifImporter {
  readonly kind: 'stub' | 'oras';
  import(entry: CatalogEntry, opts: ImportOptions): Promise<void>;
}

// --- dev/CI stub: writes a placeholder file so imported-state is observable without apptainer ----
export class StubImporter implements SifImporter {
  readonly kind = 'stub';

  constructor(
    private readonly delayMs = 200,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
  ) {}

  async import(entry: CatalogEntry, opts: ImportOptions): Promise<void> {
    opts.onProgress(10);
    await this.sleep(this.delayMs);
    opts.onProgress(70);
    await writeFile(
      opts.tmpPath,
      `SARDEENZ-DEV-STUB-SIF\nimage=${entry.image}\nsif=${entry.sifName}\n`,
    );
    opts.onProgress(100);
  }
}

// Production imports resolve the digest-pinned OCI manifest and stream its single SIF layer
// directly to the module-store temporary path. This gives us structured byte progress and avoids
// Apptainer's opaque two-step download-to-/tmp then copy-to-destination behavior. Apptainer remains
// responsible for optional SIF signature verification after the layer digest has been checked.
export type RunResult = { code: number; stderr: string };
export type RunFn = (command: string, args: string[], timeoutMs?: number) => Promise<RunResult>;

const DEFAULT_RUN_TIMEOUT_MS = 30 * 60 * 1000;

const defaultRun: RunFn = (command, args, timeoutMs = DEFAULT_RUN_TIMEOUT_MS) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
      finish({ code: -1, stderr: `${stderr}\ntimed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref();
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });
    child.once('error', (err) => finish({ code: -1, stderr: err.message }));
    child.once('exit', (code) => finish({ code: code ?? -1, stderr }));
  });

export interface OrasImporterConfig {
  apptainerBin: string;
  verifySif: boolean;
  pullTimeoutMs?: number;
  registryAuthFile?: string;
}

export class OrasImporter implements SifImporter {
  readonly kind = 'oras';
  private readonly client: RegistryClient;

  constructor(
    private readonly config: OrasImporterConfig,
    private readonly run: RunFn = defaultRun,
    fetchFn: FetchFn = fetch,
  ) {
    this.client = new RegistryClient(config.registryAuthFile, fetchFn);
  }

  async import(entry: CatalogEntry, opts: ImportOptions): Promise<void> {
    const ref = parseOrasReference(entry.image);
    const controller = new AbortController();
    const timeoutMs = this.config.pullTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    const timer = setTimeout(
      () => controller.abort(new Error(`timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref();
    try {
      opts.onProgress(1);
      const layer = await this.client.resolveLayer(ref, SIF_LAYER_MEDIA_TYPES, controller.signal);
      opts.onProgress(5);
      const handle = await open(opts.tmpPath, 'wx', 0o600);
      try {
        let lastProgress = 5;
        const chunks = this.client.blobChunks(ref, layer, controller.signal, (received, total) => {
          const percent = Math.min(79, 5 + Math.floor((received / total) * 75));
          if (percent > lastProgress) {
            lastProgress = percent;
            opts.onProgress(percent);
          }
        });
        for await (const chunk of chunks) {
          await handle.write(chunk);
        }
      } finally {
        await handle.close();
      }
      opts.onProgress(80);
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`OCI pull timed out after ${timeoutMs}ms`, { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (this.config.verifySif) {
      const verify = await this.run(
        this.config.apptainerBin,
        ['verify', opts.tmpPath],
        this.config.pullTimeoutMs,
      );
      if (verify.code !== 0) {
        throw new Error(
          `SIF signature verification failed (exit ${verify.code}): ${verify.stderr.trim()}`,
        );
      }
    }
    opts.onProgress(100);
  }
}
