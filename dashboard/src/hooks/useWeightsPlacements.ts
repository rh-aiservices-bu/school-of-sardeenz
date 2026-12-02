import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { WeightsPlacementState } from '@sardeenz/types';
import { api } from '../api/client';
import type { WeightsPlacementRequest, WeightsPlacementStatus } from '../api/client';
import { useEventStreamStatus, type ConnectionStatus } from './useEventStream';

// A placement that has not reached a terminal state yet (PULLING or EXTRACTING).
export function isPlacementActive(state: WeightsPlacementState | undefined): boolean {
  return state === WeightsPlacementState.PULLING || state === WeightsPlacementState.EXTRACTING;
}

// A degraded stream polls steadily whatever the rows say; otherwise poll only while a placement
// is actually moving, and not at all once everything is terminal.
export function placementRefetchInterval(
  status: ConnectionStatus,
  rows: WeightsPlacementStatus[],
): number | false {
  if (status === 'degraded') return 5_000;
  return rows.some((row) => isPlacementActive(row.state)) ? 2_000 : false;
}

// In-flight plus recent terminal placements. Progress arrives via the SSE stream
// (WEIGHTS_PLACEMENT_* events invalidate ['weights','placements'] in useEventStream), so while
// SSE is healthy we poll only while something is actually moving; a degraded stream falls back
// to a steady poll (the useCatalog rule).
export function useWeightsPlacements() {
  const sseStatus = useEventStreamStatus();
  return useQuery({
    queryKey: ['weights', 'placements'],
    queryFn: ({ signal }) => api.weights.placements.list(signal),
    refetchInterval: (query) => placementRefetchInterval(sseStatus, query.state.data ?? []),
  });
}

// A placed directory changes the weights listing, so the table refreshes on settle too.
export function useStartWeightsPlacement() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: WeightsPlacementRequest) => api.weights.placements.start(body),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['weights', 'placements'] });
      void queryClient.invalidateQueries({ queryKey: ['weights'] });
    },
  });
}

export function useCancelWeightsPlacement() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.weights.placements.cancel(id),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['weights', 'placements'] });
      void queryClient.invalidateQueries({ queryKey: ['weights'] });
    },
  });
}

// The `.sardeenz-weights.json` sidecar of one directory. Disabled until the details modal opens;
// a 404 means "no provenance recorded" (the caller renders it as a state, not an error), so it
// is never retried.
export function useWeightsProvenance(relativePath: string, enabled: boolean) {
  return useQuery({
    queryKey: ['weights', 'provenance', relativePath],
    queryFn: ({ signal }) => api.weights.provenance(relativePath, signal),
    enabled,
    retry: false,
    staleTime: 30_000,
  });
}
