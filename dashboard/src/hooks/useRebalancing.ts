import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { RebalancingMode } from '@sardeenz/types';
import { api, type RebalanceRecommendation, type RebalancingStatus } from '../api/client';
import { useEventStreamStatus } from './useEventStream';

export const REBALANCING_QUERY_KEY = ['rebalancing'] as const;

/** Swap one server-returned record into the cached status (no optimistic writes). */
function replaceRecommendation(queryClient: QueryClient, record: RebalanceRecommendation) {
  queryClient.setQueryData<RebalancingStatus>(REBALANCING_QUERY_KEY, (old) =>
    old
      ? {
          ...old,
          recommendations: old.recommendations.map((r) => (r.id === record.id ? record : r)),
        }
      : old,
  );
}

export function useRebalancing() {
  const sseStatus = useEventStreamStatus();
  return useQuery({
    queryKey: REBALANCING_QUERY_KEY,
    queryFn: ({ signal }) => api.rebalancing.get(signal),
    // Changes arrive as REBALANCE_STATE_CHANGED (useEventStream); the poll keeps the measured
    // used/total figures of open episodes fresh and covers a degraded stream.
    refetchInterval: sseStatus === 'degraded' ? 2_000 : 10_000,
  });
}

export function useSetRebalancingMode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (mode: RebalancingMode) => api.rebalancing.setMode(mode),
    onSuccess: (settings) => {
      queryClient.setQueryData<RebalancingStatus>(REBALANCING_QUERY_KEY, (old) =>
        old ? { ...old, settings } : old,
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: REBALANCING_QUERY_KEY });
    },
  });
}

export function useApplyRecommendation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.rebalancing.apply(id),
    onSuccess: (record) => {
      replaceRecommendation(queryClient, record);
    },
    // Settled (not success) so a 409 also refetches the authoritative state.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: REBALANCING_QUERY_KEY });
      void queryClient.invalidateQueries({ queryKey: ['models'] });
    },
  });
}

export function useDismissRecommendation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.rebalancing.dismiss(id),
    onSuccess: (record) => {
      replaceRecommendation(queryClient, record);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: REBALANCING_QUERY_KEY });
    },
  });
}
