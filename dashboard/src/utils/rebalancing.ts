import { MemorySource, RebalanceRecommendationStatus } from '@sardeenz/types';
import i18n from '../i18n';
import { ApiError, type ClusterMemory, type RebalanceRecommendation } from '../api/client';

export const SYSTEM_REBALANCER_ACTOR = 'system:rebalancer';

export function isActiveRecommendation(r: RebalanceRecommendation): boolean {
  return (
    r.status === RebalanceRecommendationStatus.PROPOSED ||
    r.status === RebalanceRecommendationStatus.APPLYING
  );
}

/** PROPOSED/APPLYING first, then history; server order (newest first) kept inside each group. */
export function orderRecommendations(
  records: RebalanceRecommendation[],
): RebalanceRecommendation[] {
  return [
    ...records.filter(isActiveRecommendation),
    ...records.filter((r) => !isActiveRecommendation(r)),
  ];
}

/** Integer-safe percent for the meter: 0 when total is 0, clamped to [0, 100]. */
export function usedPercent(usedBytes: number, totalBytes: number): number {
  if (!(totalBytes > 0)) return 0;
  return Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 100)));
}

/** Workers the balancer cannot see: memorySource !== 'nvml' (absent = unknown = not measured). */
export function unmeasuredWorkerIds(memory: ClusterMemory | undefined): string[] {
  return (memory?.workers ?? [])
    .filter((w) => w.memorySource !== MemorySource.nvml)
    .map((w) => w.workerId);
}

/** i18n key (in the `rebalancing` namespace) + values for a failed apply/dismiss. */
export function recommendationErrorMessage(err: unknown): {
  key: string;
  values?: Record<string, string>;
} {
  if (err instanceof ApiError) {
    if (err.status === 409) {
      const reason = err.details?.['reason'];
      if (typeof reason === 'string' && i18n.exists(`rebalancing:errors.conflict.${reason}`)) {
        return { key: `errors.conflict.${reason}` };
      }
      return { key: 'errors.conflict.unknown' };
    }
    if (err.status === 404) return { key: 'errors.notFound' };
    if (err.status === 503 && err.code === 'NOT_LEADER') return { key: 'errors.notLeader' };
    if (err.status === 503 && err.code === 'PLACEMENT_FAILED') {
      return { key: 'errors.placementFailed' };
    }
    if (err.status === 400)
      return { key: 'errors.invalidTarget', values: { message: err.message } };
    if (err.status === 403) return { key: 'common:auth.readOnlyAction' };
  }
  return {
    key: 'errors.generic',
    values: { message: err instanceof Error ? err.message : String(err) },
  };
}
