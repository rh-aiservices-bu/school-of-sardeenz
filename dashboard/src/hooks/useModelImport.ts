import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ModelImportState } from '@sardeenz/types';

import { api } from '../api/client';
import type { ExportFormat, ModelImportRequest } from '../api/client';

export const IMPORT_REFETCH_MS = 2_000;

export const TERMINAL_IMPORT_STATES: ReadonlySet<ModelImportState> = new Set([
  ModelImportState.SUCCEEDED,
  ModelImportState.PARTIAL,
  ModelImportState.FAILED,
  ModelImportState.INTERRUPTED,
]);

/** Poll every 2 s only while a job is RUNNING; a terminal (or absent) state never polls again. */
export function importRefetchInterval(state: ModelImportState | undefined): number | false {
  return state === ModelImportState.RUNNING ? IMPORT_REFETCH_MS : false;
}

export function useModelImports() {
  return useQuery({
    queryKey: ['models', 'imports'],
    queryFn: ({ signal }) => api.models.listImports(signal),
    refetchInterval: (query) =>
      query.state.data?.imports.some((row) => row.state === ModelImportState.RUNNING)
        ? IMPORT_REFETCH_MS
        : false,
  });
}

export function useModelImport(importId: string) {
  return useQuery({
    queryKey: ['models', 'imports', importId],
    queryFn: ({ signal }) => api.models.getImport(importId, signal),
    enabled: importId !== '',
    refetchInterval: (query) => importRefetchInterval(query.state.data?.state),
  });
}

export function useStartModelImport() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ModelImportRequest) => api.models.startImport(body),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['models', 'imports'] });
    },
  });
}

/** Returns the document text (and its content type) for the export menu to download. */
export function useExportModels() {
  return useMutation({
    mutationFn: (format: ExportFormat) => api.models.exportDocument(format),
  });
}
