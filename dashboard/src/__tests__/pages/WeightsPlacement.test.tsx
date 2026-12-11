/**
 * Weights placement surface (#373): modal validation and error mapping, the admin-only controls,
 * and the details/provenance states. Following the project convention (see
 * ModelDeploy.test.tsx), data hooks stay real and `api.weights.*` is mocked, so the rendered
 * components exercise their actual react-query wiring; full flows live in
 * `dashboard/e2e/weights-placement.spec.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WeightsManifestHintsFormat, WeightsPlacementState } from '@sardeenz/types';
// Real i18next instance: every string these components render resolves through it.
import '../../i18n';
import { ApiError, api } from '../../api/client';
import type { WeightsEntry, WeightsPlacementStatus, WeightsProvenance } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import type { AuthState } from '../../contexts/AuthContext';
import { WeightsPage } from '../../pages/Weights/WeightsPage';
import { PlaceWeightsModal } from '../../pages/Weights/PlaceWeightsModal';
import { WeightsDetailModal } from '../../pages/Weights/WeightsDetailModal';

vi.mock('../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/client')>();
  return {
    ...actual,
    api: {
      weights: {
        list: vi.fn(),
        provenance: vi.fn(),
        placements: {
          list: vi.fn(),
          start: vi.fn(),
          cancel: vi.fn(),
        },
      },
    },
  };
});

vi.mock('../../contexts/AuthContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/AuthContext')>();
  return { ...actual, useAuth: vi.fn() };
});

const REFERENCE = `oras://quay.io/example/model-x:1.0@sha256:${'a'.repeat(64)}`;

const entry: WeightsEntry = {
  name: 'model-x',
  relativePath: 'model-x',
  path: '/weights/model-x',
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

const placement: WeightsPlacementStatus = {
  id: 'placement-1',
  name: 'model-x',
  reference: REFERENCE,
  state: WeightsPlacementState.PULLING,
  percentComplete: 40,
  startedAt: '2026-12-01T10:00:00Z',
};

const provenance: WeightsProvenance = {
  reference: REFERENCE,
  digest: `sha256:${'b'.repeat(64)}`,
  actor: 'alice',
  placedAt: '2026-12-01T10:05:00Z',
};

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

function renderWithQuery(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

function fillForm(reference: string, name: string) {
  fireEvent.change(screen.getByLabelText(/Artifact reference/), { target: { value: reference } });
  fireEvent.change(screen.getByLabelText(/Target directory/), { target: { value: name } });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useAuth).mockReturnValue(authState(true));
  vi.mocked(api.weights.list).mockResolvedValue({
    root: '/weights',
    path: '/weights',
    relativePath: '',
    entries: [],
  });
  vi.mocked(api.weights.placements.list).mockResolvedValue([]);
});

describe('Weights placement: submit modal', () => {
  it('rejects a reference without a digest and a name containing a slash, without calling start', async () => {
    renderWithQuery(<PlaceWeightsModal isOpen onClose={() => {}} />);

    fillForm('oras://quay.io/example/model-x:1.0', 'model/x');
    fireEvent.click(screen.getByRole('button', { name: 'Place weights' }));

    expect(
      await screen.findByText('Reference must be oras://…@sha256:<64 hex characters>.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Use a single path segment of letters, digits, dot, dash or underscore.'),
    ).toBeInTheDocument();
    expect(api.weights.placements.start).not.toHaveBeenCalled();
  });

  it('maps a 409 to the conflict message', async () => {
    vi.mocked(api.weights.placements.start).mockRejectedValueOnce(new ApiError(409, 'conflict'));
    renderWithQuery(<PlaceWeightsModal isOpen onClose={() => {}} />);

    fillForm(REFERENCE, 'model-x');
    fireEvent.click(screen.getByRole('button', { name: 'Place weights' }));

    expect(
      await screen.findByText(
        'A placement for this name is already running, or the directory exists.',
      ),
    ).toBeInTheDocument();
  });

  it('maps a 503 to the not-writable message', async () => {
    vi.mocked(api.weights.placements.start).mockRejectedValueOnce(
      new ApiError(503, 'read-only volume'),
    );
    renderWithQuery(<PlaceWeightsModal isOpen onClose={() => {}} />);

    fillForm(REFERENCE, 'model-x');
    fireEvent.click(screen.getByRole('button', { name: 'Place weights' }));

    expect(
      await screen.findByText('The weights volume is not writable by the platform.'),
    ).toBeInTheDocument();
  });
});

describe('Weights placement: admin gating and details', () => {
  it('shows no Place button and no Cancel action to an admin-readonly user, but Details opens', async () => {
    vi.mocked(useAuth).mockReturnValue(authState(false));
    vi.mocked(api.weights.list).mockResolvedValue({
      root: '/weights',
      path: '/weights',
      relativePath: '',
      entries: [entry],
    });
    // A running placement would offer Cancel to an admin — it must not here.
    vi.mocked(api.weights.placements.list).mockResolvedValue([placement]);
    vi.mocked(api.weights.provenance).mockResolvedValue(provenance);

    renderWithQuery(<WeightsPage />);

    expect(await screen.findByRole('button', { name: 'model-x' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Place weights' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel placement' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Actions for model-x' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Details' }));

    expect(await screen.findByText('alice')).toBeInTheDocument();
  });

  it('renders recorded provenance', async () => {
    vi.mocked(api.weights.provenance).mockResolvedValue(provenance);

    renderWithQuery(<WeightsDetailModal entry={entry} isOpen onClose={() => {}} />);

    expect(await screen.findByText(REFERENCE)).toBeInTheDocument();
    expect(screen.getByText(provenance.digest)).toBeInTheDocument();
    expect(screen.getByText('alice')).toBeInTheDocument();
    expect(screen.getByText('Placed at')).toBeInTheDocument();
    // `entry` has hasConfig: true, so the hints must show the translated label, never the raw key.
    expect(screen.getByText('Config')).toBeInTheDocument();
    expect(screen.queryByText('hints.hasConfig')).toBeNull();
  });

  it('renders the unrecorded state, not an error, when no sidecar exists', async () => {
    vi.mocked(api.weights.provenance).mockRejectedValue(new ApiError(404, 'no sidecar'));

    renderWithQuery(<WeightsDetailModal entry={entry} isOpen onClose={() => {}} />);

    expect(await screen.findByText('No provenance recorded')).toBeInTheDocument();
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });
});

describe('Weights directory hints', () => {
  it('shows the Config hint in the directory table without opening Details', async () => {
    vi.mocked(api.weights.list).mockResolvedValue({
      root: '/weights',
      path: '/weights',
      relativePath: '',
      entries: [{ ...entry, manifestHints: { ...entry.manifestHints, sharded: true } }],
    });

    renderWithQuery(<WeightsPage />);

    expect(await screen.findByRole('button', { name: 'model-x' })).toBeInTheDocument();
    expect(screen.getByText('Config')).toBeInTheDocument();
    // Four hints is the LabelGroup maximum, so none may collapse into the overflow label.
    expect(screen.queryByText('1 more')).toBeNull();
  });
});
