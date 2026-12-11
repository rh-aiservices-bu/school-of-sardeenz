import type { ControlPlaneComponents } from '@sardeenz/types';

export type ErrorCode =
  | 'MODEL_NOT_FOUND'
  | 'MODEL_ALREADY_EXISTS'
  | 'INVALID_STATE'
  | 'WORKER_NOT_FOUND'
  | 'PLACEMENT_FAILED'
  | 'EVICTION_FAILED'
  | 'RUNNER_UNAVAILABLE'
  | 'RUNNER_TIMEOUT'
  | 'NOT_LEADER'
  | 'REDIS_ERROR'
  | 'DATABASE_ERROR'
  | 'INVALID_REQUEST'
  | 'CATALOG_NOT_FOUND'
  | 'CATALOG_FETCH_FAILED'
  | 'MODULE_IN_USE'
  | 'PROXY_PROTOCOL_UNSUPPORTED'
  | 'WEIGHTS_PLACEMENT_NOT_FOUND'
  | 'WEIGHTS_PROVENANCE_NOT_FOUND'
  | 'MODEL_IMPORT_NOT_FOUND'
  | 'REBALANCE_RECOMMENDATION_NOT_FOUND'
  | 'MODEL_IMPORT_FAILED'
  | 'IMPORT_DOCUMENT_INVALID'
  | 'UNAUTHORIZED'
  | 'INTERNAL_ERROR';

export interface ErrorDetail {
  readonly error: string;
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
}

/** Why an import document was rejected (400 `IMPORT_DOCUMENT_INVALID`). */
export type ImportDocumentReason = 'unparseable' | 'too-large' | 'too-many-models' | 'invalid';

/** One bad entry or document field, reported in `details.errors`. */
export interface ImportValidationError {
  index: number;
  modelName?: string;
  field?: string;
  message: string;
}

/**
 * One model the plan's DELETE targets that cannot be destroyed right now, reported in
 * `details.blockers` on the 409 `import-blocked`.
 */
export interface ImportBlocker {
  modelName: string;
  reason: 'transient-state' | 'operation-in-progress' | 'move-in-progress';
  state?: string;
  instanceId?: string;
}

/**
 * Closed set of `details.reason` values emitted on 409 `INVALID_STATE` operation-in-progress
 * conflicts — the value space of the contract's `ConflictReason` enum (#248). The template-literal
 * derivation accepts the bare string literals at every call site; a plain enum-typed parameter
 * would reject all of them (string literals are not assignable to string enums in TypeScript).
 */
type ConflictReason = `${ControlPlaneComponents['schemas']['ConflictReason']}`;

export class ControlPlaneError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ControlPlaneError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  toResponse(): ErrorDetail {
    return {
      error: this.message,
      code: this.code,
      ...(this.details ? { details: this.details } : {}),
    };
  }

  static modelNotFound(modelName: string): ControlPlaneError {
    return new ControlPlaneError(404, 'MODEL_NOT_FOUND', `Model not found: ${modelName}`, {
      modelName,
    });
  }

  static modelAlreadyExists(modelName: string): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'MODEL_ALREADY_EXISTS',
      `Model already exists: ${modelName}`,
      {
        modelName,
      },
    );
  }

  static invalidState(modelName: string, currentState: string, action: string): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'INVALID_STATE',
      `Cannot ${action} model ${modelName}: current state is ${currentState}`,
      { modelName, currentState, action },
    );
  }

  /**
   * A model-level action is refused because one specific instance is in a transient state, named
   * explicitly (state + id) rather than folded into an aggregate. For a mixed-state model (e.g.
   * ACTIVE + STARTING) the aggregate can be a settled value, which would misleadingly claim the
   * model is deletable; this reports the offending instance the operator can act on (#174).
   */
  static invalidInstanceState(
    modelName: string,
    instanceId: string,
    instanceState: string,
    action: string,
  ): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'INVALID_STATE',
      `Cannot ${action} model ${modelName}: instance ${instanceId} is in ${instanceState} state`,
      { modelName, instanceId, currentState: instanceState, action },
    );
  }

  /**
   * A model-level action is refused because another mutating operation (a delete, a stop, or an
   * instance-scoped op) is already backgrounding for the same model. Distinct from
   * `invalidState`/`invalidInstanceState` (which report a lifecycle state) so a client can tell
   * "wait for the launch to settle" from "an op is already running, do nothing" — same
   * `INVALID_STATE` code, distinct message, and a machine-readable `details.reason` (#173/#174).
   */
  static operationInProgress(
    modelName: string,
    action: string,
    reason: ConflictReason,
    detail: string,
  ): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'INVALID_STATE',
      `Cannot ${action} model ${modelName}: ${detail}`,
      { modelName, action, reason },
    );
  }

  static workerNotFound(workerId: string): ControlPlaneError {
    return new ControlPlaneError(404, 'WORKER_NOT_FOUND', `Worker not found: ${workerId}`, {
      workerId,
    });
  }

  static placementFailed(modelName: string, reason: string): ControlPlaneError {
    return new ControlPlaneError(
      503,
      'PLACEMENT_FAILED',
      `Placement failed for ${modelName}: ${reason}`,
      {
        modelName,
        reason,
      },
    );
  }

  static notLeader(): ControlPlaneError {
    return new ControlPlaneError(503, 'NOT_LEADER', 'This instance is not the active leader');
  }

  /** The runtime settings store (Postgres) could not be read or written (ADR-045 Decision 7). */
  static settingsStoreUnavailable(): ControlPlaneError {
    return new ControlPlaneError(
      503,
      'DATABASE_ERROR',
      'The settings store (Postgres) is unreachable',
    );
  }

  /** A rebalancing mode outside `off | advisory | automatic` (route body and service guard). */
  static invalidRebalancingMode(): ControlPlaneError {
    return ControlPlaneError.invalidRequest('mode must be one of "off", "advisory", "automatic"');
  }

  static invalidRequest(message: string): ControlPlaneError {
    return new ControlPlaneError(400, 'INVALID_REQUEST', message);
  }

  static catalogEntryNotFound(id: string): ControlPlaneError {
    return new ControlPlaneError(404, 'CATALOG_NOT_FOUND', `Catalog entry not found: ${id}`, {
      id,
    });
  }

  static catalogFetchFailed(message: string): ControlPlaneError {
    return new ControlPlaneError(
      502,
      'CATALOG_FETCH_FAILED',
      `Failed to fetch catalog: ${message}`,
    );
  }

  /**
   * The remote catalog body is capped at 1 MiB (matching the worker loader from #289): a response
   * past the cap is a failed fetch, so the API keeps the existing `CATALOG_FETCH_FAILED` code.
   */
  static catalogTooLarge(): ControlPlaneError {
    return new ControlPlaneError(
      502,
      'CATALOG_FETCH_FAILED',
      'Failed to fetch catalog: catalog response exceeds the 1048576-byte limit',
    );
  }

  static moduleInUse(id: string): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'MODULE_IN_USE',
      `Module for ${id} is in use by a running runner; stop dependent models first`,
      { id },
    );
  }

  /**
   * An uninstall is refused because this (leader) process is running an import for that catalog
   * entry — the module store's in-flight map is the import's single-flight and uninstall guard.
   * Mirrors `operationInProgress`: reuses the existing `MODULE_IN_USE` conflict code rather than
   * adding an `ErrorCode`. `details.reason` is deliberately omitted — the contract constrains it
   * to the `ConflictReason` lifecycle enum, and this is not a model lifecycle operation.
   */
  static moduleImportInProgress(id: string): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'MODULE_IN_USE',
      `Cannot uninstall module ${id}: an import is in progress; retry when it finishes`,
      { id, operation: 'import' },
    );
  }

  /**
   * The reverse of `moduleImportInProgress`: this (leader) process is already removing the module's
   * SIF path, so an import — or a second removal — of that path would interleave with the deletion.
   * Reuses the same `MODULE_IN_USE` conflict code and `details.reason` omission.
   */
  static moduleUninstallInProgress(id: string, action: 'import' | 'uninstall'): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'MODULE_IN_USE',
      `Cannot ${action} module ${id}: an uninstall is in progress; retry when it finishes`,
      { id, operation: 'uninstall' },
    );
  }

  static proxyProtocolUnsupported(protocol: string, supported: string[]): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'PROXY_PROTOCOL_UNSUPPORTED',
      `Runner protocol '${protocol}' is not supported by the running proxy ` +
        `(supports: ${supported.join(', ') || 'none'}). A proxy upgrade is required ` +
        `before importing this runner.`,
      { protocol, supported },
    );
  }

  static unauthorized(): ControlPlaneError {
    return new ControlPlaneError(401, 'UNAUTHORIZED', 'Missing or invalid API token');
  }

  static weightsPlacementNotFound(id: string): ControlPlaneError {
    return new ControlPlaneError(
      404,
      'WEIGHTS_PLACEMENT_NOT_FOUND',
      `Weights placement not found: ${id}`,
      { id },
    );
  }

  /**
   * A weights placement is refused before any work starts. The 409s use `ErrorResponse` (not
   * `ConflictErrorResponse`): `details.reason` is the free-form placement reason
   * (`placement-in-progress`, `directory-exists`, `placement-terminal`), not the contract's
   * closed `ConflictReason` enum.
   */
  static weightsPlacementRejected(name: string, reason: string): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'INVALID_STATE',
      `Weights placement for ${name} refused: ${reason}`,
      { name, reason },
    );
  }

  static weightsPlacementFailed(reason: string): ControlPlaneError {
    return new ControlPlaneError(503, 'PLACEMENT_FAILED', `Weights placement failed: ${reason}`, {
      reason,
    });
  }

  static weightsProvenanceNotFound(path: string): ControlPlaneError {
    return new ControlPlaneError(
      404,
      'WEIGHTS_PROVENANCE_NOT_FOUND',
      `No weights provenance recorded for: ${path}`,
      { path },
    );
  }

  static modelImportNotFound(importId: string): ControlPlaneError {
    return new ControlPlaneError(
      404,
      'MODEL_IMPORT_NOT_FOUND',
      `Model import not found: ${importId}`,
      {
        importId,
      },
    );
  }

  static rebalanceRecommendationNotFound(recommendationId: string): ControlPlaneError {
    return new ControlPlaneError(
      404,
      'REBALANCE_RECOMMENDATION_NOT_FOUND',
      `Rebalance recommendation not found: ${recommendationId}`,
      { recommendationId },
    );
  }

  /**
   * Apply/dismiss of a recommendation that is no longer PROPOSED. Free-form `details.reason` (the
   * contract's `RebalanceConflictReason.recommendation_not_proposed`), deliberately not
   * `operationInProgress`, whose reason parameter is the closed lifecycle `ConflictReason` enum.
   */
  static recommendationNotProposed(recommendationId: string, status: string): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'INVALID_STATE',
      `Recommendation ${recommendationId} is ${status}, not PROPOSED`,
      { recommendationId, status, reason: 'recommendation-not-proposed' },
    );
  }

  /** The shared rebalancing ledger changed under this leader (a stale-writer fence tripped). */
  static rebalancingLedgerConflict(): ControlPlaneError {
    return new ControlPlaneError(
      500,
      'INTERNAL_ERROR',
      'The shared rebalancing ledger was changed by another writer; reloaded, retry',
    );
  }

  /**
   * An applied recommendation's move already started but its ledger record could not be committed
   * (lost leadership, CAS conflict). Non-retryable: a retry would find the model busy.
   */
  static rebalanceMoveStartedRecordNotUpdated(replacementInstanceId: string): ControlPlaneError {
    return new ControlPlaneError(
      500,
      'INTERNAL_ERROR',
      `The move started (replacement instance ${replacementInstanceId}) but the recommendation record could not be updated; do not retry`,
      { replacementInstanceId },
    );
  }

  /**
   * A second import was submitted while one is RUNNING. Free-form `details.reason` like the
   * weights 409s — deliberately not `operationInProgress`, whose reason parameter is the
   * contract's closed `ConflictReason` lifecycle enum.
   */
  static modelImportInProgress(importId: string): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'INVALID_STATE',
      `An import is already running: ${importId}`,
      {
        reason: 'import-in-progress',
        importId,
      },
    );
  }

  /** A planned delete cannot proceed right now; every blocker is named. */
  static modelImportBlocked(blockers: ImportBlocker[]): ControlPlaneError {
    return new ControlPlaneError(
      409,
      'INVALID_STATE',
      `Import refused: ${blockers.length} model(s) cannot be removed right now`,
      { reason: 'import-blocked', blockers },
    );
  }

  static importDocumentInvalid(
    reason: ImportDocumentReason,
    errors: ImportValidationError[] = [],
  ): ControlPlaneError {
    return new ControlPlaneError(400, 'IMPORT_DOCUMENT_INVALID', `Import document is ${reason}`, {
      reason,
      errors,
    });
  }

  /** The job could not be registered in the shared ledger; nothing ran. */
  static modelImportFailed(reason: string): ControlPlaneError {
    return new ControlPlaneError(503, 'MODEL_IMPORT_FAILED', `Model import failed: ${reason}`, {
      reason,
    });
  }
}

/**
 * The Redis compare-and-set lost the race: the instance's state no longer admits the requested
 * transition because another actor moved it first. Wire-identical to `ControlPlaneError.invalidState`
 * (409, `INVALID_STATE`, same message template and details); the subtype exists only so claim loops
 * can skip "someone else won" while still treating every other transition failure as real (#303).
 */
export class StateConflictError extends ControlPlaneError {
  constructor(modelName: string, currentState: string, action: string) {
    super(
      409,
      'INVALID_STATE',
      `Cannot ${action} model ${modelName}: current state is ${currentState}`,
      { modelName, currentState, action },
    );
    this.name = 'StateConflictError';
  }
}
