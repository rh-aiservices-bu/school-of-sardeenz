/**
 * REBALANCE_STATE_CHANGED is a change signal: the live SSE connection refetches the rebalancing
 * status (ADR-045), and unrelated events leave it alone.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api, type RebalanceRecommendation, type RebalancingStatus } from '../../api/client';
import { useEventStreamConnection } from '../../hooks/useEventStream';
import {
  REBALANCING_QUERY_KEY,
  useApplyRecommendation,
  useRebalancing,
} from '../../hooks/useRebalancing';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return { ...actual, api: { rebalancing: { get: vi.fn(), apply: vi.fn() } } };
});

class MockEventSource {
  static instances: MockEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  close = vi.fn();
  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }
  triggerMessage(data: unknown) {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) }));
  }
}

function Harness() {
  useEventStreamConnection();
  useRebalancing();
  return null;
}

const STATUS = { recommendations: [], pressuredDevices: [] } as unknown as RebalancingStatus;

describe('useRebalancing over SSE', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal('EventSource', MockEventSource);
    vi.mocked(api.rebalancing.get).mockReset().mockResolvedValue(STATUS);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function mount() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(api.rebalancing.get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(MockEventSource.instances.length).toBeGreaterThan(0));
    return MockEventSource.instances[0];
  }

  it('refetches the status on REBALANCE_STATE_CHANGED', async () => {
    const es = await mount();
    act(() => {
      es.triggerMessage({
        type: 'REBALANCE_STATE_CHANGED',
        timestamp: new Date().toISOString(),
        data: { reason: 'recommendation-updated', recommendationId: 'r1' },
      });
    });
    await waitFor(() => expect(api.rebalancing.get).toHaveBeenCalledTimes(2));
  });

  it('does not refetch it for an unrelated event', async () => {
    const es = await mount();
    act(() => {
      es.triggerMessage({ type: 'CATALOG_REFRESHED', timestamp: new Date().toISOString() });
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(api.rebalancing.get).toHaveBeenCalledTimes(1);
  });
});

/**
 * The mutation writes the server-returned record into the cached status on success. With no
 * `useRebalancing` observer mounted, `onSettled`'s invalidation cannot refetch, so the cache write
 * is the only way the row can become APPLYING here.
 */
describe('useApplyRecommendation cache write', () => {
  beforeEach(() => {
    vi.mocked(api.rebalancing.get).mockReset();
    vi.mocked(api.rebalancing.apply).mockReset();
  });

  it('swaps the applied record into the cached status without a refetch', async () => {
    const proposed = { id: 'r1', status: 'PROPOSED' } as unknown as RebalanceRecommendation;
    const applying = { id: 'r1', status: 'APPLYING' } as unknown as RebalanceRecommendation;
    vi.mocked(api.rebalancing.apply).mockResolvedValue(applying);
    // Never resolves: a refetch that happened anyway could not supply the APPLYING row.
    vi.mocked(api.rebalancing.get).mockReturnValue(new Promise<RebalancingStatus>(() => {}));

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(REBALANCING_QUERY_KEY, { recommendations: [proposed] });

    let run: ((id: string) => void) | undefined;
    function ApplyOnly() {
      const { mutate } = useApplyRecommendation();
      run = (id) => mutate(id);
      return null;
    }
    render(
      <QueryClientProvider client={client}>
        <ApplyOnly />
      </QueryClientProvider>,
    );

    await act(async () => {
      run?.(proposed.id);
      await Promise.resolve();
    });
    await waitFor(() => {
      const cached = client.getQueryData<RebalancingStatus>(REBALANCING_QUERY_KEY);
      expect(cached?.recommendations).toHaveLength(1);
      expect(cached?.recommendations[0]).toMatchObject({ id: 'r1', status: 'APPLYING' });
    });
    expect(api.rebalancing.get).not.toHaveBeenCalled();
  });
});
