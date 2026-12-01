import { readFileSync } from 'node:fs';

/** pg's sslmode values that turn TLS on; `disable` and anything else are left alone. */
const TLS_SSLMODES = new Set(['require', 'verify-ca', 'verify-full', 'no-verify', 'prefer']);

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
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    // `pg` accepts connection strings WHATWG `URL` rejects (libpq unix-socket/empty-host forms).
    // Pass the string through untouched: it is `pg`'s to parse, and the verifying sslmodes then
    // fail closed against the host store instead of this helper failing at startup.
    return databaseUrl;
  }
  const mode = url.searchParams.get('sslmode');
  if (!mode || mode === 'disable' || !TLS_SSLMODES.has(mode)) return databaseUrl;
  if (url.searchParams.has('sslrootcert')) return databaseUrl; // operator-explicit wins
  try {
    readFileSync(caPath, 'utf8'); // eager: pg reads it per connection, lazily
  } catch (cause) {
    throw new Error(
      `Failed to read SARDEENZ_SERVICE_CA_PATH (${caPath}): ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
  url.searchParams.set('sslrootcert', caPath);
  return url.toString();
}
