import { resolve } from 'node:path';

/** Canonical identity of a weights location: resolve()d absolute path with trailing separators stripped.
 * Syntactic only — same contract as isContainedIn (path-containment.ts:5-13). */
export function normalizeWeightsPath(p: string): string {
  return resolve(p).replace(/\/+$/, '') || '/';
}
