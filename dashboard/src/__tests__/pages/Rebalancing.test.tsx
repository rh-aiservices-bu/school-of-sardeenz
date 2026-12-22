/**
 * Rebalancing page (M29, #422): the mode switch (Automatic behind a confirmation), the read-only
 * role, the apply/dismiss flows with human-readable 409s, and the empty/alert states. Data hooks
 * stay real and `api.*` is mocked; full flows live in `dashboard/e2e/rebalancing.spec.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PressuredDeviceRemedy,
  RebalanceRecommendationMode,
  RebalanceRecommendationStatus,
  RebalanceSignal,
  RebalancingMode,
  RebalancingSettingsSource,
  RebalancingStatusPolicy,
} from '@sardeenz/types';
import i18n from '../../i18n';
import {
  ApiError,
  api,
  type ClusterMemory,
  type RebalanceRecommendation,
  type RebalancingStatus,
} from '../../api/client';
import { useAuth, type AuthState } from '../../contexts/AuthContext';
import { RebalancingPage } from '../../pages/Rebalancing/RebalancingPage';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    api: {
      rebalancing: { get: vi.fn(), setMode: vi.fn(), apply: vi.fn(), dismiss: vi.fn() },
      cluster: { getMemory: vi.fn() },
    },
  };
});

vi.mock('../../contexts/AuthContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/AuthContext')>();
  return { ...actual, useAuth: vi.fn() };
});

const GIB = 1024 ** 3;
const ID = '11111111-1111-4111-8111-111111111111';

function authState(isAdmin: boolean): AuthState {
  return {
    isAuthenticated: true,
    isAdmin,
    user: { username: 'test', roles: isAdmin ? ['admin'] : ['admin-readonly'], authMode: 'simple' },
    authMode: 'simple',
    isLoading: false,
    login: async () => {},
    exchangeCode: async () => {},
    logout: () => {},
    loginError: null,
  };
}

function proposed(overrides: Partial<RebalanceRecommendation> = {}): RebalanceRecommendation {
  return {
    id: ID,
    status: RebalanceRecommendationStatus.PROPOSED,
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T10:00:00Z',
    mode: RebalanceRecommendationMode.advisory,
    trigger: {
      signal: RebalanceSignal.device_memory,
      workerId: 'worker-1',
      deviceIndex: 0,
      usedBytes: 76 * GIB,
      totalBytes: 80 * GIB,
      thresholdPercent: 80,
      releaseTargetPercent: 70,
    },
    modelName: 'llama-3',
    sourceInstanceId: 'llama-3-inst-1',
    footprintBytes: 20 * GIB,
    sufficient: true,
    target: { workerId: 'worker-2', deviceIndices: [1] },
    ...overrides,
  };
}

function status(overrides: Partial<RebalancingStatus> = {}): RebalancingStatus {
  return {
    settings: {
      mode: RebalancingMode.advisory,
      source: RebalancingSettingsSource.stored,
      updatedAt: '2026-12-01T09:00:00Z',
      updatedBy: 'alice',
    },
    policy: RebalancingStatusPolicy.pressure_relief,
    thresholds: {
      memoryThresholdPercent: 80,
      memoryReleaseTargetPercent: 70,
      poolThresholdPercent: 85,
      poolReleaseTargetPercent: 75,
      debounceTicks: 3,
    },
    breaker: { open: false, consecutiveFailures: 0 },
    pressuredDevices: [],
    recommendations: [proposed()],
    ...overrides,
  };
}

function device(remedy: PressuredDeviceRemedy, index: number) {
  return {
    workerId: 'worker-1',
    deviceIndex: index,
    signal: RebalanceSignal.device_memory,
    usedBytes: 70 * GIB,
    totalBytes: 80 * GIB,
    since: '2026-12-01T09:50:00Z',
    remedy,
  };
}

function memory(...workers: Array<{ id: string; source?: 'nvml' | 'simulated' }>): ClusterMemory {
  return {
    workers: workers.map((w) => ({ workerId: w.id, devices: [], memorySource: w.source })),
  } as unknown as ClusterMemory;
}

function renderPage() {
  return renderPageWithClient();
}

function renderPageWithClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RebalancingPage />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

/**
 * PatternFly 6's `Alert` renders no `role="alert"` (only `aria-live` when `isLiveRegion`, off
 * here), so cases locate the alert by its title and walk to the container.
 */
function alertFor(title: string): HTMLElement {
  const alert = screen.getByText(title).closest('.pf-v6-c-alert');
  if (!alert) throw new Error(`no alert titled "${title}"`);
  return alert as HTMLElement;
}

/** Apply the first proposed recommendation through the confirmation dialog. */
async function applyViaModal(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: 'Apply recommendation for llama-3' }));
  fireEvent.click(
    within(await screen.findByRole('dialog')).getByRole('button', { name: 'Move instance' }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useAuth).mockReturnValue(authState(true));
  vi.mocked(api.rebalancing.get).mockResolvedValue(status());
  vi.mocked(api.cluster.getMemory).mockResolvedValue(memory({ id: 'worker-1', source: 'nvml' }));
});

describe('Rebalancing page', () => {
  it('admin-readonly sees the switch disabled and no Apply/Dismiss buttons', async () => {
    vi.mocked(useAuth).mockReturnValue(authState(false));
    renderPage();
    await screen.findByText('llama-3');
    for (const name of ['Off', 'Advisory', 'Automatic']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
    expect(screen.queryByRole('button', { name: /Apply recommendation/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Dismiss recommendation/ })).toBeNull();
    // The rendered sentence, and the key behind it: a missing `common:auth.readOnlyAction`
    // would render the key itself instead of the sentence.
    expect(screen.getByText('Read-only users cannot perform this action.')).toBeInTheDocument();
    const readOnlyAction: unknown = i18n.getResource('en', 'common', 'auth.readOnlyAction');
    expect(typeof readOnlyAction).toBe('string');
    expect(readOnlyAction).not.toBe('');
  });

  it('switching to Advisory applies directly', async () => {
    vi.mocked(api.rebalancing.get)
      .mockResolvedValueOnce(
        status({
          settings: { mode: RebalancingMode.off, source: RebalancingSettingsSource.default },
          recommendations: [],
        }),
      )
      .mockResolvedValue(status({ recommendations: [] }));
    vi.mocked(api.rebalancing.setMode).mockResolvedValue({
      mode: RebalancingMode.advisory,
      source: RebalancingSettingsSource.stored,
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Advisory' }));
    await waitFor(() =>
      expect(api.rebalancing.setMode).toHaveBeenCalledWith(RebalancingMode.advisory),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(
      await screen.findByText(/Advisory: when a GPU stays under memory pressure/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Advisory' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('switching to Automatic asks for confirmation first', async () => {
    vi.mocked(api.rebalancing.setMode).mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                mode: RebalancingMode.automatic,
                source: RebalancingSettingsSource.stored,
              }),
            50,
          ),
        ),
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Automatic' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/moving models between GPUs by itself/)).toBeInTheDocument();
    expect(api.rebalancing.setMode).not.toHaveBeenCalled();

    // Cancel path.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.rebalancing.setMode).not.toHaveBeenCalled();

    // Confirm path: a double click on the pending confirmation sends one request.
    fireEvent.click(screen.getByRole('button', { name: 'Automatic' }));
    const confirm = within(await screen.findByRole('dialog')).getByRole('button', {
      name: 'Turn on automatic',
    });
    fireEvent.click(confirm);
    // Browser clicks are separate tasks: let the pending state render before the second one.
    await waitFor(() => expect(confirm).toBeDisabled());
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(api.rebalancing.setMode).toHaveBeenCalledWith(RebalancingMode.automatic),
    );
    expect(api.rebalancing.setMode).toHaveBeenCalledTimes(1);
  });

  it('a 503 DATABASE_ERROR on the switch says the mode was not stored', async () => {
    vi.mocked(api.rebalancing.setMode).mockRejectedValue(
      new ApiError(503, 'db down', 'DATABASE_ERROR'),
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Off' }));
    expect(await screen.findByText(/so the mode was not stored/)).toBeInTheDocument();
  });

  it('shows "last changed by" only for a stored setting', async () => {
    const first = renderPage();
    expect(await screen.findByText(/Last changed by alice/)).toBeInTheDocument();
    first.unmount();

    vi.mocked(api.rebalancing.get).mockResolvedValue(
      status({
        settings: { mode: RebalancingMode.off, source: RebalancingSettingsSource.default },
      }),
    );
    renderPage();
    expect(await screen.findByText(/No mode has been set yet/)).toBeInTheDocument();
    expect(screen.queryByText(/Last changed by/)).toBeNull();
  });

  it('shows the read-only thresholds', async () => {
    renderPage();
    expect(await screen.findAllByText('Move above 80%, until below 70%')).toHaveLength(1);
    expect(screen.getByText('Move above 85%, until below 75%')).toBeInTheDocument();
    expect(screen.getByText('3 consecutive checks')).toBeInTheDocument();
    expect(screen.getByText('Pressure relief')).toBeInTheDocument();
  });

  it('shows the breaker alert when open', async () => {
    vi.mocked(api.rebalancing.get).mockResolvedValue(
      status({
        breaker: { open: true, consecutiveFailures: 3, openUntil: '2026-12-01T12:00:00Z' },
      }),
    );
    renderPage();
    expect(await screen.findByText('Automatic moves are paused')).toBeInTheDocument();
    expect(screen.getByText(/3 automatic moves failed in a row/)).toBeInTheDocument();
    expect(screen.getByText(/applied manually/)).toBeInTheDocument();
  });

  it('renders every remedy label, with help text for no-target', async () => {
    vi.mocked(api.rebalancing.get).mockResolvedValue(
      status({
        pressuredDevices: [
          device(PressuredDeviceRemedy.pending, 0),
          device(PressuredDeviceRemedy.recommended, 1),
          device(PressuredDeviceRemedy.moving, 2),
          device(PressuredDeviceRemedy.dismissed, 3),
          device(PressuredDeviceRemedy.no_target, 4),
        ],
      }),
    );
    renderPage();
    const table = await screen.findByRole('grid', { name: 'Devices under pressure' });
    for (const label of ['Pending', 'Recommended', 'Moving', 'Dismissed', 'No target']) {
      expect(within(table).getByText(label)).toBeInTheDocument();
    }
    expect(within(table).getAllByText(/No other GPU can take a model/)).toHaveLength(1);
  });

  it('Apply confirms then calls api.rebalancing.apply', async () => {
    const applying = proposed({ status: RebalanceRecommendationStatus.APPLYING });
    vi.mocked(api.rebalancing.apply).mockResolvedValue(applying);
    vi.mocked(api.rebalancing.get)
      .mockResolvedValueOnce(status())
      .mockResolvedValue(status({ recommendations: [applying] }));
    renderPage();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Apply recommendation for llama-3' }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/llama-3-inst-1 of llama-3/)).toBeInTheDocument();
    expect(api.rebalancing.apply).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move instance' }));
    await waitFor(() => expect(api.rebalancing.apply).toHaveBeenCalledWith(ID));
    // The returned record replaces the row (Applying) and the modal closes.
    expect(await screen.findByText('Applying')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a double click on the Apply confirm sends one request', async () => {
    vi.mocked(api.rebalancing.apply).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(proposed()), 50)),
    );
    renderPage();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Apply recommendation for llama-3' }),
    );
    const confirm = within(await screen.findByRole('dialog')).getByRole('button', {
      name: 'Move instance',
    });
    fireEvent.click(confirm);
    // Browser clicks are separate tasks: let the pending state render before the second one.
    await waitFor(() => expect(confirm).toBeDisabled());
    fireEvent.click(confirm);
    expect(api.rebalancing.apply).toHaveBeenCalledTimes(1);
  });

  it('closes the Apply modal when the record is no longer proposed', async () => {
    vi.mocked(api.rebalancing.get).mockResolvedValue(status());
    const { client } = renderPageWithClient();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Apply recommendation for llama-3' }),
    );
    await screen.findByRole('dialog');
    vi.mocked(api.rebalancing.get).mockResolvedValue(
      status({ recommendations: [proposed({ status: RebalanceRecommendationStatus.APPLYING })] }),
    );
    await client.invalidateQueries({ queryKey: ['rebalancing'] });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('renders a FAILED record with its failure reason', async () => {
    vi.mocked(api.rebalancing.get).mockResolvedValue(
      status({
        recommendations: [
          proposed({
            status: RebalanceRecommendationStatus.FAILED,
            failureReason: 'target worker ran out of memory',
          }),
        ],
      }),
    );
    renderPage();
    expect(await screen.findByText('Failed')).toBeInTheDocument();
    expect(screen.getByText(/target worker ran out of memory/)).toBeInTheDocument();
  });

  it('a 409 on apply shows an inline human-readable message and refetches', async () => {
    vi.mocked(api.rebalancing.apply).mockRejectedValue(
      new ApiError(409, 'busy', 'INVALID_STATE', { reason: 'move-in-progress' }),
    );
    renderPage();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Apply recommendation for llama-3' }),
    );
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Move instance' }),
    );
    expect(
      await screen.findByText('Another move of this model is already running.'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(vi.mocked(api.rebalancing.get).mock.calls.length).toBeGreaterThan(1),
    );
  });

  it('a residual NOT_LEADER renders the alert with a Retry action', async () => {
    vi.mocked(api.rebalancing.apply).mockRejectedValue(
      new ApiError(503, 'no leader', 'NOT_LEADER'),
    );
    renderPage();
    await applyViaModal();

    expect(
      await screen.findByText('The recommendation for llama-3 was not applied'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('No control-plane leader is available right now. Try again in a moment.'),
    ).toBeInTheDocument();
    const alert = alertFor('The recommendation for llama-3 was not applied');
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('Retry re-issues the same mutation without reopening the confirmation', async () => {
    vi.mocked(api.rebalancing.apply)
      .mockRejectedValueOnce(new ApiError(503, 'no leader', 'NOT_LEADER'))
      .mockResolvedValueOnce(proposed({ status: RebalanceRecommendationStatus.APPLYING }));
    renderPage();
    await applyViaModal();

    await screen.findByText('The recommendation for llama-3 was not applied');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const alert = alertFor('The recommendation for llama-3 was not applied');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(api.rebalancing.apply).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.rebalancing.apply).mock.calls.map((call) => call[0])).toEqual([ID, ID]);
    // Nothing re-opened the confirmation, and the alert clears only once the retry succeeded.
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(screen.queryByText('The recommendation for llama-3 was not applied')).toBeNull(),
    );
  });

  it('a retried apply that lost the race degrades to the existing 409 warning', async () => {
    vi.mocked(api.rebalancing.apply)
      .mockRejectedValueOnce(new ApiError(503, 'no leader', 'NOT_LEADER'))
      .mockRejectedValueOnce(
        new ApiError(409, 'not proposed', 'INVALID_STATE', {
          reason: 'recommendation-not-proposed',
        }),
      );
    renderPage();
    await applyViaModal();

    await screen.findByText('The recommendation for llama-3 was not applied');
    fireEvent.click(
      within(alertFor('The recommendation for llama-3 was not applied')).getByRole('button', {
        name: 'Retry',
      }),
    );

    expect(
      await screen.findByText(
        'This recommendation is no longer proposed: it was applied, dismissed or expired in the meantime.',
      ),
    ).toBeInTheDocument();
    const alert = alertFor('The recommendation for llama-3 was not applied');
    expect(alert.className).toContain('pf-m-warning');
    // A lost race cannot be retried: the record is gone from the proposed set.
    expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('offers no Retry for a failure other than a leader refusal', async () => {
    vi.mocked(api.rebalancing.apply).mockRejectedValue(
      new ApiError(503, 'db down', 'DATABASE_ERROR'),
    );
    renderPage();
    await applyViaModal();

    await screen.findByText('The recommendation for llama-3 was not applied');
    const alert = alertFor('The recommendation for llama-3 was not applied');
    expect(within(alert).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('keeps the mutation pending for the whole BFF window and shows the alert after it', async () => {
    let rejectApply: (error: unknown) => void = () => {};
    // `Promise.withResolvers` is unavailable: the BFF's tsconfig lib predates ES2024.
    vi.mocked(api.rebalancing.apply).mockImplementation(
      () =>
        new Promise<RebalanceRecommendation>((_resolve, reject) => {
          rejectApply = reject;
        }),
    );
    renderPage();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Apply recommendation for llama-3' }),
    );
    const confirm = within(await screen.findByRole('dialog')).getByRole('button', {
      name: 'Move instance',
    });

    // The whole multi-attempt window (≈44 s at the defaults) belongs to the BFF, so the browser
    // must not arm a timer of its own.
    // Fake timers start before the click (a UI-side timeout would be scheduled there), then the
    // clock jumps past any plausible UI timeout while the mock is still pending: a regression that
    // re-enabled the confirm, or failed the action, on a timer is what this kills.
    vi.useFakeTimers();
    try {
      fireEvent.click(confirm);
      // Flush the pending render and its effects before the clock moves: this is where a UI-side
      // timeout registers its timer, and a timer registered after the jump would never fire here.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });

      expect(confirm).toBeDisabled();
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(screen.queryByText('The recommendation for llama-3 was not applied')).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    rejectApply(new ApiError(503, 'no leader', 'NOT_LEADER'));

    expect(
      await screen.findByText('The recommendation for llama-3 was not applied'),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('Dismiss calls api.rebalancing.dismiss and the row loses its actions after refetch', async () => {
    vi.mocked(api.rebalancing.dismiss).mockResolvedValue(
      proposed({ status: RebalanceRecommendationStatus.DISMISSED }),
    );
    vi.mocked(api.rebalancing.get)
      .mockResolvedValueOnce(status())
      .mockResolvedValue(
        status({
          recommendations: [proposed({ status: RebalanceRecommendationStatus.DISMISSED })],
        }),
      );
    renderPage();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Dismiss recommendation for llama-3' }),
    );
    await waitFor(() => expect(api.rebalancing.dismiss).toHaveBeenCalledWith(ID));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Dismiss recommendation/ })).toBeNull(),
    );
    expect(screen.queryByRole('button', { name: /Apply recommendation/ })).toBeNull();
  });

  it('a dismissed row names its dismisser, and only the dismissed branch changes', async () => {
    const ID_UNKNOWN = '22222222-2222-4222-8222-222222222222';
    const ID_PROPOSED = '33333333-3333-4333-8333-333333333333';
    vi.mocked(api.rebalancing.get).mockResolvedValue(
      status({
        recommendations: [
          proposed({ status: RebalanceRecommendationStatus.DISMISSED, dismissedBy: 'alice' }),
          proposed({
            id: ID_UNKNOWN,
            modelName: 'llama-3-70b',
            status: RebalanceRecommendationStatus.DISMISSED,
          }),
          proposed({ id: ID_PROPOSED, modelName: 'llama-3-405b', initiatedBy: 'bob' }),
        ],
      }),
    );
    renderPage();
    // The dismissed value names its own verb: the header still reads "Initiated by".
    const dismissed = (await screen.findByText('llama-3')).closest('tr') as HTMLElement;
    expect(within(dismissed).getByText('Dismissed by alice')).toBeInTheDocument();
    // A record dismissed before the field existed has no actor: today's em dash, not a blank.
    const unknown = screen.getByText('llama-3-70b').closest('tr') as HTMLElement;
    expect(within(unknown).getByText('—')).toBeInTheDocument();
    // The non-dismissed branch is untouched.
    const proposedRow = screen.getByText('llama-3-405b').closest('tr') as HTMLElement;
    expect(within(proposedRow).getByText('bob')).toBeInTheDocument();
  });

  it('off mode shows the explanatory empty state', async () => {
    vi.mocked(api.rebalancing.get).mockResolvedValue(
      status({
        settings: { mode: RebalancingMode.off, source: RebalancingSettingsSource.stored },
        recommendations: [],
      }),
    );
    renderPage();
    expect(await screen.findByText('Rebalancing is off')).toBeInTheDocument();
  });

  it('on with nothing pressured shows "No GPU is under memory pressure"', async () => {
    renderPage();
    expect(await screen.findByText('No GPU is under memory pressure')).toBeInTheDocument();
  });

  it('shows the unmonitored-GPU notice only when a worker is not nvml', async () => {
    const first = renderPage();
    await screen.findByText('llama-3');
    expect(screen.queryByText('Some GPUs are not monitored')).toBeNull();
    first.unmount();

    vi.mocked(api.cluster.getMemory).mockResolvedValue(
      memory({ id: 'worker-1', source: 'nvml' }, { id: 'worker-sim', source: 'simulated' }),
    );
    const second = renderPage();
    expect(await screen.findByText('Some GPUs are not monitored')).toBeInTheDocument();
    expect(screen.getByText(/worker-sim/)).toBeInTheDocument();
    second.unmount();

    vi.mocked(api.cluster.getMemory).mockResolvedValue(memory({ id: 'worker-unknown' }));
    renderPage();
    expect(await screen.findByText(/worker-unknown/)).toBeInTheDocument();
  });

  it('a GET 503 DATABASE_ERROR shows the database-unavailable alert', async () => {
    vi.mocked(api.rebalancing.get).mockRejectedValue(new ApiError(503, 'db', 'DATABASE_ERROR'));
    renderPage();
    expect(await screen.findByText('Rebalancing status could not be loaded')).toBeInTheDocument();
    expect(screen.getByText(/settings database is unreachable/)).toBeInTheDocument();
  });
});
