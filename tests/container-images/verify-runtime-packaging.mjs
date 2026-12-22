#!/usr/bin/env node

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { log } from 'node:console';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execPath } from 'node:process';
import { spawnSync } from 'node:child_process';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const typesDirectory = join(repositoryRoot, 'packages/types');
const runtimeManifestPath = join(typesDirectory, 'package.runtime.json');
const runtimeManifest = JSON.parse(readFileSync(runtimeManifestPath, 'utf8'));

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

// The last USER wins at runtime: a plain `includes('USER 1001:0')` would still pass if a later
// `USER 0` were added, so assert the effective identity instead.
function assertEndsWithNonRootUser(containerfile, label) {
  const users = [...containerfile.matchAll(/^USER\s+(\S+)\s*$/gm)].map((match) => match[1]);
  assert(users.length > 0, `${label} must declare a USER instruction`);
  assert(
    users.at(-1) === '1001:0',
    `${label} must end with USER 1001:0, found USER ${users.at(-1)}`,
  );
}

// `.trivyignore.yaml` suppressions silence *fixable* findings in the publish gate, so each entry
// must carry an expiry: Trivy stops honouring an `expired_at` date, but it accepts an entry
// without one, which would hide a fixable CRITICAL forever. The schema is enforced with a plain
// line scan — this guard takes no YAML dependency.
const trivyEntryStartPattern = /^\s*-\s+id:\s*(\S+)/;
const trivyExpiredAtFieldPattern = /^\s+expired_at\s*:/;
const trivyExpiryDatePattern = /^\s+expired_at:\s*\d{4}-\d{2}-\d{2}\s*$/;

function assertTrivySuppressionsExpire(source, label) {
  const lines = source.split(/\r?\n/);
  assert(
    lines.some((line) => /^vulnerabilities\s*:/.test(line)),
    `${label} must declare a top-level vulnerabilities: key`,
  );
  for (let start = 0; start < lines.length; start += 1) {
    const entry = trivyEntryStartPattern.exec(lines[start]);
    if (!entry) {
      continue;
    }
    const id = entry[1];
    let end = start + 1;
    while (end < lines.length && !trivyEntryStartPattern.test(lines[end])) {
      end += 1;
    }
    // Blank and comment lines carry no schema meaning, so a commented-out `expired_at` never
    // satisfies the check.
    const entryLines = lines.slice(start + 1, end).filter((line) => {
      const trimmed = line.trim();
      return trimmed !== '' && !trimmed.startsWith('#');
    });
    const declared = entryLines.filter((line) => trivyExpiredAtFieldPattern.test(line));
    const valid = entryLines.filter((line) => trivyExpiryDatePattern.test(line));
    assert(declared.length > 0, `${label} suppression ${id} must declare expired_at: YYYY-MM-DD`);
    assert(
      valid.length > 0,
      `${label} suppression ${id} must declare expired_at: YYYY-MM-DD, found: ${declared[0].trim()}`,
    );
    assert(
      valid.length === 1,
      `${label} suppression ${id} declares expired_at: YYYY-MM-DD more than once`,
    );
    start = end - 1;
  }
}

function expectTrivySuppressionRejected(source, expectedFragment) {
  try {
    assertTrivySuppressionsExpire(source, '<fixture>');
  } catch (error) {
    assert(
      error.message.includes(expectedFragment),
      `trivy suppression fixture was rejected with an unexpected message: ${error.message}`,
    );
    return;
  }
  throw new Error(`trivy suppression fixture must be rejected: ${expectedFragment}`);
}

// Negative and positive controls for the scan above, so the guard cannot rot into a no-op.
expectTrivySuppressionRejected(
  ['vulnerabilities:', '  - id: CVE-2024-0001', '    statement: no expiry'].join('\n'),
  'suppression CVE-2024-0001 must declare expired_at: YYYY-MM-DD',
);
expectTrivySuppressionRejected(
  ['vulnerabilities:', '  - id: CVE-2024-0003', '    # expired_at: 2026-12-31'].join('\n'),
  'suppression CVE-2024-0003 must declare expired_at: YYYY-MM-DD',
);
assertTrivySuppressionsExpire(
  ['vulnerabilities:', '  - id: CVE-2024-0002', '    expired_at: 2026-12-31'].join('\n'),
  '<fixture>',
);
assertTrivySuppressionsExpire('vulnerabilities: []', '<fixture>');

assertTrivySuppressionsExpire(
  readFileSync(join(repositoryRoot, '.trivyignore.yaml'), 'utf8'),
  '.trivyignore.yaml',
);

assert(runtimeManifest.main === './dist/index.js', 'runtime manifest must use dist/index.js');
assert(runtimeManifest.types === './dist/index.d.ts', 'runtime manifest must use dist/index.d.ts');
assert(
  runtimeManifest.exports?.['.']?.import === './dist/index.js',
  'runtime exports.import must use dist/index.js',
);
assert(
  runtimeManifest.exports?.['.']?.types === './dist/index.d.ts',
  'runtime exports.types must use dist/index.d.ts',
);

// Both service images build the full dependency tree in `deps` (tsc and Vite need
// devDependencies) and copy a production tree into `runtime`. These checks read the Dockerfile as
// per-stage instructions: a whole-file `includes()` cannot tell which stage a line belongs to, and
// `COPY --from=deps` is correct in the build stage while the same line in the runtime stage is a
// regression.
function parseStages(containerfile) {
  const instructions = [];
  let pending = '';
  for (const rawLine of containerfile.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const continued = line.endsWith('\\');
    pending = `${pending} ${continued ? line.slice(0, -1) : line}`.trim();
    if (!continued) {
      instructions.push(pending);
      pending = '';
    }
  }

  const stages = new Map();
  let current = null;
  for (const instruction of instructions) {
    const from = /^FROM\s+\S+(?:\s+AS\s+(\S+))?$/i.exec(instruction);
    if (from) {
      assert(from[1], `containerfile stage must be aliased: ${instruction}`);
      current = from[1].toLowerCase();
      stages.set(current, []);
      continue;
    }
    assert(current !== null, `containerfile instruction before the first FROM: ${instruction}`);
    stages.get(current).push(instruction);
  }
  return stages;
}

function expectPackagingRejected(containerfile, expectedFragment, check) {
  try {
    check(containerfile, 'fixture');
  } catch (error) {
    assert(
      error.message.includes(expectedFragment),
      `runtime packaging fixture was rejected with an unexpected message: ${error.message}`,
    );
    return;
  }
  throw new Error(`runtime packaging fixture must be rejected: ${expectedFragment}`);
}

const runtimeTrimInstruction = [
  'RUN rm -rf /usr/local/lib/node_modules/npm \\',
  '           /usr/local/lib/node_modules/corepack \\',
  '           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack',
].join('\n');

// #350: the runtime service starts `node <entrypoint>` and never invokes a package manager, so the
// CLI bundle must be deleted. A static read cannot prove the image contents (the Trivy scan does),
// but it catches a silent reintroduction, and it pins the delete to the root layer before the
// effective USER: the runtime identity cannot remove root-owned paths.
const packageManagerCliPaths = [
  '/usr/local/lib/node_modules/npm',
  '/usr/local/lib/node_modules/corepack',
  '/usr/local/bin/npm',
  '/usr/local/bin/npx',
  '/usr/local/bin/corepack',
];

function assertRuntimeShipsNoPackageManager(containerfile, label) {
  const runtime = parseStages(containerfile).get('runtime');
  assert(runtime, `${label} must declare a runtime stage`);

  const removal = runtime.findIndex(
    (instruction) =>
      /^RUN\s+rm -rf\s/.test(instruction) &&
      packageManagerCliPaths.every((path) => instruction.includes(` ${path}`)),
  );
  assert(removal !== -1, `${label} runtime image must not ship the npm CLI bundle (#350)`);

  const tree = runtime[removal];
  assert(!tree.includes('/app'), `${label} must not delete the application dependency tree (#350)`);
  assert(
    !/(^|\s)\/usr\/local\/bin\/node(\s|$)/.test(tree),
    `${label} must not delete the node binary (#350)`,
  );

  const effectiveUser = runtime.findLastIndex((instruction) => /^USER\s+/.test(instruction));
  assert(effectiveUser !== -1, `${label} runtime stage must declare a USER instruction`);
  assert(
    removal < effectiveUser,
    `${label} must delete the npm CLI bundle as root, before its USER instruction (#350)`,
  );
}

// #353: the runtime image ships a production-only dependency tree built in its own stage. The
// install must stay workspace-scoped — a bare `npm ci --omit=dev` also installs every other
// workspace's prod tree (the dev worker's native NVML binding, the control plane's server deps).
function assertRuntimeUsesProductionDependencies(containerfile, service) {
  const stages = parseStages(containerfile);

  const deps = stages.get('deps');
  assert(deps, `${service} must declare a deps stage`);
  assert(
    deps.includes('RUN npm ci --ignore-scripts'),
    `${service} deps stage must keep the full dependency tree for the build stage`,
  );

  const build = stages.get('build');
  assert(build, `${service} must declare a build stage`);
  assert(
    build.includes('COPY --from=deps /app/node_modules ./node_modules'),
    `${service} build stage must keep the full dependency tree (tsc and Vite need devDependencies)`,
  );

  const production = stages.get('production-dependencies');
  assert(production, `${service} must declare a production-dependencies stage (#353)`);

  const install = production.find((instruction) => /^RUN\s+npm ci\s/.test(instruction));
  assert(install, `${service} production-dependencies stage must run npm ci (#353)`);
  assert(
    install.includes(' --omit=dev'),
    `${service} runtime install must omit devDependencies (#353): ${install}`,
  );
  assert(
    install.includes(` --workspace=@sardeenz/${service}`),
    `${service} runtime install must be scoped to its own workspace (#353): ${install}`,
  );
  assert(
    install.includes(' --include-workspace-root=false'),
    `${service} runtime install must not install the root workspace (#353): ${install}`,
  );

  const runtime = stages.get('runtime');
  assert(runtime, `${service} must declare a runtime stage`);
  for (const tree of ['node_modules', 'packages/types/node_modules', `${service}/node_modules`]) {
    assert(
      runtime.includes(`COPY --from=production-dependencies /app/${tree} ./${tree}`),
      `${service} runtime image must copy ${tree} from production-dependencies (#353)`,
    );
  }
  const staleCopies = runtime.filter((instruction) => /^COPY\s+--from=deps\s/.test(instruction));
  assert(
    staleCopies.length === 0,
    `${service} runtime image must not copy the full deps tree (#353): ${staleCopies.join(' | ')}`,
  );
}

const runtimeTrimFixture = [
  'FROM node:22-slim@sha256:' + '0'.repeat(64) + ' AS base',
  '',
  'FROM base AS runtime',
  '',
  'ENV NODE_ENV=production',
  '',
  runtimeTrimInstruction,
  '',
  'USER sardeenz',
  '',
  'CMD ["node", "index.js"]',
].join('\n');

// Positive and negative controls, so neither check can rot into a no-op.
assertRuntimeShipsNoPackageManager(runtimeTrimFixture, 'fixture');
// The worker's `USER 0` … `USER 1001:0` split is accepted: only the effective (last) USER counts.
assertRuntimeShipsNoPackageManager(
  runtimeTrimFixture.replace(runtimeTrimInstruction, `USER 0\n\n${runtimeTrimInstruction}`),
  'fixture',
);
expectPackagingRejected(
  runtimeTrimFixture.replace(runtimeTrimInstruction, ''),
  'must not ship the npm CLI bundle',
  assertRuntimeShipsNoPackageManager,
);
expectPackagingRejected(
  runtimeTrimFixture.replace(
    runtimeTrimInstruction,
    runtimeTrimInstruction.replace(
      '/usr/local/bin/corepack',
      '/usr/local/bin/corepack /app/node_modules',
    ),
  ),
  'must not delete the application dependency tree',
  assertRuntimeShipsNoPackageManager,
);
expectPackagingRejected(
  runtimeTrimFixture
    .replace(runtimeTrimInstruction, '')
    .replace('USER sardeenz', `USER sardeenz\n\n${runtimeTrimInstruction}`),
  'must delete the npm CLI bundle as root, before its USER instruction',
  assertRuntimeShipsNoPackageManager,
);

const productionDependenciesFixture = [
  'FROM node:22-slim@sha256:' + '0'.repeat(64) + ' AS base',
  '',
  'FROM base AS deps',
  '',
  'RUN npm ci --ignore-scripts',
  '',
  'FROM base AS production-dependencies',
  '',
  'RUN npm ci --omit=dev --ignore-scripts --include-workspace-root=false \\',
  '    --workspace=@sardeenz/fixture',
  '',
  'FROM base AS build',
  '',
  'COPY --from=deps /app/node_modules ./node_modules',
  '',
  'FROM base AS runtime',
  '',
  'ENV NODE_ENV=production',
  '',
  runtimeTrimInstruction,
  '',
  'COPY --from=production-dependencies /app/node_modules ./node_modules',
  'COPY --from=production-dependencies /app/packages/types/node_modules \\',
  '  ./packages/types/node_modules',
  'COPY --from=production-dependencies /app/fixture/node_modules ./fixture/node_modules',
  '',
  'USER sardeenz',
].join('\n');

assertRuntimeUsesProductionDependencies(productionDependenciesFixture, 'fixture');
expectPackagingRejected(
  productionDependenciesFixture.replace(
    'FROM base AS production-dependencies',
    'FROM base AS prod-deps',
  ),
  'must declare a production-dependencies stage',
  assertRuntimeUsesProductionDependencies,
);
expectPackagingRejected(
  productionDependenciesFixture.replace(' --omit=dev', ''),
  'must omit devDependencies',
  assertRuntimeUsesProductionDependencies,
);
expectPackagingRejected(
  productionDependenciesFixture.replace(
    '--workspace=@sardeenz/fixture',
    '--workspace=@sardeenz/other',
  ),
  'must be scoped to its own workspace',
  assertRuntimeUsesProductionDependencies,
);
expectPackagingRejected(
  productionDependenciesFixture.replace(
    '--include-workspace-root=false',
    '--include-workspace-root=true',
  ),
  'must not install the root workspace',
  assertRuntimeUsesProductionDependencies,
);
expectPackagingRejected(
  productionDependenciesFixture.replace(
    'USER sardeenz',
    'COPY --from=deps /app/package.json ./package.json\n\nUSER sardeenz',
  ),
  'must not copy the full deps tree',
  assertRuntimeUsesProductionDependencies,
);
expectPackagingRejected(
  productionDependenciesFixture.replace(
    'COPY --from=deps /app/node_modules ./node_modules',
    'COPY --from=production-dependencies /app/node_modules ./node_modules',
  ),
  'build stage must keep the full dependency tree',
  assertRuntimeUsesProductionDependencies,
);

// #454 (ADR-048): both service images apply the distribution's security archive in their `runtime`
// stage, as root and before their effective USER, so a fixable finding in `bookworm-security` leaves
// the image without waiting for a point release to promote it into main. A static read cannot prove
// the image contents — the Trivy inventory does — but it catches a deleted layer, a dropped dpkg
// option, an upgrade placed after an install, a swallowed failure and a refresh moved after USER.
function assertRuntimeAppliesSecurityUpdates(containerfile, label) {
  const runtime = parseStages(containerfile).get('runtime');
  assert(runtime, `${label} must declare a runtime stage`);

  const refreshes = runtime.filter(
    (instruction) =>
      /^RUN\s/.test(instruction) &&
      instruction.includes('apt-get update') &&
      /apt-get\s+upgrade\b/.test(instruction),
  );
  assert(
    refreshes.length > 0,
    `${label} runtime stage must apply the Debian security archive (ADR-048): no RUN runs apt-get update with apt-get upgrade -y --no-install-recommends`,
  );
  assert(
    refreshes.length === 1,
    `${label} runtime stage must apply the Debian security archive in exactly one RUN (ADR-048): found ${refreshes.length}`,
  );
  const refresh = refreshes[0];
  const segments = refresh.split('&&').map((segment) => segment.trim());
  const upgradeIndex = segments.findIndex((segment) => /apt-get\s+upgrade\b/.test(segment));
  const upgrade = segments[upgradeIndex];

  assert(
    upgrade.includes('DEBIAN_FRONTEND=noninteractive'),
    `${label} security refresh must set DEBIAN_FRONTEND=noninteractive inline (an ENV would persist)`,
  );
  assert(
    upgrade.includes('-o Dpkg::Options::=--force-confdef') &&
      upgrade.includes('-o Dpkg::Options::=--force-confold'),
    `${label} security refresh must pass --force-confdef and --force-confold (conffiles and debconf postinsts)`,
  );
  assert(
    upgrade.includes('--no-install-recommends'),
    `${label} security refresh must upgrade with --no-install-recommends (ADR-048)`,
  );
  assert(
    /(^|\s)-y(\s|$)/.test(upgrade),
    `${label} security refresh must run apt-get upgrade with -y (ADR-048)`,
  );
  const updateIndex = segments.findIndex((segment) => segment.includes('apt-get update'));
  assert(
    updateIndex < upgradeIndex,
    `${label} security refresh must run apt-get update before the upgrade (ADR-048)`,
  );
  const update = segments[updateIndex];
  assert(
    /(^|\s)--error-on=any(\s|$)/.test(update),
    `${label} security refresh must run apt-get update with --error-on=any: an index that fails to fetch only warns, so the upgrade would run on stale lists and ship the old package set`,
  );
  const installIndex = segments.findIndex((segment) => /apt-get\s+install\b/.test(segment));
  assert(
    installIndex === -1 || upgradeIndex < installIndex,
    `${label} security refresh must upgrade before it installs`,
  );
  assert(
    !refresh.includes('||') && !refresh.includes(';'),
    `${label} security refresh must chain with && only (no || and no ;)`,
  );
  const tail = segments.slice(upgradeIndex + 1);
  assert(
    tail.some((segment) => segment.includes('apt-get clean')) &&
      tail.some((segment) => segment.includes('rm -rf /var/lib/apt/lists/*')),
    `${label} security refresh must purge the apt lists and cache after the upgrade`,
  );

  const effectiveUser = runtime.findLastIndex((instruction) => /^USER\s+/.test(instruction));
  assert(effectiveUser !== -1, `${label} runtime stage must declare a USER instruction`);
  const refreshIndex = runtime.lastIndexOf(refresh);
  assert(
    refreshIndex < effectiveUser,
    `${label} must apply the security refresh as root, before its USER instruction (ADR-048)`,
  );
}

// Positive and negative controls, so the check cannot rot into a no-op.
const securityRefreshInstruction = [
  'RUN apt-get update --error-on=any && \\',
  '    DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \\',
  '        -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold && \\',
  '    apt-get clean && rm -rf /var/lib/apt/lists/*',
].join('\n');

const securityRefreshFixture = [
  'FROM node:22-slim@sha256:' + '0'.repeat(64) + ' AS base',
  '',
  'FROM base AS runtime',
  '',
  'ENV NODE_ENV=production',
  '',
  runtimeTrimInstruction,
  '',
  securityRefreshInstruction,
  '',
  'USER sardeenz',
].join('\n');

const securityRefreshWithInstallInstruction = [
  'RUN apt-get update --error-on=any && \\',
  '    DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \\',
  '        -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold && \\',
  '    apt-get install -y --no-install-recommends ca-certificates wget && \\',
  '    wget -q "https://example.invalid/apptainer.deb" -O /tmp/apptainer.deb && \\',
  '    echo "0000  /tmp/apptainer.deb" | sha256sum -c - && \\',
  '    apt-get install -y --no-install-recommends /tmp/apptainer.deb && \\',
  '    rm -f /tmp/apptainer.deb && \\',
  '    apt-get clean && rm -rf /var/lib/apt/lists/*',
].join('\n');

const securityRefreshWithInstallFixture = securityRefreshFixture.replace(
  securityRefreshInstruction,
  securityRefreshWithInstallInstruction,
);

const securityRefreshInstallBeforeUpgradeInstruction = [
  'RUN apt-get update --error-on=any && \\',
  '    apt-get install -y --no-install-recommends ca-certificates && \\',
  '    DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \\',
  '        -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold && \\',
  '    apt-get clean && rm -rf /var/lib/apt/lists/*',
].join('\n');

assertRuntimeAppliesSecurityUpdates(securityRefreshFixture, 'fixture');
assertRuntimeAppliesSecurityUpdates(securityRefreshWithInstallFixture, 'fixture');

expectPackagingRejected(
  securityRefreshFixture
    .replace(securityRefreshInstruction, '')
    .replace(
      'FROM base AS runtime',
      `FROM base AS build\n\n${securityRefreshInstruction}\n\nFROM base AS runtime`,
    ),
  'no RUN runs apt-get update with apt-get upgrade -y --no-install-recommends',
  assertRuntimeAppliesSecurityUpdates,
);
expectPackagingRejected(
  securityRefreshFixture
    .replace(securityRefreshInstruction, '')
    .replace('USER sardeenz', `USER sardeenz\n\n${securityRefreshInstruction}`),
  'must apply the security refresh as root, before its USER instruction (ADR-048)',
  assertRuntimeAppliesSecurityUpdates,
);
expectPackagingRejected(
  securityRefreshFixture.replace(
    securityRefreshInstruction,
    securityRefreshInstruction.replace(
      '-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold',
      '',
    ),
  ),
  'must pass --force-confdef and --force-confold',
  assertRuntimeAppliesSecurityUpdates,
);
expectPackagingRejected(
  securityRefreshFixture.replace('apt-get clean', 'apt-get clean || true'),
  'must chain with && only (no || and no ;)',
  assertRuntimeAppliesSecurityUpdates,
);
expectPackagingRejected(
  securityRefreshFixture.replace(
    securityRefreshInstruction,
    securityRefreshInstruction.replace('DEBIAN_FRONTEND=noninteractive ', ''),
  ),
  'must set DEBIAN_FRONTEND=noninteractive inline (an ENV would persist)',
  assertRuntimeAppliesSecurityUpdates,
);
expectPackagingRejected(
  securityRefreshFixture.replace(
    securityRefreshInstruction,
    securityRefreshInstruction.replace(' --no-install-recommends', ''),
  ),
  'must upgrade with --no-install-recommends (ADR-048)',
  assertRuntimeAppliesSecurityUpdates,
);
expectPackagingRejected(
  securityRefreshFixture.replace(
    securityRefreshInstruction,
    securityRefreshInstallBeforeUpgradeInstruction,
  ),
  'must upgrade before it installs',
  assertRuntimeAppliesSecurityUpdates,
);
expectPackagingRejected(
  securityRefreshFixture.replace(
    securityRefreshInstruction,
    securityRefreshInstruction.replace('apt-get update --error-on=any', 'apt-get update'),
  ),
  'must run apt-get update with --error-on=any',
  assertRuntimeAppliesSecurityUpdates,
);

for (const service of ['control-plane', 'dashboard']) {
  const dockerfile = readFileSync(join(repositoryRoot, `containers/${service}/Dockerfile`), 'utf8');
  const dockerignore = readFileSync(
    join(repositoryRoot, `containers/${service}/Dockerfile.dockerignore`),
    'utf8',
  );
  assert(
    dockerfile.includes('COPY --from=build /app/packages/types/dist ./packages/types/dist'),
    `${service} runtime image must copy the compiled shared types`,
  );
  assert(
    dockerfile.includes(
      'COPY --from=build /app/packages/types/package.runtime.json ./packages/types/package.json',
    ),
    `${service} runtime image must use the shared runtime package manifest`,
  );
  if (service === 'dashboard') {
    assert(
      dockerfile.includes('COPY --from=deps /app/package.json ./package.json'),
      'dashboard build image must copy the root manifest before running a workspace script',
    );
  }
  assertRuntimeShipsNoPackageManager(dockerfile, service);
  assertRuntimeUsesProductionDependencies(dockerfile, service);
  assertRuntimeAppliesSecurityUpdates(dockerfile, service);
  assert(
    dockerignore.includes('# This Dockerfile builds from the repository root.'),
    `${service} must use a Dockerfile-specific ignore file for its root build context`,
  );
  const allowlistRule = `!${service}/**`;
  const dockerignoreRules = dockerignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const allowlistIndex = dockerignoreRules.indexOf(allowlistRule);
  assert(allowlistIndex !== -1, `${service} Docker ignore must allow its source tree`);
  for (const requiredInput of [
    'package.json',
    'package-lock.json',
    'tsconfig.base.json',
    'tsconfig.json',
    'packages/contracts/**',
    'packages/types/**',
    'packages/utils/package.json',
    `${service}/**`,
  ]) {
    assert(
      dockerignore.includes(`!${requiredInput}`),
      `${service} Docker ignore must allow required input ${requiredInput}`,
    );
  }
  for (const excludedArtifact of [
    '**/node_modules/',
    '**/dist/',
    '**/*.tsbuildinfo',
    '**/*.log',
    '**/logs/',
    '**/.npmrc',
    '**/coverage/',
    '**/test-results/',
    '**/playwright-report/',
    '**/.env',
    '**/.env.*',
  ]) {
    const exclusionIndex = dockerignoreRules.lastIndexOf(excludedArtifact);
    assert(exclusionIndex !== -1, `${service} Docker ignore must exclude ${excludedArtifact}`);
    assert(
      exclusionIndex > allowlistIndex,
      `${service} Docker ignore must place ${excludedArtifact} after ${allowlistRule}`,
    );
  }
  assert(
    dockerignoreRules.slice(allowlistIndex + 1).every((rule) => !rule.startsWith('!')),
    `${service} Docker ignore must not re-include paths after its terminal exclusions`,
  );
}

// ADR-048 cache-bypass: both publish workflows must pass no-cache-filters: runtime for
// the Debian service roles so the security refresh re-runs on every publish.
// Any new role must be explicitly classified (fail-closed). Static read cannot prove
// cache behaviour — the publish run's Trivy inventory does.
function assertPublishCacheBypass(workflow, text) {
  const withRuntime = new Set(['control-plane', 'dashboard']);
  const withoutRuntime = new Set(['proxy', 'worker-base']);
  const lines = text.split('\n');
  const allRoles = [];
  const roleHasRuntime = new Map();
  let currentRole = null;
  for (const line of lines) {
    const rm = line.match(/^\s*-\s*role:\s*(\S+)/);
    if (rm) {
      currentRole = rm[1];
      allRoles.push(currentRole);
    }
    if (currentRole) {
      const fm = line.match(/noCacheFilters:\s*(\S+)/);
      if (fm) {
        roleHasRuntime.set(currentRole, fm[1] === 'runtime');
        currentRole = null;
      }
    }
  }
  for (const role of withRuntime) {
    assert(roleHasRuntime.get(role) === true, `${workflow}: role '${role}' must carry noCacheFilters: runtime`);
  }
  for (const role of withoutRuntime) {
    assert(!roleHasRuntime.get(role), `${workflow}: role '${role}' must not carry noCacheFilters: runtime`);
  }
  for (const role of allRoles) {
    assert(withRuntime.has(role) || withoutRuntime.has(role), `${workflow}: unexpected publish role '${role}' — add to allow-list`);
  }
  assert(text.includes('no-cache-filters: ${{ matrix.noCacheFilters }}'), `${workflow}: build step must forward no-cache-filters from matrix`);
  for (const service of ['control-plane', 'dashboard']) {
    const df = readFileSync(join(repositoryRoot, `containers/${service}/Dockerfile`), 'utf8');
    assert(parseStages(df).has('runtime'), `${service} Dockerfile must have stage named 'runtime'`);
  }
}

for (const workflow of ['publish-images.yml', 'publish-platform-images.yml']) {
  const text = readFileSync(join(repositoryRoot, `.github/workflows/${workflow}`), 'utf8');
  assertPublishCacheBypass(workflow, text);
}

// Fixtures + negative controls so the guard cannot rot into a no-op.
const cacheBypassFixture = [
  '- role: control-plane',
  '  repository: sardeenz-control-plane',
  '  noCacheFilters: runtime',
  '- role: dashboard',
  '  repository: sardeenz-dashboard',
  '  noCacheFilters: runtime',
  '- role: proxy',
  '  repository: sardeenz-proxy',
].join('\n');
assertPublishCacheBypass('fixture', cacheBypassFixture + '\nno-cache-filters: ${{ matrix.noCacheFilters }}\nFROM base AS runtime\n');
expectPackagingRejected(
  cacheBypassFixture.replace('  noCacheFilters: runtime\n- role: dashboard', '- role: dashboard'),
  "role 'control-plane' must carry noCacheFilters: runtime",
  (src) => assertPublishCacheBypass('fixture', src + '\nno-cache-filters: ${{ matrix.noCacheFilters }}\nFROM base AS runtime\n'),
);
expectPackagingRejected(
  cacheBypassFixture.replace(
    '- role: proxy\n  repository: sardeenz-proxy',
    '- role: proxy\n  repository: sardeenz-proxy\n  noCacheFilters: runtime',
  ),
  "role 'proxy' must not carry noCacheFilters: runtime",
  (src) => assertPublishCacheBypass('fixture', src + '\nno-cache-filters: ${{ matrix.noCacheFilters }}\nFROM base AS runtime\n'),
);
expectPackagingRejected(
  cacheBypassFixture.replace(
    'no-cache-filters: ${{ matrix.noCacheFilters }}',
    'no-cache-filters: runtime',
  ),
  'build step must forward no-cache-filters from matrix',
  (src) => assertPublishCacheBypass('fixture', src + '\nFROM base AS runtime\n'),
);
expectPackagingRejected(
  cacheBypassFixture.replace(
    '- role: proxy',
    '- role: api\n  repository: sardeenz-api\n- role: proxy',
  ),
  "unexpected publish role 'api'",
  (src) => assertPublishCacheBypass('fixture', src + '\nno-cache-filters: ${{ matrix.noCacheFilters }}\nFROM base AS runtime\n'),
);

const workerBaseContainerfile = readFileSync(
  join(repositoryRoot, 'containers/worker-base/Containerfile'),
  'utf8',
);
assert(
  workerBaseContainerfile.includes('ARG NODE_MAJOR=22'),
  'worker-base must provide the Node.js major required by the repository and NVML binding',
);
assert(
  workerBaseContainerfile.includes(
    'useradd --uid 1001 --gid 0 --create-home --shell /sbin/nologin sardeenz',
  ),
  'worker-base must create the unprivileged sardeenz user (uid 1001, gid 0)',
);
assertEndsWithNonRootUser(workerBaseContainerfile, 'worker-base');

const workerContainerfile = readFileSync(
  join(repositoryRoot, 'containers/worker/Containerfile'),
  'utf8',
);
const workerDockerignore = readFileSync(
  join(repositoryRoot, 'containers/worker/Containerfile.dockerignore'),
  'utf8',
);
for (const requiredInstruction of [
  'ARG WORKER_BASE_IMAGE=',
  'USER 0',
  'chmod 0755 /opt/sardeenz',
  'USER 1001:0',
  'npx tsc --build runners/dev-worker/tsconfig.json',
  'npm ci --omit=dev --workspace=@sardeenz/dev-worker',
  'COPY --from=build /build/runners/dev-worker/dist ./runners/dev-worker/dist',
  'CMD ["node", "dist/index.js", "--mode=apptainer"]',
]) {
  assert(
    workerContainerfile.includes(requiredInstruction),
    `worker Containerfile is missing required packaging instruction: ${requiredInstruction}`,
  );
}
// The agent's code directory is root-owned and not group-writable: nothing writes there at runtime,
// and the engine SIF processes share uid 1001/gid 0 with the agent.
assert(
  !workerContainerfile.includes('0775'),
  'worker Containerfile must not make /opt/sardeenz group-writable',
);
assertEndsWithNonRootUser(workerContainerfile, 'worker');

for (const requiredInput of [
  'package.json',
  'package-lock.json',
  'tsconfig.base.json',
  'tsconfig.json',
  'packages/types/**',
  'runners/dev-worker/**',
]) {
  assert(
    workerDockerignore.includes(`!${requiredInput}`),
    `worker Containerfile ignore must allow required input ${requiredInput}`,
  );
}

const compiledTypes = join(typesDirectory, 'dist');
assert(
  existsSync(join(compiledTypes, 'index.js')),
  'packages/types/dist/index.js must be built first',
);
assert(
  existsSync(join(compiledTypes, 'index.d.ts')),
  'packages/types/dist/index.d.ts must be built first',
);

const fixture = mkdtempSync(join(tmpdir(), 'sardeenz-types-runtime-'));
try {
  const fixturePackage = join(fixture, 'packages/types');
  mkdirSync(fixturePackage, { recursive: true });
  cpSync(compiledTypes, join(fixturePackage, 'dist'), { recursive: true });
  cpSync(runtimeManifestPath, join(fixturePackage, 'package.json'));

  const packageLink = join(fixture, 'node_modules/@sardeenz/types');
  mkdirSync(join(fixture, 'node_modules/@sardeenz'), { recursive: true });
  symlinkSync('../../packages/types', packageLink, 'dir');
  assert(lstatSync(packageLink).isSymbolicLink(), 'runtime workspace link must be a symlink');

  const result = spawnSync(
    execPath,
    ['--input-type=module', '--eval', "await import('@sardeenz/types')"],
    { cwd: fixture, encoding: 'utf8' },
  );
  assert(
    result.status === 0,
    `runtime @sardeenz/types resolution failed: ${result.stderr || result.stdout}`,
  );
} finally {
  rmSync(fixture, { recursive: true, force: true });
}

log('Verified service and worker runtime packaging.');
