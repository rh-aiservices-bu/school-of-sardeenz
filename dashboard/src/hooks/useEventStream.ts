import { createContext, useContext, useEffect, useRef, useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ClusterEventType, type ControlPlaneComponents } from '@sardeenz/types';
import { BASE_URL } from '../api/client';

type ClusterEvent = ControlPlaneComponents['schemas']['ClusterEvent'];

/**
 * Connection state machine:
 *
 *   CONNECTED → (SSE error) → RECONNECTING → (5 failures) → DEGRADED
 *       ↑                          ↑                              |
 *       |                          |                              |
 *       +--- (SSE reconnects) -----+--- (SSE reconnects) --------+
 *
 * In DEGRADED state the reconnect backoff increases from 5s to 30s
 * and query hooks switch to faster polling intervals to compensate.
 */
export type ConnectionStatus = 'connected' | 'reconnecting' | 'degraded';

const FAILURE_THRESHOLD = 5;
const RECONNECT_INTERVAL_NORMAL = 5_000;
const RECONNECT_INTERVAL_DEGRADED = 30_000;

export interface EventStreamState {
  status: ConnectionStatus;
  events: ClusterEvent[];
}

/**
 * Two contexts, not one (#255): `events` grows on every SSE message, so a single combined
 * context value re-rendered every data hook and banner on every message even though only
 * `RecentEvents` reads the array. `status` is a primitive that changes on connection
 * transitions only, so status-only consumers stop re-rendering under live telemetry;
 * `events` stays a separate surface consumed by `RecentEvents` alone.
 */
export const EventStreamStatusContext = createContext<ConnectionStatus>('reconnecting');
export const EventStreamEventsContext = createContext<ClusterEvent[]>([]);

/**
 * Internal hook that manages the SSE connection and query invalidation.
 * Mount exactly once at app scope via `EventStreamProvider`.
 */
const MEMORY_THROTTLE_MS = 1_000;
const MODEL_THROTTLE_MS = 1_000;

export function useEventStreamConnection(): EventStreamState {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<ConnectionStatus>('reconnecting');
  const [events, setEvents] = useState<ClusterEvent[]>([]);
  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout>>();
  const failureCountRef = useRef<number>(0);
  const lastMemoryInvalidationRef = useRef<number>(0);
  const memoryThrottleTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const lastModelInvalidationRef = useRef<number>(0);
  const modelThrottleTimerRef = useRef<ReturnType<typeof setTimeout>>();

  const connect = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
    }

    const sseUrl = `${BASE_URL}/events`;
    const es = new EventSource(sseUrl, { withCredentials: true });
    eventSourceRef.current = es;

    es.onopen = () => {
      // Successful connection — reset failure count and go to connected
      failureCountRef.current = 0;
      setStatus('connected');
    };

    es.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data as string) as ClusterEvent;
        setEvents((prev) => [data, ...prev].slice(0, 100));

        switch (data.type) {
          case ClusterEventType.MODEL_STATE_CHANGED:
          case ClusterEventType.MODEL_DEPLOYED:
          case ClusterEventType.MODEL_REMOVED: {
            const now = Date.now();
            const elapsed = now - lastModelInvalidationRef.current;
            const invalidateModels = (): void => {
              lastModelInvalidationRef.current = Date.now();
              void queryClient.invalidateQueries({ queryKey: ['models'] });
              void queryClient.invalidateQueries({ queryKey: ['cluster'] });
            };
            if (elapsed >= MODEL_THROTTLE_MS) {
              invalidateModels();
            } else if (!modelThrottleTimerRef.current) {
              modelThrottleTimerRef.current = setTimeout(() => {
                modelThrottleTimerRef.current = undefined;
                invalidateModels();
              }, MODEL_THROTTLE_MS - elapsed);
            }
            break;
          }
          case ClusterEventType.EVICTION_TRIGGERED:
            void queryClient.invalidateQueries({ queryKey: ['models'] });
            void queryClient.invalidateQueries({ queryKey: ['cluster'] });
            void queryClient.invalidateQueries({ queryKey: ['metrics'] });
            break;
          case ClusterEventType.RUNNER_ORPHANED:
            void queryClient.invalidateQueries({ queryKey: ['models'] });
            void queryClient.invalidateQueries({ queryKey: ['workers'] });
            void queryClient.invalidateQueries({ queryKey: ['cluster'] });
            break;
          case ClusterEventType.RECOVERY_STALLED:
            // #241: a ledger row whose worker has not returned — the model list (adoption state),
            // the workers (the missing one) and the cluster panel all read differently now.
            void queryClient.invalidateQueries({ queryKey: ['models'] });
            void queryClient.invalidateQueries({ queryKey: ['workers'] });
            void queryClient.invalidateQueries({ queryKey: ['cluster'] });
            break;
          case ClusterEventType.PLACEMENT_COMPLETED:
            void queryClient.invalidateQueries({ queryKey: ['models'] });
            void queryClient.invalidateQueries({ queryKey: ['workers'] });
            void queryClient.invalidateQueries({ queryKey: ['cluster'] });
            break;
          case ClusterEventType.WORKER_JOINED:
          case ClusterEventType.WORKER_LEFT:
            void queryClient.invalidateQueries({ queryKey: ['workers'] });
            void queryClient.invalidateQueries({ queryKey: ['cluster'] });
            break;
          case ClusterEventType.WORKER_MEMORY_UPDATED: {
            const now = Date.now();
            const elapsed = now - lastMemoryInvalidationRef.current;

            const invalidateMemory = (): void => {
              lastMemoryInvalidationRef.current = Date.now();
              void queryClient.invalidateQueries({ queryKey: ['cluster', 'memory'] });
              void queryClient.invalidateQueries({ queryKey: ['workers'] });
            };

            if (elapsed >= MEMORY_THROTTLE_MS) {
              invalidateMemory();
            } else if (!memoryThrottleTimerRef.current) {
              memoryThrottleTimerRef.current = setTimeout(() => {
                memoryThrottleTimerRef.current = undefined;
                invalidateMemory();
              }, MEMORY_THROTTLE_MS - elapsed);
            }
            break;
          }
          case ClusterEventType.CATALOG_REFRESHED:
          case ClusterEventType.CATALOG_IMPORT_STARTED:
          case ClusterEventType.CATALOG_IMPORT_PROGRESS:
          case ClusterEventType.CATALOG_IMPORT_COMPLETED:
          case ClusterEventType.CATALOG_IMPORT_FAILED:
          case ClusterEventType.CATALOG_MODULE_REMOVED:
            void queryClient.invalidateQueries({ queryKey: ['catalog'] });
            break;
          case ClusterEventType.WEIGHTS_PLACEMENT_STARTED:
          case ClusterEventType.WEIGHTS_PLACEMENT_PROGRESS:
            void queryClient.invalidateQueries({ queryKey: ['weights', 'placements'] });
            break;
          case ClusterEventType.WEIGHTS_PLACEMENT_COMPLETED:
          case ClusterEventType.WEIGHTS_PLACEMENT_FAILED:
          case ClusterEventType.WEIGHTS_PLACEMENT_CANCELLED:
            // A terminal placement changes the placements table, and a completed one adds a
            // directory (with its provenance sidecar) to the weights root.
            void queryClient.invalidateQueries({ queryKey: ['weights', 'placements'] });
            void queryClient.invalidateQueries({ queryKey: ['weights'] });
            void queryClient.invalidateQueries({ queryKey: ['weights', 'provenance'] });
            break;
          case ClusterEventType.REBALANCE_STATE_CHANGED:
            // ADR-045: a change signal only (data is RebalanceStateChangedData); refetch the status.
            void queryClient.invalidateQueries({ queryKey: ['rebalancing'] });
            break;
          case ClusterEventType.NOTIFICATION:
            // Notification events are handled by NotificationContext
            // Fire a custom event that NotificationContext listens for
            window.dispatchEvent(new CustomEvent('sardeenz:notification', { detail: data.data }));
            break;
        }
      } catch {
        // Ignore parse errors (e.g., ping comments)
      }
    };

    es.onerror = () => {
      es.close();
      eventSourceRef.current = null;

      failureCountRef.current += 1;

      if (failureCountRef.current >= FAILURE_THRESHOLD) {
        setStatus('degraded');
        reconnectTimeoutRef.current = setTimeout(connect, RECONNECT_INTERVAL_DEGRADED);
      } else {
        setStatus('reconnecting');
        reconnectTimeoutRef.current = setTimeout(connect, RECONNECT_INTERVAL_NORMAL);
      }
    };
  }, [queryClient]);

  useEffect(() => {
    connect();
    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
      }
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      if (memoryThrottleTimerRef.current) {
        clearTimeout(memoryThrottleTimerRef.current);
      }
      if (modelThrottleTimerRef.current) {
        clearTimeout(modelThrottleTimerRef.current);
      }
    };
  }, [connect]);

  return { status, events };
}

/**
 * Consumer hook — the connection status only. Safe for the polling data hooks: its value is a
 * primitive, so an SSE message (which only appends to `events`) does not re-render them.
 */
export function useEventStreamStatus(): ConnectionStatus {
  return useContext(EventStreamStatusContext);
}

/**
 * Consumer hook — the recent-events ring buffer (`RecentEvents` is the only consumer; it
 * re-renders per message by design).
 */
export function useEventStreamEvents(): ClusterEvent[] {
  return useContext(EventStreamEventsContext);
}
