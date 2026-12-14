import { useCallback, useEffect, useRef, useState } from 'react';
import type { ControlPlaneComponents } from '@sardeenz/types';
import { BASE_URL } from '../api/client';

type RunnerLogLine = ControlPlaneComponents['schemas']['RunnerLogLine'];

const RECONNECT_INTERVAL_NORMAL = 5_000;
const FAILURE_THRESHOLD = 5;
const MAX_LOG_LINES = 1_000;

/**
 * Which instance log stream to open: the durable `startup` history (ends at startup readiness), or
 * the `runtime` live tail of a running instance's output (#437), which ends when the runner stops.
 */
export type ModelLogKind = 'startup' | 'runtime';

/** BFF SSE URL of one instance's startup-log or runtime-log stream. */
export function modelLogsUrl(modelName: string, instanceId: string, kind: ModelLogKind): string {
  const suffix = kind === 'runtime' ? 'runtime-logs' : 'startup-logs';
  return `${BASE_URL}/models/${encodeURIComponent(modelName)}/instances/${encodeURIComponent(instanceId)}/${suffix}`;
}

export interface UseModelLogsResult {
  logs: RunnerLogLine[];
  isConnected: boolean;
  ended: boolean;
  failed: boolean;
  reconnect: () => void;
  clear: () => void;
}

/**
 * Opens a transient SSE connection to one instance's durable startup-log history, or (with
 * `kind: 'runtime'`) to its live runtime output. Nothing is streamed unless a view holds it open.
 *
 * This is deliberately NOT merged into the app-scope event stream (`useEventStream` module) — every
 * consumer (deploy modal, "View logs" action) mounts its own connection scoped to a single
 * model, and the connection is torn down whenever `enabled` goes false, the component
 * unmounts, or `modelName` changes.
 */
export function useModelLogs(
  modelName: string | null,
  instanceId: string | null,
  enabled: boolean,
  kind: ModelLogKind = 'startup',
): UseModelLogsResult {
  const [logs, setLogs] = useState<RunnerLogLine[]>([]);
  const [isConnected, setIsConnected] = useState(false);
  const [ended, setEnded] = useState(false);
  const [failed, setFailed] = useState(false);

  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout>>();
  const failureCountRef = useRef(0);
  const endedRef = useRef(false);

  const disconnect = useCallback(() => {
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = undefined;
    }
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    setIsConnected(false);
  }, []);

  const connect = useCallback(() => {
    if (!modelName || !instanceId) return;

    if (eventSourceRef.current) {
      eventSourceRef.current.close();
    }

    const es = new EventSource(modelLogsUrl(modelName, instanceId, kind), {
      withCredentials: true,
    });
    eventSourceRef.current = es;

    es.onopen = () => {
      failureCountRef.current = 0;
      setIsConnected(true);
    };

    es.addEventListener('log', (event: MessageEvent) => {
      try {
        const line = JSON.parse(event.data as string) as RunnerLogLine;
        setLogs((prev) => {
          const next = [...prev, line];
          return next.length > MAX_LOG_LINES ? next.slice(next.length - MAX_LOG_LINES) : next;
        });
      } catch {
        // Ignore malformed frames
      }
    });

    es.addEventListener('end', () => {
      endedRef.current = true;
      setEnded(true);
      disconnect();
    });

    es.onerror = () => {
      es.close();
      eventSourceRef.current = null;
      setIsConnected(false);

      // The runner already finished — don't reconnect after a clean `end` frame.
      if (endedRef.current) return;

      failureCountRef.current += 1;
      if (failureCountRef.current >= FAILURE_THRESHOLD) {
        setFailed(true);
        return;
      }
      reconnectTimeoutRef.current = setTimeout(connect, RECONNECT_INTERVAL_NORMAL);
    };
  }, [modelName, instanceId, kind, disconnect]);

  const clear = useCallback(() => {
    setLogs([]);
  }, []);

  const reconnect = useCallback(() => {
    failureCountRef.current = 0;
    endedRef.current = false;
    setEnded(false);
    setFailed(false);
    connect();
  }, [connect]);

  useEffect(() => {
    if (!enabled || !modelName || !instanceId) {
      disconnect();
      return;
    }

    failureCountRef.current = 0;
    endedRef.current = false;
    setEnded(false);
    setFailed(false);
    setLogs([]);
    connect();

    return () => {
      disconnect();
    };
  }, [enabled, modelName, instanceId, kind, connect, disconnect]);

  return { logs, isConnected, ended, failed, reconnect, clear };
}
