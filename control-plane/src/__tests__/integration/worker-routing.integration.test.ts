import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import {
  DeviceType,
  ModelLifecycleState,
  Protocol,
  RunnerState,
  WorkerStatus,
} from '@sardeenz/types';

import { buildApiApp, canConnect, createHarness, type TestHarness } from './helpers/harness.js';
import { createMockRunner, type MockRunnerServer } from './helpers/mock-runner.js';
import { createMockWorker, type MockWorkerServer } from './helpers/mock-worker.js';
import { RunnerClient } from '../../clients/runner.js';

const AVAILABLE = await canConnect();

const WORKER_ID = 'w1';
const MEM = 8_000_000_000;

describe.skipIf(!AVAILABLE)('Worker routing integration', () => {
  let harness: TestHarness;
  let runner: MockRunnerServer;
  let worker: MockWorkerServer;

  beforeAll(async () => {
    runner = await createMockRunner();
    worker = await createMockWorker(runner);
  });

  afterAll(async () => {
    await worker.close();
    await runner.close();
  });

  beforeEach(async () => {
    harness = createHarness();
    await harness.setup();
    runner.setActiveRequests(0);
    runner.setHealthState(RunnerState.STARTING);
  });

  afterEach(async () => {
    await harness?.teardown();
  });

  it('worker join: register and discover appears in pool as ONLINE', async () => {
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: worker.url,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });

    const record = harness.workerPool.getWorker(WORKER_ID);
    expect(record).not.toBeNull();
    expect(record!.status).toBe(WorkerStatus.ONLINE);
    expect(record!.capabilities.length).toBe(1);
    expect(record!.capabilities[0].runnerType).toBe('vllm');
    expect(record!.devices[0].memoryTotalBytes).toBe(16_000_000_000);
  });

  it('worker leave: expired heartbeat transitions worker to OFFLINE', async () => {
    // Use a very short heartbeat timeout so we can test expiry
    const shortHarness = createHarness();
    // Override the workerPool with a 1-second timeout
    await shortHarness.setup();

    await shortHarness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: worker.url,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });

    const before = shortHarness.workerPool.getWorker(WORKER_ID);
    expect(before?.status).toBe(WorkerStatus.ONLINE);

    // Delete the heartbeat key to simulate expiry
    const heartbeatKey = `${shortHarness.keyPrefix}:workers:${WORKER_ID}:heartbeat`;
    await shortHarness.redis.del(heartbeatKey);

    // Re-check heartbeats — worker should now be OFFLINE
    await shortHarness.workerPool.checkHeartbeats();

    const after = shortHarness.workerPool.getWorker(WORKER_ID);
    expect(after?.status).toBe(WorkerStatus.OFFLINE);

    await shortHarness.teardown();
  });

  it('routing map consistency: deploy → routing entry → sleep → entry removed → wake → entry restored', async () => {
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: worker.url,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });

    const MODEL = 'routing-model';
    const INSTANCE_ID = 'inst-routing-model';
    await harness.modelRepository.create({
      name: MODEL,
      runnerType: 'vllm',
      modelPath: `/models/${MODEL}`,
      requiredMemory: MEM,
      deviceType: 'CUDA',
    });

    await harness.lifecycle.createInstance(MODEL, INSTANCE_ID, WORKER_ID);
    await harness.lifecycle.transition(MODEL, INSTANCE_ID, ModelLifecycleState.STARTING);

    runner.setHealthState(RunnerState.READY);
    await harness.deployOrchestration.deployModel({
      protocol: Protocol.openai,
      modelName: MODEL,
      instanceId: INSTANCE_ID,
      workerId: WORKER_ID,
      runnerType: 'vllm',
      modelPath: `/models/${MODEL}`,
      requiredMemory: MEM,
      tensorParallel: 1,
      devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
    });

    // After deploy: routing entry exists with 1 endpoint
    const deployEntry = await harness.routingMap.getEntry(MODEL);
    expect(deployEntry).not.toBeNull();
    expect(deployEntry!.endpoints.length).toBe(1);
    expect(deployEntry!.endpoints[0].host).toBe(runner.host);
    expect(deployEntry!.endpoints[0].port).toBe(runner.port);

    // Sleep: routing entry endpoints should be cleared
    const runnerClient = new RunnerClient({ host: runner.host, port: runner.port });
    runner.setActiveRequests(0);
    await harness.sleepWake.sleepModel(MODEL, INSTANCE_ID, runnerClient);

    const sleepEntry = await harness.routingMap.getEntry(MODEL);
    expect(sleepEntry?.endpoints.length ?? 0).toBe(0);

    // Wake: routing entry endpoints should be restored
    setTimeout(() => runner.setHealthState(RunnerState.READY), 200);
    await harness.sleepWake.wakeModel(MODEL, INSTANCE_ID, runnerClient);

    const wakeEntry = await harness.routingMap.getEntry(MODEL);
    expect(wakeEntry).not.toBeNull();
    expect(wakeEntry!.endpoints.length).toBe(1);
    expect(wakeEntry!.endpoints[0].host).toBe(runner.host);
    expect(wakeEntry!.endpoints[0].port).toBe(runner.port);
  });

  it('CP → worker: starting a runner delivers the request id on POST /runners (#342)', async () => {
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: worker.url,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });

    const MODEL = 'correlated-start-model';
    await harness.modelRepository.create({
      name: MODEL,
      runnerType: 'vllm',
      modelPath: `/models/${MODEL}`,
      requiredMemory: MEM,
      deviceType: 'CUDA',
    });
    runner.setHealthState(RunnerState.READY);

    // The real API app: `genReqId` adopts the header, `onSend` echoes it, and the deploy route
    // hands `request.id` to the orchestration that calls the worker.
    const app = await buildApiApp(harness);
    const mark = worker.startRequestIds.length;
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/models/${MODEL}/instances`,
        headers: { 'x-request-id': 'rid-start-9' },
      });
      expect(res.statusCode).toBe(202);
      expect(res.headers['x-request-id']).toBe('rid-start-9');

      // The mock recorded the id off the wire, not the string the CP handed its client factory.
      await vi.waitFor(() => {
        expect(worker.startRequestIds[mark]).toBe('rid-start-9');
      });
      // Let the background deployment settle before teardown.
      await vi.waitFor(async () => {
        const instances = await harness.lifecycle.getInstancesForModel(MODEL);
        expect(instances.map((instance) => instance.state)).toEqual([ModelLifecycleState.ACTIVE]);
      });
    } finally {
      await app.close();
    }
  });

  it('CP → worker: stopping a runner delivers the request id on DELETE /runners/{id} (#342)', async () => {
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: worker.url,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });

    const MODEL = 'correlated-stop-model';
    const INSTANCE_ID = 'inst-correlated-stop';
    await harness.modelRepository.create({
      name: MODEL,
      runnerType: 'vllm',
      modelPath: `/models/${MODEL}`,
      requiredMemory: MEM,
      deviceType: 'CUDA',
    });
    await harness.lifecycle.createInstance(MODEL, INSTANCE_ID, WORKER_ID);
    await harness.lifecycle.transition(MODEL, INSTANCE_ID, ModelLifecycleState.STARTING);
    runner.setHealthState(RunnerState.READY);
    await harness.deployOrchestration.deployModel({
      protocol: Protocol.openai,
      modelName: MODEL,
      instanceId: INSTANCE_ID,
      workerId: WORKER_ID,
      runnerType: 'vllm',
      modelPath: `/models/${MODEL}`,
      requiredMemory: MEM,
      tensorParallel: 1,
      devices: [{ deviceIndex: 0, deviceType: 'CUDA' }],
    });
    // Rule 8, the other half of the contract: this deploy had no client request, so the worker
    // saw no id at all rather than a fabricated one.
    expect(worker.startRequestIds.at(-1)).toBeUndefined();

    const app = await buildApiApp(harness);
    const mark = worker.stopRequestIds.length;
    try {
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/models/${MODEL}/instances/${INSTANCE_ID}`,
        headers: { 'x-request-id': 'rid-stop-7' },
      });
      expect(res.statusCode).toBe(202);
      expect(res.headers['x-request-id']).toBe('rid-stop-7');

      await vi.waitFor(() => {
        expect(worker.stopRequestIds[mark]).toBe('rid-stop-7');
      });
      // Let the background teardown finish before teardown truncates the database.
      await vi.waitFor(async () => {
        expect(await harness.lifecycle.getInstance(MODEL, INSTANCE_ID)).toBeNull();
      });
    } finally {
      await app.close();
    }
  });

  it('CP → worker: an id the adoption edge strips never reaches the worker (#342)', async () => {
    await harness.registerWorker({
      workerId: WORKER_ID,
      managementUrl: worker.url,
      devices: [{ deviceIndex: 0, deviceType: DeviceType.CUDA, memoryTotalBytes: 16_000_000_000 }],
    });

    const MODEL = 'stripped-id-model';
    await harness.modelRepository.create({
      name: MODEL,
      runnerType: 'vllm',
      modelPath: `/models/${MODEL}`,
      requiredMemory: MEM,
      deviceType: 'CUDA',
    });
    runner.setHealthState(RunnerState.READY);

    const app = await buildApiApp(harness);
    const mark = worker.startRequestIds.length;
    // 129 characters: valid charset, over the cap, so the adoption edge must replace it.
    const tooLong = 'y'.repeat(129);
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/models/${MODEL}/instances`,
        headers: { 'x-request-id': tooLong },
      });
      expect(res.statusCode).toBe(202);
      const adopted = res.headers['x-request-id'] as string;
      expect(adopted).not.toBe(tooLong);
      expect(adopted.length).toBeLessThanOrEqual(128);

      // The hop carries the adopted id. Were the route to forward the raw header instead, this
      // assertion — and nothing else in the suite — would red.
      await vi.waitFor(() => {
        expect(worker.startRequestIds[mark]).toBe(adopted);
      });
      await vi.waitFor(async () => {
        const instances = await harness.lifecycle.getInstancesForModel(MODEL);
        expect(instances.map((instance) => instance.state)).toEqual([ModelLifecycleState.ACTIVE]);
      });
    } finally {
      await app.close();
    }
  });
});
