/**
 * Weights placement surface (#373) e2e: submit a digest-pinned reference, follow the placement
 * through progress to a terminal state, cancel a running one, and read provenance.
 *
 * The mock control plane owns the placement state; SSE events are the accelerator the UI listens
 * to (WEIGHTS_PLACEMENT_* invalidate the placements query in useEventStream). The browser's SSE
 * stream comes from the BFF bridging Redis `{prefix}:cluster-events`, so events are published with
 * `testRedis.publishClusterEvent` — exactly what the control plane does. One step deliberately
 * observes the in-flight poll (no event) to keep the poll fallback covered.
 */
import { WeightsManifestHintsFormat, WeightsPlacementState } from '@sardeenz/types';
import { test, expect, bffUrl } from './fixtures.js';
import type { MockWeightsPlacement, MockWeightsProvenance } from './mocks/control-plane.js';

const REFERENCE = `oras://quay.io/example/model-x:1.0@sha256:${'a'.repeat(64)}`;
const DIGEST = `sha256:${'b'.repeat(64)}`;

function placement(overrides: Partial<MockWeightsPlacement> = {}): MockWeightsPlacement {
  return {
    id: 'placement-1',
    name: 'model-x',
    reference: REFERENCE,
    state: WeightsPlacementState.PULLING,
    percentComplete: 40,
    startedAt: '2026-12-01T10:00:00Z',
    ...overrides,
  };
}

function directory(name: string) {
  return {
    name,
    relativePath: name,
    path: `/weights/${name}`,
    isModelDir: true,
    sizeBytes: 2048,
    fileCount: 3,
    sizeCapped: false,
    manifestHints: {
      format: WeightsManifestHintsFormat.safetensors,
      sharded: false,
      hasConfig: true,
      hasTokenizer: true,
    },
  };
}

function listing(...names: string[]) {
  return {
    root: '/weights',
    path: '/weights',
    relativePath: '',
    entries: names.map(directory),
  };
}

test.describe('Weights placement', () => {
  test('submits a digest-pinned reference and follows it to PLACED', async ({
    page,
    bffPort,
    mockControlPlane,
    testRedis,
  }) => {
    await page.goto(bffUrl(bffPort, '/weights'));

    await page.getByRole('button', { name: 'Place weights' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Artifact reference').fill(REFERENCE);
    await dialog.getByLabel('Target directory').fill('model-x');
    await dialog.getByRole('button', { name: 'Place weights' }).click();

    // POST /api/v1/weights/placements → 202 PULLING, the mutation invalidates the placements query.
    await expect(page.getByRole('progressbar', { name: 'Pulling' })).toBeVisible();

    // The SSE accelerator over Redis reaches the browser for an in-flight placement.
    mockControlPlane.setPlacements([
      placement({ state: WeightsPlacementState.EXTRACTING, percentComplete: 20 }),
    ]);
    await testRedis.publishClusterEvent({
      type: 'WEIGHTS_PLACEMENT_PROGRESS',
      timestamp: new Date().toISOString(),
    });
    await expect(page.getByRole('progressbar', { name: 'Extracting' })).toBeVisible({
      timeout: 5_000,
    });

    // No event here: only the active-placement poll (2 s refetchInterval) can surface this
    // percentage, so dropping the poll path fails here instead of passing on SSE alone.
    mockControlPlane.setPlacements([
      placement({ state: WeightsPlacementState.EXTRACTING, percentComplete: 60 }),
    ]);
    await expect(page.getByText('60%', { exact: true })).toBeVisible({ timeout: 6_000 });

    // Terminal state + listing refresh ride the SSE stream: only the COMPLETED event invalidates
    // ['weights'], and the poll has stopped by then.
    mockControlPlane.setPlacements([
      placement({
        state: WeightsPlacementState.PLACED,
        percentComplete: 100,
        path: '/weights/model-x',
        finishedAt: '2026-12-01T10:01:00Z',
      }),
    ]);
    mockControlPlane.setWeights({ '': listing('model-x') });
    await testRedis.publishClusterEvent({
      type: 'WEIGHTS_PLACEMENT_COMPLETED',
      timestamp: new Date().toISOString(),
    });

    await expect(page.getByText('Placed', { exact: true })).toBeVisible({ timeout: 5_000 });
    // The completed placement refreshes the directory table (only the terminal event invalidates
    // ['weights'] once the poll has stopped). Exact name: the row's kebab is "Actions for model-x".
    await expect(page.getByRole('button', { name: 'model-x', exact: true })).toBeVisible({
      timeout: 5_000,
    });
  });

  test('shows the failure reason and no progress bar for a FAILED placement', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setPlacements([
      placement({
        state: WeightsPlacementState.FAILED,
        error: 'manifest digest mismatch',
        finishedAt: '2026-12-01T10:01:00Z',
      }),
    ]);

    await page.goto(bffUrl(bffPort, '/weights'));

    await expect(page.getByText('manifest digest mismatch')).toBeVisible();
    await expect(page.getByRole('progressbar')).toHaveCount(0);
  });

  test('cancels a running placement', async ({ page, bffPort, mockControlPlane }) => {
    mockControlPlane.setPlacements([placement()]);

    await page.goto(bffUrl(bffPort, '/weights'));
    await page.getByRole('button', { name: 'Cancel placement' }).click();

    await expect(page.getByText('Cancelled', { exact: true })).toBeVisible({ timeout: 5_000 });
  });

  test('renders recorded provenance and the unrecorded state for a sidecar-less directory', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    const recorded: MockWeightsProvenance = {
      reference: REFERENCE,
      digest: DIGEST,
      actor: 'alice',
      placedAt: '2026-12-01T10:05:00Z',
    };
    mockControlPlane.setWeights({ '': listing('model-x', 'model-y') });
    mockControlPlane.setProvenance({ 'model-x': recorded });

    await page.goto(bffUrl(bffPort, '/weights'));

    await page.locator('button[aria-label="Actions for model-x"]').click();
    await page.getByRole('menuitem', { name: 'Details' }).click();
    await expect(page.getByText(REFERENCE)).toBeVisible();
    await expect(page.getByText(DIGEST)).toBeVisible();
    await expect(page.getByText('alice')).toBeVisible();
    await page.keyboard.press('Escape');

    await page.locator('button[aria-label="Actions for model-y"]').click();
    await page.getByRole('menuitem', { name: 'Details' }).click();
    await expect(page.getByText('No provenance recorded')).toBeVisible();
  });
});
