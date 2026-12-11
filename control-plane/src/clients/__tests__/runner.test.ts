import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { RunnerClient } from '../runner.js';

const mockFetch = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response;
}

describe('RunnerClient', () => {
  describe('x-request-id forwarding (#342)', () => {
    it('sends the correlation id on GET and POST when the client was built with one', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ state: 'READY' }));
      const client = new RunnerClient({ host: 'runner-1', port: 8000, requestId: 'rid-7' });

      await client.getHealth();
      await client.wake();

      // This file has no per-test `mockReset`, so only the calls this test made matter.
      const calls = mockFetch.mock.calls.slice(-2);
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        const [, opts] = call as [string, RequestInit];
        expect((opts.headers as Record<string, string>)['x-request-id']).toBe('rid-7');
      }
    });

    it('omits the header when no id was supplied', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ state: 'READY' }));
      const client = new RunnerClient({ host: 'runner-1', port: 8000 });

      await client.getHealth();

      const [, opts] = mockFetch.mock.calls.at(-1) as [string, RequestInit];
      expect((opts.headers as Record<string, string>)['x-request-id']).toBeUndefined();
    });
  });

  describe('sleep', () => {
    it('uses instance default timeout when no timeoutMs is provided', async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      mockFetch.mockResolvedValue(jsonResponse({ status: 'SLEEPING' }));

      const client = new RunnerClient({ host: 'runner-1', port: 8000 });
      await client.sleep('L1_HOST_RAM');

      expect(timeoutSpy).toHaveBeenCalledWith(30_000);
    });

    it('uses per-call timeoutMs when provided', async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      mockFetch.mockResolvedValue(jsonResponse({ status: 'SLEEPING' }));

      const client = new RunnerClient({ host: 'runner-1', port: 8000 });
      await client.sleep('L1_HOST_RAM', 120_000);

      expect(timeoutSpy).toHaveBeenCalledWith(120_000);
    });

    it('throws on non-OK response', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ error: 'busy' }, 503));

      const client = new RunnerClient({ host: 'runner-1', port: 8000 });
      await expect(client.sleep('L1_HOST_RAM')).rejects.toThrow('returned 503');
    });
  });

  describe('wake', () => {
    it('always uses the instance default timeout', async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      mockFetch.mockResolvedValue(jsonResponse({ status: 'STARTING' }));

      const client = new RunnerClient({ host: 'runner-1', port: 8000, timeoutMs: 45_000 });
      await client.wake();

      expect(timeoutSpy).toHaveBeenCalledWith(45_000);
    });

    it('throws on non-OK response', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ error: 'not sleeping' }, 409));

      const client = new RunnerClient({ host: 'runner-1', port: 8000 });
      await expect(client.wake()).rejects.toThrow('returned 409');
    });
  });
});
