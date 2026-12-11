import { readdir, realpath } from 'node:fs/promises';
import { isContainedIn } from '../utils/path-containment.js';
import { scanEntryNames } from './weights-browser.js';

/** Structured warn event; the route tests and the docs reference this literal. */
export const WEIGHTS_VALIDATION_SKIPPED_EVENT = 'weights-validation-skipped';
const DEFAULT_RETRY_DELAY_MS = 250;

export interface WeightsValidationLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface ValidateModelPathArgs {
  modelPath: string;
  weightsDir: string;
  /** false at start/add-instance: skip the marker check (existence + containment always run). */
  checkContents: boolean;
  /** allowUnsafeWeights === true: skip the marker check only, never absence or containment. */
  allowUnmarked: boolean;
  logger: WeightsValidationLogger;
  /** CephFS attribute-cache retry, milliseconds. Default 250; tests pass 0 or a small value. */
  retryDelayMs?: number;
}

export type ModelPathVerdict =
  { outcome: 'ok' } | { outcome: 'refused'; message: string } | { outcome: 'skipped' };

/**
 * Stateless, fs-touching courtesy check for a model path (ADR-032 amendment 1/2). Never throws;
 * a root the control plane cannot read fails open with one warn — the runner shim enforces.
 */
export async function validateModelPath(args: ValidateModelPathArgs): Promise<ModelPathVerdict> {
  const { modelPath, weightsDir, checkContents, allowUnmarked, logger } = args;
  const retryDelayMs = args.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  // 1. Root probe: strictness is scoped by what the control plane can actually see.
  let realRoot: string;
  try {
    realRoot = await realpath(weightsDir);
    await readdir(realRoot);
  } catch (err) {
    logger.warn(
      {
        event: WEIGHTS_VALIDATION_SKIPPED_EVENT,
        stage: 'root',
        weightsDir,
        modelPath,
        err: err instanceof Error ? err.message : String(err),
      },
      'weights path validation skipped: the weights root is not readable on the control plane (fail-open; the runner shim enforces)',
    );
    return { outcome: 'skipped' };
  }

  // 2. Resolve the candidate with one retry: a directory placed moments ago can still resolve
  // ENOENT on this client while CephFS attribute caches catch up.
  let realCandidate: string | undefined;
  for (let attempt = 0; attempt < 2 && realCandidate === undefined; attempt += 1) {
    try {
      realCandidate = await realpath(modelPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        logger.warn(
          {
            event: WEIGHTS_VALIDATION_SKIPPED_EVENT,
            stage: 'candidate',
            weightsDir,
            modelPath,
            err: err instanceof Error ? err.message : String(err),
          },
          'weights path validation skipped: the model path is not readable on the control plane (fail-open; the runner shim enforces)',
        );
        return { outcome: 'skipped' };
      }
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
  if (realCandidate === undefined) {
    return {
      outcome: 'refused',
      message: `modelPath does not exist inside the weights directory: ${modelPath}`,
    };
  }

  // 3. Real containment: a symlink inside the root that points outside it is refused here even
  // though the syntactic check passed. path-containment's contract excludes the root itself.
  if (!isContainedIn(realCandidate, realRoot)) {
    return {
      outcome: 'refused',
      message: `modelPath resolves outside the weights directory (real path: ${realCandidate})`,
    };
  }

  // 4. Start/add-instance mode: absence and containment above are the launch-time rules; markers
  // are deliberately authoring-time only.
  if (!checkContents) return { outcome: 'ok' };

  // 5. Marker check from the directory's own immediate listing — a nested marker does not count.
  let immediate;
  try {
    immediate = await readdir(realCandidate, { withFileTypes: true });
  } catch (err) {
    logger.warn(
      {
        event: WEIGHTS_VALIDATION_SKIPPED_EVENT,
        stage: 'candidate',
        weightsDir,
        modelPath,
        err: err instanceof Error ? err.message : String(err),
      },
      'weights path validation skipped: the model path is not readable on the control plane (fail-open; the runner shim enforces)',
    );
    return { outcome: 'skipped' };
  }
  if (scanEntryNames(immediate.map((d) => ({ name: d.name, isFile: d.isFile() }))).isModelDir) {
    return { outcome: 'ok' };
  }

  // 6. allowUnsafeWeights is decision 4's persisted "I accept this directory" — markers only.
  if (allowUnmarked) return { outcome: 'ok' };

  // 7. Refusal. No pickle extension appears here: that is the separate #336 refusal.
  return {
    outcome: 'refused',
    message:
      'modelPath does not contain model weights (expected config.json, model-settings.json, ' +
      'tokenizer.json, tokenizer.model, *.index.json, or one of .safetensors, .gguf, .onnx, ' +
      '.msgpack, .h5, .keras, .npy, .npz, .bst); deploy with allowUnsafeWeights if your runner ' +
      'supports this layout',
  };
}
