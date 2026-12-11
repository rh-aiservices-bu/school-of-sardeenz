import { test, expect, bffUrl } from './fixtures.js';

test.describe('Navigation', () => {
  test('loads cluster overview as landing page', async ({ page, bffPort, mockControlPlane }) => {
    // Provide minimal cluster status so the overview renders
    mockControlPlane.setClusterStatus({
      workerCount: 0,
      workersOnline: 0,
      modelCounts: { total: 0, active: 0 },
      memory: { totalBytes: 0, usedBytes: 0, availableBytes: 0 },
    });

    await page.goto(bffUrl(bffPort, '/'));

    // The page has an h1 page title plus h2 section titles (PageTitle within CardTitle)
    await expect(page.locator('h2').first()).toBeVisible();
    // Verify we're on the cluster overview by checking the sidebar nav item is active
    await expect(page.locator('nav a[aria-current="page"]')).toHaveText('Cluster Overview');
  });

  test('sidebar shows all primary navigation items', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus({
      workerCount: 0,
      workersOnline: 0,
      modelCounts: { total: 0, active: 0 },
      memory: { totalBytes: 0, usedBytes: 0, availableBytes: 0 },
    });

    await page.goto(bffUrl(bffPort, '/'));

    await expect(
      page
        .getByRole('link', { name: 'Cluster Overview' })
        .or(page.locator('nav').getByText('Cluster Overview')),
    ).toBeVisible();
    for (const group of ['Runtime', 'Fleet', 'Insight', 'Admin']) {
      await expect(page.locator('nav').getByText(group, { exact: true })).toBeVisible();
    }
    await expect(page.locator('nav').getByText('Models', { exact: true })).toBeVisible();
    await expect(page.locator('nav').getByText('Workers & GPUs')).toBeVisible();
    await expect(page.locator('nav').getByText('Weights')).toBeVisible();
    await expect(page.locator('nav').getByText('Rebalancing')).toBeVisible();
    await expect(page.locator('nav').getByText('Metrics')).toBeVisible();
  });

  test('navigates to models page via sidebar', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setModels([]);

    await page.goto(bffUrl(bffPort, '/'));
    await page.locator('nav').getByText('Models').click();
    await expect(page).toHaveURL(/\/models$/);
  });

  test('navigates to workers page via sidebar', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setWorkers([]);

    await page.goto(bffUrl(bffPort, '/'));
    await page.locator('nav').getByText('Workers & GPUs').click();
    await expect(page).toHaveURL(/\/workers$/);
  });

  test('navigates to weights page via sidebar', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setWeights({});

    await page.goto(bffUrl(bffPort, '/'));
    await page.locator('nav').getByText('Weights').click();
    await expect(page).toHaveURL(/\/weights$/);
  });

  test('navigates to rebalancing page via sidebar', async ({ page, bffPort }) => {
    await page.goto(bffUrl(bffPort, '/'));
    await page.locator('nav').getByText('Rebalancing').click();
    await expect(page).toHaveURL(/\/rebalancing$/);
    await expect(page.getByRole('heading', { name: 'Rebalancing', level: 1 })).toBeVisible();
  });

  test('navigates to metrics page via sidebar', async ({ page, bffPort }) => {
    await page.goto(bffUrl(bffPort, '/'));
    await page.locator('nav').getByText('Metrics').click();
    await expect(page).toHaveURL(/\/metrics$/);
  });

  test('sidebar highlights active nav item for models page', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setModels([]);

    await page.goto(bffUrl(bffPort, '/models'));
    await expect(page.locator('nav a[aria-current="page"]')).toHaveText('Models');
  });

  test('sidebar highlights active nav item for workers page', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setWorkers([]);

    await page.goto(bffUrl(bffPort, '/workers'));
    await expect(page.locator('nav a[aria-current="page"]')).toHaveText('Workers & GPUs');
  });

  test('masthead brand navigates home', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setModels([]);
    mockControlPlane.setClusterStatus({
      workerCount: 0,
      workersOnline: 0,
      modelCounts: { total: 0, active: 0 },
      memory: { totalBytes: 0, usedBytes: 0, availableBytes: 0 },
    });

    await page.goto(bffUrl(bffPort, '/models'));
    await expect(page).toHaveURL(/\/models$/);

    await page.getByRole('link', { name: 'Sardeenz' }).click();
    await expect(page).toHaveURL(/\/$/);
  });

  test('skip link is the first tab stop and focuses the main content', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setClusterStatus({
      workerCount: 0,
      workersOnline: 0,
      modelCounts: { total: 0, active: 0 },
      memory: { totalBytes: 0, usedBytes: 0, availableBytes: 0 },
    });

    await page.goto(bffUrl(bffPort, '/'));

    const skipLink = page.getByRole('link', { name: 'Skip to content' });
    await expect(skipLink).toHaveAttribute('href', '#main-content');
    await expect(page.locator('#main-content')).toHaveCount(1);

    await page.keyboard.press('Tab');
    await expect(skipLink).toBeFocused();

    await page.keyboard.press('Enter');
    await expect(page.locator('#main-content')).toBeFocused();
  });

  test('shows 404 page for unknown routes', async ({ page, bffPort }) => {
    await page.goto(bffUrl(bffPort, '/this-route-does-not-exist'));
    await expect(page.getByText('Page not found')).toBeVisible();
  });
});
