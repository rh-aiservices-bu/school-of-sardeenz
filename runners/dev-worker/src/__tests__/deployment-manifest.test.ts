import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';

interface Port {
  protocol: string;
  port: number;
  endPort?: number;
}

interface IngressRule {
  from: Array<{
    podSelector?: { matchLabels?: Record<string, string> };
    namespaceSelector?: unknown;
    ipBlock?: unknown;
  }>;
  ports: Port[];
}

interface NetworkPolicyManifest {
  spec: {
    podSelector: {
      matchLabels?: Record<string, string>;
      matchExpressions?: unknown[];
    };
    policyTypes: string[];
    ingress: IngressRule[];
  };
}

interface KustomizationManifest {
  resources?: string[];
}

interface DeploymentManifest {
  spec: {
    template: {
      spec: {
        containers: Array<{
          name: string;
          image?: string;
          env?: Array<{ name: string; value?: string }>;
          ports?: Array<{ name?: string; containerPort: number; protocol?: string }>;
          volumeMounts?: Array<{ name: string; mountPath: string; readOnly?: boolean }>;
        }>;
        volumes?: Array<{
          name: string;
          configMap?: { name: string; optional?: boolean };
          secret?: { secretName: string; optional?: boolean };
        }>;
      };
    };
  };
}

const repoRoot = resolve(import.meta.dirname, '../../../..');
const runnerPortStart = 9101;
const maxRunners = 32;
const workerPort = 9100;
const managementPorts = Array.from(
  { length: maxRunners },
  (_, index) => runnerPortStart + index * 4,
);
const enginePorts = managementPorts.map((port) => port + 1);
const auxiliaryPorts = managementPorts.flatMap((port) => [port + 2, port + 3]);

function readManifest<T>(path: string): T {
  return parseYaml(readFileSync(resolve(repoRoot, path), 'utf8')) as T;
}

function ruleForSource(
  rules: IngressRule[],
  labels: Record<string, string>,
): IngressRule | undefined {
  return rules.find((rule) =>
    rule.from.some(
      (source) => JSON.stringify(source.podSelector?.matchLabels) === JSON.stringify(labels),
    ),
  );
}

/**
 * Loads the worker config with the port env vars unset (so the manifest-asserted defaults apply)
 * and a fixed token so the fail-closed gate passes; the saved keys also cover the token +
 * opt-out vars loadConfig() reads beyond the ports.
 */
function loadConfigWithDefaultPortValuesAndToken() {
  const portEnvKeys = [
    'SARDEENZ_WORKER_PORT',
    'SARDEENZ_RUNNER_PORT_START',
    'SARDEENZ_MAX_RUNNERS',
    'SARDEENZ_WORKER_TOKEN',
    'SARDEENZ_ALLOW_UNAUTHENTICATED_API',
  ] as const;
  const originalValues = new Map(portEnvKeys.map((key) => [key, process.env[key]]));

  try {
    for (const key of portEnvKeys) delete process.env[key];
    process.env['SARDEENZ_WORKER_TOKEN'] = 'test-worker-token';
    return loadConfig();
  } finally {
    for (const key of portEnvKeys) {
      const originalValue = originalValues.get(key);
      if (originalValue === undefined) delete process.env[key];
      else process.env[key] = originalValue;
    }
  }
}

describe('SIF runner deployment manifests (#181)', () => {
  const policy = readManifest<NetworkPolicyManifest>('deployment/sif-runner/networkpolicy.yaml');
  const deployment = readManifest<DeploymentManifest>(
    'deployment/sif-runner/worker-deployment.yaml',
  );
  const kustomization = readManifest<KustomizationManifest>(
    'deployment/sif-runner/kustomization.yaml',
  );

  it('selects only worker Pods and remains included in the SIF runner kustomization', () => {
    expect(policy.spec.podSelector).toEqual({
      matchLabels: { 'app.kubernetes.io/name': 'sardeenz-worker' },
    });
    expect(kustomization.resources).toContain('networkpolicy.yaml');
  });

  it('permits only same-namespace control-plane management and proxy HTTP engine traffic', () => {
    expect(policy.spec.policyTypes).toEqual(['Ingress']);
    expect(policy.spec.ingress).toHaveLength(2);

    const controlPlaneRule = ruleForSource(policy.spec.ingress, {
      'app.kubernetes.io/name': 'sardeenz-control-plane',
    });
    const proxyRule = ruleForSource(policy.spec.ingress, {
      'app.kubernetes.io/name': 'sardeenz-proxy',
    });
    expect(controlPlaneRule).toBeDefined();
    expect(proxyRule).toBeDefined();
    if (!controlPlaneRule || !proxyRule) throw new Error('Expected source rules were not found');

    expect(controlPlaneRule.ports.map(({ protocol, port }) => ({ protocol, port }))).toEqual([
      { protocol: 'TCP', port: workerPort },
      ...managementPorts.map((port) => ({ protocol: 'TCP', port })),
    ]);
    expect(proxyRule.ports.map(({ protocol, port }) => ({ protocol, port }))).toEqual(
      enginePorts.map((port) => ({ protocol: 'TCP', port })),
    );

    for (const rule of policy.spec.ingress) {
      expect(rule.from).toHaveLength(1);
      expect(rule.from[0]).not.toHaveProperty('namespaceSelector');
      expect(rule.from[0]).not.toHaveProperty('ipBlock');
      expect(rule.ports.every((port) => port.endPort === undefined)).toBe(true);
    }

    const admittedPorts = policy.spec.ingress.flatMap((rule) =>
      rule.ports.map((port) => port.port),
    );
    expect(admittedPorts).not.toContain(9103);
    expect(admittedPorts).not.toContain(9104);
    expect(admittedPorts).not.toContain(9227);
    expect(admittedPorts).not.toContain(9228);
    for (const auxiliaryPort of auxiliaryPorts) {
      expect(admittedPorts).not.toContain(auxiliaryPort);
    }
  });

  it('pins the policy envelope to the worker config defaults without dynamic container ports', () => {
    const config = loadConfigWithDefaultPortValuesAndToken();
    expect(config.workerPort).toBe(workerPort);
    expect(config.runnerPortStart).toBe(runnerPortStart);
    expect(config.maxRunners).toBe(maxRunners);

    const worker = deployment.spec.template.spec.containers.find(
      (container) => container.name === 'worker',
    );
    expect(worker).toBeDefined();
    expect(worker?.image).toBe('quay.io/rh-aiservices-bu/sardeenz-worker:latest');
    const configuredEnv = new Map(worker?.env?.map((entry) => [entry.name, entry.value]));
    expect(configuredEnv.get('SARDEENZ_WORKER_PORT')).toBe(String(workerPort));
    expect(configuredEnv.get('SARDEENZ_RUNNER_PORT_START')).toBe(String(runnerPortStart));
    expect(configuredEnv.get('SARDEENZ_MAX_RUNNERS')).toBe(String(maxRunners));
    expect(worker?.ports).toEqual([
      { name: 'management', containerPort: workerPort, protocol: 'TCP' },
    ]);
  });
});

describe('vLLM kvcached runner compatibility', () => {
  // kvcached patches V1 for vLLM 0.20-0.28 and V2 from 0.29 onwards. 0.24/0.26 default to V2 and
  // need VLLM_USE_V2_MODEL_RUNNER=0; 0.31+ uses V2 natively and must not have the pin.
  const v1RequiredVersions = ['0.24.0', '0.26.0'];
  const v1ForbiddenVersions = ['0.31.0'];

  it('covers the versioned vLLM runner images', () => {
    const allVersions = readdirSync(resolve(repoRoot, 'containers/runners/vllm'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    expect(allVersions.length).toBeGreaterThan(0);
  });

  it.each(v1RequiredVersions)(
    'forces Model Runner V1 in the vLLM %s runner image because kvcached cannot patch V2',
    (version) => {
      const containerfile = readFileSync(resolve(repoRoot, 'containers/runners/vllm', version, 'Containerfile'), 'utf8');
      expect(containerfile).toMatch(/VLLM_USE_V2_MODEL_RUNNER=0/);
    },
  );

  it.each(v1ForbiddenVersions)(
    'does not force Model Runner V1 in vLLM %s (uses V2 natively)',
    (version) => {
      const containerfile = readFileSync(resolve(repoRoot, 'containers/runners/vllm', version, 'Containerfile'), 'utf8');
      expect(containerfile).not.toMatch(/VLLM_USE_V2_MODEL_RUNNER=0/);
    },
  );
});

describe('platform Service CA wiring (ADR-041)', () => {
  const serviceCaMountPath = '/etc/sardeenz/service-ca';
  const serviceCaFilePath = `${serviceCaMountPath}/service-ca.crt`;
  const workerDeployment = readManifest<DeploymentManifest>(
    'deployment/sif-runner/worker-deployment.yaml',
  );

  type Container = DeploymentManifest['spec']['template']['spec']['containers'][number];

  function container(deployment: DeploymentManifest): Container {
    const found = deployment.spec.template.spec.containers[0];
    if (!found) throw new Error('deployment has no container');
    return found;
  }

  function envValue(deployment: DeploymentManifest, name: string): string | undefined {
    return container(deployment).env?.find((entry) => entry.name === name)?.value;
  }

  it('mounts service-ca read-only and sets SARDEENZ_SERVICE_CA_PATH in the worker pod', () => {
    const worker = container(workerDeployment);
    expect(
      worker.volumeMounts?.find((mount) => mount.name === 'service-ca'),
    ).toEqual({ name: 'service-ca', mountPath: serviceCaMountPath, readOnly: true });
    expect(envValue(workerDeployment, 'SARDEENZ_SERVICE_CA_PATH')).toBe(serviceCaFilePath);
    // The worker has no control-plane client, so it must not carry any control-plane knob.
    expect(worker.env?.some((entry) => entry.name.startsWith('SARDEENZ_CONTROL_PLANE_'))).toBe(
      false,
    );
  });

  it.each([
    'deployment/control-plane/deployment.yaml',
    'deployment/dashboard/deployment.yaml',
    'deployment/proxy/deployment.yaml',
  ])('mounts the same bundle in %s', (path) => {
    const manifest = readManifest<DeploymentManifest>(path);
    expect(
      container(manifest).volumeMounts?.find((mount) => mount.name === 'service-ca'),
    ).toEqual({ name: 'service-ca', mountPath: serviceCaMountPath, readOnly: true });
    expect(envValue(manifest, 'SARDEENZ_SERVICE_CA_PATH')).toBe(serviceCaFilePath);
  });

  it('backs every service-ca mount with the injected sardeenz-dashboard-service-ca ConfigMap', () => {
    // The dashboard renders the ConfigMap, so its own volume is required. The other three are
    // optional: a per-component `oc apply -k deployment/<component>` must not block on a
    // ConfigMap owned by the dashboard component, and a missing bundle fails those pods' bounded
    // startup wait instead (ADR-041).
    const cases: Array<{ path: string; optional: boolean | undefined }> = [
      { path: 'deployment/control-plane/deployment.yaml', optional: true },
      { path: 'deployment/dashboard/deployment.yaml', optional: undefined },
      { path: 'deployment/proxy/deployment.yaml', optional: true },
      { path: 'deployment/sif-runner/worker-deployment.yaml', optional: true },
    ];

    for (const { path, optional } of cases) {
      const manifest = readManifest<DeploymentManifest>(path);
      const volume = manifest.spec.template.spec.volumes?.find(
        (candidate) => candidate.name === 'service-ca',
      );
      expect({ path, volume }).toEqual({
        path,
        volume: {
          name: 'service-ca',
          configMap: { name: 'sardeenz-dashboard-service-ca', optional },
        },
      });
    }
  });

  it('mounts the control plane serving certificate as a required Secret', () => {
    const controlPlane = readManifest<DeploymentManifest>(
      'deployment/control-plane/deployment.yaml',
    );
    const volume = controlPlane.spec.template.spec.volumes?.find((entry) => entry.name === 'tls');
    expect(volume).toEqual({
      name: 'tls',
      secret: { secretName: 'sardeenz-control-plane-serving-cert' },
    });
  });

  it('never routes the platform Service CA through NODE_EXTRA_CA_CERTS', () => {
    for (const path of [
      'deployment/control-plane/deployment.yaml',
      'deployment/dashboard/deployment.yaml',
    ]) {
      const manifest = readManifest<DeploymentManifest>(path);
      // The variable already carries the Kubernetes API CA on both Node pods; adding the service
      // CA there would be process-global and HOP-agnostic (ADR-041 decision 4).
      expect(envValue(manifest, 'NODE_EXTRA_CA_CERTS')).toBe(
        '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt',
      );
    }
  });
});
