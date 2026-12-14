import { test, expect, bffUrl } from './fixtures.js';
import type { MockModelInfo, MockControlPlane } from './fixtures.js';
import type { Page } from '@playwright/test';

const ACTIVE_MODEL: MockModelInfo = {
  modelName: 'meta-llama/Llama-3.1-8B-Instruct',
  state: 'ACTIVE',
  runnerType: 'vllm',
  requiredMemory: 16 * 1024 ** 3,
  currentMemory: 15 * 1024 ** 3,
  workerId: 'worker-a1b2',
  pinned: false,
  createdAt: new Date(Date.now() - 3600_000).toISOString(),
  lastInferenceAt: new Date(Date.now() - 60_000).toISOString(),
};

const SLEEPING_MODEL: MockModelInfo = {
  modelName: 'mistralai/Mistral-7B-Instruct-v0.3',
  state: 'SLEEPING',
  runnerType: 'vllm',
  requiredMemory: 8 * 1024 ** 3,
  currentMemory: 0,
  createdAt: new Date(Date.now() - 7200_000).toISOString(),
};

const STOPPED_MODEL: MockModelInfo = {
  modelName: 'stopped/model',
  state: 'STOPPED',
  runnerType: 'vllm',
  requiredMemory: 8 * 1024 ** 3,
  createdAt: new Date(Date.now() - 7200_000).toISOString(),
};

test.describe('Model Management', () => {
  test.describe('Model List', () => {
    test('renders model table when models exist', async ({ page, bffPort, mockControlPlane }) => {
      mockControlPlane.setModels([ACTIVE_MODEL, SLEEPING_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      await expect(page.getByRole('grid', { name: 'Models' })).toBeVisible();
    });

    test('shows model names in the table', async ({ page, bffPort, mockControlPlane }) => {
      mockControlPlane.setModels([ACTIVE_MODEL, SLEEPING_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      await expect(page.getByText(ACTIVE_MODEL.modelName)).toBeVisible();
      await expect(page.getByText(SLEEPING_MODEL.modelName)).toBeVisible();
    });

    test('shows empty state when no models deployed', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([]);

      await page.goto(bffUrl(bffPort, '/models'));

      await expect(page.getByText('No models deployed')).toBeVisible();
    });

    test('shows Deploy Model button in toolbar when models exist', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      await expect(page.getByRole('button', { name: 'Deploy Model' })).toBeVisible();
    });

    test('shows Deploy Model button in empty state', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([]);

      await page.goto(bffUrl(bffPort, '/models'));

      await expect(page.getByRole('button', { name: 'Deploy Model' }).first()).toBeVisible();
    });

    test('Deploy Model button navigates to deploy form', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));
      await page.getByRole('button', { name: 'Deploy Model' }).click();

      await expect(page).toHaveURL(/\/models\/deploy$/);
    });

    test('clicking model name navigates to model detail', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));
      await page.getByText(ACTIVE_MODEL.modelName).click();

      await expect(page).toHaveURL(
        new RegExp(`/models/${encodeURIComponent(ACTIVE_MODEL.modelName).replace(/\//g, '%2F')}`),
      );
    });

    test('model row shows the instances count column', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([{ ...ACTIVE_MODEL, instanceCount: 2 }]);

      await page.goto(bffUrl(bffPort, '/models'));

      await expect(page.getByRole('grid', { name: 'Models' })).toBeVisible();
      // Instances column renders a link with the pluralized count (models.json
      // list.instances.count / count_other).
      await expect(page.getByRole('link', { name: '2 instances' })).toBeVisible();
    });

    test('Add instance action increments the model instance count', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]); // auto-derives 1 instance

      await page.goto(bffUrl(bffPort, '/models'));
      await expect(page.getByRole('link', { name: '1 instance' })).toBeVisible();

      await page.locator(`button[aria-label="Actions for ${ACTIVE_MODEL.modelName}"]`).click();
      await page.getByRole('menuitem', { name: 'Add instance' }).click();

      // POST /instances -> 202, mutation invalidates ['models'] -> refetch shows the new count.
      await expect(page.getByRole('link', { name: '2 instances' })).toBeVisible({
        timeout: 5_000,
      });
    });

    test('single-page results render only the top paginator', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL, SLEEPING_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      await expect(page.getByRole('navigation', { name: 'Models pagination (top)' })).toBeVisible();
      // Two models fit on one page (page size 20), so the bottom paginator is not rendered.
      await expect(
        page.getByRole('navigation', { name: 'Models pagination (bottom)' }),
      ).toHaveCount(0);
    });

    test('search filters by model name case-insensitively and clears', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL, SLEEPING_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      const search = page.getByRole('textbox', { name: 'Filter models by name' });
      await search.fill('MISTRAL');

      await expect(page.getByRole('link', { name: SLEEPING_MODEL.modelName })).toBeVisible();
      await expect(page.getByRole('link', { name: ACTIVE_MODEL.modelName })).not.toBeVisible();

      await page.getByRole('button', { name: 'Clear search' }).click();

      await expect(page.getByRole('link', { name: ACTIVE_MODEL.modelName })).toBeVisible();
      await expect(page.getByRole('link', { name: SLEEPING_MODEL.modelName })).toBeVisible();
    });

    test('search matches display names', async ({ page, bffPort, mockControlPlane }) => {
      mockControlPlane.setModels([
        ACTIVE_MODEL,
        { ...SLEEPING_MODEL, displayName: 'Friendly Mistral' },
      ]);

      await page.goto(bffUrl(bffPort, '/models'));

      await page.getByRole('textbox', { name: 'Filter models by name' }).fill('friendly');

      await expect(page.getByRole('link', { name: 'Friendly Mistral' })).toBeVisible();
      await expect(page.getByRole('link', { name: ACTIVE_MODEL.modelName })).not.toBeVisible();
    });

    test('search with no matches shows the filtered empty state and Clear filters resets it', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      await page.getByRole('textbox', { name: 'Filter models by name' }).fill('no-such-model');

      await expect(page.getByText('No models match the filter')).toBeVisible();

      await page.getByRole('button', { name: 'Clear filters' }).click();

      await expect(page.getByRole('link', { name: ACTIVE_MODEL.modelName })).toBeVisible();
    });

    test('search composes with the URL-backed state filter', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL, SLEEPING_MODEL]);

      await page.goto(bffUrl(bffPort, '/models?state=ACTIVE'));

      await expect(page.getByRole('link', { name: ACTIVE_MODEL.modelName })).toBeVisible();
      await expect(page.getByRole('link', { name: SLEEPING_MODEL.modelName })).not.toBeVisible();

      const search = page.getByRole('textbox', { name: 'Filter models by name' });
      await search.fill('mistral');

      // The sleeping model matches the search but not the state filter.
      await expect(page.getByText('No models match the filter')).toBeVisible();

      await search.fill('llama');

      await expect(page.getByRole('link', { name: ACTIVE_MODEL.modelName })).toBeVisible();
    });
  });

  test.describe('Deploy Form', () => {
    test('deploy form has model name field', async ({ page, bffPort }) => {
      await page.goto(bffUrl(bffPort, '/models/deploy'));
      // #model-name, not getByLabel — "Served Model Name" (ADR-020) is a substring superset of
      // "Model Name", and the required-field "*" suffix in the accessible name defeats exact
      // matching too, so an id locator is the unambiguous choice here.
      await expect(page.locator('#model-name')).toBeVisible();
    });

    test('deploy form has runner type field', async ({ page, bffPort }) => {
      await page.goto(bffUrl(bffPort, '/models/deploy'));
      await expect(page.locator('#runner-type')).toBeVisible();
    });

    test('deploy form has model path field', async ({ page, bffPort }) => {
      await page.goto(bffUrl(bffPort, '/models/deploy'));
      await expect(page.getByLabel('Model Path')).toBeVisible();
    });

    test('deploy form has required memory field', async ({ page, bffPort }) => {
      await page.goto(bffUrl(bffPort, '/models/deploy'));
      await expect(page.getByLabel('Required Memory (GiB)')).toBeVisible();
    });

    test('deploy form shows validation errors on empty submit', async ({ page, bffPort }) => {
      await page.goto(bffUrl(bffPort, '/models/deploy'));

      // Clear required memory field which has a default, and click deploy
      await page.locator('#required-memory').fill('');
      await page.getByRole('button', { name: 'Deploy' }).click();

      // Should show at least one validation error
      await expect(page.getByText('required', { exact: false }).first()).toBeVisible();
    });

    test('deploy form cancel returns to model list', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([]);

      await page.goto(bffUrl(bffPort, '/models/deploy'));
      await page.getByRole('button', { name: 'Cancel' }).click();

      await expect(page).toHaveURL(/\/models$/);
    });

    test('deploy flow: fill form and submit deploys model', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([]);

      await page.goto(bffUrl(bffPort, '/models/deploy'));

      await page.locator('#model-name').fill('test-model/7b');
      await page.getByLabel('Model Path').fill('/models/test-model/7b');
      await page.getByLabel('Required Memory (GiB)').fill('8');

      await page.locator('#runtime-module').selectOption('vllm-0.21');

      await page.getByRole('button', { name: 'Deploy' }).click();

      // Deploy opens the launch-logs modal; navigation happens on close.
      await page.getByRole('button', { name: 'Close' }).last().click();

      // After successful deployment, the BFF posts to the mock CP which returns 201,
      // then closing the launch-logs modal navigates to the model detail page.
      await expect(page).toHaveURL(/\/models\/test-model/, { timeout: 10_000 });
    });
  });

  test.describe('Delete Flow', () => {
    test('model row has actions kebab menu', async ({ page, bffPort, mockControlPlane }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      const actionsButton = page.locator(
        `button[aria-label="Actions for ${ACTIVE_MODEL.modelName}"]`,
      );
      await expect(actionsButton).toBeVisible();
    });

    test('delete action shows confirmation modal', async ({ page, bffPort, mockControlPlane }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      // Open kebab menu
      await page.locator(`button[aria-label="Actions for ${ACTIVE_MODEL.modelName}"]`).click();
      // Click Delete
      await page.getByRole('menuitem', { name: 'Delete' }).click();

      // Confirmation modal should appear
      await expect(page.getByText('Delete model?')).toBeVisible();
    });

    test('delete confirmation removes model from list', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL, SLEEPING_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      // Open kebab for the first model
      await page.locator(`button[aria-label="Actions for ${ACTIVE_MODEL.modelName}"]`).click();
      await page.getByRole('menuitem', { name: 'Delete' }).click();

      // Confirm deletion
      await page.getByRole('button', { name: 'Delete' }).click();

      // The model should no longer appear (BFF proxies DELETE to mock CP)
      await expect(page.getByRole('link', { name: ACTIVE_MODEL.modelName })).not.toBeVisible({
        timeout: 5_000,
      });
    });

    test('cancel on delete modal keeps model in list', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      await page.locator(`button[aria-label="Actions for ${ACTIVE_MODEL.modelName}"]`).click();
      await page.getByRole('menuitem', { name: 'Delete' }).click();
      await page.getByRole('button', { name: 'Cancel' }).click();

      // Model should still be visible
      await expect(page.getByText(ACTIVE_MODEL.modelName)).toBeVisible();
    });
  });

  test.describe('Start / Stop Flow', () => {
    test('STOPPED model row offers Start and Delete, not Sleep/Wake', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([STOPPED_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      await page.locator(`button[aria-label="Actions for ${STOPPED_MODEL.modelName}"]`).click();

      await expect(page.getByRole('menuitem', { name: 'Start' })).toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'Delete' })).toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'Sleep' })).not.toBeVisible();
      await expect(page.getByRole('menuitem', { name: 'Wake' })).not.toBeVisible();
    });

    test('Start action transitions the model out of STOPPED', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([STOPPED_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      await page.locator(`button[aria-label="Actions for ${STOPPED_MODEL.modelName}"]`).click();
      await page.getByRole('menuitem', { name: 'Start' }).click();

      // The mock CP flips the model to STARTING; the row should no longer show STOPPED.
      await expect(page.getByText('Stopped', { exact: true })).not.toBeVisible({
        timeout: 5_000,
      });
    });

    test('ACTIVE model row offers Stop, and Stop opens a confirmation', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);

      await page.goto(bffUrl(bffPort, '/models'));

      await page.locator(`button[aria-label="Actions for ${ACTIVE_MODEL.modelName}"]`).click();
      await page.getByRole('menuitem', { name: 'Stop' }).click();

      await expect(page.getByText('Stop model?')).toBeVisible();
    });
  });

  test.describe('Model Detail', () => {
    test('model detail page shows model name', async ({ page, bffPort, mockControlPlane }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);

      const encodedName = encodeURIComponent(ACTIVE_MODEL.modelName);
      // Register the waiter before navigation — the startup-logs hook fires on mount.
      const startupLogsResponse = page.waitForResponse((response) =>
        response.url().endsWith(`/api/models/${encodedName}/startup-logs`),
      );
      await page.goto(bffUrl(bffPort, `/models/${encodedName}`));

      await expect(
        page.getByRole('heading', { level: 1, name: ACTIVE_MODEL.modelName }),
      ).toBeVisible();

      const response = await startupLogsResponse;
      expect(response.status()).toBe(200);
    });
  });

  test.describe('Model Detail — Instances (#120)', () => {
    test('detail page shows the per-instance table with a row per instance', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);
      mockControlPlane.setInstances(ACTIVE_MODEL.modelName, [
        { instanceId: 'inst-alpha', state: 'ACTIVE', workerId: 'worker-a1b2' },
        { instanceId: 'inst-beta', state: 'SLEEPING' },
      ]);

      const encodedName = encodeURIComponent(ACTIVE_MODEL.modelName);
      await page.goto(bffUrl(bffPort, `/models/${encodedName}`));

      await expect(page.getByRole('heading', { level: 2, name: 'Instances' })).toBeVisible();
      const instancesGrid = page.getByRole('grid', { name: 'Instances' });
      await expect(instancesGrid).toBeVisible();
      await expect(instancesGrid.getByText('inst-alpha')).toBeVisible();
      await expect(instancesGrid.getByText('inst-beta')).toBeVisible();
      // Header row + 2 instance rows.
      await expect(instancesGrid.getByRole('row')).toHaveCount(3);
    });

    test('Add instance button on the detail page adds an instance row', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]); // auto-derives 1 instance
      mockControlPlane.setWorkers([]);

      const encodedName = encodeURIComponent(ACTIVE_MODEL.modelName);
      await page.goto(bffUrl(bffPort, `/models/${encodedName}`));

      const instancesGrid = page.getByRole('grid', { name: 'Instances' });
      await expect(instancesGrid.getByRole('row')).toHaveCount(2); // header + 1

      await page.getByRole('button', { name: 'Add instance' }).click();

      await expect(instancesGrid.getByRole('row')).toHaveCount(3, { timeout: 5_000 }); // header + 2
    });
  });

  test.describe('Model Detail — live runtime logs (#437)', () => {
    test('Live logs streams runtime output and closing the view closes the stream', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([ACTIVE_MODEL]);
      mockControlPlane.setInstances(ACTIVE_MODEL.modelName, [
        { instanceId: 'inst-alpha', state: 'ACTIVE', workerId: 'worker-a1b2' },
        { instanceId: 'inst-beta', state: 'STARTING', workerId: 'worker-a1b2' },
      ]);

      const encodedName = encodeURIComponent(ACTIVE_MODEL.modelName);
      await page.goto(bffUrl(bffPort, `/models/${encodedName}`));

      const instancesGrid = page.getByRole('grid', { name: 'Instances' });
      const alphaRow = instancesGrid.getByRole('row').filter({ hasText: 'inst-alpha' });
      const betaRow = instancesGrid.getByRole('row').filter({ hasText: 'inst-beta' });
      // Offered for the running instance only; a starting one has "View starting logs" alone.
      await expect(betaRow.getByRole('button', { name: 'View starting logs' })).toBeVisible();
      await expect(betaRow.getByRole('button', { name: 'Live logs' })).toHaveCount(0);
      expect(mockControlPlane.openRuntimeLogStreams()).toBe(0);

      await alphaRow.getByRole('button', { name: 'Live logs' }).click();

      const dialog = page.getByRole('dialog', { name: 'Live runner output' });
      await expect(dialog).toBeVisible();
      const log = dialog.getByRole('log');
      await expect(
        log.getByText('ERROR Engine core proc EngineCore_0 died unexpectedly'),
      ).toBeVisible();
      await expect(log.getByText('"POST /v1/chat/completions HTTP/1.1" 200 OK')).toBeVisible();
      await expect(dialog.getByText('Connected')).toBeVisible();
      await expect.poll(() => mockControlPlane.openRuntimeLogStreams()).toBe(1);

      await dialog.getByRole('button', { name: 'Close' }).last().click();
      await expect(dialog).toBeHidden();
      await expect.poll(() => mockControlPlane.openRuntimeLogStreams()).toBe(0);
    });
  });

  test.describe('Display Name', () => {
    test('deploying with a display name shows it primary in the list and detail header, with modelName as the secondary identifier', async ({
      page,
      bffPort,
      mockControlPlane,
    }) => {
      mockControlPlane.setModels([]);

      await page.goto(bffUrl(bffPort, '/models/deploy'));

      await page.getByLabel('Display Name').fill('Qwen test 1');
      await page.locator('#model-name').fill('test-model/displayname');
      await page.getByLabel('Model Path').fill('/models/test-model/displayname');
      await page.getByLabel('Required Memory (GiB)').fill('8');

      await page.locator('#runtime-module').selectOption('vllm-0.21');

      await page.getByRole('button', { name: 'Deploy' }).click();

      await page.getByRole('button', { name: 'Close' }).last().click();

      await expect(page).toHaveURL(/\/models\/test-model/, { timeout: 10_000 });

      // Detail header shows the display name; modelName still appears (subtitle + breadcrumb).
      await expect(page.getByRole('heading', { name: 'Qwen test 1' })).toBeVisible();
      await expect(page.getByText('test-model/displayname').first()).toBeVisible();

      // List shows the display name as the primary/linked text, modelName as a secondary line.
      await page.goto(bffUrl(bffPort, '/models'));
      await expect(page.getByRole('link', { name: 'Qwen test 1' })).toBeVisible();
      await expect(page.getByText('test-model/displayname')).toBeVisible();
    });
  });
});

test.describe('Export / Import', () => {
  const yamlDoc = `kind: SardeenzModelList
version: 1
exportedAt: '2026-12-10T12:34:56.789Z'
models:
  - modelName: fresh/model
    runnerType: vllm
    modelPath: /weights/fresh/model
    requiredMemory: 1024
`;

  const duplicateKeepDoc = `kind: SardeenzModelList
version: 1
models:
  - modelName: models/a
    runnerType: vllm
    modelPath: /weights/models/a
    requiredMemory: 1024
`;

  const mergeReplaceDoc = `kind: SardeenzModelList
version: 1
models:
  - modelName: models/a
    runnerType: vllm
    modelPath: /weights/models/a
    requiredMemory: 1024
  - modelName: models/b
    runnerType: vllm
    modelPath: /weights/models/b
    requiredMemory: 1024
`;

  const replaceAllDoc = `kind: SardeenzModelList
version: 1
models:
  - modelName: models/fresh-one
    runnerType: vllm
    modelPath: /weights/models/fresh-one
    requiredMemory: 1024
  - modelName: models/fresh-two
    runnerType: vllm
    modelPath: /weights/models/fresh-two
    requiredMemory: 1024
`;

  /** Open the import dialog, load `document`, choose the mode, and start the job. */
  async function startImport(
    page: Page,
    document: string,
    mode: 'keep' | 'merge-replace' | 'replace-all',
  ): Promise<void> {
    await page.getByRole('button', { name: 'Import models' }).click();
    if (mode === 'replace-all') {
      await page.getByRole('radio', { name: /Replace all existing models/ }).click();
    } else if (mode === 'merge-replace') {
      await page
        .getByRole('checkbox', { name: /Replace existing models with the same name/ })
        .click();
    }
    await page.locator('input[type="file"]').setInputFiles({
      name: 'models.yaml',
      mimeType: 'application/yaml',
      buffer: Buffer.from(document),
    });
    if (mode !== 'keep') {
      await page
        .getByRole('checkbox', { name: /I understand that existing models will be stopped/ })
        .click();
    }
    const start = page.getByRole('button', { name: /^Start import$/ });
    await expect(start).toBeEnabled();
    await start.click();
    // Observe RUNNING before completing the job: the list invalidation on the terminal transition
    // only fires for a job this view watched run (adopting an already-terminal job is silent).
    await expect(page.getByText(/Import running/)).toBeVisible({ timeout: 10_000 });
  }

  /** The plan the mock control plane derived from the submitted body, in execution order. */
  function dispatchedPlan(mock: MockControlPlane): string[] | undefined {
    return mock.lastImport()?.operations.map((op) => `${op.action}:${op.modelName}`);
  }

  /** The rendered operation rows of the terminal import result view. */
  async function resultRows(page: Page): Promise<string[]> {
    const rows = await page
      .getByRole('grid', { name: 'Import result' })
      .locator('tbody tr')
      .allInnerTexts();
    return rows.map((text) => text.replace(/\s+/g, ' ').trim());
  }

  /** Wait for the terminal result view and assert the plan it renders. */
  async function expectResult(page: Page, expected: string[]): Promise<void> {
    await expect(page.getByText(/Import result/)).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => resultRows(page)).toEqual(expected);
  }

  test('export menu offers YAML and JSON', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setModels([ACTIVE_MODEL]);
    await page.goto(bffUrl(bffPort, '/models'));
    await expect(page.getByRole('button', { name: 'Export models' })).toBeVisible();
    await page.getByRole('button', { name: 'Export models' }).click();
    await expect(page.getByRole('menuitem', { name: 'Export as JSON' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Export as YAML' })).toBeVisible();
  });

  test('exporting JSON downloads a configuration-only document', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    const { readFile } = await import('node:fs/promises');
    mockControlPlane.setModels([ACTIVE_MODEL]);
    await page.goto(bffUrl(bffPort, '/models'));
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page
        .getByRole('button', { name: 'Export models' })
        .click()
        .then(() => page.getByRole('menuitem', { name: 'Export as JSON' }).click()),
    ]);
    const text = await readFile(await download.path(), 'utf8');
    expect(text).toContain(ACTIVE_MODEL.modelName);
    expect(text).not.toContain('"state"');
    expect(text).not.toContain('"currentMemory"');
  });

  test('exporting YAML downloads a .yaml file', async ({ page, bffPort, mockControlPlane }) => {
    const { readFile } = await import('node:fs/promises');
    mockControlPlane.setModels([ACTIVE_MODEL]);
    await page.goto(bffUrl(bffPort, '/models'));
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page
        .getByRole('button', { name: 'Export models' })
        .click()
        .then(() => page.getByRole('menuitem', { name: 'Export as YAML' }).click()),
    ]);
    const text = await readFile(await download.path(), 'utf8');
    expect(text.split('\n')[0]).toBe('kind: SardeenzModelList');
    expect(download.suggestedFilename()).toMatch(/\.yaml$/);
  });

  test('importing a YAML file shows the running view, then the result', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setModels([]);
    await page.goto(bffUrl(bffPort, '/models'));
    await page.getByRole('button', { name: 'Import models' }).click();

    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: 'models.yaml',
      mimeType: 'application/yaml',
      buffer: Buffer.from(yamlDoc),
    });
    await page.getByRole('button', { name: /^Start import$/ }).click();
    await expect(page.getByText(/Import running/)).toBeVisible();

    mockControlPlane.completeImport();
    await expect(page.getByText(/Import result/)).toBeVisible();
    // Scoped to the result table: the Models list behind the dialog also shows the name.
    await expect(page.getByRole('grid', { name: 'Import result' })).toContainText('fresh/model');
  });

  test('duplicate KEEP plans a SKIP and leaves the existing model untouched', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setModels([
      { modelName: 'models/a', state: 'ACTIVE', runnerType: 'vllm', requiredMemory: 4096 },
    ]);
    await page.goto(bffUrl(bffPort, '/models'));
    await startImport(page, duplicateKeepDoc, 'keep');

    // The mock derives its plan from the submitted body, so these assertions prove what the
    // browser actually dispatched — not just what the dialog later displays.
    await expect.poll(() => dispatchedPlan(mockControlPlane)).toEqual(['SKIP:models/a']);
    expect(mockControlPlane.lastImport()?.mode).toBe('MERGE');
    expect(mockControlPlane.lastImport()?.onExisting).toBe('KEEP');
    expect(mockControlPlane.importRequestCount()).toBe(1);

    mockControlPlane.completeImport();
    await expectResult(page, ['models/a Skip Skipped']);
    const inventory = mockControlPlane.getModels();
    expect(inventory.map((m) => m.modelName)).toEqual(['models/a']);
    expect(inventory[0]?.state).toBe('ACTIVE');
  });

  test('merge/replace dispatches DELETE for the overlapping model, then CREATEs both', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setModels([
      { modelName: 'models/a', state: 'ACTIVE', runnerType: 'vllm', requiredMemory: 4096 },
    ]);
    await page.goto(bffUrl(bffPort, '/models'));
    await startImport(page, mergeReplaceDoc, 'merge-replace');

    await expect
      .poll(() => dispatchedPlan(mockControlPlane))
      .toEqual(['DELETE:models/a', 'CREATE:models/a', 'CREATE:models/b']);
    expect(mockControlPlane.lastImport()?.mode).toBe('MERGE');
    expect(mockControlPlane.lastImport()?.onExisting).toBe('REPLACE');
    expect(mockControlPlane.importRequestCount()).toBe(1);

    mockControlPlane.completeImport();
    await expectResult(page, [
      'models/a Delete Succeeded',
      'models/a Create Succeeded',
      'models/b Create Succeeded',
    ]);
    const inventory = mockControlPlane.getModels();
    expect(inventory.map((m) => m.modelName).sort()).toEqual(['models/a', 'models/b']);
    // The overlapping name was re-created as stopped configuration, not kept.
    expect(inventory.find((m) => m.modelName === 'models/a')?.state).toBe('STOPPED');
  });

  test('replace-all dispatches DELETE for the whole inventory, then CREATEs the document', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setModels([
      { modelName: 'models/old-one', state: 'ACTIVE', runnerType: 'vllm', requiredMemory: 4096 },
      { modelName: 'models/old-two', state: 'SLEEPING', runnerType: 'vllm', requiredMemory: 2048 },
    ]);
    await page.goto(bffUrl(bffPort, '/models'));
    await startImport(page, replaceAllDoc, 'replace-all');

    await expect
      .poll(() => dispatchedPlan(mockControlPlane))
      .toEqual([
        'DELETE:models/old-one',
        'DELETE:models/old-two',
        'CREATE:models/fresh-one',
        'CREATE:models/fresh-two',
      ]);
    expect(mockControlPlane.lastImport()?.mode).toBe('REPLACE_ALL');
    expect(mockControlPlane.importRequestCount()).toBe(1);

    mockControlPlane.completeImport();
    await expectResult(page, [
      'models/old-one Delete Succeeded',
      'models/old-two Delete Succeeded',
      'models/fresh-one Create Succeeded',
      'models/fresh-two Create Succeeded',
    ]);
    // Every inventory name was deleted before the document's two names were created.
    expect(mockControlPlane.getModels().map((m) => m.modelName)).toEqual([
      'models/fresh-one',
      'models/fresh-two',
    ]);
  });

  test('replace-all requires the confirmation checkbox', async ({ page, bffPort }) => {
    await page.goto(bffUrl(bffPort, '/models'));
    await page.getByRole('button', { name: 'Import models' }).click();
    await page.getByRole('radio', { name: /Replace all existing models/ }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'models.yaml',
      mimeType: 'application/yaml',
      buffer: Buffer.from(yamlDoc),
    });
    expect(await page.getByRole('button', { name: /^Start import$/ }).isDisabled()).toBe(true);
    await page
      .getByRole('checkbox', { name: /I understand that existing models will be stopped/ })
      .click();
    expect(await page.getByRole('button', { name: /^Start import$/ }).isDisabled()).toBe(false);
  });

  test('an over-limit file is refused client-side and posts nothing', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    await page.goto(bffUrl(bffPort, '/models'));
    await page.getByRole('button', { name: 'Import models' }).click();
    const tooLarge = 'not a document: ' + 'x'.repeat(1_100_000);
    await page.locator('input[type="file"]').setInputFiles({
      name: 'models.yaml',
      mimeType: 'application/yaml',
      buffer: Buffer.from(tooLarge),
    });
    await expect(page.getByText('The document is larger than 1 MiB.')).toBeVisible();
    expect(await page.getByRole('button', { name: /^Start import$/ }).isDisabled()).toBe(true);
    expect(mockControlPlane.importRequestCount()).toBe(0);
  });

  test('an invalid document is rejected by the server and renders the error', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    await page.goto(bffUrl(bffPort, '/models'));
    await page.getByRole('button', { name: 'Import models' }).click();
    // Small enough to pass the client-side size check; the mock control plane rejects any
    // document without the SardeenzModelList marker with 400 IMPORT_DOCUMENT_INVALID.
    await page.locator('input[type="file"]').setInputFiles({
      name: 'models.yaml',
      mimeType: 'application/yaml',
      buffer: Buffer.from('kind: [unclosed'),
    });
    const start = page.getByRole('button', { name: /^Start import$/ });
    await expect(start).toBeEnabled();
    await start.click();
    await expect(page.getByText('The document was rejected')).toBeVisible();
    expect(mockControlPlane.importRequestCount()).toBe(1);
  });
});
