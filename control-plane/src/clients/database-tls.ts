import { readFileSync } from 'node:fs';

/** pg's sslmode values that turn TLS on; `disable` and anything else are left alone. */
const TLS_SSLMODES = new Set(['require', 'verify-ca', 'verify-full', 'no-verify', 'prefer']);

/**
 * The parsed URL `withServiceCa` would rewrite, or `null` when it must pass the string through:
 * WHATWG-unparseable strings (`pg` still parses them — empty-host/unix-socket forms), no
 * `sslmode`, `sslmode=disable`, any other unknown mode, or an operator-supplied `sslrootcert`.
 */
function serviceCaTarget(databaseUrl: string): URL | null {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    // `pg` accepts connection strings WHATWG `URL` rejects; it is `pg`'s to parse, and the
    // verifying sslmodes then fail closed against the host store.
    return null;
  }
  const mode = url.searchParams.get('sslmode');
  if (!mode || mode === 'disable' || !TLS_SSLMODES.has(mode)) return null;
  if (url.searchParams.has('sslrootcert')) return null; // operator-explicit wins
  return url;
}

/**
 * True when the PostgreSQL URL opts into TLS under the same rule `withServiceCa` rewrites with
 * (ADR-041 §6, #384). No knob argument: the `SARDEENZ_SERVICE_CA_PATH` gate is the caller's.
 */
export function databaseUsesServiceCa(databaseUrl: string): boolean {
  return serviceCaTarget(databaseUrl) !== null;
}

/**
 * `pg` merges the parsed connection string OVER the caller's options, so an explicit `ssl`
 * object cannot carry the CA once the string names `sslmode`. The CA therefore rides the
 * string as `sslrootcert` (pg-connection-string 2.14.1: ssl.ca = readFileSync(sslrootcert)).
 * Returns the input string verbatim whenever the knob or the TLS opt-in is absent, and when
 * WHATWG `URL` rejects a string `pg` accepts (empty-host / unix-socket forms): `pg` owns the
 * parsing, so a URL this helper cannot rewrite is passed through rather than crashed on.
 */
export function withServiceCa(databaseUrl: string, caPath: string): string {
  if (!caPath.trim()) return databaseUrl; // plaintext default, byte-for-byte
  const url = serviceCaTarget(databaseUrl);
  if (!url) return databaseUrl; // pass-through, byte-for-byte (every early exit)
  let ca: string;
  try {
    ca = readFileSync(caPath, 'utf8'); // eager: pg reads it per connection, lazily
  } catch (cause) {
    throw new Error(
      `Failed to read SARDEENZ_SERVICE_CA_PATH (${caPath}): ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
  if (!ca.trim()) {
    // pg turns sslrootcert into `ssl.ca` with no presence check (pg-connection-string
    // 2.14.1), and Node treats an empty `ca` as absent → Node's default trust store (#390).
    throw new Error(
      `Empty SARDEENZ_SERVICE_CA_PATH (${caPath}): refusing a TLS connection that would trust the default certificate store`,
    );
  }
  url.searchParams.set('sslrootcert', caPath);
  return url.toString();
}
