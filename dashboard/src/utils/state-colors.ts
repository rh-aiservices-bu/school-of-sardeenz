import {
  ModelLifecycleState,
  PressuredDeviceRemedy,
  RebalanceRecommendationStatus,
  WorkerStatus,
} from '@sardeenz/types';

export function getModelStateColor(
  state: ModelLifecycleState,
): 'green' | 'blue' | 'teal' | 'orange' | 'red' | 'grey' | 'yellow' {
  switch (state) {
    case ModelLifecycleState.ACTIVE:
      return 'green';
    case ModelLifecycleState.SLEEPING:
      return 'blue';
    case ModelLifecycleState.STARTING:
      return 'teal';
    case ModelLifecycleState.DRAINING:
      return 'orange';
    case ModelLifecycleState.ERROR:
      return 'red';
    case ModelLifecycleState.STOPPING:
    case ModelLifecycleState.STOPPED:
      return 'grey';
    case ModelLifecycleState.PENDING:
      return 'yellow';
    default:
      return 'grey';
  }
}

export function getWorkerStatusColor(status: WorkerStatus): 'green' | 'orange' | 'red' {
  switch (status) {
    case WorkerStatus.ONLINE:
      return 'green';
    case WorkerStatus.DEGRADED:
      return 'orange';
    case WorkerStatus.OFFLINE:
      return 'red';
    default:
      return 'red';
  }
}

export function getRecommendationStatusColor(
  status: RebalanceRecommendationStatus,
): 'blue' | 'teal' | 'green' | 'red' | 'grey' {
  switch (status) {
    case RebalanceRecommendationStatus.PROPOSED:
      return 'blue';
    case RebalanceRecommendationStatus.APPLYING:
      return 'teal';
    case RebalanceRecommendationStatus.APPLIED:
      return 'green';
    case RebalanceRecommendationStatus.FAILED:
      return 'red';
    case RebalanceRecommendationStatus.DISMISSED:
    case RebalanceRecommendationStatus.EXPIRED:
      return 'grey';
    default:
      return 'grey';
  }
}

export function getRemedyColor(remedy: PressuredDeviceRemedy): 'grey' | 'blue' | 'teal' | 'orange' {
  switch (remedy) {
    case PressuredDeviceRemedy.pending:
      return 'grey';
    case PressuredDeviceRemedy.recommended:
      return 'blue';
    case PressuredDeviceRemedy.moving:
      return 'teal';
    case PressuredDeviceRemedy.dismissed:
      return 'grey';
    case PressuredDeviceRemedy.no_target:
      return 'orange';
    default:
      return 'grey';
  }
}
