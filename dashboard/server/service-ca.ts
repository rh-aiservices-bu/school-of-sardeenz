import { controlPlaneUsesTls, type Config } from './config.js';
import { isTlsRedisUrl } from './clients/redis-tls.js';

/**
 * True when startup must wait for the injected service-CA bundle (ADR-041 §6, #377): an `https://`
 * control-plane hop, or a `rediss://` Redis URL, with the knob set. A plaintext run never waits,
 * and the knob alone (no opt-in) never blocks startup.
 */
export function needsServiceCaWait(
  config: Pick<Config, 'controlPlaneUrl' | 'redisUrl' | 'serviceCaPath'>,
): boolean {
  if (!config.serviceCaPath.trim()) return false;
  return controlPlaneUsesTls(config) || isTlsRedisUrl(config.redisUrl);
}
