#!/usr/bin/env node
// Positive and negative controls for `verify-prometheus-rules.mjs` (#341 review).
//
// The gate only holds if a metric literal that lives in TEST code cannot resolve: an alert
// green-lit that way is a permanently-inactive rule. This script copies the two source trees into
// a throwaway directory, plants fixture literals there, and runs the real verifier against it:
//
//   * negative (Rust) — a literal only inside a `#[cfg(test)] mod tests` block and another only
//     inside an indented `#[cfg(test)] fn` of an impl block: the verifier must exit 1 and name
//     both, while a literal in production code placed after them must still resolve;
//   * negative (TypeScript) — literals only in `control-plane/src/**/__tests__/…` and only in a
//     sibling `*.test.ts`: the verifier must exit 1 and name both;
//   * positive — the same literals in production positions: the verifier must exit 0, so the
//     exclusion cannot rot into "ignore everything".
//
// Run by the CI `monitoring` job right after the real verification. Not a vitest suite: the root
// vitest projects are the packages, and this needs the verifier's own exit codes.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { error, log } from 'node:console';
import { exit, execPath } from 'node:process';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const verifierPath = join(import.meta.dirname, 'verify-prometheus-rules.mjs');
const rulesPath = join(repositoryRoot, 'deployment/monitoring/prometheusrule.yaml');

const moduleOnlyMetric = 'sardeenz_proxy_planted_test_module_total';
const implFnOnlyMetric = 'sardeenz_proxy_planted_test_fn_total';
const productionMetric = 'sardeenz_proxy_production_after_test_total';

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** The real rule set with three expressions pointed at the fixture metrics. Pointing rules at the
 * fixtures is what makes the literals matter (an unreferenced literal proves nothing), and swapping
 * expressions one-for-one keeps the alert count at 24 so the count guard stays silent. */
function fixtureRules() {
  const rewrites = [
    [
      'min by (pod) (sardeenz_proxy_redis_connected) == 0',
      `min by (pod) (${moduleOnlyMetric}) == 0`,
    ],
    [
      'max by (pod) (sardeenz_proxy_routing_map_sync_age_seconds) > 120',
      `max by (pod) (${implFnOnlyMetric}) > 120`,
    ],
    ['max by (model) (sardeenz_proxy_parked_connections)', `max by (model) (${productionMetric})`],
  ];

  let rules = readFileSync(rulesPath, 'utf8');
  for (const [from, to] of rewrites) {
    assert(rules.includes(from), `fixture rules: expression no longer in the rule set: ${from}`);
    rules = rules.replace(from, to);
  }
  return rules;
}

/** Case A: every fixture literal in production code, one of them after an impl-level test item. */
const productionRustFixture = `// Synthetic fixture (#341 review): these literals are production code.
pub struct Emitter;

impl Emitter {
    #[cfg(test)]
    fn helper(&self) {
        assert_eq!(2 + 2, 4);
    }

    pub fn emits(&self) {
        let _ = '${moduleOnlyMetric}';
        let _ = '${implFnOnlyMetric}';
        let _ = '${productionMetric}';
    }
}
`;

/** Case B: the two planted literals only inside test code, a third one in production after them. */
const testOnlyRustFixture = `// Synthetic fixture (#341 review): the first two literals are test code.
#[cfg(test)]
mod tests {
    #[test]
    fn quotes_metrics_production_never_emits() {
        let _ = '${moduleOnlyMetric}';
    }
}

pub struct Emitter;

impl Emitter {
    #[cfg(test)]
    fn helper(&self) {
        let _ = '${implFnOnlyMetric}';
    }

    // Production position AFTER a cfg(test) item: the stripper must resume here, not eat the rest
    // of the file.
    pub fn emits(&self) {
        let _ = '${productionMetric}';
    }
}
`;

/** Case C: only the production literal, so the TypeScript fixtures own the planted names. */
const productionOnlyRustFixture = `// Synthetic fixture (#341 review): production code only.
pub fn emits() {
    let _ = '${productionMetric}';
}
`;

const typescriptFixtures = {
  'control-plane/src/fixture/__tests__/fixture.test.ts': `// Synthetic fixture (#341 review): a __tests__ literal is not an emission site.
import { describe, it } from 'vitest';

describe('fixture', () => {
  it('quotes a metric production never emits', () => {
    expect('${moduleOnlyMetric}').toBeTruthy();
  });
});
`,
  'control-plane/src/fixture/fixture.test.ts': `// Synthetic fixture (#341 review): a sibling *.test.ts literal is not an emission site either.
export const quoted = '${implFnOnlyMetric}';
`,
};

const workspace = mkdtempSync(join(tmpdir(), 'sardeenz-rules-cases-'));
try {
  for (const tree of ['proxy/src', 'control-plane/src']) {
    cpSync(join(repositoryRoot, tree), join(workspace, tree), { recursive: true });
  }

  const proxyFixturePath = join(workspace, 'proxy/src/fixture_planted.rs');
  const typescriptFixtureDirectory = join(workspace, 'control-plane/src/fixture');
  const fixtureRulesPath = join(workspace, 'prometheusrule.fixture.yaml');
  const outPath = join(workspace, 'rules.extracted.yaml');
  writeFileSync(fixtureRulesPath, fixtureRules(), 'utf8');

  const runVerifier = () =>
    spawnSync(
      execPath,
      [verifierPath, '--rules', fixtureRulesPath, '--out', outPath, '--source-root', workspace],
      { encoding: 'utf8' },
    );

  const writeTypescriptFixtures = (files) => {
    rmSync(typescriptFixtureDirectory, { recursive: true, force: true });
    if (files === null) return;
    mkdirSync(typescriptFixtureDirectory, { recursive: true });
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(workspace, path)), { recursive: true });
      writeFileSync(join(workspace, path), content, 'utf8');
    }
  };

  // Positive control: production literals from the synthetic tree resolve, so both exclusions
  // stay narrow (a gate that ignores everything is as useless as one that misses test code).
  writeFileSync(proxyFixturePath, productionRustFixture, 'utf8');
  writeTypescriptFixtures(null);
  const positive = runVerifier();
  assert(
    positive.status === 0,
    `production-position fixtures must verify green, got exit ${positive.status}: ` +
      `${positive.stderr || positive.stdout}`,
  );
  assert(
    positive.stdout.includes('verified 24 alerts, 19 metrics'),
    `production-position fixtures must resolve through the real rule set: ${positive.stdout}`,
  );

  // Negative (Rust): a test-only literal must not resolve, and the production literal placed after
  // the cfg(test) items must stay in the corpus.
  writeFileSync(proxyFixturePath, testOnlyRustFixture, 'utf8');
  const rustNegative = runVerifier();
  assert(
    rustNegative.status === 1,
    `Rust test-only fixtures must be rejected with exit 1, got ${rustNegative.status}: ` +
      `${rustNegative.stdout}`,
  );
  for (const metric of [moduleOnlyMetric, implFnOnlyMetric]) {
    assert(
      rustNegative.stderr.includes(`${metric} is not defined`),
      `${metric} must be reported as not defined: ${rustNegative.stderr}`,
    );
  }
  assert(
    !rustNegative.stderr.includes(productionMetric),
    `the Rust stripper must resume after a cfg(test) item, it still eats ` +
      `${productionMetric}: ${rustNegative.stderr}`,
  );

  // Negative (TypeScript): __tests__/ and *.test.ts literals must not resolve.
  writeFileSync(proxyFixturePath, productionOnlyRustFixture, 'utf8');
  writeTypescriptFixtures(typescriptFixtures);
  const typescriptNegative = runVerifier();
  assert(
    typescriptNegative.status === 1,
    `TypeScript test-only fixtures must be rejected with exit 1, got ` +
      `${typescriptNegative.status}: ${typescriptNegative.stdout}`,
  );
  for (const metric of [moduleOnlyMetric, implFnOnlyMetric]) {
    assert(
      typescriptNegative.stderr.includes(`${metric} is not defined`),
      `${metric} must be reported as not defined: ${typescriptNegative.stderr}`,
    );
  }
  assert(
    !typescriptNegative.stderr.includes(productionMetric),
    `${productionMetric} must keep resolving from the TS fixtures run: ` +
      `${typescriptNegative.stderr}`,
  );

  log('Verified the rule gate rejects test-only metric literals (3/3 fixture cases).');
} catch (err) {
  error(`verify-prometheus-rules cases: ${err.message}`);
  exit(1);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
