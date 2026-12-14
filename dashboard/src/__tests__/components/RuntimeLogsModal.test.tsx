// @vitest-environment jsdom
/**
 * Live runtime log view (#437 Part 2): the modal opens exactly one runtime-log EventSource while
 * open, renders streamed lines, and closes the stream when it closes — no standing load.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { ModelLifecycleState } from '@sardeenz/types';
import '../../i18n';
import { RuntimeLogsModal } from '../../components/RuntimeLogsModal';
import { modelLogsUrl } from '../../hooks/useModelLogs';
import { hasLiveRuntimeLogs } from '../../pages/Models/runtimeLogs';

class MockEventSource {
  static instances: MockEventSource[] = [];
  url: string;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private listeners: Record<string, ((event: MessageEvent) => void)[]> = {};
  close = vi.fn();

  constructor(url: string) {
    this.url = url;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: (event: MessageEvent) => void) {
    (this.listeners[type] ??= []).push(handler);
  }

  emit(type: string, data: unknown) {
    const payload = new MessageEvent('message', { data: JSON.stringify(data) });
    for (const handler of this.listeners[type] ?? []) handler(payload);
  }
}

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal('EventSource', MockEventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('modelLogsUrl', () => {
  it('addresses the startup and runtime streams of one instance, ids encoded', () => {
    expect(modelLogsUrl('meta/llama', 'inst/a', 'startup')).toBe(
      '/api/models/meta%2Fllama/instances/inst%2Fa/startup-logs',
    );
    expect(modelLogsUrl('meta/llama', 'inst/a', 'runtime')).toBe(
      '/api/models/meta%2Fllama/instances/inst%2Fa/runtime-logs',
    );
  });
});

describe('hasLiveRuntimeLogs', () => {
  it('offers the live view only for a placed instance whose runner is up after startup', () => {
    const placed = { workerId: 'worker-1' };
    expect(hasLiveRuntimeLogs({ ...placed, state: ModelLifecycleState.ACTIVE })).toBe(true);
    expect(hasLiveRuntimeLogs({ ...placed, state: ModelLifecycleState.SLEEPING })).toBe(true);
    expect(hasLiveRuntimeLogs({ ...placed, state: ModelLifecycleState.DRAINING })).toBe(true);
    expect(hasLiveRuntimeLogs({ ...placed, state: ModelLifecycleState.STARTING })).toBe(false);
    expect(hasLiveRuntimeLogs({ ...placed, state: ModelLifecycleState.ERROR })).toBe(false);
    expect(hasLiveRuntimeLogs({ ...placed, state: ModelLifecycleState.STOPPED })).toBe(false);
    expect(hasLiveRuntimeLogs({ workerId: null, state: ModelLifecycleState.ACTIVE })).toBe(false);
  });
});

describe('RuntimeLogsModal', () => {
  it('streams runtime lines while open and closes the stream when closed', () => {
    const { rerender } = render(
      <RuntimeLogsModal modelName="llama" instanceId="inst-a" isOpen onClose={() => {}} />,
    );

    expect(MockEventSource.instances).toHaveLength(1);
    const es = MockEventSource.instances[0];
    expect(es.url).toBe('/api/models/llama/instances/inst-a/runtime-logs');
    expect(screen.getByText('Live runner output')).toBeInTheDocument();

    act(() => {
      es.onopen?.(new Event('open'));
      es.emit('log', {
        ts: '2026-12-14T00:00:00.000Z',
        stream: 'stderr',
        content: 'torch.OutOfMemoryError: CUDA out of memory',
      });
    });
    expect(screen.getByText('torch.OutOfMemoryError: CUDA out of memory')).toBeInTheDocument();
    expect(screen.getByText('Connected')).toBeInTheDocument();

    rerender(
      <RuntimeLogsModal modelName="llama" instanceId="inst-a" isOpen={false} onClose={() => {}} />,
    );
    expect(es.close).toHaveBeenCalled();
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it('opens no stream while closed', () => {
    render(
      <RuntimeLogsModal modelName="llama" instanceId="inst-a" isOpen={false} onClose={() => {}} />,
    );
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it('shows the runner-stopped state on an end frame and does not reconnect', () => {
    render(<RuntimeLogsModal modelName="llama" instanceId="inst-a" isOpen onClose={() => {}} />);
    const es = MockEventSource.instances[0];

    act(() => {
      es.emit('end', {});
    });

    expect(screen.getByText('Runner stopped')).toBeInTheDocument();
    expect(es.close).toHaveBeenCalled();
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it('closes the stream on unmount', () => {
    const { unmount } = render(
      <RuntimeLogsModal modelName="llama" instanceId="inst-a" isOpen onClose={() => {}} />,
    );
    const es = MockEventSource.instances[0];
    unmount();
    expect(es.close).toHaveBeenCalled();
  });
});
