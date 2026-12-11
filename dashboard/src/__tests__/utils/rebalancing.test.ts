import { describe, expect, it } from 'vitest';
import {
  ConflictReason,
  PressuredDeviceRemedy,
  RebalanceConflictReason,
  RebalanceRecommendationStatus,
} from '@sardeenz/types';
import i18n from '../../i18n';
import { ApiError, type ClusterMemory, type RebalanceRecommendation } from '../../api/client';
import {
  orderRecommendations,
  recommendationErrorMessage,
  unmeasuredWorkerIds,
  usedPercent,
} from '../../utils/rebalancing';
import { getRecommendationStatusColor, getRemedyColor } from '../../utils/state-colors';

function rec(id: string, status: RebalanceRecommendationStatus): RebalanceRecommendation {
  return { id, status } as RebalanceRecommendation;
}

describe('orderRecommendations', () => {
  it('puts PROPOSED/APPLYING first and keeps server order within groups', () => {
    const S = RebalanceRecommendationStatus;
    const ordered = orderRecommendations([
      rec('a', S.APPLIED),
      rec('b', S.PROPOSED),
      rec('c', S.DISMISSED),
      rec('d', S.APPLYING),
      rec('e', S.FAILED),
    ]);
    expect(ordered.map((r) => r.id)).toEqual(['b', 'd', 'a', 'c', 'e']);
  });
});

describe('usedPercent', () => {
  it('computes, guards a zero total and clamps', () => {
    expect(usedPercent(50, 200)).toBe(25);
    expect(usedPercent(10, 0)).toBe(0);
    expect(usedPercent(300, 200)).toBe(100);
  });
});

describe('unmeasuredWorkerIds', () => {
  it('excludes nvml, includes simulated and absent, tolerates undefined', () => {
    const memory = {
      workers: [
        { workerId: 'a', devices: [], memorySource: 'nvml' },
        { workerId: 'b', devices: [], memorySource: 'simulated' },
        { workerId: 'c', devices: [] },
      ],
    } as unknown as ClusterMemory;
    expect(unmeasuredWorkerIds(memory)).toEqual(['b', 'c']);
    expect(unmeasuredWorkerIds(undefined)).toEqual([]);
  });
});

describe('recommendationErrorMessage', () => {
  it.each([...Object.values(ConflictReason), ...Object.values(RebalanceConflictReason)])(
    'maps the 409 reason %s',
    (reason) => {
      expect(i18n.exists(`rebalancing:errors.conflict.${reason}`)).toBe(true);
      const err = new ApiError(409, 'x', 'INVALID_STATE', { reason });
      expect(recommendationErrorMessage(err)).toEqual({ key: `errors.conflict.${reason}` });
    },
  );

  it('falls back for an unknown or missing 409 reason', () => {
    expect(
      recommendationErrorMessage(new ApiError(409, 'x', 'INVALID_STATE', { reason: 'new-one' })),
    ).toEqual({ key: 'errors.conflict.unknown' });
    expect(recommendationErrorMessage(new ApiError(409, 'x'))).toEqual({
      key: 'errors.conflict.unknown',
    });
  });

  it('maps 404, 503 NOT_LEADER, 503 PLACEMENT_FAILED, 400, 403 and plain errors', () => {
    expect(recommendationErrorMessage(new ApiError(404, 'x')).key).toBe('errors.notFound');
    expect(recommendationErrorMessage(new ApiError(503, 'x', 'NOT_LEADER')).key).toBe(
      'errors.notLeader',
    );
    expect(recommendationErrorMessage(new ApiError(503, 'x', 'PLACEMENT_FAILED')).key).toBe(
      'errors.placementFailed',
    );
    expect(recommendationErrorMessage(new ApiError(400, 'bad target'))).toEqual({
      key: 'errors.invalidTarget',
      values: { message: 'bad target' },
    });
    expect(recommendationErrorMessage(new ApiError(403, 'x')).key).toBe(
      'common:auth.readOnlyAction',
    );
    expect(recommendationErrorMessage(new Error('boom'))).toEqual({
      key: 'errors.generic',
      values: { message: 'boom' },
    });
  });
});

describe('state colours', () => {
  it('cover every recommendation status and remedy', () => {
    for (const s of Object.values(RebalanceRecommendationStatus)) {
      expect(getRecommendationStatusColor(s)).toBeTruthy();
    }
    expect(getRecommendationStatusColor(RebalanceRecommendationStatus.FAILED)).toBe('red');
    for (const r of Object.values(PressuredDeviceRemedy)) {
      expect(getRemedyColor(r)).toBeTruthy();
    }
    expect(getRemedyColor(PressuredDeviceRemedy.no_target)).toBe('orange');
  });
});
