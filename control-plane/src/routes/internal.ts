import type { FastifyInstance } from 'fastify';
import { ModelLifecycleState } from '@sardeenz/types';

import type { RouteDeps } from './deps.js';
import { ControlPlaneError, StateConflictError } from '../errors.js';
import { deriveAggregateState } from '../services/model-lifecycle.js';
import { refreshModelRoutingState } from '../services/sleep-wake.js';
import { assertValidModelName } from '../utils/model-name.js';
import { normalizeRequestId } from '../utils/request-id.js';

export function registerInternalRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.post<{ Body: { modelName: string; requestId?: unknown } }>(
    '/api/v1/wake',
    async (request, reply) => {
      // Leader gate: only the leader instance should orchestrate wake operations.
      if (!deps.leaderElection.isLeader) {
        throw ControlPlaneError.notLeader();
      }

      const { modelName } = request.body ?? {};
      if (!modelName || typeof modelName !== 'string') {
        throw ControlPlaneError.invalidRequest('modelName is required');
      }
      assertValidModelName(modelName);

      // Correlation (#342): the contract's `requestId` body field is the declared slot; `request.id`
      // is already the adopted `x-request-id` header (or a generated Uuid). A body id that differs
      // from the header wins for the background wake, because the proxy sends both and the body is
      // the explicit statement of intent. Untrusted input: validated by the same rule as the header.
      const correlationId = normalizeRequestId(request.body?.requestId) ?? request.id;
      const log = request.log.child({ requestId: correlationId });

      const instances = await deps.lifecycle.getInstancesForModel(modelName);
      if (instances.length === 0) {
        throw ControlPlaneError.modelNotFound(modelName);
      }

      // Minimal multi-instance wake-on-request policy (#120 non-goal: load-aware fan-out is M8+):
      // if any instance is already serving or already waking, this trigger is satisfied without
      // touching anything else. Otherwise wake exactly one instance — the most-recently-active
      // SLEEPING one (max lastInferenceAt, tiebreak max stateChangedAt) — never all of them.
      if (instances.some((i) => i.state === ModelLifecycleState.ACTIVE)) {
        return reply.code(200).send({
          accepted: true,
          modelName,
          currentState: ModelLifecycleState.ACTIVE,
          message: 'Model is already active',
        });
      }

      if (instances.some((i) => i.state === ModelLifecycleState.STARTING)) {
        return reply.code(202).send({
          accepted: true,
          modelName,
          currentState: ModelLifecycleState.STARTING,
          message: 'Model is already waking up',
        });
      }

      const sleeping = instances.filter((i) => i.state === ModelLifecycleState.SLEEPING);
      if (sleeping.length === 0) {
        throw ControlPlaneError.invalidState(modelName, deriveAggregateState(instances), 'wake');
      }

      const target = [...sleeping].sort((a, b) => {
        const byInference = (b.lastInferenceAt ?? '').localeCompare(a.lastInferenceAt ?? '');
        if (byInference !== 0) return byInference;
        return b.stateChangedAt.localeCompare(a.stateChangedAt);
      })[0];

      if (!target.runnerHost || !target.runnerPort) {
        throw new ControlPlaneError(
          500,
          'INTERNAL_ERROR',
          `Instance ${target.instanceId} of ${modelName} has no runner endpoint`,
        );
      }

      // Atomically claim SLEEPING → STARTING before launching background work.
      // The CAS transition (Lua script) ensures only one concurrent request wins this instance;
      // a losing concurrent request finds a lost CAS below and answers idempotently.
      try {
        await deps.lifecycle.transition(modelName, target.instanceId, ModelLifecycleState.STARTING);
      } catch (err) {
        if (!(err instanceof StateConflictError)) throw err;
        // Lost the CAS race — another trigger is already waking this instance. Answer the benign
        // already-waking 202: the endpoint is documented as idempotent (proxy-control-plane.yaml),
        // and a 409 here would make the losing proxy replica abort its whole parked herd.
        return reply.code(202).send({
          accepted: true,
          modelName,
          currentState: ModelLifecycleState.STARTING,
          message: 'Model is already waking up',
        });
      }
      await refreshModelRoutingState(deps.lifecycle, deps.routingMap, modelName);

      const runnerClient = deps.createRunnerClient(
        target.runnerHost,
        target.runnerPort,
        correlationId,
      );

      // The child logger carries the correlation id into the work that outlives this 202 (#242).
      deps.sleepWake
        .wakeModel(modelName, target.instanceId, runnerClient, { claimed: true, logger: log })
        .catch((err: unknown) => {
          log.error({ err, modelName, instanceId: target.instanceId }, 'Background wake failed');
        });

      return reply.code(202).send({
        accepted: true,
        modelName,
        currentState: ModelLifecycleState.STARTING,
        message: 'Wake initiated',
      });
    },
  );

  app.get('/api/v1/routing-map', async (_request, reply) => {
    const routingMap = await deps.routingMap.getRoutingMap();
    return reply.code(200).send(routingMap);
  });
}
