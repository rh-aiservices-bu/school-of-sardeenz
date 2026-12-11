#!/usr/bin/env node
// Gate for the Helm chart in deployment/helm/sardeenz (ADR-046).
//
// The Kustomize bases in deployment/ stay the reviewed source of truth; the chart is a second
// packaging of the same stack. This script proves the two have not drifted:
//
//   1. `helm lint` passes.
//   2. Parity: `helm template` with ci/parity-values.yaml renders exactly the resources that
//      `kustomize build deployment/` renders (same kinds, names and specs), ignoring only the
//      Namespace object (Helm does not own the release namespace), Helm's bookkeeping labels,
//      the order of `env` entries, and blank lines inside multi-line strings (kustomize
//      re-emits a folded scalar with an extra line break; CEL and PromQL do not care).
//   3. The chart's copy of the alert rules is byte-identical to deployment/monitoring/.
//   4. Scenario renders: the default install, external data stores, plain Kubernetes, a resized
//      runner port envelope, and the misconfigurations the chart must refuse.
//
// Needs `helm` (3.14+) and `kustomize` (5+) on PATH, or HELM / KUSTOMIZE pointing at them.
// No cluster is contacted. Run: node tests/deployment/verify-helm-chart.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { error, log } from 'node:console';
import { env, exit } from 'node:process';
import { parseAllDocuments } from 'yaml';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const chartDir = resolve(repositoryRoot, 'deployment/helm/sardeenz');
const helm = env.HELM ?? 'helm';
const kustomize = env.KUSTOMIZE ?? 'kustomize';
const namespace = 'sardeenz';
const kubeVersion = '1.31.0';

const failures = [];
const fail = (message) => failures.push(message);

function run(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (cause) {
    if (cause.code === 'ENOENT') {
      error(
        `verify-helm-chart: '${command}' not found. Install it or set ${command === helm ? 'HELM' : 'KUSTOMIZE'}.`,
      );
      exit(1);
    }
    throw cause;
  }
}

function helmTemplate(extraArgs = [], releaseNamespace = namespace) {
  return run(helm, [
    'template',
    'sardeenz',
    chartDir,
    '--namespace',
    releaseNamespace,
    '--kube-version',
    kubeVersion,
    ...extraArgs,
  ]);
}

/** Render that is expected to be refused; returns helm's stderr, or null when it rendered. */
function helmTemplateFailure(extraArgs) {
  try {
    execFileSync(
      helm,
      [
        'template',
        'sardeenz',
        chartDir,
        '--namespace',
        namespace,
        '--kube-version',
        kubeVersion,
        ...extraArgs,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return null;
  } catch (cause) {
    return String(cause.stderr ?? cause.message);
  }
}

const parseDocuments = (text) =>
  parseAllDocuments(text)
    .map((document) => document.toJS())
    .filter((resource) => resource !== null && typeof resource === 'object');

const CLUSTER_SCOPED = new Set([
  'Namespace',
  'SecurityContextConstraints',
  'ValidatingAdmissionPolicy',
  'ValidatingAdmissionPolicyBinding',
]);
const HELM_LABELS = ['helm.sh/chart', 'app.kubernetes.io/managed-by'];
const keyOf = (resource) => `${resource.kind}/${resource.metadata.name}`;

/** Collapse runs of line breaks in every string of a value (see the header, item 2). */
function collapseBlankLines(value) {
  if (typeof value === 'string') return value.replace(/\n{2,}/g, '\n');
  if (Array.isArray(value)) return value.map(collapseBlankLines);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, collapseBlankLines(entry)]),
    );
  }
  return value;
}

/** Strip what legitimately differs between the two renderers and give lists a stable order. */
function normalize(resource) {
  const copy = collapseBlankLines(resource);
  const { metadata } = copy;
  if (metadata.labels) {
    for (const label of HELM_LABELS) delete metadata.labels[label];
    if (Object.keys(metadata.labels).length === 0) delete metadata.labels;
  }
  if (CLUSTER_SCOPED.has(copy.kind)) delete metadata.namespace;
  for (const container of copy.spec?.template?.spec?.containers ?? []) {
    container.env?.sort((left, right) => left.name.localeCompare(right.name));
  }
  return copy;
}

function index(resources) {
  const byKey = new Map();
  for (const resource of resources) {
    const key = keyOf(resource);
    if (byKey.has(key)) fail(`duplicate resource ${key}`);
    byKey.set(key, normalize(resource));
  }
  return byKey;
}

/** First differing paths between two values, for a readable failure. */
function differences(left, right, path = '', found = []) {
  if (found.length >= 8 || isDeepStrictEqual(left, right)) return found;
  const bothObjects =
    left !== null && right !== null && typeof left === 'object' && typeof right === 'object';
  if (!bothObjects || Array.isArray(left) !== Array.isArray(right)) {
    found.push(
      `${path || '<root>'}: kustomize=${JSON.stringify(left)} helm=${JSON.stringify(right)}`,
    );
    return found;
  }
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    differences(left[key], right[key], `${path}/${key}`, found);
  }
  return found;
}

// 1. Lint ---------------------------------------------------------------------------------------
run(helm, ['lint', chartDir, '--kube-version', kubeVersion, '--quiet']);

// 2. Parity with the Kustomize bases --------------------------------------------------------------
const kustomizeResources = index(
  parseDocuments(run(kustomize, ['build', resolve(repositoryRoot, 'deployment')])).filter(
    (resource) => resource.kind !== 'Namespace',
  ),
);
const helmResources = index(
  parseDocuments(helmTemplate(['--values', resolve(chartDir, 'ci/parity-values.yaml')])),
);

for (const key of kustomizeResources.keys()) {
  if (!helmResources.has(key))
    fail(`parity: ${key} is in the Kustomize bases but not in the chart`);
}
for (const key of helmResources.keys()) {
  if (!kustomizeResources.has(key))
    fail(`parity: ${key} is in the chart but not in the Kustomize bases`);
}
for (const [key, expected] of kustomizeResources) {
  const actual = helmResources.get(key);
  if (actual === undefined) continue;
  for (const difference of differences(expected, actual)) fail(`parity: ${key} ${difference}`);
}

// 3. Alert rules are one file, copied ------------------------------------------------------------
const sourceRules = readFileSync(
  resolve(repositoryRoot, 'deployment/monitoring/prometheusrule.yaml'),
);
const chartRules = readFileSync(resolve(chartDir, 'files/prometheusrule.yaml'));
if (!sourceRules.equals(chartRules)) {
  fail(
    'deployment/helm/sardeenz/files/prometheusrule.yaml differs from deployment/monitoring/prometheusrule.yaml — copy the source over the chart file',
  );
}

// 4. Scenarios ------------------------------------------------------------------------------------
const find = (resources, kind, name) =>
  resources.find((resource) => resource.kind === kind && resource.metadata.name === name);
const containerEnv = (resources, deployment) =>
  Object.fromEntries(
    find(resources, 'Deployment', deployment).spec.template.spec.containers[0].env.map((entry) => [
      entry.name,
      entry.value,
    ]),
  );
const expect = (condition, message) => {
  if (!condition) fail(`scenario: ${message}`);
};

{
  // Default install, into a namespace that is not the Kustomize default.
  const resources = parseDocuments(helmTemplate([], 'gpu-serving'));
  for (const name of [
    'sardeenz-service-tokens',
    'sardeenz-dashboard-auth',
    'sardeenz-postgres-credentials',
    'sardeenz-redis-credentials',
  ]) {
    expect(find(resources, 'Secret', name), `default install creates Secret ${name}`);
  }
  const tokens = find(resources, 'Secret', 'sardeenz-service-tokens')?.stringData ?? {};
  for (const key of [
    'SARDEENZ_API_TOKEN',
    'SARDEENZ_WORKER_TOKEN',
    'SARDEENZ_WEIGHTS_API_TOKEN',
    'SARDEENZ_PROXY_INFERENCE_API_KEY',
  ]) {
    expect(/^[0-9a-f]{64}$/.test(tokens[key] ?? ''), `${key} is generated as 64 hex characters`);
  }
  expect(new Set(Object.values(tokens)).size === 4, 'the four generated tokens are distinct');
  const postgres = find(resources, 'Secret', 'sardeenz-postgres-credentials')?.stringData ?? {};
  expect(
    postgres.SARDEENZ_DATABASE_URL ===
      `postgresql://sardeenz:${postgres.POSTGRESQL_PASSWORD}@sardeenz-postgres:5432/sardeenz`,
    'the database URL carries the generated PostgreSQL password',
  );
  expect(
    find(resources, 'Route', 'sardeenz-dashboard'),
    'default install creates the dashboard Route',
  );
  expect(!find(resources, 'Route', 'sardeenz-proxy'), 'the inference Route is off by default');
  for (const deployment of ['sardeenz-proxy', 'sardeenz-dashboard']) {
    expect(
      containerEnv(resources, deployment).SARDEENZ_CONTROL_PLANE_URL ===
        'https://sardeenz-control-plane.gpu-serving.svc:3000',
      `${deployment} reaches the control plane in the release namespace`,
    );
  }
  for (const binding of [
    'sardeenz-modules-readonly-binding',
    'sardeenz-weights-readonly-binding',
  ]) {
    expect(
      isDeepStrictEqual(
        find(resources, 'ValidatingAdmissionPolicyBinding', binding)?.spec.matchResources
          .namespaceSelector,
        { matchLabels: { 'kubernetes.io/metadata.name': 'gpu-serving' } },
      ),
      `${binding} selects the release namespace by default`,
    );
  }
  for (const claim of [
    'sardeenz-modules',
    'sardeenz-weights',
    'sardeenz-postgres',
    'sardeenz-redis',
  ]) {
    expect(
      find(resources, 'PersistentVolumeClaim', claim)?.metadata.annotations?.[
        'helm.sh/resource-policy'
      ] === 'keep',
      `PVC ${claim} is kept on uninstall by default`,
    );
  }
  for (const resource of resources) {
    if (CLUSTER_SCOPED.has(resource.kind)) continue;
    expect(
      resource.metadata.namespace === 'gpu-serving',
      `${keyOf(resource)} carries the release namespace`,
    );
    for (const subject of resource.subjects ?? []) {
      expect(
        subject.namespace === 'gpu-serving',
        `${keyOf(resource)} subject carries the release namespace`,
      );
    }
  }
}

{
  // A resized runner envelope moves the worker env and its NetworkPolicy together.
  const resources = parseDocuments(
    helmTemplate(['--set', 'worker.port=9200,worker.runnerPortStart=9300,worker.maxRunners=2']),
  );
  const workerEnv = containerEnv(resources, 'sardeenz-worker');
  expect(
    workerEnv.SARDEENZ_WORKER_PORT === '9200' &&
      workerEnv.SARDEENZ_RUNNER_PORT_START === '9300' &&
      workerEnv.SARDEENZ_MAX_RUNNERS === '2',
    'worker env follows worker.port / runnerPortStart / maxRunners',
  );
  const [fromControlPlane, fromProxy] = find(
    resources,
    'NetworkPolicy',
    'sardeenz-worker',
  ).spec.ingress.map((rule) => rule.ports.map((port) => port.port));
  expect(
    isDeepStrictEqual(fromControlPlane, [9200, 9300, 9304]),
    `worker policy admits the control plane to agent + management ports (got ${fromControlPlane})`,
  );
  expect(
    isDeepStrictEqual(fromProxy, [9301, 9305]),
    `worker policy admits the proxy to engine ports only (got ${fromProxy})`,
  );
}

{
  // External data stores: no bundled PostgreSQL/Valkey objects, the URLs land in the Secrets.
  const resources = parseDocuments(
    helmTemplate([
      '--set',
      'postgresql.enabled=false,valkey.enabled=false',
      '--set',
      'secrets.externalDatabaseUrl=postgresql://u:p@db.example.com:5432/sardeenz',
      '--set',
      'secrets.externalRedisUrl=rediss://:p@cache.example.com:6379',
    ]),
  );
  for (const name of ['sardeenz-postgres', 'sardeenz-redis']) {
    for (const kind of ['Deployment', 'Service', 'PersistentVolumeClaim', 'NetworkPolicy']) {
      expect(!find(resources, kind, name), `external data stores render no ${kind}/${name}`);
    }
  }
  expect(
    find(resources, 'Secret', 'sardeenz-redis-credentials')?.stringData.SARDEENZ_REDIS_URL ===
      'rediss://:p@cache.example.com:6379',
    'the external Redis URL lands in sardeenz-redis-credentials',
  );
}

{
  // Plain Kubernetes: nothing from an OpenShift-only API group is rendered.
  const resources = parseDocuments(
    helmTemplate(['--set', 'openshift.enabled=false,monitoring.enabled=false']),
  );
  const openshiftOnly = resources.filter((resource) => /openshift\.io\//.test(resource.apiVersion));
  expect(
    openshiftOnly.length === 0,
    `openshift.enabled=false still renders ${openshiftOnly.map(keyOf)}`,
  );
}

{
  // Unsigned evaluation runners and a supplied public key.
  const resources = parseDocuments(
    helmTemplate([
      '--set',
      'sifVerification.enabled=false',
      '--set',
      'sifVerification.publicKey=KEYDATA',
    ]),
  );
  for (const deployment of ['sardeenz-control-plane', 'sardeenz-worker']) {
    expect(
      containerEnv(resources, deployment).SARDEENZ_VERIFY_SIF === 'false',
      `sifVerification.enabled=false reaches ${deployment}`,
    );
  }
  expect(
    find(resources, 'ConfigMap', 'sardeenz-sif-signing-pubkey')?.data[
      'sardeenz-sif-signing.pub'
    ].trim() === 'KEYDATA',
    'sifVerification.publicKey renders the signing-key ConfigMap',
  );
}

for (const [args, pattern, label] of [
  [
    ['--set', 'secrets.dashboard.authMode=oauth'],
    /authMode=oauth needs/,
    'OAuth without client settings',
  ],
  [['--set', 'secrets.dashboard.authMode=none'], /must be 'simple' or 'oauth'/, 'authMode=none'],
  [
    ['--set', 'postgresql.enabled=false'],
    /needs secrets\.externalDatabaseUrl/,
    'no database at all',
  ],
  [['--set', 'valkey.enabled=false'], /needs secrets\.externalRedisUrl/, 'no Valkey at all'],
  [['--set', 'worker.maxRunners=0'], /maxRunners must be at least 1/, 'a zero-runner worker'],
]) {
  const stderr = helmTemplateFailure(args);
  expect(stderr !== null && pattern.test(stderr), `the chart refuses ${label}`);
}

if (failures.length > 0) {
  error(`verify-helm-chart: ${failures.length} failure(s)`);
  for (const failure of failures) error(`  - ${failure}`);
  exit(1);
}
log(
  `verify-helm-chart: chart matches the Kustomize bases (${kustomizeResources.size} resources) and every scenario check passed.`,
);
