import Fastify from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';
import type { WorkerAgentComponents } from '@sardeenz/types';
import type { MockRunnerServer } from './mock-runner.js';

type RunnerSummary = WorkerAgentComponents['schemas']['RunnerSummary'];

/**
 * The inbound `x-request-id` a real worker would see: Fastify's string, or the first value of a
 * repeated header — the same first-value rule every adoption edge applies (#342).
 */
function inboundRequestId(headers: IncomingHttpHeaders): string | undefined {
  const raw = headers['x-request-id'];
  return Array.isArray(raw) ? raw[0] : raw;
}

export interface MockWorkerServer {
  url: string;
  /** Bodies of every POST /runners (start-runner) call, in order — for asserting forwarded fields. */
  startRequests: Array<Record<string, unknown>>;
  /** runnerId path params of every DELETE /runners/:runnerId (stop-runner) call, in order (#157). */
  stopRequests: string[];
  /**
   * How many `GET /runners` registry enumerations this worker has answered. The control plane's
   * tick must be exactly one per worker per tick — the recovery probe's answer is reused by the
   * reverse sweep (#241), so this counter is the single-enumeration proof.
   */
  readonly listRunnersRequests: number;
  /**
   * Inbound `x-request-id` of every POST /runners call, in order (#342) — `undefined` when the
   * caller sent none. The wire-level record of what the control plane actually sent.
   */
  startRequestIds: Array<string | undefined>;
  /** Inbound `x-request-id` of every DELETE /runners/:runnerId call, in order (#342). */
  stopRequestIds: Array<string | undefined>;
  /**
   * The registry `GET /runners` answers with (#286). Set it with `setListedRunners` to model a
   * worker that hosts runners the control plane is (or is not) aware of.
   */
  setListedRunners(runners: RunnerSummary[]): void;
  close(): Promise<void>;
}

/**
 * Backs a mock worker with either a single fixed runner (every start returns the same
 * host:port — the pre-#120 behavior, still correct for a worker that only ever hosts one
 * runner in a given test) or an ordered list of runners (each `POST /runners` call gets the
 * next one in sequence — needed to model #120's same-worker replica case, where a single
 * worker returns two *distinct* runner endpoints so their routing entries don't collide).
 */
export async function createMockWorker(
  runner: MockRunnerServer | MockRunnerServer[],
): Promise<MockWorkerServer> {
  let nextId = 1;
  let nextRunnerIndex = 0;
  const runners = Array.isArray(runner) ? runner : [runner];
  const startRequests: Array<Record<string, unknown>> = [];
  const stopRequests: string[] = [];
  const startRequestIds: Array<string | undefined> = [];
  const stopRequestIds: Array<string | undefined> = [];
  // Runner ids this worker has acknowledged (#340). Backs the `getRunner` liveness probe the
  // control plane's `reconcileMissingRunners` uses to decide an instance's runner is gone; without
  // it every started runner reads as absent and a live instance is reaped.
  const startedRunnerIds = new Set<string>();

  const app = Fastify({ logger: false });

  app.post('/runners', (req) => {
    startRequestIds.push(inboundRequestId(req.headers));
    startRequests.push((req.body ?? {}) as Record<string, unknown>);
    // Cycle through the provided runners in call order; once past the end, the last runner is
    // reused rather than throwing — most tests only ever start one or two instances per worker.
    const target = runners[Math.min(nextRunnerIndex, runners.length - 1)];
    nextRunnerIndex++;
    const runnerId = `runner-${nextId++}`;
    startedRunnerIds.add(runnerId);
    return {
      runnerId,
      host: target.host,
      port: target.port,
    };
  });

  // Liveness probe (worker-agent contract `getRunner`): 200 when this worker still hosts the
  // runner, 404 when it does not — the one answer reconciliation treats as evidence of a loss.
  app.get<{ Params: { runnerId: string } }>('/runners/:runnerId', (req, reply) => {
    if (!startedRunnerIds.has(req.params.runnerId)) {
      return reply.status(404).send({ error: 'runner not found' });
    }
    return { runnerId: req.params.runnerId };
  });

  app.delete<{ Params: { runnerId: string } }>('/runners/:runnerId', async (req, reply) => {
    stopRequestIds.push(inboundRequestId(req.headers));
    stopRequests.push(req.params.runnerId);
    await reply.status(204).send();
  });

  // Registry enumeration (#286): the control plane's reverse sweep lists this to find runners it
  // has no instance record for. Empty unless a test populates it.
  let listedRunners: RunnerSummary[] = [];
  let listRunnersRequests = 0;
  app.get('/runners', () => {
    listRunnersRequests += 1;
    return { runners: listedRunners };
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    startRequests,
    stopRequests,
    // Live count: assertions read it mid-test, after each tick.
    get listRunnersRequests() {
      return listRunnersRequests;
    },
    startRequestIds,
    stopRequestIds,
    setListedRunners: (runners: RunnerSummary[]) => {
      listedRunners = runners;
      // A listed runner is one the worker is actually hosting, so the liveness probe (#166) must
      // confirm it too — otherwise `reconcileMissingRunners` reads a registry entry as a 404 and
      // reaps the instance that owns it (#241's recovery scenarios rely on this coherence).
      for (const listed of runners) startedRunnerIds.add(listed.runnerId);
    },
    close: () => app.close(),
  };
}
