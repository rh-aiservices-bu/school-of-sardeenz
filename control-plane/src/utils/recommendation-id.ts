import { ControlPlaneError } from '../errors.js';

// Recommendation ids are minted `randomUUID()` (services/rebalancer.ts). The path parameter is
// validated before any ledger/Redis access for the same reason as `utils/import-id.ts`: a malformed
// id must be a 400, never a lookup for an id the caller invented. Matches the contract's
// `format: uuid`.
const RECOMMENDATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reject any recommendationId path param that is not a UUID. Every route that takes
 * recommendationId from the URL path must call this first (after the leader gate).
 */
export function assertValidRecommendationId(id: string): void {
  if (!RECOMMENDATION_ID_PATTERN.test(id)) {
    throw ControlPlaneError.invalidRequest('recommendationId must be a UUID');
  }
}
