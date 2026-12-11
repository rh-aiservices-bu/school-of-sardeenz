import { ControlPlaneError } from '../errors.js';
import { SYSTEM_ACTOR_PREFIX } from '../utils/audit-log.js';

/** The audited identity of balancer-initiated moves (ADR-045 decision 5). */
export const REBALANCER_ACTOR = `${SYSTEM_ACTOR_PREFIX}rebalancer`;

export interface MoveStartInput {
  modelName: string;
  instanceId: string;
  targetWorkerId: string;
  targetDeviceIndices: number[];
  /** Correlation id threaded to worker/runner calls (#342) and, for system starts, the audit line. */
  requestId?: string;
  /**
   * Audited identity for a start with NO HTTP request (e.g. `REBALANCER_ACTOR`). When set, exactly
   * one `audit: true` line is emitted for the attempt (success or refusal). HTTP callers must leave
   * it unset: their request's hook-emitted line already audits them.
   */
  actor?: string;
}

export interface MoveStartResult {
  operationId: string;
  sourceInstanceId: string;
  replacementInstanceId: string;
}

/** Implemented by the `registerModelRoutes` closure, which owns the claim sets and deploy pipeline. */
export interface MoveInitiator {
  /** Throws the same ControlPlaneError the move route answers with; never half-starts. */
  start(input: MoveStartInput): Promise<MoveStartResult>;
  /** True while this process holds any in-flight claim that would refuse a move of the model. Reads no Redis. */
  isBusy(modelName: string): boolean;
}

export class MoveInitiatorNotReadyError extends ControlPlaneError {
  constructor() {
    super(503, 'INTERNAL_ERROR', 'Move initiation is not ready: model routes are not registered');
    this.name = 'MoveInitiatorNotReadyError';
  }
}

/**
 * Lets the control plane itself (reconciliation, #421) start a move with exactly the behaviour of
 * POST /api/v1/models/:modelName/instances/:instanceId/move. The route closure binds the one
 * initiator at registration (executor pattern of `createModelImportExecutor`).
 */
export class MoveInitiationService {
  private initiator: MoveInitiator | undefined;

  bind(initiator: MoveInitiator): void {
    if (this.initiator) throw new Error('MoveInitiationService is already bound');
    this.initiator = initiator;
  }

  get isBound(): boolean {
    return this.initiator !== undefined;
  }

  start(input: MoveStartInput): Promise<MoveStartResult> {
    if (!this.initiator) return Promise.reject(new MoveInitiatorNotReadyError());
    return this.initiator.start(input);
  }

  isBusy(modelName: string): boolean {
    if (!this.initiator) throw new MoveInitiatorNotReadyError();
    return this.initiator.isBusy(modelName);
  }
}
