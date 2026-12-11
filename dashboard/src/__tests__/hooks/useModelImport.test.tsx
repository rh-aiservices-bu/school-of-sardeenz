/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ModelImportState } from '@sardeenz/types';
import { api } from '../../api/client';

import { importRefetchInterval, useModelImport } from '../../hooks/useModelImport';

vi.mock('../../api/client', async (importOriginal) => {
  const a = await importOriginal<typeof import('../../api/client')>();
  return { ...a, api: { ...a.api, models: { ...a.api.models, exportDocument: vi.fn(), startImport: vi.fn(), listImports: vi.fn(), getImport: vi.fn(), list: vi.fn(), deploy: vi.fn() } } };
});

beforeEach(() => vi.clearAllMocks());

describe('importRefetchInterval', () => {
  it('returns 2000 for RUNNING and false for every terminal state and undefined', () => {
    expect(importRefetchInterval(ModelImportState.RUNNING)).toBe(2000);
    for (const state of [ModelImportState.SUCCEEDED, ModelImportState.PARTIAL, ModelImportState.FAILED, ModelImportState.INTERRUPTED]) {
      expect(importRefetchInterval(state)).toBe(false);
    }
    expect(importRefetchInterval(undefined)).toBe(false);
  });
});

describe('useModelImport wiring', () => {
  function Probe({ id }: { id: string }) {
    const { data } = useModelImport(id);
    return <div data-testid="probe">{data ? data.state : 'idle'}</div>;
  }
  function wrapper(children: ReactNode) {
    const c = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    return { el: <QueryClientProvider client={c}>{children}</QueryClientProvider>, c };
  }
  it('drives the import query with the running interval', async () => {
    vi.mocked(api.models.getImport).mockResolvedValue({
      importId: 'id-1', state: ModelImportState.RUNNING, mode: 'MERGE' as never, onExisting: 'KEEP' as never,
      startedAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z',
      operations: [], summary: { delete: { planned: 0, succeeded: 0, failed: 0 }, create: { planned: 0, succeeded: 0, failed: 0 }, skip: 0 },
    });
    const w = wrapper(<Probe id="id-1" />);
    render(w.el);
    await waitFor(() => expect(api.models.getImport).toHaveBeenCalled());
    const q = w.c.getQueryCache().find({ queryKey: ['models', 'imports', 'id-1'] });
    if (!q) throw new Error('import query not created');
    const opts = q.options as unknown as { refetchInterval?: (q: { state: { data: { state: ModelImportState } } }) => false | number | undefined };
    expect(opts.refetchInterval?.({ state: { data: { state: ModelImportState.RUNNING } as never } })).toBe(2000);
    expect(opts.refetchInterval?.({ state: { data: { state: ModelImportState.SUCCEEDED } as never } })).toBe(false);
  });
});
