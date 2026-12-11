/**
 * Automated accessibility tests using axe-core.
 *
 * Scans each key page and view with the WCAG 2.1 AA ruleset.
 * Covers primary list views, detail views, forms, empty states, and modal flows.
 * Uses the existing E2E mock harness from fixtures.ts.
 */

import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import {
  NotificationVariant,
  WeightsManifestHintsFormat,
  type ControlPlaneComponents,
} from '@sardeenz/types';
import { test, expect, bffUrl } from './fixtures.js';
import { rebalancingFixture } from './helpers/rebalancing.js';

// ---------------------------------------------------------------------------
// Shared mock data
// ---------------------------------------------------------------------------

const CLUSTER_STATUS = {
  workerCount: 2,
  workersOnline: 2,
  modelCounts: {
    total: 3,
    active: 2,
    sleeping: 1,
    starting: 0,
    error: 0,
    other: 0,
  },
  memory: {
    totalBytes: 160 * 1024 ** 3,
    usedBytes: 48 * 1024 ** 3,
    availableBytes: 112 * 1024 ** 3,
  },
};

const WORKERS = [
  {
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
  },
  {
    workerId: 'worker-c3d4',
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
    modelCount: 1,
    lastHeartbeatAt: new Date().toISOString(),
  },
];

const MODELS = [
  {
    modelName: 'meta-llama/Llama-3.1-8B-Instruct',
    state: 'ACTIVE',
    runnerType: 'vllm',
    requiredMemory: 16 * 1024 ** 3,
    currentMemory: 15 * 1024 ** 3,
    workerId: 'worker-a1b2',
    pinned: false,
    createdAt: new Date(Date.now() - 3600_000).toISOString(),
    lastInferenceAt: new Date(Date.now() - 60_000).toISOString(),
  },
  {
    modelName: 'mistralai/Mistral-7B-Instruct-v0.3',
    state: 'SLEEPING',
    runnerType: 'vllm',
    requiredMemory: 8 * 1024 ** 3,
    currentMemory: 0,
    createdAt: new Date(Date.now() - 7200_000).toISOString(),
  },
];

const ACTIVE_MODEL = MODELS[0];
const WEIGHTS_ROOT_LISTING = {
  root: '/weights',
  path: '/weights',
  relativePath: '',
  entries: [
    {
      name: 'model-x',
      relativePath: 'model-x',
      path: '/weights/model-x',
      isModelDir: true,
      sizeBytes: 3 * 1024 ** 3,
      fileCount: 4,
      sizeCapped: false,
      manifestHints: {
        format: WeightsManifestHintsFormat.safetensors,
        sharded: true,
        hasConfig: true,
        hasTokenizer: true,
      },
    },
    {
      name: 'scratch',
      relativePath: 'scratch',
      path: '/weights/scratch',
      isModelDir: false,
      sizeBytes: 0,
      fileCount: 0,
      sizeCapped: false,
      manifestHints: {
        format: WeightsManifestHintsFormat.none,
        sharded: false,
        hasConfig: false,
        hasTokenizer: false,
      },
    },
  ],
} satisfies ControlPlaneComponents['schemas']['WeightsListing'];
const NOTIFICATIONS: ControlPlaneComponents['schemas']['Notification'][] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Model is ready',
    description: 'meta-llama/Llama-3.1-8B-Instruct is ready for inference.',
    variant: NotificationVariant.success,
    timestamp: '2025-01-15T12:30:00.000Z',
    isRead: false,
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    title: 'Worker memory is low',
    description: 'worker-a1b2 has limited available GPU memory.',
    variant: NotificationVariant.warning,
    timestamp: '2025-01-14T08:15:00.000Z',
    isRead: true,
  },
];
const WORKER_DETAIL = {
  ...WORKERS[0],
  models: [
    {
      modelName: ACTIVE_MODEL.modelName,
      state: 'ACTIVE',
      memoryUsedBytes: 15 * 1024 ** 3,
    },
  ],
  runnerCapabilities: [
    {
      runnerType: 'vllm',
      engineName: 'vLLM',
      supportedModelTypes: ['llm'],
      supportedDeviceTypes: ['CUDA'],
    },
  ],
  joinedAt: new Date(Date.now() - 3600_000).toISOString(),
};

// WCAG 2.1 AA tags
const A11Y_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

// ---------------------------------------------------------------------------
// Helper — run AxeBuilder and assert zero violations
// ---------------------------------------------------------------------------

async function runA11yCheck(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();

  const violations = results.violations.map(
    (v) => `[${v.impact}] ${v.id}: ${v.description} (${v.nodes.length} node(s))`,
  );
  expect(violations, `Accessibility violations:\n${violations.join('\n')}`).toHaveLength(0);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe('Accessibility — WCAG 2.1 AA scanning', () => {
  // ── Primary list views ────────────────────────────────────────────────────

  test('Cluster Overview (/) has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS);
    mockControlPlane.setWorkers(WORKERS);
    mockControlPlane.setModels(MODELS);

    await page.goto(bffUrl(bffPort, '/'));

    // Wait for the main content to be visible. Scope to the summary card: an unscoped
    // getByText('Workers') also matches the sidebar nav link and fails strict mode once
    // the card has rendered (see cluster-overview.spec.ts).
    await expect(page.getByTestId('summary-card-workers').getByText('Workers')).toBeVisible();

    await runA11yCheck(page);
  });

  test('Notification Drawer has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS);
    mockControlPlane.setNotifications(NOTIFICATIONS);

    await page.goto(bffUrl(bffPort, '/'));
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    // Badge name is now name-from-content ("Notifications <count>") — match with a regex so
    // the count doesn't break the lookup.
    await page.getByRole('button', { name: /^Notifications( \d+)?$/ }).click();

    const notificationDrawer = page.getByRole('region', { name: 'Notifications', exact: true });
    await expect(notificationDrawer).toBeVisible();
    for (const notification of NOTIFICATIONS) {
      const notificationItem = notificationDrawer.getByRole('listitem').filter({
        has: page.getByRole('heading', {
          name: `Notification ${notification.title}`,
          exact: true,
        }),
      });

      await expect(notificationItem).toBeVisible();
      await expect(
        notificationItem.getByRole('button', {
          name: `Remove notification: ${notification.title}`,
          exact: true,
        }),
      ).toBeVisible();
      const timestamp = await page.evaluate(
        (value) => new Date(value).toLocaleString(),
        notification.timestamp,
      );
      await expect(notificationItem.getByText(timestamp, { exact: true })).toBeVisible();
    }

    await page.getByRole('button', { name: 'Notification actions', exact: true }).click();
    await expect(
      notificationDrawer.getByRole('menuitem', { name: 'Mark all as read', exact: true }),
    ).toBeVisible();
    await expect(
      notificationDrawer.getByRole('menuitem', { name: 'Clear all', exact: true }),
    ).toBeVisible();

    await runA11yCheck(page);
  });

  test('Model List (/models) with data has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS);
    mockControlPlane.setModels(MODELS);

    await page.goto(bffUrl(bffPort, '/models'));

    // Wait for the table to render
    await expect(page.getByRole('grid', { name: 'Models' })).toBeVisible();

    await runA11yCheck(page);
  });

  test('Model List (/models) empty state has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS);
    mockControlPlane.setModels([]);

    await page.goto(bffUrl(bffPort, '/models'));

    await expect(page.getByText('No models deployed')).toBeVisible();

    await runA11yCheck(page);
  });

  test('Worker List (/workers) with data has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS);
    mockControlPlane.setWorkers(WORKERS);

    await page.goto(bffUrl(bffPort, '/workers'));

    await expect(page.getByRole('grid', { name: 'Workers' })).toBeVisible();

    await runA11yCheck(page);
  });

  test('Worker List (/workers) empty state has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS);
    mockControlPlane.setWorkers([]);

    await page.goto(bffUrl(bffPort, '/workers'));

    await expect(page.getByText('No workers registered')).toBeVisible();

    await runA11yCheck(page);
  });

  test('Weights (/weights) has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setWeights({ '': WEIGHTS_ROOT_LISTING });

    await page.goto(bffUrl(bffPort, '/weights'));

    await expect(page.getByRole('grid', { name: 'Weights' })).toBeVisible();

    await runA11yCheck(page);
  });

  test('Rebalancing (/rebalancing) has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setRebalancing(rebalancingFixture());

    await page.goto(bffUrl(bffPort, '/rebalancing'));

    await expect(page.getByRole('grid', { name: 'Rebalancing recommendations' })).toBeVisible();

    await runA11yCheck(page);
  });

  // ── Detail views ──────────────────────────────────────────────────────────

  test('Model Detail (/models/:name) has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setModels(MODELS);

    const encodedName = encodeURIComponent(ACTIVE_MODEL.modelName);
    await page.goto(bffUrl(bffPort, `/models/${encodedName}`));

    // Wait for the model heading to appear
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(
      page.getByRole('heading', { level: 1, name: ACTIVE_MODEL.modelName }),
    ).toBeVisible();

    await runA11yCheck(page);
  });

  test('Worker Detail (/workers/:id) has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    const workerId = WORKERS[0].workerId;
    mockControlPlane.setWorkers(WORKERS, { [workerId]: WORKER_DETAIL });

    const encodedId = encodeURIComponent(workerId);
    await page.goto(bffUrl(bffPort, `/workers/${encodedId}`));

    // Wait for the worker heading to appear
    await expect(page.getByRole('heading', { name: workerId })).toBeVisible();

    await runA11yCheck(page);
  });

  // ── Form views ────────────────────────────────────────────────────────────

  test('Model Deploy form (/models/deploy) has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS);

    await page.goto(bffUrl(bffPort, '/models/deploy'));

    // Wait for the form to be visible
    await expect(page.getByText('Deploy Model')).toBeVisible();

    await runA11yCheck(page);
  });

  // ── Modal flows ───────────────────────────────────────────────────────────

  test('Delete model confirmation modal has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setModels([ACTIVE_MODEL]);

    await page.goto(bffUrl(bffPort, '/models'));
    await expect(page.getByRole('grid', { name: 'Models' })).toBeVisible();

    // Open the kebab menu and click Delete to open the modal
    await page.locator(`button[aria-label="Actions for ${ACTIVE_MODEL.modelName}"]`).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();

    // Wait for the modal to appear
    await expect(page.getByText('Delete model?')).toBeVisible();

    await runA11yCheck(page);
  });

  // ── Metrics ───────────────────────────────────────────────────────────────

  test('Metrics Dashboard (/metrics) has no accessibility violations', async ({
    page,
    bffPort,
    mockControlPlane,
    mockPrometheus,
  }) => {
    mockControlPlane.setClusterStatus(CLUSTER_STATUS);
    // Prometheus mock returns empty data by default, which is fine for a11y testing

    await page.goto(bffUrl(bffPort, '/metrics'));

    // Wait for the metrics page heading
    await expect(page.getByText('Metrics').first()).toBeVisible();

    // Wait for charts to settle (loading spinners to resolve or empty states to appear)
    await page.waitForTimeout(1000);

    await runA11yCheck(page);

    void mockPrometheus;
  });
});
