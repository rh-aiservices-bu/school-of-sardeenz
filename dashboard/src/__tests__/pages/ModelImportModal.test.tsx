/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
// @vitest-environment jsdom
/**
 * Import modal unit tests (mocked api, real i18n and react-query).
 * Mirrors WeightsPlacement.test.tsx: one mutation (startImport) plus the
 * progress GET and the two poll queries (list/get) mocked through it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ModelImportState } from '@sardeenz/types';
import '../../i18n';
import { ApiError, api } from '../../api/client';
import { useAuth } from '../../contexts/AuthContext';
import type { AuthState } from '../../contexts/AuthContext';
import { ModelImportModal } from '../../pages/Models/ModelImportModal';

vi.mock('../../api/client', async (importOriginal) => {
  const a = await importOriginal<typeof import('../../api/client')>();
  return {
    ...a,
    api: {
      ...a.api,
      models: {
        ...a.api.models,
        exportDocument: vi.fn(),
        startImport: vi.fn(),
        listImports: vi.fn(),
        getImport: vi.fn(),
      },
    },
  };
});
vi.mock('@patternfly/react-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@patternfly/react-core')>();
  return {
    ...actual,
    FileUpload: (props: {
      value?: string;
      onDataChange?: (_e: unknown, v: string) => void;
      id?: string;
      'aria-label'?: string;
    }) => (
      <textarea
        aria-label={props['aria-label']}
        id={props.id}
        value={props.value ?? ''}
        onChange={(e) => props.onDataChange?.(e, (e.target as HTMLTextAreaElement).value)}
      />
    ),
  };
});

vi.mock('../../contexts/AuthContext', async (importOriginal) => {
  const a = await importOriginal<typeof import('../../contexts/AuthContext')>();
  return { ...a, useAuth: vi.fn() };
});

function authState(): AuthState {
  return {
    isAuthenticated: true,
    isAdmin: true,
    user: { username: 'x', roles: ['admin'], authMode: 'simple' },
    authMode: 'simple',
    isLoading: false,
    login: () => Promise.resolve(),
    exchangeCode: () => Promise.resolve(),
    logout: () => {},
    loginError: null,
  };
}
function renderWithQuery(ui: ReactNode) {
  const c = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  const r = render(<QueryClientProvider client={c}>{ui}</QueryClientProvider>);
  return { ...r, client: c };
}
const BASE: Record<string, unknown> = {
  importId: 'i1',
  mode: 'MERGE',
  onExisting: 'KEEP',
  startedAt: '2026-12-10T00:00:00.000Z',
  updatedAt: '2026-12-10T00:00:00.000Z',
  operations: [],
  summary: {
    delete: { planned: 0, succeeded: 0, failed: 0 },
    create: { planned: 0, succeeded: 0, failed: 0 },
    skip: 0,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useAuth).mockReturnValue(authState());
  vi.mocked(api.models.listImports).mockResolvedValue({ imports: [] });
  vi.mocked(api.models.getImport).mockResolvedValue(undefined as never);
});

describe('ModelImportModal', () => {
  it('the primary button is disabled until a document is present', () => {
    renderWithQuery(<ModelImportModal isOpen onClose={() => {}} onFinished={() => {}} />);
    expect(screen.getByRole('button', { name: /^Start import$/ })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: /Model list document/ }), {
      target: { value: 'kind: SardeenzModelList\nversion: 1\nmodels: []' },
    });
    expect(screen.getByRole('button', { name: /^Start import$/ })).not.toBeDisabled();
  });

  it('merge+replace and replace-all require the confirmation checkbox', () => {
    renderWithQuery(<ModelImportModal isOpen onClose={() => {}} onFinished={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: /Model list document/ }), {
      target: { value: 'kind: SardeenzModelList' },
    });
    expect(
      screen.queryByLabelText(/I understand that existing models will be stopped/),
    ).not.toBeInTheDocument();
    const radio = screen.getByRole('radio', { name: /Replace all existing models/ });
    fireEvent.click(radio);
    expect(
      screen.getByLabelText(/I understand that existing models will be stopped/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Start import$/ })).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I understand that existing models will be stopped/));
    expect(screen.getByRole('button', { name: /^Start import$/ })).not.toBeDisabled();
  });

  it('the replace-existing checkbox is absent or disabled for replace-all', () => {
    renderWithQuery(<ModelImportModal isOpen onClose={() => {}} onFinished={() => {}} />);
    expect(screen.getByLabelText(/Replace existing models with the same name/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /Replace all existing models/ }));
    expect(
      screen.queryByLabelText(/Replace existing models with the same name/),
    ).not.toBeInTheDocument();
  });

  it('a 409 blocked body renders the blocker list', async () => {
    const blockers = [{ modelName: 'm1', reason: 'transient-state', state: 'DRAINING' }];
    vi.mocked(api.models.startImport).mockRejectedValue(
      new ApiError(409, 'Import refused', 'INVALID_STATE', { reason: 'import-blocked', blockers }),
    );
    renderWithQuery(<ModelImportModal isOpen onClose={() => {}} onFinished={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: /Model list document/ }), {
      target: { value: 'doc' },
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Start import$/ })).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: /^Start import$/ }));
    await waitFor(() => expect(screen.getByText(/The import was refused/)).toBeInTheDocument());
    expect(screen.getByText(/m1.*transient-state/)).toBeInTheDocument();
  });

  it('a 400 body renders the entry errors', async () => {
    vi.mocked(api.models.startImport).mockRejectedValue(
      new ApiError(400, 'Import document is invalid', 'IMPORT_DOCUMENT_INVALID', {
        reason: 'invalid',
        errors: [{ index: 0, field: 'servedModelName', message: 'bad' }],
      }),
    );
    renderWithQuery(<ModelImportModal isOpen onClose={() => {}} onFinished={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: /Model list document/ }), {
      target: { value: 'doc' },
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Start import$/ })).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: /^Start import$/ }));
    await waitFor(() => expect(screen.getByText(/The document was rejected/)).toBeInTheDocument());
  });

  it('a 409 import-in-progress adopts that job’s progress instead of a form error', async () => {
    const running: Record<string, unknown> = {
      ...BASE,
      importId: 'i2',
      state: ModelImportState.RUNNING,
      operations: [{ modelName: 'm1', action: 'CREATE', state: 'RUNNING' }],
      summary: {
        delete: { planned: 0, succeeded: 0, failed: 0 },
        create: { planned: 1, succeeded: 0, failed: 0 },
        skip: 0,
      },
    };
    vi.mocked(api.models.getImport).mockImplementation((importId: string) =>
      Promise.resolve((importId === 'i2' ? running : undefined) as never),
    );
    vi.mocked(api.models.startImport).mockRejectedValue(
      new ApiError(409, 'An import is already running: i2', 'INVALID_STATE', {
        reason: 'import-in-progress',
        importId: 'i2',
      }),
    );
    renderWithQuery(<ModelImportModal isOpen onClose={() => {}} onFinished={() => {}} />);
    fireEvent.change(screen.getByRole('textbox', { name: /Model list document/ }), {
      target: { value: 'doc' },
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Start import$/ })).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: /^Start import$/ }));

    await waitFor(() => expect(screen.getAllByText(/Import running/).length).toBeGreaterThan(0));
    expect(screen.queryByText(/Import could not be started/)).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /Model list document/ })).not.toBeInTheDocument();
    // The adopted conflict id is the job the modal polls.
    expect(api.models.getImport).toHaveBeenCalledWith('i2', expect.anything());
  });

  it('the progress view renders operations and the summary and only a terminal state enables Close', async () => {
    const running: Record<string, unknown> = {
      ...BASE,
      importId: 'i1',
      state: ModelImportState.RUNNING,
      operations: [{ modelName: 'm1', action: 'CREATE', state: 'RUNNING' }],
      summary: {
        delete: { planned: 0, succeeded: 0, failed: 0 },
        create: { planned: 1, succeeded: 0, failed: 0 },
        skip: 0,
      },
    };
    vi.mocked(api.models.listImports).mockResolvedValue({ imports: [running as never] });
    vi.mocked(api.models.getImport).mockResolvedValue(running as never);

    const { client } = renderWithQuery(
      <ModelImportModal isOpen onClose={() => {}} onFinished={() => {}} />,
    );
    await waitFor(() => expect(screen.getAllByText(/Import running/).length).toBeGreaterThan(0));
    const closes = screen.getAllByRole('button', { name: 'Close' });
    expect(closes[closes.length - 1]).toBeDisabled();
    expect(screen.getByText(/m1/)).toBeInTheDocument();
    expect(screen.getAllByText(/Running/).length).toBeGreaterThan(0);

    const done: Record<string, unknown> = {
      ...running,
      state: ModelImportState.SUCCEEDED,
      operations: [{ modelName: 'm1', action: 'CREATE', state: 'SUCCEEDED' }],
      summary: {
        delete: { planned: 0, succeeded: 0, failed: 0 },
        create: { planned: 1, succeeded: 1, failed: 0 },
        skip: 0,
      },
    };
    vi.mocked(api.models.getImport).mockResolvedValue(done as never);
    await client.refetchQueries({ queryKey: ['models', 'imports', 'i1'] });
    await waitFor(() => {
      const all = screen.getAllByRole('button', { name: 'Close' });
      expect(all[all.length - 1]).not.toBeDisabled();
    });
  });
});
