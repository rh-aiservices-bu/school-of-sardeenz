import { WeightsManifestHintsFormat, type ControlPlaneComponents } from '@sardeenz/types';
import { test, expect, bffUrl } from './fixtures.js';

const ROOT_LISTING = {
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
    {
      // Measurement stopped at a cap (depth, per-entry or the request-wide budget): both figures
      // are lower bounds, so the page marks them even when they are zero.
      name: 'huge',
      relativePath: 'huge',
      path: '/weights/huge',
      isModelDir: false,
      sizeBytes: 0,
      fileCount: 0,
      sizeCapped: true,
      manifestHints: {
        format: WeightsManifestHintsFormat.none,
        sharded: false,
        hasConfig: false,
        hasTokenizer: false,
      },
    },
  ],
} satisfies ControlPlaneComponents['schemas']['WeightsListing'];

test.describe('Weights', () => {
  test('sidebar nav item navigates to the Weights page', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setWeights({});

    await page.goto(bffUrl(bffPort, '/'));
    await page.locator('nav').getByText('Weights').click();

    await expect(page).toHaveURL(/\/weights$/);
    await expect(page.locator('nav a[aria-current="page"]')).toHaveText('Weights');
  });

  test('renders entries with size, file count and manifest hints', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setWeights({ '': ROOT_LISTING });

    await page.goto(bffUrl(bffPort, '/weights'));

    await expect(page.getByRole('grid', { name: 'Weights' })).toBeVisible();
    await expect(page.getByText('model-x')).toBeVisible();
    await expect(page.getByText('3.0 GiB')).toBeVisible();
    await expect(page.getByRole('gridcell', { name: '4', exact: true })).toBeVisible();
    // Exact: the placements empty-state body also contains the words "model directory".
    await expect(page.getByText('Model directory', { exact: true })).toBeVisible();
    await expect(page.getByText('safetensors')).toBeVisible();
    await expect(page.getByText('Sharded')).toBeVisible();
    await expect(page.getByText('Config', { exact: true })).toBeVisible();
    // The empty directory has no files, so it renders the no-size dash.
    await expect(page.getByText('—').first()).toBeVisible();
    // A capped entry keeps the lower-bound marker on both figures: ≥ 0 B and ≥ 0.
    await expect(page.getByText('≥ 0 B')).toBeVisible();
    await expect(page.getByText('≥ 0', { exact: true })).toBeVisible();
  });

  test('descends into a directory and back through the breadcrumb', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setWeights({
      '': ROOT_LISTING,
      'model-x': {
        root: '/weights',
        path: '/weights/model-x',
        relativePath: 'model-x',
        entries: [
          {
            name: 'shard-00001.safetensors',
            relativePath: 'model-x/shard-00001.safetensors',
            path: '/weights/model-x/shard-00001.safetensors',
            isModelDir: false,
            sizeBytes: 1,
            fileCount: 1,
            sizeCapped: false,
            manifestHints: {
              format: WeightsManifestHintsFormat.safetensors,
              sharded: false,
              hasConfig: false,
              hasTokenizer: false,
            },
          },
        ],
      },
    });

    await page.goto(bffUrl(bffPort, '/weights'));

    // Exact: the row kebab's accessible name is "Actions for model-x".
    await page.getByRole('button', { name: 'model-x', exact: true }).click();
    await expect(page.getByText('shard-00001.safetensors')).toBeVisible();
    await expect(page.locator('.pf-v6-c-breadcrumb')).toContainText('model-x');

    await page.locator('.pf-v6-c-breadcrumb').getByRole('button', { name: 'Weights' }).click();
    await expect(page.getByText('model-x')).toBeVisible();
  });

  test('renders the empty state when the listing is empty', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setWeights({});

    await page.goto(bffUrl(bffPort, '/weights'));

    await expect(page.getByText('No directories here')).toBeVisible();
  });

  test('renders an alert when the control plane fails', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setApiError(true);

    await page.goto(bffUrl(bffPort, '/weights'));

    await expect(page.getByText('Failed to load the weights directory')).toBeVisible();
  });
});
