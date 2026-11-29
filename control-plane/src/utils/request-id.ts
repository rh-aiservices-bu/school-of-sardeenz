/**
 * The one rule for the `x-request-id` correlation header (#342).
 *
 * The header is untrusted client input at every adoption edge. A value is adopted only when it
 * is 1..=128 characters of `[A-Za-z0-9._:-]`; anything else — absent, non-string, wrong
 * character set, over-long — is discarded and the caller generates a fresh id. An over-long id
 * is *replaced*, never truncated: a truncated id would silently create a second id and break the
 * trace it exists to provide.
 *
 * A repeated header is legal HTTP; every adoption edge (proxy, control plane, BFF, worker, both
 * shims) takes the **first** value — the one a single-valued read would see — so a client that
 * sends the header twice is correlated the same way everywhere.
 *
 * `MAX_REQUEST_ID_LENGTH` is the ceiling the audit line already used (#335);
 * `utils/audit-log.ts` imports it from here so the value is declared once per package.
 */
export const MAX_REQUEST_ID_LENGTH = 128;

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** `string` only for a valid id; `undefined` for absent, non-string, illegal charset or >128. */
export function normalizeRequestId(raw: unknown): string | undefined {
  const value: unknown = Array.isArray(raw) ? (raw as unknown[])[0] : raw;
  if (typeof value !== 'string') return undefined;
  if (value.length > MAX_REQUEST_ID_LENGTH) return undefined;
  if (!REQUEST_ID_PATTERN.test(value)) return undefined;
  return value;
}
