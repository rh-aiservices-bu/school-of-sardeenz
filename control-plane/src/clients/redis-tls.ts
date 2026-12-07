import { readFileSync } from 'node:fs';

// Deliberate per-package copy of `redisTlsOptions` (control plane, BFF, worker agent): ADR-041 §8
// scopes the knob to one bundle per client, and `@sardeenz/utils` is browser-adjacent — a
// `node:fs` helper there would drag Node builtins toward the dashboard bundle.

/** `tls` for an ioredis client: `ca` set means "trust only this bundle" (ADR-041 §8). */
export type RedisTlsOptions = { tls?: { ca?: string } };

/** True when the URL opts into TLS by scheme (`rediss://`, case-insensitive) — ADR-041 §8. */
export function isTlsRedisUrl(redisUrl: string): boolean {
  return /^rediss:\/\//i.test(redisUrl);
}

export function redisTlsOptions(redisUrl: string, caPath: string): RedisTlsOptions {
  if (!isTlsRedisUrl(redisUrl)) return {}; // a redis:// client must never get tls
  // ioredis parses URL query keys into its options and merges them FIRST (lodash.defaults), so a
  // `tls` key would shadow the `ca` below and silently drop the bundle. Test the decoded query
  // (`?tls`, `?tls=…`, `?%74ls=…`; a fragment is ignored), not the raw string.
  let hasTlsParam: boolean;
  try {
    hasTlsParam = new URL(redisUrl).searchParams.has('tls');
  } catch {
    hasTlsParam = true; // the scheme check accepted it but WHATWG URL will not parse it: fail closed
  }
  if (hasTlsParam) {
    throw new Error(
      'The "tls" URL query parameter is not supported: TLS is configured by the rediss:// scheme and SARDEENZ_SERVICE_CA_PATH',
    );
  }
  if (!caPath.trim()) {
    // Explicit even though ioredis sets tls itself: its check is a case-sensitive
    // startsWith("rediss://") (5.11.1), so an upper-case scheme would otherwise go plaintext.
    return { tls: {} }; // host store; a private CA fails closed
  }
  let ca: string;
  try {
    ca = readFileSync(caPath, 'utf8');
  } catch (cause) {
    throw new Error(
      `Failed to read SARDEENZ_SERVICE_CA_PATH (${caPath}): ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
  if (!ca.trim()) {
    // Node's tls treats an empty `ca` as absent and loads Node's default trust store; an
    // opted-in client must never trust that (ADR-041 §8, #390).
    throw new Error(
      `Empty SARDEENZ_SERVICE_CA_PATH (${caPath}): refusing a TLS connection that would trust the default certificate store`,
    );
  }
  return { tls: { ca } };
}
