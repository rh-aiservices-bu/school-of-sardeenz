import { ModelLifecycleState } from '@sardeenz/types';

/**
 * States in which an instance's runner process is up after startup, so its live runtime output
 * (#437) can be followed. STARTING is left to "View starting logs"; STOPPING/STOPPED/ERROR/PENDING
 * have no running runner, and the worker would answer 404.
 */
const LIVE_RUNTIME_LOG_STATES: ReadonlySet<string> = new Set([
  ModelLifecycleState.ACTIVE,
  ModelLifecycleState.DRAINING,
  ModelLifecycleState.SLEEPING,
]);

/** Whether the "Live logs" action is offered for an instance row. */
export function hasLiveRuntimeLogs(instance: {
  state: ModelLifecycleState | string;
  workerId?: string | null;
}): boolean {
  return Boolean(instance.workerId) && LIVE_RUNTIME_LOG_STATES.has(instance.state);
}
