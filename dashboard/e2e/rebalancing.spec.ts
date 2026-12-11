/**
 * Rebalancing page (M29, #422) e2e: the Off / Advisory / Automatic switch (Automatic behind a
 * confirmation, surviving a reload), applying and dismissing recommendations, a 409 shown inline,
 * and the breaker / no-target / unmonitored-GPU surfaces.
 *
 * AUTH_MODE=none makes the viewer an admin, so the read-only role is covered by the BFF route
 * tests and the component tests. SSE reaches the browser through the BFF bridging Redis
 * `{prefix}:cluster-events`, so events are published with `testRedis.publishClusterEvent`. The mock
 * control plane does not publish `REBALANCE_STATE_CHANGED` itself (the real PUT does), so a mode
 * change reaches the page through the PUT response only; cross-tab SSE for modes is not covered.
 */
import { PressuredDeviceRemedy, RebalanceRecommendationStatus } from '@sardeenz/types';
import { test, expect, bffUrl } from './fixtures.js';
import { PROPOSED_ID, rebalancingFixture } from './helpers/rebalancing.js';

test.describe('Rebalancing', () => {
  test('switches to Advisory directly, to Automatic only after confirmation, and the mode survives a reload', async ({
    page,
    bffPort,
  }) => {
    await page.goto(bffUrl(bffPort, '/rebalancing'));
    await expect(page.getByRole('heading', { name: 'Rebalancing is off' })).toBeVisible();

    await page.getByRole('button', { name: 'Advisory' }).click();
    await expect(page.getByRole('button', { name: 'Advisory' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByText('Last changed by service', { exact: false })).toBeVisible();

    await page.getByRole('button', { name: 'Automatic', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Turn on automatic rebalancing?')).toBeVisible();
    // Nothing is stored until confirmed.
    await expect(
      page.getByRole('button', { name: 'Advisory', includeHidden: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await dialog.getByRole('button', { name: 'Turn on automatic' }).click();
    await expect(page.getByRole('button', { name: 'Automatic', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    await page.reload();
    await expect(page.getByRole('button', { name: 'Automatic', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  test('applies a proposed recommendation and follows it to Applied', async ({
    page,
    bffPort,
    mockControlPlane,
    testRedis,
  }) => {
    mockControlPlane.setRebalancing(rebalancingFixture());
    await page.goto(bffUrl(bffPort, '/rebalancing'));

    await page.getByRole('button', { name: 'Apply recommendation for llama-3' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('llama-3-inst-1', { exact: false })).toBeVisible();
    await dialog.getByRole('button', { name: 'Move instance' }).click();

    await expect(page.getByText('Applying', { exact: true })).toBeVisible();

    mockControlPlane.setRecommendationStatus(PROPOSED_ID, RebalanceRecommendationStatus.APPLIED);
    await testRedis.publishClusterEvent({
      type: 'REBALANCE_STATE_CHANGED',
      timestamp: new Date().toISOString(),
      data: { reason: 'recommendation-updated', recommendationId: PROPOSED_ID },
    });

    await expect(page.getByText('Applied', { exact: true })).toHaveCount(2, { timeout: 5_000 });
    await expect(page.getByRole('button', { name: /Apply recommendation/ })).toHaveCount(0);
  });

  test('a 409 on apply is shown inline and the list refetches', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setRebalancing(rebalancingFixture());
    await page.goto(bffUrl(bffPort, '/rebalancing'));

    mockControlPlane.failNextRebalancingAction(409, {
      error: 'busy',
      code: 'INVALID_STATE',
      details: { reason: 'move-in-progress' },
    });
    await page.getByRole('button', { name: 'Apply recommendation for llama-3' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Move instance' }).click();

    await expect(page.getByText('Another move of this model is already running.')).toBeVisible();
    await expect(page.getByText('The recommendation for llama-3 was not applied')).toBeVisible();
    // Nothing changed upstream, so the row still offers Apply (the settle refetch is covered by
    // the component test).
    await expect(
      page.getByRole('button', { name: 'Apply recommendation for llama-3' }),
    ).toBeVisible();
  });

  test("dismissing removes the row's actions", async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setRebalancing(rebalancingFixture());
    await page.goto(bffUrl(bffPort, '/rebalancing'));

    await page.getByRole('button', { name: 'Dismiss recommendation for llama-3' }).click();

    await expect(page.getByText('Dismissed', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Apply recommendation/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Dismiss recommendation/ })).toHaveCount(0);
  });

  test('shows the breaker alert, devices under pressure and the unmonitored-GPU notice', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    const fixture = rebalancingFixture();
    mockControlPlane.setRebalancing({
      ...fixture,
      breaker: { open: true, consecutiveFailures: 3, openUntil: '2026-12-01T12:00:00Z' },
      pressuredDevices: fixture.pressuredDevices.map((d) => ({
        ...d,
        remedy: PressuredDeviceRemedy.no_target,
        recommendationId: undefined,
      })),
    });
    mockControlPlane.setClusterMemory({
      workers: [{ workerId: 'worker-sim', devices: [], memorySource: 'simulated' }],
    });
    await page.goto(bffUrl(bffPort, '/rebalancing'));

    await expect(page.getByRole('heading', { name: /Automatic moves are paused/ })).toBeVisible();
    await expect(page.getByText('No target', { exact: true })).toBeVisible();
    await expect(page.getByText('Some GPUs are not monitored')).toBeVisible();
    await expect(page.getByText('worker-sim', { exact: false })).toBeVisible();
  });
});
