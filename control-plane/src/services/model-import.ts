import { randomUUID } from 'node:crypto';
import {
  ModelImportAction,
  ModelImportExistingPolicy,
  ModelImportMode,
  ModelImportOperationState,
  ModelImportState,
  type ControlPlaneComponents,
  type ModelLifecycleState,
} from '@sardeenz/types';

import { sanitizeAssertedActor } from '../utils/audit-log.js';
import { redisKey, type Redis } from '../clients/redis.js';
import { ControlPlaneError, type ImportBlocker } from '../errors.js';
import type { NormalizedImportEntry } from './model-import-document.js';

export type ModelImportStatus = ControlPlaneComponents['schemas']['ModelImportStatus'];
export type ModelImportOperation = ControlPlaneComponents['schemas']['ModelImportOperation'];

/** Terminal jobs retained in the shared ledger (newest win; older ones are evicted). */
export const MAX_TERMINAL_IMPORTS = 20;
/** Shared imports value: 24 h, refreshed by every write (progress is the in-flight heartbeat). */
export const IMPORTS_TTL_SECS = 86_400;
/** Wording used for a job an adopted ledger resolves, and for its run-loop abort. */
export const LEADER_CHANGE_ERROR = 'interrupted by leader change';
/** A CREATE whose matching DELETE failed is failed without calling the executor. */
export const EXISTING_REMOVAL_FAILED = 'existing model could not be removed';
/**
 * The status message stored for a run-loop throw that is not a leader change. The shared ledger
 * is served to `admin-readonly` readers, so the raw exception text stays in the log line.
 */
export const UNEXPECTED_FAILURE = 'model import failed unexpectedly; see control-plane logs';

export interface ModelImportLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

/**
 * The terminal notification the job posts. `NotificationSourceType` is the closed
 * `model|worker|system` enum, so the job id stays in the description, never in `source`.
 */
export interface ModelImportNotifier {
  createNotification(params: {
    title: string;
    description: string;
    variant: 'info' | 'warning';
    source: { type: 'system' };
  }): Promise<unknown>;
}

/**
 * The destructive and creative operations an import runs. Implemented by the route closure
 * (`createModelImportExecutor` in `routes/models.ts`), which owns the fence sets, the deploy
 * pipeline and the awaited delete; this service only plans and sequences them.
 */
export interface ModelImportExecutor {
  /** Row names + instance-only names, the same union GET /api/v1/models uses. */
  inventory(): Promise<string[]>;
  /** Every reason the plan's DELETE targets cannot be destroyed right now. */
  preflightBlockers(modelNames: string[]): Promise<ImportBlocker[]>;
  /** Awaited stop + delete; never throws. */
  destroy(
    modelName: string,
    requestId?: string,
  ): Promise<{ ok: true } | { ok: false; message: string }>;
  /** Weights re-check + row create + deployFromRecord; never throws. */
  create(
    entry: NormalizedImportEntry,
    requestId?: string,
  ): Promise<
    { ok: true; instanceId: string; state: ModelLifecycleState } | { ok: false; message: string }
  >;
  /**
   * Sink for the job's structured audit lines. Implemented by the route closure over the Fastify
   * pino logger, so `audit: true` records reach the documented `| json | audit = true`
   * collection; the service's own logger is console-based.
   */
  audit(event: Record<string, unknown>, message: string): void;
}

export interface ModelImportRecord {
  status: ModelImportStatus;
  requestId?: string;
  /** The identity the submission asserted (`x-sardeenz-actor`), for the audit lines. */
  actor?: string;
}

/** One submission, already parsed and weights-validated by the route. */
export interface ModelImportStartInput {
  mode: ModelImportMode;
  onExisting: ModelImportExistingPolicy;
  entries: NormalizedImportEntry[];
  requestId?: string;
  /** The submitting identity as audited (`assertedActor`); `service` when absent. */
  actor?: string;
}

/** Abort reason of a demotion: the job is resolved locally, never written by this process. */
export class ModelImportLeaderChanged extends Error {
  constructor() {
    super(LEADER_CHANGE_ERROR);
    this.name = 'ModelImportLeaderChanged';
  }
}

const TERMINAL_STATES: ReadonlySet<ModelImportState> = new Set([
  ModelImportState.SUCCEEDED,
  ModelImportState.PARTIAL,
  ModelImportState.FAILED,
  ModelImportState.INTERRUPTED,
]);

interface ImportPlan {
  operations: ModelImportOperation[];
  entries: Map<string, NormalizedImportEntry>;
}

function now(): string {
  return new Date().toISOString();
}

/** The audit actor when a submission asserted none (the shared token's own identity). */
const SERVICE_ACTOR = 'service';

function planNames(operations: ModelImportOperation[], action: ModelImportAction): string[] {
  return operations.filter((op) => op.action === action).map((op) => op.modelName);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One leader-owned, replica-safe bulk lifecycle job. Mirrors `WeightsPlacementService`'s ledger
 * discipline (#406): the local ledger is authoritative for this leader, one shared Redis value
 * carries in-flight jobs plus the last 20 terminal ones to every replica, writes are serialized
 * behind a chain, promotion adopts and resolves the previous leader's rows, demotion aborts the
 * local job, and each leader tick repairs a stale shared value. No Lua/CAS.
 */
export class ModelImportService {
  private readonly records = new Map<string, ModelImportRecord>();
  /** Import ids in insertion order (oldest first). */
  private readonly order: string[] = [];
  private activeId: string | null = null;
  /**
   * Jobs this process is executing. There is no abort signal: every step boundary checks
   * `canWrite()` (epoch verdict ∧ live verdict), which is the abort mechanism — the executor is
   * not abortable mid-operation by design (an interrupted DELETE must finish its teardown).
   */
  private readonly running = new Set<string>();
  /**
   * Jobs the shared ledger already resolved terminally while this replica's parked executor call
   * was still in flight (A→B→A: A demoted mid-DELETE, B adopted and wrote INTERRUPTED, A regained
   * the lease before the DELETE returned). Such a job aborts at its next step boundary instead of
   * resurrecting its RUNNING row and dispatching the paired CREATE.
   */
  private readonly superseded = new Set<string>();
  private readonly settlements = new Map<string, Promise<void>>();
  private readonly settlementResolvers = new Map<string, () => void>();
  /** Serializes shared writes so rapid progress snapshots cannot land out of order. */
  private writeChain: Promise<void> = Promise.resolve();
  /**
   * Serializes admission: two concurrent `start()` calls cannot both pass the `activeId` check
   * while the first is still inside its awaited inventory/preflight. The gate is released when
   * an admission settles, so a refused or failed submission never wedges the next one.
   */
  private admissionChain: Promise<void> = Promise.resolve();
  private leader: boolean;
  /** The shared ledger has been adopted for this leadership epoch. */
  private adopted = false;
  private readonly key: string;

  constructor(
    private readonly redis: Redis,
    keyPrefix: string,
    private readonly logger: ModelImportLogger,
    private readonly isLeader: () => boolean,
    private readonly limits: { maxModels: number },
    private readonly notifications: ModelImportNotifier,
  ) {
    this.key = redisKey(keyPrefix, 'model-imports');
    this.leader = this.isLeader();
  }

  /**
   * Validate the route's parsed entries against the ledger invariants, compute the plan, preflight
   * every destructive target, then register the job and start it detached. The route has already
   * parsed and weights-validated the document (one parse, one I/O pass), so nothing here re-parses.
   */
  async start(
    input: ModelImportStartInput,
    executor: ModelImportExecutor,
  ): Promise<ModelImportStatus> {
    if (!this.canWrite()) throw ControlPlaneError.notLeader();
    // The admission link is installed synchronously (inside `admit`, before its first await), so a
    // second concurrent submission waits for this one's entire admission before re-checking
    // `activeId`: a check that precedes an await does not reserve the job during awaited preflight.
    return this.admit(() => this.admitStart(input, executor));
  }

  /**
   * The admission body, run holding the admission gate. Both re-checks happen after the previous
   * admission settled: a still-RUNNING job yields the documented 409 with its real importId, while
   * a previous admission that failed (validation, preflight, registration, leadership change)
   * leaves `activeId` null and this request proceeds.
   */
  private async admitStart(
    input: ModelImportStartInput,
    executor: ModelImportExecutor,
  ): Promise<ModelImportStatus> {
    const { mode, onExisting, entries } = input;
    if (!this.canWrite()) throw ControlPlaneError.notLeader();
    if (this.activeId !== null) throw ControlPlaneError.modelImportInProgress(this.activeId);

    if (entries.length > this.limits.maxModels) {
      throw ControlPlaneError.importDocumentInvalid('too-many-models', [
        {
          index: -1,
          field: 'models',
          message: `document contains ${entries.length} models; the maximum is ${this.limits.maxModels}`,
        },
      ]);
    }
    if (entries.length === 0 && mode === ModelImportMode.MERGE) {
      throw ControlPlaneError.importDocumentInvalid('invalid', [
        { index: -1, field: 'models', message: 'document contains no models' },
      ]);
    }

    const inventory = await executor.inventory();
    const plan = this.buildPlan(mode, onExisting, entries, inventory);

    const deleteTargets = plan.operations
      .filter((op) => op.action === ModelImportAction.DELETE)
      .map((op) => op.modelName);
    const blockers = await executor.preflightBlockers(deleteTargets);
    if (blockers.length > 0) throw ControlPlaneError.modelImportBlocked(blockers);

    const importId = randomUUID();
    const startedAt = now();
    const status: ModelImportStatus = {
      importId,
      state: ModelImportState.RUNNING,
      mode,
      onExisting,
      startedAt,
      updatedAt: startedAt,
      operations: plan.operations,
      summary: {
        delete: {
          planned: deleteTargets.length,
          succeeded: 0,
          failed: 0,
        },
        create: {
          planned: plan.operations.filter((op) => op.action === ModelImportAction.CREATE).length,
          succeeded: 0,
          failed: 0,
        },
        skip: plan.operations.filter((op) => op.action === ModelImportAction.SKIP).length,
      },
    };

    const actor = input.actor ?? SERVICE_ACTOR;
    this.records.set(importId, {
      status,
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      actor,
    });
    this.order.push(importId);
    this.activeId = importId;
    this.running.add(importId);
    this.settlements.set(
      importId,
      new Promise<void>((resolveSettled) => {
        this.settlementResolvers.set(importId, resolveSettled);
      }),
    );

    try {
      await this.writeShared(true);
    } catch (error) {
      this.rollbackStart(importId);
      // A gate that closed between the route's check and this SET is the retryable NOT_LEADER
      // every other leader-gated route answers with: the import never ran.
      if (!this.canWrite()) throw ControlPlaneError.notLeader();
      // The submitting admin gets a fixed message; the raw exception (a Redis/SET failure)
      // stays in the log line, matching the ledger's no-raw-internals rule.
      this.logger.error({ importId, err: errorMessage(error) }, 'Model import registration failed');
      throw ControlPlaneError.modelImportFailed(
        'could not register the import; see control-plane logs',
      );
    }

    // One audit line per phase (the request's own line cannot name what the job will destroy):
    // who asked, and the exact delete/create/skip set the plan is about to execute.
    executor.audit(
      {
        audit: true,
        action: 'startModelImport',
        phase: 'start',
        actor,
        importId,
        mode,
        onExisting,
        plan: {
          delete: planNames(plan.operations, ModelImportAction.DELETE),
          create: planNames(plan.operations, ModelImportAction.CREATE),
          skip: planNames(plan.operations, ModelImportAction.SKIP),
        },
      },
      'audit',
    );

    // The 202 body must be the submission-time view; `run()` mutates `status` in place from its
    // first synchronous step, so hand back a snapshot taken before it starts.
    const submitted = structuredClone(status);
    void this.run(importId, plan, executor);
    return submitted;
  }

  async get(importId: string): Promise<ModelImportStatus | undefined> {
    return (await this.readShared()).find((status) => status.importId === importId);
  }

  /** In-flight imports plus the last 20 terminal ones, newest first (contract wording). */
  async list(): Promise<ModelImportStatus[]> {
    return this.readShared();
  }

  /** Test seam: resolves when the job leaves the in-flight map (or immediately for an unknown id). */
  async settled(importId: string): Promise<void> {
    await this.settlements.get(importId);
  }

  /**
   * Reconcile this replica's leadership verdict (#406). Promotion adopts the shared ledger as
   * truth and resolves the previous leader's RUNNING rows to INTERRUPTED; demotion aborts the
   * local job so a stale process cannot overwrite the new leader's view. Once adopted, every
   * leader tick repairs a shared value a stale leader clobbered after adoption. Idempotent,
   * never throws.
   */
  async syncLeadership(isLeader: boolean): Promise<void> {
    if (isLeader) {
      if (this.leader && this.adopted) {
        await this.reconcileSharedLedger();
        return;
      }
      if (await this.adoptSharedLedger()) {
        this.leader = true;
        this.adopted = true;
      }
      return;
    }
    if (!this.leader) return; // already a follower: idempotent
    this.leader = false;
    this.adopted = false;
    // Let every queued write observe the flipped flag before the local job notices: a snapshot
    // enqueued before the demotion must not land after the new leader's INTERRUPTED row. The
    // job itself stops at its next `canWrite()` step boundary (`ModelImportLeaderChanged`); the
    // executor is deliberately not abortable mid-operation.
    await this.writeChain.catch(() => {});
  }

  /**
   * The write gate: this epoch is lead, and the live verdict still says so. A job id passed in is
   * also gated on the shared ledger never having resolved it terminally from another leader, so a
   * parked run loop stops even when this replica is lead again (A→B→A re-promotion).
   */
  private canWrite(importId?: string): boolean {
    if (importId !== undefined && this.superseded.has(importId)) return false;
    return this.leader && this.isLeader();
  }

  /**
   * Run one admission with this leader's admissions serialized. The link is installed before the
   * first await, so callers queue at call time, and the gate is released in `finally` whatever the
   * admission did — a refused submission must never wedge the next legitimate one.
   */
  private async admit(work: () => Promise<ModelImportStatus>): Promise<ModelImportStatus> {
    const previous = this.admissionChain;
    let release!: () => void;
    this.admissionChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }

  /**
   * Execution order: every DELETE (inventory order), then every CREATE (document order), then
   * every SKIP (document order). A MERGE/REPLACE plan interleaves nothing: all destructive work
   * precedes creation, and every operation is awaited sequentially — a bulk destructive job must
   * not fan out onto the runner fleet or a shared filesystem.
   */
  private buildPlan(
    mode: ModelImportMode,
    onExisting: ModelImportExistingPolicy,
    entries: NormalizedImportEntry[],
    inventory: string[],
  ): ImportPlan {
    const entryByName = new Map(entries.map((entry) => [entry.modelName, entry]));
    const operations: ModelImportOperation[] = [];
    const push = (modelName: string, action: ModelImportAction): void => {
      operations.push({ modelName, action, state: ModelImportOperationState.PENDING });
    };

    if (mode === ModelImportMode.REPLACE_ALL) {
      for (const name of inventory) push(name, ModelImportAction.DELETE);
      for (const entry of entries) push(entry.modelName, ModelImportAction.CREATE);
    } else if (onExisting === ModelImportExistingPolicy.KEEP) {
      const inventorySet = new Set(inventory);
      // Execution order (spec §2): the CREATEs first, in document order, then the SKIPs.
      for (const entry of entries) {
        if (!inventorySet.has(entry.modelName)) push(entry.modelName, ModelImportAction.CREATE);
      }
      for (const entry of entries) {
        if (inventorySet.has(entry.modelName)) push(entry.modelName, ModelImportAction.SKIP);
      }
    } else {
      for (const name of inventory) {
        if (entryByName.has(name)) push(name, ModelImportAction.DELETE);
      }
      for (const entry of entries) push(entry.modelName, ModelImportAction.CREATE);
    }

    // SKIP operations are terminal from the start; every other operation is pending.
    for (const op of operations) {
      if (op.action === ModelImportAction.SKIP) op.state = ModelImportOperationState.SKIPPED;
    }
    return { operations, entries: entryByName };
  }

  private async run(
    importId: string,
    plan: ImportPlan,
    executor: ModelImportExecutor,
  ): Promise<void> {
    const record = this.records.get(importId);
    if (!record) return;
    try {
      for (const op of record.status.operations) {
        if (!this.canWrite(importId)) throw new ModelImportLeaderChanged();
        if (op.action === ModelImportAction.SKIP) {
          op.state = ModelImportOperationState.SKIPPED;
          continue;
        }
        if (op.action === ModelImportAction.CREATE && this.deleteFailedFor(record, op.modelName)) {
          this.failOp(record, op, EXISTING_REMOVAL_FAILED);
          await this.persistOrWarn('op');
          continue;
        }

        op.state = ModelImportOperationState.RUNNING;
        record.status.updatedAt = now();
        this.recomputeSummary(record);
        await this.persistOrWarn('op');
        // The progress write is an await: a demotion while it was queued/pending must not let
        // this (now former) leader start the executor call. This is not the deliberately
        // non-abortable already-dispatched operation (matrix row 24) — nothing has run yet.
        if (!this.canWrite(importId)) throw new ModelImportLeaderChanged();

        const result =
          op.action === ModelImportAction.DELETE
            ? await executor.destroy(op.modelName, record.requestId)
            : await executor.create(plan.entries.get(op.modelName)!, record.requestId);

        // The already-dispatched operation finishes its teardown, but a peer may have adopted and
        // terminally resolved this job while it was in flight (A→B→A). Nothing more may run, and
        // the shared terminal row stays authoritative: abort before mutating or persisting.
        if (!this.canWrite(importId)) throw new ModelImportLeaderChanged();

        op.state = result.ok
          ? ModelImportOperationState.SUCCEEDED
          : ModelImportOperationState.FAILED;
        if (!result.ok) op.message = result.message;
        record.status.updatedAt = now();
        this.recomputeSummary(record);
        await this.persistOrWarn('op');
      }

      const failed = countFailed(record);
      record.status.state = failed > 0 ? ModelImportState.PARTIAL : ModelImportState.SUCCEEDED;
      record.status.finishedAt = now();
      record.status.updatedAt = record.status.finishedAt;
      record.status.message = `${record.status.summary.delete.succeeded} deleted, ${record.status.summary.create.succeeded} created, ${record.status.summary.skip} skipped, ${failed} failed`;
      await this.persistOrWarn('terminal');
      // The terminal persist is an await too: a demotion here means the new leader owns the
      // ledger, so emit neither the success audit line nor the notification.
      if (!this.canWrite(importId)) throw new ModelImportLeaderChanged();
      executor.audit(
        {
          audit: true,
          action: 'startModelImport',
          phase: 'terminal',
          actor: (record.actor && sanitizeAssertedActor(record.actor)) || SERVICE_ACTOR,
          importId,
          state: record.status.state,
          counts: {
            deleted: record.status.summary.delete.succeeded,
            deletedFailed: record.status.summary.delete.failed,
            created: record.status.summary.create.succeeded,
            createdFailed: record.status.summary.create.failed,
            skipped: record.status.summary.skip,
          },
        },
        'audit',
      );
      await this.notifications
        .createNotification({
          title: 'Model import finished',
          description: `${importId}: ${record.status.message}`,
          variant: failed > 0 ? 'warning' : 'info',
          source: { type: 'system' },
        })
        .catch(() => {});
    } catch (error) {
      const leaderChange = error instanceof ModelImportLeaderChanged;
      // A leader change is resolved locally only: the new leader adopted the shared ledger and is
      // its sole writer, so writing here could clobber its INTERRUPTED row. An unexpected throw
      // (the executor contract is never-throw, so this is a bug or an infrastructure failure)
      // happens while this process still owns the ledger: record FAILED and persist it, with the
      // raw error kept in the log line rather than the admin-readonly-visible status message.
      record.status.state = leaderChange ? ModelImportState.INTERRUPTED : ModelImportState.FAILED;
      record.status.message = leaderChange ? LEADER_CHANGE_ERROR : UNEXPECTED_FAILURE;
      record.status.finishedAt = now();
      record.status.updatedAt = record.status.finishedAt;
      for (const op of record.status.operations) {
        if (op.state === ModelImportOperationState.RUNNING) {
          op.state = ModelImportOperationState.FAILED;
          op.message = record.status.message;
        }
      }
      this.recomputeSummary(record);
      this.logger.warn(
        { importId, err: errorMessage(error) },
        leaderChange
          ? 'Model import stopped by a leader change'
          : 'Model import failed unexpectedly',
      );
      if (!leaderChange) await this.persistOrWarn('terminal');
    } finally {
      if (this.activeId === importId) this.activeId = null;
      this.running.delete(importId);
      this.superseded.delete(importId);
      this.settlementResolvers.get(importId)?.();
      this.settlementResolvers.delete(importId);
      this.trimTerminal();
    }
  }

  private failOp(record: ModelImportRecord, op: ModelImportOperation, message: string): void {
    op.state = ModelImportOperationState.FAILED;
    op.message = message;
    record.status.updatedAt = now();
    this.recomputeSummary(record);
  }

  private deleteFailedFor(record: ModelImportRecord, modelName: string): boolean {
    return record.status.operations.some(
      (op) =>
        op.action === ModelImportAction.DELETE &&
        op.modelName === modelName &&
        op.state === ModelImportOperationState.FAILED,
    );
  }

  private recomputeSummary(record: ModelImportRecord): void {
    const summary = record.status.summary;
    summary.delete.succeeded = 0;
    summary.delete.failed = 0;
    summary.create.succeeded = 0;
    summary.create.failed = 0;
    for (const op of record.status.operations) {
      if (op.action === ModelImportAction.DELETE) {
        if (op.state === ModelImportOperationState.SUCCEEDED) summary.delete.succeeded++;
        else if (op.state === ModelImportOperationState.FAILED) summary.delete.failed++;
      } else if (op.action === ModelImportAction.CREATE) {
        if (op.state === ModelImportOperationState.SUCCEEDED) summary.create.succeeded++;
        else if (op.state === ModelImportOperationState.FAILED) summary.create.failed++;
      }
    }
  }

  /** The local ledger as the shared payload: retention applied, newest first. */
  private snapshot(): ModelImportStatus[] {
    this.trimTerminal();
    const out: ModelImportStatus[] = [];
    for (const id of this.order) {
      const record = this.records.get(id);
      if (record) out.push(record.status);
    }
    return out.reverse();
  }

  private async persist(): Promise<void> {
    await this.redis.set(this.key, JSON.stringify(this.snapshot()), 'EX', IMPORTS_TTL_SECS);
  }

  /**
   * Enqueue one shared write on the chain. Rejects when the SET fails (so `start()` can roll
   * back). `required` makes a closed gate reject instead of resolving silently.
   */
  private writeShared(required = false): Promise<void> {
    const run = this.writeChain.then(async () => {
      if (!this.canWrite()) {
        if (required) throw new Error('not the leader');
        return;
      }
      await this.persist();
    });
    this.writeChain = run.catch(() => {});
    return run;
  }

  /** Awaited write whose failure is logged, never thrown (operation and terminal transitions). */
  private async persistOrWarn(what: string): Promise<void> {
    try {
      await this.writeShared();
    } catch (error) {
      this.logger.warn(
        { what, err: errorMessage(error) },
        'Failed to write the model import status',
      );
    }
  }

  /** A malformed or absent value is "no imports", never a 500; a Redis error propagates. */
  private async readShared(): Promise<ModelImportStatus[]> {
    const raw = await this.redis.get(this.key);
    return raw === null ? [] : parseShared(raw);
  }

  /** Undo the local registration of a start whose shared write failed: no leak, no running job. */
  private rollbackStart(importId: string): void {
    this.records.delete(importId);
    this.running.delete(importId);
    if (this.activeId === importId) this.activeId = null;
    const index = this.order.indexOf(importId);
    if (index >= 0) this.order.splice(index, 1);
    this.settlements.delete(importId);
    this.settlementResolvers.delete(importId);
  }

  /**
   * Promotion: adopt the shared ledger as truth. Order is read → merge → resolve → install →
   * persist. Local jobs of this epoch are newer than anything the shared value holds and win,
   * except a job whose shared row is already terminal: a peer resolved it while this replica was
   * demoted, so the row is kept and the parked local job is superseded (A→B→A). Returns false
   * (leaving the write gate closed) when Redis could not be read or written, so the next tick
   * retries instead of leaving RUNNING rows forever.
   */
  private async adoptSharedLedger(): Promise<boolean> {
    let shared: ModelImportStatus[];
    try {
      shared = await this.readShared();
    } catch (error) {
      this.logger.error(
        { err: errorMessage(error) },
        'Failed to read the shared model import status; will retry',
      );
      return false;
    }

    const localInflight = this.order.filter((id) => this.running.has(id));
    const next = new Map<string, ModelImportRecord>();
    // A live local job keeps its whole record: `requestId` still tags its executor calls and
    // `actor` still stamps its terminal audit line.
    for (const id of localInflight) next.set(id, this.records.get(id)!);

    const sharedOldestFirst: string[] = [];
    const supersededLocal = new Set<string>();
    // `order` stays oldest-first; the shared rows arrive newest-first.
    for (const entry of [...shared].reverse()) {
      if (this.running.has(entry.importId)) {
        // A live local job normally wins. But a terminal shared row for it means a peer adopted
        // while this replica was demoted and resolved the job: the shared terminal row is truth.
        // Keep the job parked in `running` (its executor call is not abortable) but supersede it
        // so its run loop aborts and writes nothing after the call returns — A→B→A re-promotion
        // must not resurrect the RUNNING row nor dispatch the paired CREATE.
        if (!TERMINAL_STATES.has(entry.state)) continue;
        supersededLocal.add(entry.importId);
        this.superseded.add(entry.importId);
      } else if (!TERMINAL_STATES.has(entry.state)) {
        entry.state = ModelImportState.INTERRUPTED;
        entry.message = LEADER_CHANGE_ERROR;
        entry.finishedAt = now();
        entry.updatedAt = entry.finishedAt;
        for (const op of entry.operations) {
          if (op.state === ModelImportOperationState.RUNNING) {
            op.state = ModelImportOperationState.FAILED;
            op.message = LEADER_CHANGE_ERROR;
          }
        }
      }
      sharedOldestFirst.push(entry.importId);
      next.set(entry.importId, { status: entry });
    }

    this.records.clear();
    for (const [id, record] of next) this.records.set(id, record);
    this.order.splice(
      0,
      this.order.length,
      ...sharedOldestFirst,
      ...localInflight.filter((id) => !supersededLocal.has(id)),
    );
    for (const id of [...this.settlements.keys()]) {
      if (!next.has(id)) {
        this.settlements.delete(id);
        this.settlementResolvers.delete(id);
      }
    }

    try {
      await this.persist(); // trims to MAX_TERMINAL_IMPORTS and refreshes the TTL
    } catch (error) {
      this.logger.error(
        { err: errorMessage(error) },
        'Failed to rewrite the shared model import status after a leader change; will retry',
      );
      return false;
    }
    return true;
  }

  /**
   * Repair a shared value a stale leader clobbered after adoption. A demoted process keeps its
   * own `isLeader()` verdict for up to one renewal interval, so a SET enqueued in that blindness
   * window can land after this leader's adoption. One cheap GET per tick bounds the repair; an
   * absent key is an expiry, not a clobber. Never throws — the next tick retries.
   */
  private async reconcileSharedLedger(): Promise<void> {
    let raw: string | null;
    try {
      raw = await this.redis.get(this.key);
    } catch (error) {
      this.logger.warn(
        { err: errorMessage(error) },
        'Failed to read the shared model import status; will retry',
      );
      return;
    }
    if (raw === null) return;
    if (JSON.stringify(parseShared(raw)) === JSON.stringify(this.snapshot())) return;
    this.logger.warn(
      { what: 'reconcile' },
      'The shared model import status diverged from the leader ledger; repairing',
    );
    await this.persistOrWarn('reconcile');
  }

  /** Keep at most MAX_TERMINAL_IMPORTS finished jobs; evict the oldest. */
  private trimTerminal(): void {
    const terminal = this.order.filter((id) => {
      const record = this.records.get(id);
      return record !== undefined && TERMINAL_STATES.has(record.status.state);
    });
    for (const id of terminal.slice(0, Math.max(0, terminal.length - MAX_TERMINAL_IMPORTS))) {
      this.records.delete(id);
      this.settlements.delete(id);
      const index = this.order.indexOf(id);
      if (index >= 0) this.order.splice(index, 1);
    }
  }
}

function countFailed(record: ModelImportRecord): number {
  return record.status.operations.filter((op) => op.state === ModelImportOperationState.FAILED)
    .length;
}

/** Parse one shared value: anything malformed reads as "no imports". */
function parseShared(raw: string): ModelImportStatus[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.map(asStatus).filter((s): s is ModelImportStatus => s !== undefined);
}

/** Shape-check one shared row: the required contract fields, nothing invented. */
function asStatus(value: unknown): ModelImportStatus | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { importId, state, mode, startedAt, updatedAt, operations, summary } = record;
  if (typeof importId !== 'string' || typeof state !== 'string') return undefined;
  if (typeof mode !== 'string' || typeof startedAt !== 'string') return undefined;
  if (typeof updatedAt !== 'string') return undefined;
  if (!Array.isArray(operations) || typeof summary !== 'object' || summary === null) {
    return undefined;
  }
  // `onExisting` defaults to KEEP for a row written by an older shape.
  if (typeof record['onExisting'] !== 'string') record['onExisting'] = 'KEEP';
  return value as ModelImportStatus;
}
