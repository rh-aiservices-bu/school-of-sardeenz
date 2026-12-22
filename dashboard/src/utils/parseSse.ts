/**
 * Pure SSE frame parsing for the chat-completion stream, extracted out of the fetch+reader loop
 * so it can be unit-tested without React/DOM (mirrors the split done for useModelLogs — see
 * `__tests__/hooks/useModelLogs.test.ts`).
 *
 * Ported from `dashboard/reference/v1/services/api.v1.ts`
 * (`sendStreamingChatCompletionViaProxy`, lines ~747-789).
 */

export interface ChatCompletionChunk {
  choices: { delta?: { content?: string }; finish_reason?: string | null }[];
  /** Present on the final frame when the engine reports usage (`stream_options.include_usage`). */
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
}

/**
 * A Sardeenz control comment from the proxy's parked-stream callback (ADR-049):
 * `: sardeenz:waking <model>`, `: sardeenz:keepalive`, `: sardeenz:error <code>`.
 * Any other `:` line is an ordinary keepalive and yields no status.
 */
export interface SseStatus {
  kind: 'waking' | 'keepalive' | 'error';
  /** `waking` only: the model being woken (whitelist-sanitised by the proxy). */
  model?: string;
  /** `error` only: `ProxyError::sse_code()` — `parking_timeout`, `model_unavailable`, … */
  code?: string;
}

export interface SseDelta {
  content?: string;
  done: boolean;
  usage?: NonNullable<ChatCompletionChunk['usage']>;
  /** Present only for a Sardeenz control comment (ADR-049). */
  status?: SseStatus;
}

const STATUS_COMMENT = /^:\s*sardeenz:(waking|keepalive|error)\b\s*(.*)$/;

function parseStatusComment(comment: string): SseStatus | undefined {
  const match = STATUS_COMMENT.exec(comment.trimEnd());
  if (!match) return undefined;
  const kind = match[1] as SseStatus['kind'];
  const rest = match[2].trim();
  if (kind === 'waking') return rest ? { kind, model: rest } : { kind };
  if (kind === 'error') return { code: rest || undefined, kind };
  return { kind };
}

/**
 * Splits decoded text on newlines, retaining any trailing partial line in `rest` so callers can
 * prepend it to the next chunk of decoded text. `events` never includes the trailing partial.
 */
export function parseSseBuffer(buffer: string): { rest: string; events: string[] } {
  const lines = buffer.split('\n');
  const rest = lines.pop() ?? '';
  return { rest, events: lines };
}

/**
 * Extracts the content delta (if any) from one raw SSE line. Blank lines and `:`-prefixed
 * keepalive comments yield `{ done: false }` with no content — except a Sardeenz control comment,
 * which carries a `status` (ADR-049). `data: [DONE]` yields `{ done: true }`. A malformed JSON
 * frame is ignored (not thrown).
 */
export function extractDelta(dataLine: string): SseDelta {
  if (!dataLine.trim()) {
    return { done: false };
  }

  if (dataLine.startsWith(':')) {
    const status = parseStatusComment(dataLine);
    return status ? { done: false, status } : { done: false };
  }

  if (!dataLine.startsWith('data: ')) {
    return { done: false };
  }

  const data = dataLine.slice(6).trim();
  if (data === '[DONE]') {
    return { done: true };
  }

  try {
    const chunk = JSON.parse(data) as ChatCompletionChunk;
    const content = chunk.choices?.[0]?.delta?.content;
    const result: SseDelta = { done: false };
    if (content) result.content = content;
    if (chunk.usage) result.usage = chunk.usage;
    return result;
  } catch {
    return { done: false };
  }
}
