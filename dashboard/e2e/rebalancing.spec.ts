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
import { PROPOSED_ID, rebalancingFixture, recommendation } from './helpers/rebalancing.js';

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

  /**
   * The BFF's retry, not the browser's: a single-shot `NOT_LEADER` refusal from the follower must
   * never reach the operator, and the injected refusal does not mutate the record, so `Applying` is
   * reachable only through the retried call. This pins the user-visible behaviour only — the 50 s
   * window itself is a fake-clock unit case (`server/__tests__/clients/control-plane.test.ts`);
   * a real 44 s Playwright wait would not be a gate.
   */
  test("a follower's refusal then success never reaches the operator", async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setRebalancing(rebalancingFixture());
    const applyRequests: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        /\/rebalancing\/recommendations\/[^/]+\/apply$/.test(request.url())
      ) {
        applyRequests.push(request.url());
      }
    });
    await page.goto(bffUrl(bffPort, '/rebalancing'));

    mockControlPlane.failNextRebalancingAction(503, {
      error: 'not the leader',
      code: 'NOT_LEADER',
    });
    await page.getByRole('button', { name: 'Apply recommendation for llama-3' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Move instance' }).click();

    await expect(page.getByText('Applying', { exact: true })).toBeVisible();
    await expect(page.getByText(/No control-plane leader/)).toHaveCount(0);
    // One browser request: the retry belongs to the BFF. The settling window is waited out once and
    // is longer than the loop's first retry delay (2 s), so a UI-side re-issue anywhere inside the
    // retried call fails here instead of escaping a poll that matches on its first sample.
    await page.waitForTimeout(2_500);
    expect(applyRequests).toHaveLength(1);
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
    // AUTH_MODE=none: the BFF sends no actor header, so the mock records `service`.
    await expect(page.getByText('Dismissed by service')).toBeVisible();
    await expect(page.getByRole('button', { name: /Apply recommendation/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Dismiss recommendation/ })).toHaveCount(0);
  });

  /**
   * The acceptance of the layout work (#430): long hyphenated identifiers must not wrap and no
   * header may clip, at 1440 px. The page-scroll assertion is the load-bearing one — it catches a
   * table wider than its container even when every cell fits its own box.
   */
  test('neither table wraps identifiers nor clips headers at 1440 px', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    const sourceWorker = 'gpu-inference-worker-rack-a-node-07';
    const targetWorker = 'gpu-inference-worker-rack-b-node-12';
    const modelName = 'llama-3-1-405b-instruct-quantized-awq';
    const fixture = rebalancingFixture();
    const proposedRow = fixture.recommendations[0];
    const appliedRow = fixture.recommendations[1];
    mockControlPlane.setRebalancing({
      ...fixture,
      pressuredDevices: fixture.pressuredDevices.map((d) => ({ ...d, workerId: sourceWorker })),
      recommendations: [
        recommendation({
          ...proposedRow,
          modelName,
          trigger: { ...proposedRow.trigger, workerId: sourceWorker },
          target: { workerId: targetWorker, deviceIndices: [1, 2, 3, 4] },
        }),
        recommendation({
          ...appliedRow,
          modelName,
          trigger: { ...appliedRow.trigger, workerId: sourceWorker },
          target: { workerId: targetWorker, deviceIndices: [0, 1, 2, 3] },
        }),
      ],
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(bffUrl(bffPort, '/rebalancing'));
    await expect(page.getByRole('grid', { name: 'Rebalancing recommendations' })).toBeVisible();
    await expect(page.getByRole('grid', { name: 'Devices under pressure' })).toBeVisible();
    await expect(page.getByText(modelName).first()).toBeVisible();

    const layout = await page.evaluate(() => {
      const overflowing: string[] = [];
      for (const cell of Array.from(document.querySelectorAll<HTMLElement>('table th, table td'))) {
        if (cell.scrollWidth > cell.clientWidth + 1) {
          overflowing.push(`${cell.tagName}: ${(cell.textContent ?? '').slice(0, 60)}`);
        }
      }
      const splitAnchors: string[] = [];
      for (const anchor of Array.from(document.querySelectorAll<HTMLAnchorElement>('table a'))) {
        if (anchor.getClientRects().length !== 1) splitAnchors.push(anchor.textContent ?? '');
      }
      const clippedHeaders: string[] = [];
      for (const th of Array.from(document.querySelectorAll<HTMLElement>('table th'))) {
        const label = th.querySelector<HTMLElement>('.pf-v6-c-table__text') ?? th;
        if (label.scrollWidth > label.clientWidth + 1) clippedHeaders.push(th.textContent ?? '');
      }
      // A table wider than its wrapper must scroll: the card clips, so a hidden overflow would
      // leave the right-hand columns unreachable.
      const unreachable: string[] = [];
      for (const table of Array.from(document.querySelectorAll<HTMLElement>('table'))) {
        const wrapper = table.parentElement;
        if (!wrapper || table.scrollWidth <= wrapper.clientWidth + 1) continue;
        const overflowX = getComputedStyle(wrapper).overflowX;
        if (overflowX !== 'auto' && overflowX !== 'scroll') {
          unreachable.push(table.getAttribute('aria-label') ?? '(unlabelled)');
        }
      }
      return {
        overflowing,
        splitAnchors,
        clippedHeaders,
        unreachable,
        pageScrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(layout.overflowing).toEqual([]);
    expect(layout.splitAnchors).toEqual([]);
    expect(layout.clippedHeaders).toEqual([]);
    expect(layout.unreachable).toEqual([]);
    expect(layout.pageScrollWidth).toBeLessThanOrEqual(1440);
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
