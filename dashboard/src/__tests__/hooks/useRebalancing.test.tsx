/**
 * REBALANCE_STATE_CHANGED is a change signal: the live SSE connection refetches the rebalancing
 * status (ADR-045), and unrelated events leave it alone.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { api, type RebalancingStatus } from '../../api/client';
import { useEventStreamConnection } from '../../hooks/useEventStream';
import { useRebalancing } from '../../hooks/useRebalancing';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return { ...actual, api: { rebalancing: { get: vi.fn() } } };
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
