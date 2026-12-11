// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';

import { ControlPlaneError } from '../../errors.js';
import {
  MoveInitiationService,
  MoveInitiatorNotReadyError,
  REBALANCER_ACTOR,
  type MoveInitiator,
  type MoveStartInput,
} from '../move-initiation.js';

const INPUT: MoveStartInput = {
  modelName: 'm1',
  instanceId: 'inst-000000000001',
  targetWorkerId: 'worker-2',
  targetDeviceIndices: [1],
};
const RESULT = { operationId: 'op-1', sourceInstanceId: 'inst-1', replacementInstanceId: 'inst-2' };

function fakeInitiator(): {
  initiator: MoveInitiator;
  start: ReturnType<typeof vi.fn>;
  isBusy: ReturnType<typeof vi.fn>;
} {
  const start = vi.fn(() => Promise.resolve(RESULT));
  const isBusy = vi.fn(() => true);
  return { initiator: { start, isBusy }, start, isBusy };
}

describe('MoveInitiationService', () => {
  it('unbound start rejects with MoveInitiatorNotReadyError', async () => {
    const service = new MoveInitiationService();
    const err: unknown = await service.start(INPUT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MoveInitiatorNotReadyError);
    expect(err).toBeInstanceOf(ControlPlaneError);
    expect(err).toMatchObject({
      statusCode: 503,
      code: 'INTERNAL_ERROR',
      name: 'MoveInitiatorNotReadyError',
    });
  });

  it('unbound isBusy throws MoveInitiatorNotReadyError', () => {
    expect(() => new MoveInitiationService().isBusy('m1')).toThrow(MoveInitiatorNotReadyError);
  });

  it('bound start delegates the input unchanged and returns the initiator result', async () => {
    const service = new MoveInitiationService();
    const { initiator, start } = fakeInitiator();
    service.bind(initiator);
    expect(service.isBound).toBe(true);
    await expect(service.start(INPUT)).resolves.toEqual(RESULT);
    expect(start).toHaveBeenCalledWith(INPUT);
  });

  it("bound start propagates the initiator's ControlPlaneError unchanged", async () => {
    const service = new MoveInitiationService();
    const boom = ControlPlaneError.notLeader();
    service.bind({ start: () => Promise.reject(boom), isBusy: () => false });
    const err: unknown = await service.start(INPUT).catch((e: unknown) => e);
    expect(err).toBe(boom);
  });

  it('bound isBusy delegates', () => {
    const service = new MoveInitiationService();
    const { initiator, isBusy } = fakeInitiator();
    service.bind(initiator);
    expect(service.isBusy('m1')).toBe(true);
    expect(isBusy).toHaveBeenCalledWith('m1');
  });

  it('a second bind throws and keeps the first initiator', async () => {
    const service = new MoveInitiationService();
    const first = fakeInitiator();
    service.bind(first.initiator);
    expect(() => service.bind(fakeInitiator().initiator)).toThrow(
      'MoveInitiationService is already bound',
    );
    await service.start(INPUT);
    expect(first.start).toHaveBeenCalledOnce();
  });

  it('REBALANCER_ACTOR is system:rebalancer', () => {
    expect(REBALANCER_ACTOR).toBe('system:rebalancer');
  });
});
