/**
 * Progress paint regression (#444).
 *
 * PatternFly draws a progress bar as a full-width TRACK (`.pf-v6-c-progress__bar`) with a
 * proportional FILL (`.pf-v6-c-progress__indicator`) on top of it. The theme used to paint the
 * track accent, so every bar in the dashboard looked complete at any value. Only a real browser
 * can see that: jsdom never resolves `theme.css` or PF's cascade, and a 100 % bar cannot tell the
 * two elements apart — hence the 0 % / 33 % pair and the computed-colour assertions. Runs against
 * the built client (`npm run test:e2e` builds first), i.e. the production stylesheet order.
 */
import { test, expect, bffUrl } from './fixtures.js';
import type { MockCatalogItem, MockWorkerDetail, MockWorkerInfo } from './fixtures.js';

// Resolved theme tokens: --sdz-bar-free is #e6e9ef light / #333f52 dark, --sdz-accent is #2f6fdb
// light / #4f8ef7 dark (dashboard/src/styles/theme.css).
const LIGHT = { track: 'rgb(230, 233, 239)', indicator: 'rgb(47, 111, 219)' };
const DARK = { track: 'rgb(51, 63, 82)', indicator: 'rgb(79, 142, 247)' };

const shots = 'test-results/progress-shots';

function importingRunner(id: string, title: string, percentComplete: number): MockCatalogItem {
  return {
    entry: {
      id,
      title,
      description: 'vLLM reference runner (mock).',
      engine: 'vLLM',
      runnerType: 'vllm',
      version: '0.26',
      image:
        'oras://quay.io/example/vllm@sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      sifName: id,
      protocol: 'openai',
    },
    status: { id, state: 'IMPORTING', percentComplete },
    updateAvailable: false,
  };
}

// Same worker shape as workers.spec.ts: 24 GiB of 80 GiB = 30 %.
const DEVICE_GPU = {
  deviceIndex: 0,
  deviceType: 'CUDA',
  memoryTotalBytes: 80 * 1024 ** 3,
  memoryUsedBytes: 24 * 1024 ** 3,
  memoryAvailableBytes: 56 * 1024 ** 3,
};

const WORKER_ONLINE: MockWorkerInfo = {
  workerId: 'gpu-node-01',
  status: 'ONLINE',
  devices: [DEVICE_GPU],
  modelCount: 1,
  lastHeartbeatAt: new Date().toISOString(),
};

const WORKER_DETAIL: MockWorkerDetail = {
  ...WORKER_ONLINE,
  models: [
    {
      modelName: 'meta-llama/Llama-3.1-8B-Instruct',
      state: 'ACTIVE',
      memoryUsedBytes: 15 * 1024 ** 3,
    },
  ],
};

test.describe('Progress bars', () => {
  test('paints a neutral track and an accent indicator at 0 % and 33 %, in light and dark', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setCatalog({
      source: 'mock://runners.yaml',
      fetchedAt: '2026-12-16T08:00:00Z',
      runners: [
        importingRunner('vllm-zero', 'vLLM 0.26 (idle)', 0),
        importingRunner('vllm-part', 'vLLM 0.26 (partial)', 33),
      ],
      unmanagedModules: [],
    });

    await page.goto(bffUrl(bffPort, '/catalog'));

    const zero = page.locator('.pf-v6-c-card').filter({ hasText: 'vLLM 0.26 (idle)' });
    const part = page.locator('.pf-v6-c-card').filter({ hasText: 'vLLM 0.26 (partial)' });

    for (const card of [zero, part]) {
      await expect(card.locator('.pf-v6-c-progress__bar')).toHaveCSS(
        'background-color',
        LIGHT.track,
      );
      await expect(card.locator('.pf-v6-c-progress__indicator')).toHaveCSS(
        'background-color',
        LIGHT.indicator,
      );
    }
    // Sanity only (passes before the fix too): the value reaches the component as an inline width.
    await expect(part.locator('.pf-v6-c-progress__indicator')).toHaveAttribute(
      'style',
      /width:\s*33%/,
    );
    await page.screenshot({ path: `${shots}/catalog-light-0-33.png`, fullPage: true });

    await page.evaluate(() => localStorage.setItem('theme', 'dark'));
    await page.reload();
    // A stale light assertion must not pass as dark evidence.
    await expect(page.locator('html')).toHaveClass(/pf-v6-theme-dark/);

    for (const card of [zero, part]) {
      await expect(card.locator('.pf-v6-c-progress__bar')).toHaveCSS(
        'background-color',
        DARK.track,
      );
      await expect(card.locator('.pf-v6-c-progress__indicator')).toHaveCSS(
        'background-color',
        DARK.indicator,
      );
    }
    await page.screenshot({ path: `${shots}/catalog-dark-0-33.png`, fullPage: true });
  });

  test('paints the worker GPU memory bar at the measured percentage', async ({
    page,
    bffPort,
    mockControlPlane,
  }) => {
    mockControlPlane.setWorkers([WORKER_ONLINE], { [WORKER_ONLINE.workerId]: WORKER_DETAIL });

    await page.goto(bffUrl(bffPort, '/workers'));
    await page.getByText(WORKER_ONLINE.workerId).click();

    const card = page.locator('.pf-v6-c-card').filter({ hasText: 'GPU 0 — CUDA' });
    await expect(card.locator('.pf-v6-c-progress__bar')).toHaveCSS('background-color', LIGHT.track);
    await expect(card.locator('.pf-v6-c-progress__indicator')).toHaveCSS(
      'background-color',
      LIGHT.indicator,
    );
    // The bar is derived from the two figures the card prints below it (24 GiB of 80 GiB = 30 %),
    // so "reads as 100 % used" cannot survive a correct paint plus these numbers.
    await expect(card.locator('.pf-v6-c-progress__indicator')).toHaveAttribute(
      'style',
      /width:\s*30%/,
    );
    await expect(card.getByText('24.0 GiB used')).toBeVisible();
    await expect(card.getByText('80.0 GiB total')).toBeVisible();
    await page.screenshot({ path: `${shots}/worker-detail-memory.png`, fullPage: true });
  });
});
