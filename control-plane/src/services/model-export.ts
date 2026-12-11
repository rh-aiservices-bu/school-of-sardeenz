import {
  ModelExportDocumentKind,
  ModelExportDocumentVersion,
  type ControlPlaneComponents,
} from '@sardeenz/types';
import { stringify } from 'yaml';

import type { ModelRecord } from './model-repository.js';

export type ModelExportDocument = ControlPlaneComponents['schemas']['ModelExportDocument'];
export type ModelExportEntry = ControlPlaneComponents['schemas']['ModelExportEntry'];

export const EXPORT_KIND = ModelExportDocumentKind.SardeenzModelList;
export const EXPORT_VERSION = ModelExportDocumentVersion.Value1;
export type ExportFormat = 'yaml' | 'json';

/**
 * Build the portable document from the model records. One entry per record, in `findAll` order;
 * lifecycle state, instances, placement, measured memory and timestamps never enter it.
 */
export function buildModelExportDocument(records: ModelRecord[], now: Date): ModelExportDocument {
  return {
    kind: EXPORT_KIND,
    version: EXPORT_VERSION,
    exportedAt: now.toISOString(),
    models: records.map(toEntry),
  };
}

/**
 * Absent optional values stay absent (never `null`) so the file reads cleanly and a hand edit is
 * unambiguous. `tensorParallel: 1`, `false` for the opt-in flags and `true` for `allowAutoMove` are
 * the deploy defaults and are omitted; the import parser normalizes them back.
 */
function toEntry(record: ModelRecord): ModelExportEntry {
  return {
    modelName: record.name,
    runnerType: record.runnerType,
    modelPath: record.modelPath,
    // A legacy row may carry NULL; the route logs one warn per such row and an import rejects the
    // entry (the deploy rule is requiredMemory > 0).
    requiredMemory: record.requiredMemory ?? 0,
    ...(record.displayName !== null ? { displayName: record.displayName } : {}),
    ...(record.servedModelName !== null ? { servedModelName: record.servedModelName } : {}),
    ...(record.deviceType !== null ? { deviceType: record.deviceType } : {}),
    ...(record.tensorParallel !== 1 ? { tensorParallel: record.tensorParallel } : {}),
    ...(record.engineConfig !== null ? { engineConfig: record.engineConfig } : {}),
    ...(record.engineArgs !== null ? { engineArgs: record.engineArgs } : {}),
    ...(record.runtimeModule !== null ? { runtimeModule: record.runtimeModule } : {}),
    ...(record.pinned ? { pinned: true } : {}),
    ...(record.allowCoLocation ? { allowCoLocation: true } : {}),
    ...(record.allowUnsafeWeights ? { allowUnsafeWeights: true } : {}),
    ...(record.allowAutoMove ? {} : { allowAutoMove: false }),
  };
}

export function serializeModelExportDocument(
  doc: ModelExportDocument,
  format: ExportFormat,
): string {
  return format === 'yaml' ? stringify(doc, { lineWidth: 0 }) : JSON.stringify(doc, null, 2);
}
