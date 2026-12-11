import {
  PressuredDeviceRemedy,
  RebalanceRecommendationMode,
  RebalanceRecommendationStatus,
  RebalanceSignal,
  RebalancingMode,
  RebalancingSettingsSource,
  RebalancingStatusPolicy,
} from '@sardeenz/types';
import type { MockRebalanceRecommendation, MockRebalancingStatus } from '../mocks/control-plane.js';

export const PROPOSED_ID = '11111111-1111-4111-8111-111111111111';
export const APPLIED_ID = '22222222-2222-4222-8222-222222222222';
const GIB = 1024 ** 3;

export function recommendation(
  overrides: Partial<MockRebalanceRecommendation> = {},
): MockRebalanceRecommendation {
  return {
    id: PROPOSED_ID,
    status: RebalanceRecommendationStatus.PROPOSED,
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    mode: RebalanceRecommendationMode.advisory,
    trigger: {
      signal: RebalanceSignal.device_memory,
      workerId: 'worker-1',
      deviceIndex: 0,
      usedBytes: 76 * GIB,
      totalBytes: 80 * GIB,
      thresholdPercent: 80,
      releaseTargetPercent: 70,
    },
    modelName: 'llama-3',
    sourceInstanceId: 'llama-3-inst-1',
    footprintBytes: 20 * GIB,
    sufficient: true,
    target: { workerId: 'worker-2', deviceIndices: [1] },
    ...overrides,
  };
}

/** Advisory mode, one pressured device, one PROPOSED and one APPLIED recommendation. */
export function rebalancingFixture(): MockRebalancingStatus {
  return {
    settings: {
      mode: RebalancingMode.advisory,
      source: RebalancingSettingsSource.stored,
      updatedAt: '2026-12-01T09:00:00Z',
      updatedBy: 'alice',
    },
    policy: RebalancingStatusPolicy.pressure_relief,
    thresholds: {
      memoryThresholdPercent: 80,
      memoryReleaseTargetPercent: 70,
      poolThresholdPercent: 80,
      poolReleaseTargetPercent: 70,
      debounceTicks: 3,
    },
    breaker: { open: false, consecutiveFailures: 0 },
    pressuredDevices: [
      {
        workerId: 'worker-1',
        deviceIndex: 0,
        signal: RebalanceSignal.device_memory,
        usedBytes: 76 * GIB,
        totalBytes: 80 * GIB,
        since: '2026-12-01T09:50:00Z',
        remedy: PressuredDeviceRemedy.recommended,
        recommendationId: PROPOSED_ID,
      },
    ],
    recommendations: [
      recommendation(),
      recommendation({
        id: APPLIED_ID,
        status: RebalanceRecommendationStatus.APPLIED,
        createdAt: '2026-11-30T10:00:00Z',
        initiatedBy: 'alice',
      }),
    ],
  };
}
