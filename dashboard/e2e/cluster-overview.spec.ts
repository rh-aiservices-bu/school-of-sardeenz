import { test, expect, bffUrl } from './fixtures.js';

const WORKER_1 = {
  workerId: 'worker-a1b2',
  status: 'ONLINE' as const,
  devices: [
    {
      deviceIndex: 0,
      deviceType: 'CUDA',
      memoryTotalBytes: 80 * 1024 ** 3,
      memoryUsedBytes: 24 * 1024 ** 3,
      memoryAvailableBytes: 56 * 1024 ** 3,
    },
  ],
  modelCount: 2,
  lastHeartbeatAt: new Date().toISOString(),
};

const CLUSTER_STATUS_WITH_DATA = {
  workerCount: 1,
  workersOnline: 1,
  modelCounts: {
    total: 3,
    active: 2,
    sleeping: 1,
    starting: 0,
    error: 0,
    other: 0,
  },
  memory: {
    totalBytes: 80 * 1024 ** 3,
    usedBytes: 24 * 1024 ** 3,
    availableBytes: 56 * 1024 ** 3,
  },
};

test.describe('Cluster Overview', () => {
  test('shows Workers summary card', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS_WITH_DATA);

    await page.goto(bffUrl(bffPort, '/'));

    // Unscoped getByText('Workers') also matches the global nav sidebar link of the same name
    // (a strict-mode violation) — scope to the summary card itself.
    await expect(page.getByTestId('summary-card-workers').getByText('Workers')).toBeVisible();
  });

  test('shows Models summary card', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS_WITH_DATA);

    await page.goto(bffUrl(bffPort, '/'));

    // Unscoped getByText('Models') is a case-insensitive substring match and can also hit the
    // global nav sidebar link, or the inference URL banner's "MLServer models" text once
    // /api/config resolves — scope to the summary card itself.
    await expect(page.getByTestId('summary-card-models').getByText('Models')).toBeVisible();
  });

  test('placement panel opens the Fleet placement tab', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS_WITH_DATA);
    mockControlPlane.setWorkers([]);

    await page.goto(bffUrl(bffPort, '/'));
    await page.getByRole('link', { name: 'Open full view' }).click();

    await expect(page).toHaveURL(/\/workers\?tab=placement$/);
    await expect(page.getByRole('tab', { name: 'Placement' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  test('shows Alerts summary card', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS_WITH_DATA);

    await page.goto(bffUrl(bffPort, '/'));

    // Scoped to the summary card for consistency with the other summary-card assertions, which
    // must scope to avoid colliding with the global nav sidebar / inference URL banner text.
    await expect(page.getByTestId('summary-card-alerts').getByText('Alerts')).toBeVisible();
  });

  test('summary cards show correct counts from mock data', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS_WITH_DATA);

    await page.goto(bffUrl(bffPort, '/'));

    // Worker count should show 1 / 1. Scope by data-testid rather than a text filter: the
    // inference URL banner (rendered once /api/config resolves) contains "MLServer models" in
    // its OIP description, and PlaywrightLocator.filter({ hasText }) matches case-insensitively,
    // so `.filter({ hasText: 'Models' })` can race-pick that banner card instead of the actual
    // Models summary card once it mounts.
    const workersCard = page.getByTestId('summary-card-workers');
    await expect(workersCard.getByText('1', { exact: true })).toBeVisible();

    // Models total: 3
    const modelsCard = page.getByTestId('summary-card-models');
    await expect(modelsCard.getByText('3', { exact: true })).toBeVisible();
  });

  test('shows VRAM Usage section', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS_WITH_DATA);

    await page.goto(bffUrl(bffPort, '/'));

    await expect(page.getByRole('heading', { name: 'VRAM Usage' })).toBeVisible();
  });

  test('shows Model State Breakdown section', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS_WITH_DATA);

    await page.goto(bffUrl(bffPort, '/'));

    await expect(page.getByText('Model State Breakdown')).toBeVisible();
  });

  test('shows Recent Events section', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS_WITH_DATA);

    await page.goto(bffUrl(bffPort, '/'));

    await expect(page.getByText('Recent Events')).toBeVisible();
  });

  test('worker online count shown as all online when all workers up', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setWorkers([WORKER_1]);
    mockControlPlane.setClusterStatus({
      ...CLUSTER_STATUS_WITH_DATA,
      workerCount: 1,
      workersOnline: 1,
    });

    await page.goto(bffUrl(bffPort, '/'));

    const workersCard = page.getByTestId('summary-card-workers');
    await expect(workersCard.getByText('All online')).toBeVisible();
  });

  test('alerts card shows all clear when no issues', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus({
      workerCount: 1,
      workersOnline: 1,
      modelCounts: { total: 1, active: 1, error: 0 },
      memory: { totalBytes: 10_000, usedBytes: 5_000, availableBytes: 5_000 },
    });

    await page.goto(bffUrl(bffPort, '/'));

    const alertsCard = page.getByTestId('summary-card-alerts');
    await expect(alertsCard.getByText('All clear')).toBeVisible();
  });

  test('moves an active placement to a compatible worker and GPU', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    const gib = 1024 ** 3;
    const capability = {
      runnerType: 'vllm',
      engineName: 'vLLM',
      supportedModelTypes: ['LLM'],
      supportedDeviceTypes: ['CUDA'],
      maxTensorParallelism: 1,
      kvCacheElasticSharing: false,
    };
    mockControlPlane.setModels([
      {
        modelName: 'move-model',
        state: 'ACTIVE',
        runnerType: 'vllm',
        requiredMemory: 8 * gib,
        workerId: 'worker-source',
      },
    ]);
    mockControlPlane.setInstances('move-model', [
      {
        instanceId: 'inst-source',
        state: 'ACTIVE',
        workerId: 'worker-source',
        deviceIndices: [0],
      },
    ]);
    mockControlPlane.setWorkers([
      {
        workerId: 'worker-source',
        status: 'ONLINE',
        devices: [
          {
            deviceIndex: 0,
            deviceType: 'CUDA',
            memoryTotalBytes: 24 * gib,
            memoryUsedBytes: 8 * gib,
            memoryAvailableBytes: 16 * gib,
          },
        ],
        runnerCapabilities: [capability],
      },
      {
        workerId: 'worker-target',
        status: 'ONLINE',
        devices: [
          {
            deviceIndex: 1,
            deviceType: 'CUDA',
            memoryTotalBytes: 24 * gib,
            memoryUsedBytes: 0,
            memoryAvailableBytes: 24 * gib,
          },
        ],
        runnerCapabilities: [capability],
      },
    ]);
    mockControlPlane.setClusterMemory({
      workers: [
        {
          workerId: 'worker-source',
          devices: [
            {
              deviceIndex: 0,
              deviceType: 'CUDA',
              memoryTotalBytes: 24 * gib,
              memoryUsedBytes: 8 * gib,
              memoryAvailableBytes: 16 * gib,
            },
          ],
          models: [
            {
              modelName: 'move-model',
              instanceId: 'inst-source',
              state: 'ACTIVE',
              memoryUsedBytes: 8 * gib,
              deviceIndices: [0],
            },
          ],
        },
        {
          workerId: 'worker-target',
          devices: [
            {
              deviceIndex: 1,
              deviceType: 'CUDA',
              memoryTotalBytes: 24 * gib,
              memoryUsedBytes: 0,
              memoryAvailableBytes: 24 * gib,
            },
          ],
          models: [],
        },
      ],
    });

    await page.goto(bffUrl(bffPort, '/'));
    await page.getByRole('button', { name: 'Actions for move-model' }).click();
    await page.getByRole('menuitem', { name: 'Move' }).click();
    await expect(page.getByRole('dialog', { name: 'Move model instance' })).toBeVisible();
    await page.getByLabel('Target worker').selectOption('worker-target');
    await page.getByLabel('GPU 1').check();

    const requestPromise = page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().endsWith('/move'),
    );
    await page.getByRole('button', { name: 'Move instance' }).click();
    const request = await requestPromise;

    expect(request.postDataJSON()).toEqual({
      targetWorkerId: 'worker-target',
      targetDeviceIndices: [1],
    });
    await expect(page.getByText('Deploying replacement instance…')).toBeVisible();
  });

  test('lists each placed model only on the GPU that holds it', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    const gib = 1024 ** 3;
    const devices = [
      {
        deviceIndex: 0,
        deviceType: 'CUDA',
        memoryTotalBytes: 80 * gib,
        memoryUsedBytes: 40 * gib,
        memoryAvailableBytes: 40 * gib,
      },
      {
        deviceIndex: 1,
        deviceType: 'CUDA',
        memoryTotalBytes: 80 * gib,
        memoryUsedBytes: 0,
        memoryAvailableBytes: 80 * gib,
      },
    ];
    mockControlPlane.setWorkers([{ workerId: 'worker-two-gpus', status: 'ONLINE', devices }]);
    mockControlPlane.setClusterMemory({
      workers: [
        {
          workerId: 'worker-two-gpus',
          devices,
          models: [
            {
              modelName: 'Demo-Llama',
              instanceId: 'inst-llama',
              state: 'ACTIVE',
              memoryUsedBytes: 16 * gib,
              deviceIndices: [0],
            },
            {
              modelName: 'Demo-Mistral',
              instanceId: 'inst-mistral',
              state: 'ACTIVE',
              memoryUsedBytes: 16 * gib,
              deviceIndices: [0],
            },
            {
              modelName: 'Demo-Qwen',
              instanceId: 'inst-qwen',
              state: 'ACTIVE',
              memoryUsedBytes: 8 * gib,
              deviceIndices: [0],
            },
          ],
        },
      ],
    });

    await page.goto(bffUrl(bffPort, '/'));
    // All three models live on GPU 0; none may be repeated on GPU 1 as a 0-byte action row.
    for (const name of ['Demo-Llama', 'Demo-Mistral', 'Demo-Qwen']) {
      await expect(page.getByText(name)).toHaveCount(1);
    }
    // GPU 0 free = 80 - 40; GPU 1 free = the whole device.
    await expect(page.getByText('Free (40.0 GiB)')).toHaveCount(1);
    await expect(page.getByText('Free (80.0 GiB)')).toHaveCount(1);

    // Compact view: one line per GPU under the worker header, never one aggregate line.
    await page.getByRole('button', { name: /Compact view/ }).click();
    await expect(page.getByTestId('placement-device-worker-two-gpus-0')).toBeVisible();
    await expect(page.getByTestId('placement-device-worker-two-gpus-1')).toBeVisible();
    await expect(page.getByText('GPU 0 · CUDA')).toHaveCount(1);
    await expect(page.getByText('GPU 1 · CUDA')).toHaveCount(1);
    // Each line carries its own device figures: GPU 0 has the models' 40 GiB, GPU 1 is empty.
    await expect(page.getByText('40.0 GiB / 80.0 GiB — 50%')).toBeVisible();
    await expect(page.getByText('0 B / 80.0 GiB — 0%')).toBeVisible();
  });

  test('placement model name links to the model detail route', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    const gib = 1024 ** 3;
    const devices = [
      {
        deviceIndex: 0,
        deviceType: 'CUDA',
        memoryTotalBytes: 24 * gib,
        memoryUsedBytes: 8 * gib,
        memoryAvailableBytes: 16 * gib,
      },
    ];
    mockControlPlane.setModels([
      {
        modelName: 'Demo-Llama',
        state: 'ACTIVE',
        runnerType: 'vllm',
        requiredMemory: 8 * gib,
        workerId: 'worker-link',
      },
    ]);
    mockControlPlane.setWorkers([{ workerId: 'worker-link', status: 'ONLINE', devices }]);
    mockControlPlane.setClusterMemory({
      workers: [
        {
          workerId: 'worker-link',
          devices,
          models: [
            {
              modelName: 'Demo-Llama',
              instanceId: 'inst-llama',
              state: 'ACTIVE',
              memoryUsedBytes: 8 * gib,
              deviceIndices: [0],
            },
          ],
        },
      ],
    });

    await page.goto(bffUrl(bffPort, '/'));
    await page.getByRole('link', { name: 'Demo-Llama' }).click();

    await expect(page).toHaveURL(/\/models\/Demo-Llama$/);
  });

  test('recent events link model and worker references and skip memory telemetry', async ({
    page,
    bffPort,
    mockControlPlane,
    testRedis,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS_WITH_DATA);

    await page.goto(bffUrl(bffPort, '/'));
    // Connected implies the BFF already subscribed to the cluster-events channel.
    await expect(page.locator('[aria-live="polite"]').first()).toHaveText('Live', {
      timeout: 10_000,
    });

    await testRedis.publishClusterEvent({
      type: 'WORKER_MEMORY_UPDATED',
      timestamp: new Date().toISOString(),
      workerId: 'worker-1',
      message: 'Memory report updated',
    });
    await testRedis.publishClusterEvent({
      type: 'MODEL_STATE_CHANGED',
      timestamp: new Date().toISOString(),
      modelName: 'event-model',
      workerId: 'worker-1',
      message: 'Model state transitioned',
    });

    // The lifecycle event proves the stream is flowing; its refs are navigation targets.
    await expect(page.getByText('Model state transitioned')).toBeVisible();
    await expect(page.getByRole('link', { name: 'event-model' })).toHaveAttribute(
      'href',
      '/models/event-model',
    );
    await expect(page.getByRole('link', { name: 'worker-1' })).toHaveAttribute(
      'href',
      '/workers/worker-1',
    );
    // Heartbeat telemetry is filtered out of the feed.
    await expect(page.getByText('Worker Memory Updated')).toHaveCount(0);
  });
});
