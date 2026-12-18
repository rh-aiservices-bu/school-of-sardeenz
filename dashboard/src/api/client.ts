import { type ControlPlaneComponents, type RebalancingMode } from '@sardeenz/types';
import type {
  ChatCompletionBody,
  ChatCompletionResponse,
  ChatUsage,
} from '../pages/Playground/types';
import { parseSseBuffer, extractDelta, type SseStatus } from '../utils/parseSse';

type ModelInfo = ControlPlaneComponents['schemas']['ModelInfo'];
type ModelDetail = ControlPlaneComponents['schemas']['ModelDetail'];
type ModelDeploymentRequest = ControlPlaneComponents['schemas']['ModelDeploymentRequest'];
type ModelConfigurationUpdateRequest =
  ControlPlaneComponents['schemas']['ModelConfigurationUpdateRequest'];
type MoveModelInstanceRequest = ControlPlaneComponents['schemas']['MoveModelInstanceRequest'];
type MoveModelInstanceResponse = ControlPlaneComponents['schemas']['MoveModelInstanceResponse'];
type ModelDeploymentResponse = ControlPlaneComponents['schemas']['ModelDeploymentResponse'];
type StartupLogSession = ControlPlaneComponents['schemas']['StartupLogSession'];
type ClusterStatus = ControlPlaneComponents['schemas']['ClusterStatus'];
type ClusterMemory = ControlPlaneComponents['schemas']['ClusterMemory'];
type WorkerInfo = ControlPlaneComponents['schemas']['WorkerInfo'];
type WorkerDetail = ControlPlaneComponents['schemas']['WorkerDetail'];
type ErrorResponse = ControlPlaneComponents['schemas']['ErrorResponse'];
type Notification = ControlPlaneComponents['schemas']['Notification'];
type RunnerCatalogView = ControlPlaneComponents['schemas']['RunnerCatalogView'];
type CatalogItem = ControlPlaneComponents['schemas']['CatalogItem'];
type CatalogItemStatus = ControlPlaneComponents['schemas']['CatalogItemStatus'];
type WeightsListing = ControlPlaneComponents['schemas']['WeightsListing'];
type WeightsEntry = ControlPlaneComponents['schemas']['WeightsEntry'];
type WeightsPlacementRequest = ControlPlaneComponents['schemas']['WeightsPlacementRequest'];
type WeightsPlacementStatus = ControlPlaneComponents['schemas']['WeightsPlacementStatus'];
type WeightsProvenance = ControlPlaneComponents['schemas']['WeightsProvenance'];
type ModelExportDocument = ControlPlaneComponents['schemas']['ModelExportDocument'];
type ModelImportRequest = ControlPlaneComponents['schemas']['ModelImportRequest'];
type ModelImportStatus = ControlPlaneComponents['schemas']['ModelImportStatus'];
type ModelImportListResponse = { imports: ModelImportStatus[] };
type RebalancingStatus = ControlPlaneComponents['schemas']['RebalancingStatus'];
type RebalancingSettings = ControlPlaneComponents['schemas']['RebalancingSettings'];
type RebalanceRecommendation = ControlPlaneComponents['schemas']['RebalanceRecommendation'];
type PressuredDevice = ControlPlaneComponents['schemas']['PressuredDevice'];

export {
  type ModelInfo,
  type ModelDetail,
  type ModelDeploymentRequest,
  type ModelConfigurationUpdateRequest,
  type MoveModelInstanceRequest,
  type MoveModelInstanceResponse,
  type ModelDeploymentResponse,
  type StartupLogSession,
  type ClusterStatus,
  type ClusterMemory,
  type WorkerInfo,
  type WorkerDetail,
  type Notification,
  type RunnerCatalogView,
  type CatalogItem,
  type CatalogItemStatus,
  type WeightsListing,
  type WeightsEntry,
  type WeightsPlacementRequest,
  type WeightsPlacementStatus,
  type WeightsProvenance,
  type ModelExportDocument,
  type RebalancingStatus,
  type RebalancingSettings,
  type RebalanceRecommendation,
  type PressuredDevice,
  type ModelImportRequest,
  type ModelImportStatus,
  type ModelImportListResponse,
};

export const BASE_URL = import.meta.env.VITE_API_URL ?? '/api';

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, message: string, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const SESSION_KEY = 'sardeenz_auth_token';

function getToken(): string | null {
  try {
    return sessionStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const headers: Record<string, string> = { ...(options?.headers as Record<string, string>) };
  if (options?.body) {
    headers['Content-Type'] = 'application/json';
  }

  // Attach auth token when available
  const token = getToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(url, { ...options, headers });

  if (res.status === 401) {
    // Clear token and notify AuthContext
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      /* ignore */
    }
    window.dispatchEvent(new Event('auth:unauthorized'));
  }

  if (!res.ok) {
    let errorMessage = `HTTP ${res.status}`;
    let code: string | undefined;
    let details: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as ErrorResponse;
      errorMessage = body.error ?? errorMessage;
      code = body.code;
      details = body.details;
    } catch {
      // Ignore parse errors
    }
    throw new ApiError(res.status, errorMessage, code, details);
  }

  // Successful 204/205 responses have no representation to decode. This is the normal response
  // for deletes and notification mutations, so resolve void callers without invoking json().
  if (res.status === 204 || res.status === 205) return undefined as T;

  return res.json() as T;
}

export type ExportFormat = 'yaml' | 'json';

export interface ExportText {
  text: string;
  contentType: string;
}

/**
 * Buffered text fetch for the export document. Mirrors `request()`'s auth, 401 and error
 * envelope handling, but hands the body back as text (the control plane owns the format).
 */
async function requestText(path: string, options?: RequestInit): Promise<ExportText> {
  const url = `${BASE_URL}${path}`;
  const headers: Record<string, string> = { ...(options?.headers as Record<string, string>) };

  const token = getToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(url, { ...options, headers });

  if (res.status === 401) {
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      /* ignore */
    }
    window.dispatchEvent(new Event('auth:unauthorized'));
  }

  if (!res.ok) {
    let errorMessage = `HTTP ${res.status}`;
    let code: string | undefined;
    let details: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as ErrorResponse;
      errorMessage = body.error ?? errorMessage;
      code = body.code;
      details = body.details;
    } catch {
      // Ignore parse errors
    }
    throw new ApiError(res.status, errorMessage, code, details);
  }

  return {
    text: await res.text(),
    contentType: res.headers.get('content-type') ?? '',
  };
}

export interface ChatStreamCallbacks {
  onChunk: (delta: string) => void;
  /** `usage` is present only when the engine emitted a usage frame before `[DONE]`. */
  onDone: (fullText: string, usage?: ChatUsage) => void;
  onError: (err: ApiError | Error) => void;
  /** A parked-stream control comment (ADR-049). `error` also reaches `onError`. */
  onStatus?: (status: SseStatus) => void;
}

// A `fetch` abort surfaces as a `DOMException` named 'AbortError', NOT an `Error` instance — so
// `err instanceof Error` alone misses it. Check `.name` directly regardless of the error's type.
function isAbortError(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === 'AbortError';
}

/**
 * Streams a chat completion from `POST /api/inference/chat/completions`. Cannot go through
 * `request()`, which always calls `res.json()` — the response here is an SSE stream read
 * incrementally via `fetch` + a manual reader (EventSource is GET-only and cannot send a body or
 * an Authorization header).
 *
 * On a real 401 the token is cleared and `auth:unauthorized` is dispatched, same as `request()`.
 * On any other failure — including an aborted generation — only `onError` fires; an aborted
 * generation must NOT log the user out.
 */
export async function streamChatCompletion(
  body: ChatCompletionBody,
  callbacks: ChatStreamCallbacks,
  signal: AbortSignal,
): Promise<void> {
  const { onChunk, onDone, onError, onStatus } = callbacks;

  let res: Response;
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = getToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    res = await fetch(`${BASE_URL}/inference/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, stream: true }),
      signal,
    });
  } catch (err) {
    if (isAbortError(err)) return;
    onError(err instanceof Error ? err : new Error(String(err)));
    return;
  }

  if (res.status === 401) {
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      /* ignore */
    }
    window.dispatchEvent(new Event('auth:unauthorized'));
    onError(new ApiError(401, 'Unauthorized', 'UNAUTHORIZED'));
    return;
  }

  if (!res.ok || !res.body) {
    let errorMessage = `HTTP ${res.status}`;
    let code: string | undefined;
    let details: Record<string, unknown> | undefined;
    try {
      const errBody = (await res.json()) as ErrorResponse;
      errorMessage = errBody.error ?? errorMessage;
      code = errBody.code;
      details = errBody.details;
    } catch {
      // Ignore parse errors
    }
    onError(new ApiError(res.status, errorMessage, code, details));
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const fullText: string[] = [];
  let usage: ChatUsage | undefined;
  let buffer = '';

  // Handles one raw SSE line; `true` means the stream is settled (the caller returns).
  const handleLine = (line: string): boolean => {
    const delta = extractDelta(line);
    if (delta.status) {
      if (delta.status.kind === 'error') {
        // The proxy committed 200 and then failed the wake in-band; there will be no
        // `[DONE]`, so waiting for one would surface an empty successful reply (ADR-049).
        onError(
          new ApiError(
            503,
            `model wake failed: ${delta.status.code ?? 'unknown'}`,
            delta.status.code,
          ),
        );
        return true;
      }
      onStatus?.(delta.status);
      return false;
    }
    if (delta.done) {
      onDone(fullText.join(''), usage);
      return true;
    }
    if (delta.usage) usage = delta.usage;
    if (delta.content) {
      fullText.push(delta.content);
      onChunk(delta.content);
    }
    return false;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const { rest, events } = parseSseBuffer(buffer);
      buffer = rest;

      for (const line of events) {
        if (handleLine(line)) return;
      }
    }
    // Flush the decoder and process the stream's final partial line before deciding the stream
    // was truncated: a runner that ends with `data: [DONE]` and no trailing newline strands that
    // frame in `buffer`, and that is a clean completion, not an unterminated stream.
    buffer += decoder.decode();
    if (buffer !== '' && handleLine(buffer)) return;
    // No `data: [DONE]`: a parked stream that fails before the proxy accepts the runner's
    // response ends with a `: sardeenz:error <code>` comment, and one that truncates after that
    // response was accepted ends without one (ADR-049); either way an unterminated stream died
    // mid-turn. Report a failed turn — a truncated reply must never render as a finished one.
    if (signal.aborted) return;
    onError(new ApiError(502, 'stream ended without data: [DONE]'));
  } catch (err) {
    if (isAbortError(err)) return;
    onError(err instanceof Error ? err : new Error(String(err)));
  }
}

interface MetricsParams {
  start?: string;
  end?: string;
  step?: string;
}

function formatMetricsParams(params: MetricsParams): string {
  const searchParams = new URLSearchParams();
  if (params.start) searchParams.set('start', params.start);
  if (params.end) searchParams.set('end', params.end);
  if (params.step) searchParams.set('step', params.step);
  return searchParams.toString();
}

export { type MetricsParams };

export type OperationName = 'deploy' | 'sleep' | 'wake' | 'eviction' | 'placement';

export interface OperationDuration {
  operation: OperationName;
  averageSeconds: number | null;
  count: number;
}

export interface OperationDurationsResponse {
  operations: OperationDuration[];
}

export const api = {
  cluster: {
    getStatus: (signal?: AbortSignal) => request<ClusterStatus>('/cluster/status', { signal }),
    getMemory: (signal?: AbortSignal) => request<ClusterMemory>('/cluster/memory', { signal }),
  },
  memoryProfiles: {
    lookup: (weightsPath: string, signal?: AbortSignal) =>
      request<{ profile: ControlPlaneComponents['schemas']['MemoryProfile'] | null }>(
        `/memory-profiles?weightsPath=${encodeURIComponent(weightsPath)}`,
        { signal },
      ),
  },
  models: {
    list: (state?: string, signal?: AbortSignal) => {
      const params = state ? `?state=${encodeURIComponent(state)}` : '';
      return request<{ models: ModelInfo[] }>(`/models${params}`, { signal });
    },
    get: (name: string, signal?: AbortSignal) =>
      request<ModelDetail>(`/models/${encodeURIComponent(name)}`, { signal }),
    deploy: (body: ModelDeploymentRequest) =>
      request<ModelDeploymentResponse>('/models', { method: 'POST', body: JSON.stringify(body) }),
    listStartupLogs: (name: string, signal?: AbortSignal) =>
      request<{ sessions: StartupLogSession[] }>(
        `/models/${encodeURIComponent(name)}/startup-logs`,
        { signal },
      ),
    update: (name: string, body: ModelConfigurationUpdateRequest) =>
      request<unknown>(`/models/${encodeURIComponent(name)}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    delete: (name: string, force = false) =>
      request<unknown>(`/models/${encodeURIComponent(name)}${force ? '?force=true' : ''}`, {
        method: 'DELETE',
      }),
    sleep: (name: string) =>
      request<unknown>(`/models/${encodeURIComponent(name)}/sleep`, { method: 'POST' }),
    wake: (name: string) =>
      request<unknown>(`/models/${encodeURIComponent(name)}/wake`, { method: 'POST' }),
    stop: (name: string, force = false) =>
      request<unknown>(`/models/${encodeURIComponent(name)}/stop${force ? '?force=true' : ''}`, {
        method: 'POST',
      }),
    start: (name: string) =>
      request<unknown>(`/models/${encodeURIComponent(name)}/start`, { method: 'POST' }),
    createInstance: (name: string) =>
      request<unknown>(`/models/${encodeURIComponent(name)}/instances`, { method: 'POST' }),
    deleteInstance: (name: string, instanceId: string) =>
      request<unknown>(
        `/models/${encodeURIComponent(name)}/instances/${encodeURIComponent(instanceId)}`,
        { method: 'DELETE' },
      ),
    sleepInstance: (name: string, instanceId: string) =>
      request<unknown>(
        `/models/${encodeURIComponent(name)}/instances/${encodeURIComponent(instanceId)}/sleep`,
        { method: 'POST' },
      ),
    wakeInstance: (name: string, instanceId: string) =>
      request<unknown>(
        `/models/${encodeURIComponent(name)}/instances/${encodeURIComponent(instanceId)}/wake`,
        { method: 'POST' },
      ),
    moveInstance: (name: string, instanceId: string, body: MoveModelInstanceRequest) =>
      request<MoveModelInstanceResponse>(
        `/models/${encodeURIComponent(name)}/instances/${encodeURIComponent(instanceId)}/move`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    /** Configuration-only export document as text (YAML or JSON). */
    exportDocument: (format: ExportFormat) => requestText(`/model-export?format=${format}`),
    startImport: (body: ModelImportRequest) =>
      request<ModelImportStatus>('/model-imports', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    listImports: (signal?: AbortSignal) =>
      request<ModelImportListResponse>('/model-imports', { signal }),
    getImport: (id: string, signal?: AbortSignal) =>
      request<ModelImportStatus>(`/model-imports/${encodeURIComponent(id)}`, { signal }),
  },
  workers: {
    list: (signal?: AbortSignal) => request<{ workers: WorkerInfo[] }>('/workers', { signal }),
    get: (id: string, signal?: AbortSignal) =>
      request<WorkerDetail>(`/workers/${encodeURIComponent(id)}`, { signal }),
  },
  metrics: {
    getLatency: (params: MetricsParams, signal?: AbortSignal) =>
      request<unknown>(`/metrics/latency?${formatMetricsParams(params)}`, { signal }),
    getThroughput: (params: MetricsParams, signal?: AbortSignal) =>
      request<unknown>(`/metrics/throughput?${formatMetricsParams(params)}`, { signal }),
    getMemory: (params: MetricsParams, signal?: AbortSignal) =>
      request<unknown>(`/metrics/memory?${formatMetricsParams(params)}`, { signal }),
    getConnections: (params: MetricsParams, signal?: AbortSignal) =>
      request<unknown>(`/metrics/connections?${formatMetricsParams(params)}`, { signal }),
    getParkingDuration: (params: MetricsParams, signal?: AbortSignal) =>
      request<unknown>(`/metrics/parking-duration?${formatMetricsParams(params)}`, { signal }),
    getWakeTriggers: (params: MetricsParams, signal?: AbortSignal) =>
      request<unknown>(`/metrics/wake-triggers?${formatMetricsParams(params)}`, { signal }),
    getStateTransitions: (params: MetricsParams, signal?: AbortSignal) =>
      request<unknown>(`/metrics/state-transitions?${formatMetricsParams(params)}`, { signal }),
    getEvictions: (params: MetricsParams, signal?: AbortSignal) =>
      request<unknown>(`/metrics/evictions?${formatMetricsParams(params)}`, { signal }),
    getMemoryHistory: (params: MetricsParams, signal?: AbortSignal) =>
      request<unknown>(`/metrics/memory-history?${formatMetricsParams(params)}`, { signal }),
    getOperations: (params: MetricsParams, signal?: AbortSignal) =>
      request<OperationDurationsResponse>(`/metrics/operations?${formatMetricsParams(params)}`, {
        signal,
      }),
  },
  weights: {
    list: (path?: string, signal?: AbortSignal) => {
      const qs = path ? `?path=${encodeURIComponent(path)}` : '';
      return request<WeightsListing>(`/weights${qs}`, { signal });
    },
    // 404 is a state here, not a failure: the directory has no `.sardeenz-weights.json` sidecar.
    provenance: (path: string, signal?: AbortSignal) =>
      request<WeightsProvenance>(`/weights/provenance?path=${encodeURIComponent(path)}`, {
        signal,
      }),
    placements: {
      list: (signal?: AbortSignal) =>
        request<WeightsPlacementStatus[]>('/weights/placements', { signal }),
      start: (body: WeightsPlacementRequest) =>
        request<WeightsPlacementStatus>('/weights/placements', {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      cancel: (id: string) =>
        request<WeightsPlacementStatus>(`/weights/placements/${encodeURIComponent(id)}`, {
          method: 'DELETE',
        }),
    },
  },
  rebalancing: {
    get: (signal?: AbortSignal) => request<RebalancingStatus>('/rebalancing', { signal }),
    setMode: (mode: RebalancingMode) =>
      request<RebalancingSettings>('/rebalancing/mode', {
        method: 'PUT',
        body: JSON.stringify({ mode }),
      }),
    apply: (id: string) =>
      request<RebalanceRecommendation>(
        `/rebalancing/recommendations/${encodeURIComponent(id)}/apply`,
        { method: 'POST' },
      ),
    dismiss: (id: string) =>
      request<RebalanceRecommendation>(
        `/rebalancing/recommendations/${encodeURIComponent(id)}/dismiss`,
        { method: 'POST' },
      ),
  },
  catalog: {
    list: (signal?: AbortSignal) => request<RunnerCatalogView>('/catalog', { signal }),
    refresh: () => request<RunnerCatalogView>('/catalog/refresh', { method: 'POST' }),
    import: (id: string) =>
      request<CatalogItemStatus>(`/catalog/${encodeURIComponent(id)}/import`, { method: 'POST' }),
    uninstall: (id: string) =>
      request<void>(`/catalog/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  },
  notifications: {
    list: (limit?: number, offset?: number, signal?: AbortSignal) => {
      const params = new URLSearchParams();
      if (limit !== undefined) params.set('limit', String(limit));
      if (offset !== undefined) params.set('offset', String(offset));
      const qs = params.toString();
      return request<{ notifications: Notification[] }>(`/notifications${qs ? `?${qs}` : ''}`, {
        signal,
      });
    },
    markRead: (id: string) =>
      request<void>(`/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' }),
    markAllRead: () => request<void>('/notifications/read-all', { method: 'POST' }),
    remove: (id: string) =>
      request<void>(`/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    clearAll: () => request<void>('/notifications', { method: 'DELETE' }),
  },
  inference: {
    chat: (body: ChatCompletionBody, callbacks: ChatStreamCallbacks, signal: AbortSignal) =>
      streamChatCompletion(body, callbacks, signal),
    /** Non-streaming variant: one JSON response (the Playground's "Streaming" toggle off). */
    chatOnce: (body: ChatCompletionBody, signal?: AbortSignal) =>
      request<ChatCompletionResponse>('/inference/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ ...body, stream: false }),
        signal,
      }),
  },
  config: {
    get: (signal?: AbortSignal) => request<{ inferenceUrl: string }>('/config', { signal }),
  },
  repoStats: {
    get: (signal?: AbortSignal) => request<RepoStats>('/repo-stats', { signal }),
  },
};

export interface RepoStats {
  stars: number | null;
  forks: number | null;
  fetchedAt: string | null;
}
