#!/usr/bin/env node
// Positive and negative controls for `verify-prometheus-rules.mjs` (#341 review).
//
// The gate only holds if a metric literal that lives in TEST code cannot resolve: an alert
// green-lit that way is a permanently-inactive rule. This script copies the two source trees into
// a throwaway directory, plants fixture literals there, and runs the real verifier against it:
//
//   * negative (Rust) — a literal only inside test code: a `#[cfg(test)] mod tests` block, an
//     indented `#[cfg(test)] fn` of an impl block, an `all`/`any` test-gated `cfg` (single- and
//     multi-line), a bare `#[test]` and a `#[tokio::test]` item: the verifier must exit 1 and name
//     the planted literal, while literals in production code placed after them must still resolve;
//   * negative (TypeScript) — literals only in `control-plane/src/**/__tests__/…` and only in a
//     sibling `*.test.ts`: the verifier must exit 1 and name both;
//   * positive — the same literals in production positions (including production code right after
//     a `#[cfg(test)]` quoted in a block comment or a raw string), so neither the exclusion nor the
//     token-aware search can rot into "ignore everything".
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
 * expressions one-for-one keeps the alert count at 26 so the count guard stays silent. */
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

/** A production function quoting each given metric literal, so a fixture can keep the metrics it
 * does not plant inside an excluded form counted. */
function productionEmitter(metrics) {
  const literals = metrics.map((metric) => `    let _ = '${metric}';`).join('\n');
  return `pub fn emits() {\n${literals}\n}\n`;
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

/** Rust fixtures as a table: each negative plants exactly one test-only literal and keeps the
 * other two in production code after it; each positive keeps all three in production position. */
const rustCases = [
  {
    name: '#[cfg(all(test, feature = "fixture"))] function',
    source: `#[cfg(all(test, feature = "fixture"))]
fn planted() {
    let _ = '${moduleOnlyMetric}';
}

${productionEmitter([implFnOnlyMetric, productionMetric])}`,
    expect: 'reject',
    rejected: [moduleOnlyMetric],
  },
  {
    name: '#[cfg(any(test, feature = "fixture"))] function',
    source: `#[cfg(any(test, feature = "fixture"))]
fn planted() {
    let _ = '${implFnOnlyMetric}';
}

${productionEmitter([moduleOnlyMetric, productionMetric])}`,
    expect: 'reject',
    rejected: [implFnOnlyMetric],
  },
  {
    name: 'multi-line #[cfg(all(test, ...))] function',
    source: `#[cfg(all(
    test,
    feature = "fixture"
))]
fn planted() {
    let _ = '${moduleOnlyMetric}';
}

${productionEmitter([implFnOnlyMetric, productionMetric])}`,
    expect: 'reject',
    rejected: [moduleOnlyMetric],
  },
  {
    name: 'bare #[test] function at module level',
    source: `#[test]
fn planted() {
    let _ = '${implFnOnlyMetric}';
}

${productionEmitter([moduleOnlyMetric, productionMetric])}`,
    expect: 'reject',
    rejected: [implFnOnlyMetric],
  },
  {
    name: '#[tokio::test] async function',
    source: `#[tokio::test]
async fn planted() {
    let _ = '${moduleOnlyMetric}';
}

${productionEmitter([implFnOnlyMetric, productionMetric])}`,
    expect: 'reject',
    rejected: [moduleOnlyMetric],
  },
  {
    name: '#[cfg(not(test))] function',
    source: `#[cfg(not(test))]
fn planted() {
    let _ = '${moduleOnlyMetric}';
}

${productionEmitter([implFnOnlyMetric, productionMetric])}`,
    expect: 'green',
  },
  {
    name: '#[cfg(all(not(test), feature = "fixture"))] function',
    source: `#[cfg(all(not(test), feature = "fixture"))]
fn planted() {
    let _ = '${implFnOnlyMetric}';
}

${productionEmitter([moduleOnlyMetric, productionMetric])}`,
    expect: 'green',
  },
  {
    name: '#[cfg(feature = "test")] function',
    source: `#[cfg(feature = "test")]
fn planted() {
    let _ = '${moduleOnlyMetric}';
}

${productionEmitter([implFnOnlyMetric, productionMetric])}`,
    expect: 'green',
  },
  {
    name: '#[cfg(test)] inside a block comment before production code',
    source: `/*
#[cfg(test)]
*/
${productionEmitter([moduleOnlyMetric, implFnOnlyMetric, productionMetric])}`,
    expect: 'green',
  },
  {
    name: '#[cfg(test)] inside a raw string before production code',
    source: `const _: &str = r#"
#[cfg(test)]
"#
${productionEmitter([moduleOnlyMetric, implFnOnlyMetric, productionMetric])}`,
    expect: 'green',
  },
  {
    name: 'production code after an impl-level test item (case A)',
    source: productionRustFixture,
    expect: 'green',
  },
  {
    name: 'test-only items with production code after them (case B)',
    source: testOnlyRustFixture,
    expect: 'reject',
    rejected: [moduleOnlyMetric, implFnOnlyMetric],
  },
];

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

  /** Run one Rust fixture: green cases must resolve all three metrics through the real rule set,
   * reject cases must exit 1 naming exactly the planted test literal(s) while the production ones
   * stay in the corpus. */
  const runRustCase = ({ name, source, expect, rejected = [] }) => {
    writeFileSync(proxyFixturePath, source, 'utf8');
    writeTypescriptFixtures(null);
    const result = runVerifier();
    if (expect === 'green') {
      assert(
        result.status === 0,
        `${name}: production-position fixtures must verify green, got exit ${result.status}: ` +
          `${result.stderr || result.stdout}`,
      );
      assert(
        result.stdout.includes('verified 26 alerts, 22 metrics'),
        `${name}: green fixture must resolve through the real rule set: ${result.stdout}`,
      );
      return;
    }
    assert(
      result.status === 1,
      `${name}: test-only fixtures must be rejected with exit 1, got ${result.status}: ` +
        `${result.stdout}`,
    );
    for (const metric of rejected) {
      assert(
        result.stderr.includes(`${metric} is not defined`),
        `${name}: ${metric} must be reported as not defined: ${result.stderr}`,
      );
    }
    const productionMetrics = [moduleOnlyMetric, implFnOnlyMetric, productionMetric].filter(
      (metric) => !rejected.includes(metric),
    );
    for (const metric of productionMetrics) {
      assert(
        !result.stderr.includes(metric),
        `${name}: the stripper must not blank production code, it still eats ${metric}: ` +
          `${result.stderr}`,
      );
    }
  };

  for (const rustCase of rustCases) {
    runRustCase(rustCase);
  }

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

  log('Verified the rule gate rejects test-only metric literals (13/13 fixture cases).');
} catch (err) {
  error(`verify-prometheus-rules cases: ${err.message}`);
  exit(1);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
