/**
 * Rebalancing page (M29, #422): the mode switch (Automatic behind a confirmation), the read-only
 * role, the apply/dismiss flows with human-readable 409s, and the empty/alert states. Data hooks
 * stay real and `api.*` is mocked; full flows live in `dashboard/e2e/rebalancing.spec.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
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
import '../../i18n';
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
    vi.mocked(api.rebalancing.setMode).mockResolvedValue({
      mode: RebalancingMode.automatic,
      source: RebalancingSettingsSource.stored,
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Automatic' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/moving models between GPUs by itself/)).toBeInTheDocument();
    expect(api.rebalancing.setMode).not.toHaveBeenCalled();

    // Cancel path.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.rebalancing.setMode).not.toHaveBeenCalled();

    // Confirm path.
    fireEvent.click(screen.getByRole('button', { name: 'Automatic' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Turn on automatic' }),
    );
    await waitFor(() =>
      expect(api.rebalancing.setMode).toHaveBeenCalledWith(RebalancingMode.automatic),
    );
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
