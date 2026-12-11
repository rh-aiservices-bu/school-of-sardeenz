/**
 * The one rule for adopting `x-request-id` on the worker agent (#342).
 *
 * The control plane sends the correlation id of the client request that caused the call. The
 * header is untrusted input even so: adopt only 1..=128 characters of `[A-Za-z0-9._:-]`, else
 * discard and generate. An over-long id is *replaced*, never truncated. A repeated header arrives
 * as an array; its first element is the value the worker would otherwise have used.
 */
export const MAX_REQUEST_ID_LENGTH = 128;

export const REQUEST_ID_HEADER = 'x-request-id';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** `string` only for a valid id; `undefined` for absent, non-string, illegal charset or >128. */
export function normalizeRequestId(raw: unknown): string | undefined {
  const value: unknown = Array.isArray(raw) ? (raw as unknown[])[0] : raw;
  if (typeof value !== 'string') return undefined;
  if (value.length > MAX_REQUEST_ID_LENGTH) return undefined;
  if (!REQUEST_ID_PATTERN.test(value)) return undefined;
  return value;
}
