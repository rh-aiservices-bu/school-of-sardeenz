import Fastify from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';
import { RunnerState } from '@sardeenz/types';

/**
 * The inbound `x-request-id` a real receiver would see: Fastify's string, or the first value of a
 * repeated header — the same first-value rule every adoption edge applies (#342).
 */
function inboundRequestId(headers: IncomingHttpHeaders): string | undefined {
  const raw = headers['x-request-id'];
  return Array.isArray(raw) ? raw[0] : raw;
}

export interface MockRunnerServer {
  host: string;
  port: number;
  url: string;
  /**
   * Number of `POST /wake` calls received (#340). The control plane's wake path sends exactly one
   * per executed wake, so two concurrent wake triggers that dedupe to one wake leave this at 1.
   */
  readonly wakeRequests: number;
  /**
   * Inbound `x-request-id` of every `POST /sleep` call, in order (#342) — `undefined` when the
   * caller sent none. Lets a test assert the id the control plane put on the wire, not merely the
   * string it handed its client factory.
   */
  readonly sleepRequestIds: Array<string | undefined>;
  /** Inbound `x-request-id` of every `POST /wake` call, in order (#342). */
  readonly wakeRequestIds: Array<string | undefined>;
  setHealthState(state: RunnerState): void;
  setActiveRequests(n: number): void;
  /**
   * What `GET /sleep-status` reports (#241). Deliberately a separate flag from `healthState`, so a
   * READY-but-awake runner and a sleeping runner are independently modelable: `POST /sleep` keeps
   * flipping `healthState` only.
   */
  setSleeping(isSleeping: boolean): void;
  /**
   * Make `POST /wake` hang instead of answering (#340, scenario 2 — control-plane loss mid-wake).
   * The wake worker parks on the socket, which is how a restart strands an in-flight wake; the
   * hang is released by `close()` (the socket is reset and the client's fetch rejects).
   */
  setHangWake(hang: boolean): void;
  close(): Promise<void>;
}

export async function createMockRunner(): Promise<MockRunnerServer> {
  let healthState = RunnerState.STARTING;
  let activeRequests = 0;
  let wakeRequests = 0;
  let hangWake = false;
  // Engine-runner contract `SleepStatus` (#241): state recovery probes it to tell an awake runner
  // (re-adopt ACTIVE, route traffic) from a sleeping one (re-adopt SLEEPING, no endpoint).
  let isSleeping = false;
  const sleepRequestIds: Array<string | undefined> = [];
  const wakeRequestIds: Array<string | undefined> = [];

  // `forceCloseConnections` so `close()` resets a hanging `/wake` socket instead of waiting for a
  // handler that never resolves (#340 scenario 2's abandoned wake).
  const app = Fastify({ logger: false, forceCloseConnections: true });

  app.get('/health', () => ({
    state: healthState,
    activeRequests,
  }));

  app.post('/sleep', (req) => {
    sleepRequestIds.push(inboundRequestId(req.headers));
    healthState = RunnerState.SLEEPING;
    return { status: 'ok' };
  });

  // Engine-runner contract `getSleepStatus`. Reads its own flag (see setSleeping) so the mock can
  // model a READY-but-awake runner and a sleeping runner independently.
  app.get('/sleep-status', () => ({ isSleeping }));

  app.post('/wake', (req) => {
    // Counted before the hang check so the counter is accurate while the call is stuck.
    wakeRequestIds.push(inboundRequestId(req.headers));
    wakeRequests += 1;
    if (hangWake) return new Promise(() => {});
    healthState = RunnerState.STARTING;
    return { status: 'ok' };
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    get wakeRequests() {
      return wakeRequests;
    },
    sleepRequestIds,
    wakeRequestIds,
    setHealthState(state: RunnerState) {
      healthState = state;
    },
    setActiveRequests(n: number) {
      activeRequests = n;
    },
    setSleeping(next: boolean) {
      isSleeping = next;
    },
    setHangWake(hang: boolean) {
      hangWake = hang;
    },
    close: () => app.close(),
  };
}
