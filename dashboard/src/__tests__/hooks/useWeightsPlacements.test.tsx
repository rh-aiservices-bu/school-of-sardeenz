/**
 * The Weights placement poll policy (#385). Progress normally arrives over SSE, so the listing
 * only polls while a placement is moving — except with a degraded stream, where a steady 5 s poll
 * is the only thing keeping progress visible. The pure policy is asserted directly, then one
 * wiring case proves the hook hands the helper's result to react-query for the `degraded` status.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WeightsPlacementState } from '@sardeenz/types';
import { api } from '../../api/client';
import type { WeightsPlacementStatus } from '../../api/client';
import { EventStreamStatusContext } from '../../hooks/useEventStream';
import {
  placementRefetchInterval,
  useWeightsPlacements,
} from '../../hooks/useWeightsPlacements';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    api: {
      weights: {
        placements: {
          list: vi.fn(),
          start: vi.fn(),
          cancel: vi.fn(),
        },
      },
    },
  };
});

function placementRow(state: WeightsPlacementState): WeightsPlacementStatus {
  return {
    id: `placement-${state}`,
    name: 'model-x',
    reference: `oras://quay.io/example/model-x:1.0@sha256:${'a'.repeat(64)}`,
    state,
    percentComplete: 0,
    startedAt: '2026-12-01T10:00:00Z',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('placementRefetchInterval', () => {
  it('returns 5000 when the stream is degraded, whatever the rows are', () => {
    expect(placementRefetchInterval('degraded', [])).toBe(5000);
    expect(placementRefetchInterval('degraded', [placementRow(WeightsPlacementState.PULLING)])).toBe(
      5000,
    );
    expect(placementRefetchInterval('degraded', [placementRow(WeightsPlacementState.PLACED)])).toBe(
      5000,
    );
  });

  it('returns 2000 when connected and a placement is PULLING or EXTRACTING', () => {
    expect(
      placementRefetchInterval('connected', [placementRow(WeightsPlacementState.PULLING)]),
    ).toBe(2000);
    expect(
      placementRefetchInterval('connected', [placementRow(WeightsPlacementState.EXTRACTING)]),
    ).toBe(2000);
  });

  it('returns false when connected and no placement is active', () => {
    expect(placementRefetchInterval('connected', [])).toBe(false);
    expect(
      placementRefetchInterval('connected', [
        placementRow(WeightsPlacementState.PLACED),
        placementRow(WeightsPlacementState.FAILED),
        placementRow(WeightsPlacementState.CANCELLED),
      ]),
    ).toBe(false);
  });
});

describe('useWeightsPlacements wiring', () => {
  function Probe() {
    const { data } = useWeightsPlacements();
    return <div data-testid="probe">{data ? data.length : 'idle'}</div>;
  }

  function renderDegraded(children: ReactNode) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    render(
      <QueryClientProvider client={client}>
        <EventStreamStatusContext.Provider value="degraded">
          {children}
        </EventStreamStatusContext.Provider>
      </QueryClientProvider>,
    );
    return client;
  }

  it('drives the placements query with the degraded interval', async () => {
    vi.mocked(api.weights.placements.list).mockResolvedValue([]);
    const client = renderDegraded(<Probe />);

    await waitFor(() => expect(api.weights.placements.list).toHaveBeenCalled());

    const query = client.getQueryCache().find({ queryKey: ['weights', 'placements'] });
    if (!query) throw new Error('placements query was not created');
    expect(query.queryKey).toEqual(['weights', 'placements']);

    // `Query.options` is the core type (no observer options), so cast through `unknown`; the
    // option's union also contains `number | false`.
    const { refetchInterval } = query.options as unknown as {
      refetchInterval?: (q: {
        state: { data: WeightsPlacementStatus[] };
      }) => number | false | undefined;
    };
    expect(refetchInterval?.({ state: { data: [] } })).toBe(5000);
  });
});
