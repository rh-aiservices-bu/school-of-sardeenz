import { ControlPlaneError } from '../errors.js';

// Mirrors the contract's `ModelImportStatus.importId` path pattern. Import ids are minted
// `randomUUID()` (routes/models.ts), but the path parameter is validated before any Redis key
// join for the same reason as `utils/instance-id.ts`: excludes `:` (extra redisKey segments),
// `/`, whitespace and the glob metacharacters `* ? [ ]` — the value only ever reaches an exact
// GET, never a SCAN MATCH pattern, but a malformed id must still be a 400 rather than a lookup
// for a key the caller invented.
const IMPORT_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Reject any importId path param that doesn't match IMPORT_ID_PATTERN, before it reaches any
 * Redis key join. Every route that takes importId from the URL path must call this first.
 */
export function assertValidImportId(importId: string): void {
  if (!IMPORT_ID_PATTERN.test(importId)) {
    throw ControlPlaneError.invalidRequest(`importId must match ${IMPORT_ID_PATTERN.source}`);
  }
}
