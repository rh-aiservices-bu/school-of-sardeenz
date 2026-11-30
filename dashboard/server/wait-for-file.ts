import { stat } from 'node:fs/promises';

/** Poll cadence for a fresh install's injected material (ADR-041). */
const POLL_INTERVAL_MS = 500;
/** How often the same missing path is re-logged, so a 120 s wait is not silent. */
const WARN_INTERVAL_MS = 10_000;
/** Upper bound for service-CA / serving-cert injection; every startupProbe allows 150 s. */
export const TLS_MATERIAL_TIMEOUT_MS = 120_000;

async function present(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

/**
 * Resolves once every path exists and is non-empty (a mounted ConfigMap key can appear as a
 * zero-byte file while the service-ca operator injects it). Throws with the remaining paths and
 * the bound on expiry. Callers invoke this **only** when TLS is configured, so a plaintext run
 * never waits.
 */
export async function waitForFile(
  paths: string[],
  timeoutMs: number = TLS_MATERIAL_TIMEOUT_MS,
): Promise<void> {
  const startedAt = Date.now();
  let lastWarnAt = -1;
  for (;;) {
    const missing: string[] = [];
    for (const path of paths) {
      if (!(await present(path))) missing.push(path);
    }
    if (missing.length === 0) return;
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) {
      throw new Error(
        `Timed out after ${timeoutMs} ms waiting for ${missing.join(', ')} ` +
          '(service-CA / serving-cert injection)',
      );
    }
    if (lastWarnAt < 0 || elapsed - lastWarnAt >= WARN_INTERVAL_MS) {
      lastWarnAt = elapsed;
      console.warn(
        `waiting for ${missing.join(', ')} (service-CA / serving-cert injection; ${elapsed} ms elapsed)`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}
