import { loadRootEnv } from './load-env.js';
import { loadConfig, validateAuthConfig, redactUrl, controlPlaneUsesTls } from './config.js';
import { buildServer } from './server.js';
import { waitForFile } from './wait-for-file.js';
import { needsServiceCaWait } from './service-ca.js';
import { ControlPlaneClient } from './clients/control-plane.js';
import { RedisReader } from './clients/redis.js';
import { PrometheusClient } from './clients/prometheus.js';
import { InferenceClient } from './clients/inference.js';
import { GithubRepoStatsClient } from './clients/github.js';

async function main(): Promise<void> {
  loadRootEnv();
  const config = loadConfig();
  validateAuthConfig(config);

  // Same bounded wait as the control plane: a fresh install can start before the service-ca
  // operator injects service-ca.crt, and the bundle is read once (ADR-041). The Redis client
  // reads it too (#371), so a `rediss`-only BFF waits here as well (#377).
  if (needsServiceCaWait(config)) {
    await waitForFile([config.serviceCaPath]);
  }

  const controlPlane = new ControlPlaneClient(config);
  const redis = new RedisReader(config);
  const prometheus = new PrometheusClient(config);
  const inference = new InferenceClient(config);
  const githubRepoStats = new GithubRepoStatsClient({ url: config.repoStatsUrl });

  const app = await buildServer({
    config,
    routes: { config, controlPlane, redis, prometheus, inference, githubRepoStats },
  });

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down');
    await app.close();
    redis.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: config.listenAddr, port: config.listenPort });
  app.log.info(
    {
      address: `${config.listenAddr}:${config.listenPort}`,
      controlPlaneUrl: redactUrl(config.controlPlaneUrl),
      controlPlaneTls: controlPlaneUsesTls(config),
      redisUrl: redactUrl(config.redisUrl),
      prometheusUrl: redactUrl(config.prometheusUrl),
      prometheusAuth: Boolean(config.prometheusBearerTokenPath),
      prometheusTls: Boolean(config.prometheusCaPath),
      prometheusTenantNamespace: config.prometheusTenantNamespace || undefined,
      inferenceUrl: redactUrl(config.inferenceUrl),
      maxConcurrentInferenceRequestsPerUser: config.maxConcurrentInferenceRequestsPerUser,
    },
    'Dashboard BFF started',
  );
}

main().catch((err: unknown) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
