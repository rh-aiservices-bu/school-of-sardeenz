/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { ModelImportMode } from '@sardeenz/types';
import { parse as parseYaml } from 'yaml';

import type { ImportValidationError } from '../errors.js';
import { MODEL_NAME_PATTERN } from '../utils/model-name.js';

/** A clean, normalized document entry — spread straight into `modelRepository.create`. */
export interface NormalizedImportEntry {
  modelName: string;
  runnerType: string;
  modelPath: string;
  requiredMemory: number;
  tensorParallel: number;
  pinned: boolean;
  allowCoLocation: boolean;
  allowUnsafeWeights: boolean;
  allowAutoMove: boolean;
  displayName?: string;
  servedModelName?: string;
  deviceType?: string;
  engineConfig?: Record<string, unknown>;
  engineArgs?: string[];
  runtimeModule?: string;
}

export type ParsedImportDocument =
  | { ok: true; entries: NormalizedImportEntry[] }
  | {
      ok: false;
      reason: 'unparseable' | 'too-large' | 'too-many-models' | 'invalid';
      errors: ImportValidationError[];
    };

export const IMPORT_KIND = 'SardeenzModelList';
export const IMPORT_VERSION = 1;

// Mirrors the deploy route's caps (routes/models.ts): engineArgs sanity caps, runtimeModule
// pattern, servedModelName pattern, displayName length.
const RUNTIME_MODULE_PATTERN = /^[A-Za-z0-9_.-]+$/;
const SERVED_MODEL_NAME_PATTERN = MODEL_NAME_PATTERN;
const MAX_ENGINE_ARGS_COUNT = 128;
const MAX_ENGINE_ARG_LENGTH = 512;
const MAX_REPORTED_ERRORS = 50;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Parse and structurally validate one export document. Pure: no I/O, no filesystem, no Redis.
 * Collects every entry error (capped at 50) instead of failing fast; the route runs the
 * filesystem-only checks (weights containment/refusal/markers) afterwards, and only when this
 * pass is clean.
 */
export function parseModelImportDocument(
  raw: string,
  limits: { maxModels: number; maxBytes: number; mode: ModelImportMode },
): ParsedImportDocument {
  // Never parse an over-size payload: the cap bounds the parser's own work. The cap is UTF-8
  // bytes — `raw.length` counts UTF-16 code units, which would admit a multibyte document the
  // dashboard (`File.size`) and the contract's byte cap reject.
  if (Buffer.byteLength(raw, 'utf8') > limits.maxBytes) {
    return {
      ok: false,
      reason: 'too-large',
      errors: [
        { index: -1, field: 'document', message: `document exceeds ${limits.maxBytes} bytes` },
      ],
    };
  }

  let root: unknown;
  try {
    root = parseYaml(raw, { maxAliasCount: 100 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: 'unparseable',
      errors: [{ index: -1, message: message.split('\n')[0] ?? message }],
    };
  }

  if (!isObject(root)) {
    return {
      ok: false,
      reason: 'invalid',
      errors: [{ index: -1, field: 'kind', message: `document root must be an object` }],
    };
  }

  const headerErrors: ImportValidationError[] = [];
  if (root['kind'] !== IMPORT_KIND) {
    headerErrors.push({
      index: -1,
      field: 'kind',
      message: `kind must be ${IMPORT_KIND}`,
    });
  }
  if (root['version'] !== IMPORT_VERSION) {
    headerErrors.push({
      index: -1,
      field: 'version',
      message: `version must be ${IMPORT_VERSION}`,
    });
  }
  if (headerErrors.length > 0) return { ok: false, reason: 'invalid', errors: headerErrors };

  const models = root['models'];
  if (!Array.isArray(models)) {
    return {
      ok: false,
      reason: 'invalid',
      errors: [{ index: -1, field: 'models', message: 'models must be an array' }],
    };
  }
  if (models.length > limits.maxModels) {
    return {
      ok: false,
      reason: 'too-many-models',
      errors: [
        {
          index: -1,
          field: 'models',
          message: `document contains ${models.length} models; the maximum is ${limits.maxModels}`,
        },
      ],
    };
  }
  if (models.length === 0 && limits.mode === ModelImportMode.MERGE) {
    return {
      ok: false,
      reason: 'invalid',
      errors: [{ index: -1, field: 'models', message: 'document contains no models' }],
    };
  }

  const errors: ImportValidationError[] = [];
  const entries: NormalizedImportEntry[] = [];
  const seenNames = new Set<string>();

  for (let index = 0; index < models.length; index++) {
    if (errors.length >= MAX_REPORTED_ERRORS) break;
    const modelValue = models[index];
    const entry = normalizeEntry(modelValue, index, seenNames, errors);
    if (entry) entries.push(entry);
  }

  if (errors.length > 0) {
    return { ok: false, reason: 'invalid', errors: errors.slice(0, MAX_REPORTED_ERRORS) };
  }
  return { ok: true, entries };
}

/**
 * Validate one entry, appending every field failure to `errors`. Returns the normalized entry
 * only when it contributes no error; `seenNames` tracks duplicates across the document.
 */
function normalizeEntry(
  value: unknown,
  index: number,
  seenNames: Set<string>,
  errors: ImportValidationError[],
): NormalizedImportEntry | undefined {
  if (!isObject(value)) {
    errors.push({ index, field: 'entry', message: 'each model entry must be an object' });
    return undefined;
  }

  const before = errors.length;
  const modelName = value['modelName'];
  let cleanName: string | undefined;
  if (typeof modelName !== 'string' || !MODEL_NAME_PATTERN.test(modelName)) {
    errors.push({
      index,
      field: 'modelName',
      message: 'modelName must match ^[A-Za-z0-9._/-]{1,200}$',
    });
  } else if (seenNames.has(modelName)) {
    errors.push({
      index,
      modelName,
      field: 'modelName',
      message: 'duplicate modelName in document',
    });
  } else {
    cleanName = modelName;
    seenNames.add(modelName);
  }

  const runnerType = value['runnerType'];
  if (typeof runnerType !== 'string' || runnerType.length === 0) {
    errors.push({
      index,
      modelName: cleanName,
      field: 'runnerType',
      message: 'runnerType is required',
    });
  }

  const modelPath = value['modelPath'];
  if (typeof modelPath !== 'string' || modelPath.length === 0) {
    errors.push({
      index,
      modelName: cleanName,
      field: 'modelPath',
      message: 'modelPath is required',
    });
  }

  const requiredMemory = value['requiredMemory'];
  if (
    typeof requiredMemory !== 'number' ||
    !Number.isFinite(requiredMemory) ||
    requiredMemory <= 0
  ) {
    errors.push({
      index,
      modelName: cleanName,
      field: 'requiredMemory',
      message: 'requiredMemory must be a positive number',
    });
  }

  const tensorParallel = value['tensorParallel'];
  if (
    tensorParallel !== undefined &&
    (typeof tensorParallel !== 'number' || !Number.isInteger(tensorParallel) || tensorParallel < 1)
  ) {
    errors.push({
      index,
      modelName: cleanName,
      field: 'tensorParallel',
      message: 'tensorParallel must be a positive integer',
    });
  }

  let displayName: string | undefined;
  if (value['displayName'] !== undefined) {
    if (typeof value['displayName'] !== 'string') {
      errors.push({
        index,
        modelName: cleanName,
        field: 'displayName',
        message: 'displayName must be a string',
      });
    } else {
      const trimmed = value['displayName'].trim();
      if (trimmed.length === 0 || trimmed.length > 200) {
        errors.push({
          index,
          modelName: cleanName,
          field: 'displayName',
          message: 'displayName must be 1–200 characters when provided',
        });
      } else {
        displayName = trimmed;
      }
    }
  }

  const servedModelName = value['servedModelName'];
  if (
    servedModelName !== undefined &&
    (typeof servedModelName !== 'string' || !SERVED_MODEL_NAME_PATTERN.test(servedModelName))
  ) {
    errors.push({
      index,
      modelName: cleanName,
      field: 'servedModelName',
      message: 'servedModelName must match ^[A-Za-z0-9._/-]{1,200}$',
    });
  }

  const runtimeModule = value['runtimeModule'];
  if (
    runtimeModule !== undefined &&
    (typeof runtimeModule !== 'string' || !RUNTIME_MODULE_PATTERN.test(runtimeModule))
  ) {
    errors.push({
      index,
      modelName: cleanName,
      field: 'runtimeModule',
      message: 'runtimeModule must match ^[A-Za-z0-9_.-]+$ (e.g. "vllm-0.21")',
    });
  }

  const engineArgs = value['engineArgs'];
  if (engineArgs !== undefined) {
    if (!Array.isArray(engineArgs) || engineArgs.some((a) => typeof a !== 'string')) {
      errors.push({
        index,
        modelName: cleanName,
        field: 'engineArgs',
        message: 'engineArgs must be an array of strings',
      });
    } else if (engineArgs.length > MAX_ENGINE_ARGS_COUNT) {
      errors.push({
        index,
        modelName: cleanName,
        field: 'engineArgs',
        message: `engineArgs must contain at most ${MAX_ENGINE_ARGS_COUNT} elements`,
      });
    } else if (engineArgs.some((a) => a.length > MAX_ENGINE_ARG_LENGTH)) {
      errors.push({
        index,
        modelName: cleanName,
        field: 'engineArgs',
        message: `each engineArgs element must be at most ${MAX_ENGINE_ARG_LENGTH} characters`,
      });
    }
  }

  const engineConfig = value['engineConfig'];
  if (engineConfig !== undefined && !isObject(engineConfig)) {
    errors.push({
      index,
      modelName: cleanName,
      field: 'engineConfig',
      message: 'engineConfig must be an object',
    });
  }

  for (const field of [
    'pinned',
    'allowCoLocation',
    'allowUnsafeWeights',
    'allowAutoMove',
  ] as const) {
    if (value[field] !== undefined && typeof value[field] !== 'boolean') {
      errors.push({ index, modelName: cleanName, field, message: `${field} must be a boolean` });
    }
  }

  const deviceType = value['deviceType'];
  if (deviceType !== undefined && typeof deviceType !== 'string') {
    errors.push({
      index,
      modelName: cleanName,
      field: 'deviceType',
      message: 'deviceType must be a string',
    });
  }

  if (errors.length !== before || cleanName === undefined) return undefined;

  return {
    modelName: cleanName,
    runnerType: runnerType as string,
    modelPath: modelPath as string,
    requiredMemory: requiredMemory as number,
    tensorParallel: (tensorParallel as number | undefined) ?? 1,
    pinned: (value['pinned'] as boolean | undefined) ?? false,
    allowCoLocation: (value['allowCoLocation'] as boolean | undefined) ?? false,
    allowUnsafeWeights: (value['allowUnsafeWeights'] as boolean | undefined) ?? false,
    allowAutoMove: (value['allowAutoMove'] as boolean | undefined) ?? true,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(servedModelName !== undefined ? { servedModelName: servedModelName as string } : {}),
    ...(deviceType !== undefined ? { deviceType: deviceType as string } : {}),
    ...(engineConfig !== undefined
      ? { engineConfig: engineConfig as Record<string, unknown> }
      : {}),
    ...(engineArgs !== undefined ? { engineArgs: engineArgs as string[] } : {}),
    ...(runtimeModule !== undefined ? { runtimeModule: runtimeModule as string } : {}),
  };
}
