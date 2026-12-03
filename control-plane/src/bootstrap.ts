import type { Config } from './config.js';
import { createRedisClient, type Redis } from './clients/redis.js';
import { createDatabasePool, type DatabasePool } from './clients/database.js';
import { databaseUsesServiceCa } from './clients/database-tls.js';
import { isTlsRedisUrl } from './clients/redis-tls.js';
import { waitForFile } from './utils/wait-for-file.js';

type DataStoreConfig = Pick<Config, 'redisUrl' | 'databaseUrl' | 'serviceCaPath'>;
type StartupConfig = DataStoreConfig & Pick<Config, 'tlsCertPath' | 'tlsKeyPath'>;

/** True when startup must wait for the injected service-CA bundle (ADR-041 §6, #384). */
export function needsServiceCaWait(config: DataStoreConfig): boolean {
  if (!config.serviceCaPath.trim()) return false;
  return isTlsRedisUrl(config.redisUrl) || databaseUsesServiceCa(config.databaseUrl);
}

/**
 * The startup material this process reads once, in wait order (ADR-041 §6, #384): the CA bundle
 * when a data-store client opts into TLS, then the serving cert/key pair when TLS serving is on.
 * Empty on a plaintext run — `waitForFile([])` returns immediately.
 */
export function startupMaterialPaths(config: StartupConfig): string[] {
  const paths: string[] = [];
  if (needsServiceCaWait(config)) paths.push(config.serviceCaPath);
  if (config.tlsCertPath) paths.push(config.tlsCertPath, config.tlsKeyPath);
  return paths;
}

/**
 * One bounded wait for all startup material, then construct both data-store clients (ADR-041 §6,
 * #384). A fresh install can start before the service-ca operator injects the ConfigMap, and each
 * client reads its bundle once at construction, so waiting here turns a crash-loop into a bounded
 * start. Both factories are lazy (`lazyConnect`, `pg.Pool` connects on first query): no I/O
 * happens in this function beyond the wait. `redis.connect()` stays a deliberate boot step in
 * `index.ts`, before migrations.
 */
export async function bootstrapDataStores(
  config: Config,
): Promise<{ redis: Redis; db: DatabasePool }> {
  await waitForFile(startupMaterialPaths(config));
  return { redis: createRedisClient(config), db: createDatabasePool(config) };
}
