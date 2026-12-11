#!/usr/bin/env node
// Verifies the Sardeenz alert rule set and extracts it for `promtool check rules` (#341).
//
// Three failure modes this gate exists to prevent:
//   * an alert on a series nothing emits (a silent, permanently-inactive rule);
//   * an alert on a leader-only gauge without the leader gate (fires or goes silent on the wrong
//     replica);
//   * a runbook link to an anchor that does not exist (a dead end at 3 a.m.).
//
// The script parses `deployment/monitoring/prometheusrule.yaml`, writes the plain
// `{ groups: [...] }` document promtool expects to `--out` (`$RULES_OUT` when that is set), and
// checks every rule structurally.
// Every metric name an expression selects must be a quoted literal in `proxy/src/**` or
// `control-plane/src/**`, after normalising a prom-client histogram's `_bucket`/`_sum`/`_count`
// suffix to its base name, or be cluster-provided (`up`, `kube_*` from kube-state-metrics).
//
// Test sources are not emission sites. `control-plane/src/**/__tests__/**` and `*.test.ts` /
// `*.spec.ts` are skipped, and Rust test items are blanked out: a `cfg(...)` predicate that
// includes a bare `test` identifier (directly, or in an `all`/`any` branch), a bare `#[test]` and
// `#[tokio::test]`. A metric literal that exists only in a test would resolve this gate while the
// series never reaches Prometheus — the first failure mode above. The scan is token-aware, so the
// same text inside a comment or a string blanks nothing. It is deliberately fail-closed:
// `#[cfg(any(test, feature = "x"))]` can compile in production when the feature is enabled, so
// blanking that item can report a real metric as undefined — a false failure, never a false pass.
// `verify-prometheus-rules.cases.mjs` keeps both exclusions honest with the positive and negative
// controls that prove them.
//
// `promtool check rules` still runs in CI: this script validates names and structure, promtool
// validates PromQL syntax and duplicate alert names.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { error, log } from 'node:console';
import { argv, env, exit } from 'node:process';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const defaultRulesPath = join(repositoryRoot, 'deployment/monitoring/prometheusrule.yaml');
const defaultOutPath = '/tmp/sardeenz-prometheus-rules.yaml';
/** Overrides the default extraction target. CI sets it to `$RUNNER_TEMP/...` so the write here and
 * the `promtool check rules` read in the next step name the same file: `os.tmpdir()` is `/tmp` on a
 * GitHub runner, which is not where that step looks. An explicit `--out` still wins.
 * (`RULES_OUT` — same name the CI job sets.) */
const outPathEnvironmentVariable = 'RULES_OUT';
const defaultSourceRoot = repositoryRoot;
const runbookBase = 'https://rh-aiservices-bu.github.io/school-of-sardeenz/usage/operations/';
const operationsPagePath = join(repositoryRoot, 'docs/usage/operations.md');

/** The alert set size (#341): 13 proxy rules + 13 control-plane rules (two rebalancing rules since
 * M29, #423). Bumping this constant is part of deliberately adding or removing a rule — a truncated
 * extraction otherwise reads green. */
const expectedAlerts = 26;

/** #250's fixed anchors (plus M29's `automatic-rebalancing`, #423) — the only runbook links this
 * rule set may use. */
const anchors = [
  'upgrade-and-migration-order',
  'readiness',
  'leader-loss',
  'redis-loss-and-recovery',
  'stalled-recovery',
  'instance-ledger-guard',
  'admin-listener-and-metrics',
  'proxy-saturation-and-parking-rejections',
  'memory-pool-pressure',
  'automatic-rebalancing',
  'routing-map-health',
  'following-a-request-id',
];

/** Gauges written only inside the leader-gated reconciliation tick: a follower that was never
 * leader exports no series, a demoted leader keeps its last value. Any expression reading one of
 * them must also gate on `sardeenz_control_plane_leader_is_leader`. */
const leaderOnlyMetrics = [
  'sardeenz_control_plane_models_total',
  'sardeenz_control_plane_workers_total',
  'sardeenz_control_plane_device_memory_bytes',
  'sardeenz_control_plane_instance_state_age_seconds',
  'sardeenz_control_plane_recovery_stalled',
  'sardeenz_control_plane_pool_bytes',
];

const leaderGateMetric = 'sardeenz_control_plane_leader_is_leader';

/** Series no repository component emits: Prometheus's own target health, and kube-state-metrics
 * (`kube_*`). Keeping the second entry a prefix keeps the allowlist honest if a pod-level rule
 * is added later; no current rule uses one. */
const clusterProvidedMetrics = new Set(['up']);
const clusterProvidedPrefixes = ['kube_'];

/** Words that look like identifiers but are operators, modifiers or aggregators, never metrics. */
const promqlKeywords = new Set([
  'and',
  'or',
  'unless',
  'by',
  'without',
  'on',
  'ignoring',
  'group_left',
  'group_right',
  'offset',
  'bool',
  'sum',
  'min',
  'max',
  'avg',
  'count',
  'count_values',
  'stddev',
  'stddev_pop',
  'stddev_samp',
  'quantile',
  'group',
  'topk',
  'bottomk',
]);

/** Label lists of these modifiers are label names (`by (le)`, `on (pod)`), never metrics. */
const labelListKeywords = ['by', 'without', 'on', 'ignoring', 'group_left', 'group_right'];

const usage = `Usage: node tests/deployment/verify-prometheus-rules.mjs [options]

Validates deployment/monitoring/prometheusrule.yaml: rule structure, runbook anchors against
docs/usage/operations.md, every metric name against proxy/src and control-plane/src (test sources
excluded), and the leader gate on leader-only gauges. Writes the plain rules document promtool reads.

Options:
  --rules <path>        PrometheusRule manifest to verify (default: deployment/monitoring/prometheusrule.yaml)
  --out <path>          Where to write the extracted rules file. $RULES_OUT when set, else
                        /tmp/sardeenz-prometheus-rules.yaml
  --source-root <dir>   Tree holding proxy/src and control-plane/src (default: this repository).
                        Exists so verify-prometheus-rules.cases.mjs can run the gate against a
                        synthetic tree without touching the real sources.
  -h, --help            Show this help

Exit code 0 when every check passes, 1 otherwise.`;

/** The extraction target when no `--out` was passed: `RULES_OUT` when set (CI points it at
 * `$RUNNER_TEMP`, where the next job step reads the file), the default path otherwise. */
function outPathFromEnvironment() {
  const fromEnvironment = env[outPathEnvironmentVariable];
  if (fromEnvironment === undefined || fromEnvironment.trim() === '') return defaultOutPath;
  return resolve(fromEnvironment);
}

function parseArguments(args) {
  const options = {
    rules: defaultRulesPath,
    out: outPathFromEnvironment(),
    sourceRoot: defaultSourceRoot,
    help: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    switch (argument) {
      case '--rules':
        options.rules = resolve(requireValue(args, index, argument));
        index += 1;
        break;
      case '--out':
        options.out = resolve(requireValue(args, index, argument));
        index += 1;
        break;
      case '--source-root':
        options.sourceRoot = resolve(requireValue(args, index, argument));
        index += 1;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${argument}`);
    }
  }
  return options;
}

function requireValue(args, index, argument) {
  const value = args[index + 1];
  if (value === undefined) throw new Error(`${argument} requires a value`);
  return value;
}

/** Directory names that hold tests, never emission sites. */
const testDirectories = new Set(['__tests__', '__mocks__', 'tests']);

/** Test-file suffixes. `proxy/src` keeps its Rust tests inline (`#[cfg(test)]`, blanked out by
 * `stripRustTestItems`), so no `_test.rs` suffix is needed there; TypeScript tests are separate
 * files, inside `__tests__/` or beside the module. */
const testFileSuffixes = ['.test.ts', '.test.tsx', '.spec.ts', '.spec.tsx'];

/** Recursively collect files with one of the given extensions under a directory, leaving out test
 * sources: a metric literal quoted only in a test file is not an emission site. */
function collectSourceFiles(directory, extensions, found = []) {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!testDirectories.has(entry.name)) collectSourceFiles(path, extensions, found);
    } else if (
      extensions.some((extension) => entry.name.endsWith(extension)) &&
      !testFileSuffixes.some((suffix) => entry.name.endsWith(suffix))
    ) {
      found.push(path);
    }
  }
  return found;
}

/** Every metric name a component can emit, as one searchable corpus of file contents. The names
 * always appear as quoted literals (`describe_*!`, `counter!`, prom-client `name: '...'`), so a
 * quoted-name search is exact and does not match a comment that merely mentions a name.
 *
 * Test sources are excluded (`collectSourceFiles` for test files and directories, and
 * `stripRustTestItems` for inline Rust test items — `#[test]`, `#[tokio::test]`, and `cfg(...)`
 * predicates gated on `test`): a literal that exists only under test would resolve an alert that
 * can never fire, the first failure mode in this file's header.
 * `--source-root` exists so `verify-prometheus-rules.cases.mjs` can prove the exclusion on a
 * synthetic tree. */
function buildEmissionCorpus(sourceRoot = repositoryRoot) {
  const rustSources = collectSourceFiles(join(sourceRoot, 'proxy/src'), ['.rs']).map((path) =>
    stripRustTestItems(readFileSync(path, 'utf8')),
  );
  const typescriptSources = collectSourceFiles(join(sourceRoot, 'control-plane/src'), ['.ts']).map(
    (path) => readFileSync(path, 'utf8'),
  );
  return [...rustSources, ...typescriptSources].join('\n');
}

/** Index past the end of the non-code token that starts at `index`, or `index` itself when the
 * byte there is code. Strings, raw strings, char literals and comments are skipped so a brace in
 * them can neither open nor close a block: a test fixture's `r#"{"model":"x"}"#` and a comment
 * holding a stray `}` must not move the block boundary. */
function skipRustToken(source, index) {
  const char = source[index];
  const next = source[index + 1];

  if (char === '/' && next === '/') {
    const newline = source.indexOf('\n', index);
    return newline === -1 ? source.length - 1 : newline;
  }
  if (char === '/' && next === '*') {
    let depth = 1;
    let cursor = index + 2;
    while (cursor < source.length && depth > 0) {
      if (source[cursor] === '/' && source[cursor + 1] === '*') {
        depth += 1;
        cursor += 2;
      } else if (source[cursor] === '*' && source[cursor + 1] === '/') {
        depth -= 1;
        cursor += 2;
      } else {
        cursor += 1;
      }
    }
    return cursor - 1;
  }
  // Raw strings, byte raw strings included: r"…", r#"…"#, br#"…"#.
  const rawString = /^b?r(#*)"/.exec(source.slice(index, index + 24));
  if (rawString) {
    const terminator = `"${rawString[1]}`;
    const close = source.indexOf(terminator, index + rawString[0].length);
    return close === -1 ? source.length - 1 : close + terminator.length - 1;
  }
  if (char === '"') {
    let cursor = index + 1;
    while (cursor < source.length) {
      if (source[cursor] === '\\') {
        cursor += 2;
        continue;
      }
      if (source[cursor] === '"') return cursor;
      cursor += 1;
    }
    return source.length - 1;
  }
  // A char literal closes at its quote (`'{'`, `'\n'`); a lifetime (`'a`, `'static`) has no closing
  // quote, so it stays code and its letters are scanned normally.
  const charLiteral = /^'(?:\\.|[^\\'])'/.exec(source.slice(index, index + 4));
  if (charLiteral) return index + charLiteral[0].length - 1;

  return index;
}

/** Index just past the `}` closing the block that opens at `openIndex`. */
function matchingBraceEnd(source, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const skipped = skipRustToken(source, index);
    if (skipped !== index) {
      index = skipped;
      continue;
    }
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return source.length;
}

/** True when the non-code token that starts at `index` is a literal rather than a comment, so the
 * attribute reader can emit one opaque string token for it. */
function startsRustLiteral(source, index) {
  const char = source[index];
  if (char === '/' && (source[index + 1] === '/' || source[index + 1] === '*')) return false;
  if (char === '"') return true;
  return (
    /^b?r(#*)"/.test(source.slice(index, index + 24)) ||
    /^'(?:\\.|[^\\'])'/.test(source.slice(index, index + 4))
  );
}

/** The tokens of the outer attribute that starts at `hashIndex`, and the index just past its
 * closing `]` (`{ end, tokens }`), or `null` when the bytes there are not an outer attribute.
 *
 * Strings, raw strings, char literals and comments inside the attribute are skipped with
 * `skipRustToken`, so a `]` or a `#` inside a `doc = "…"` value can neither end the attribute nor
 * start another one, and a multi-line predicate reads as one attribute. Tokens are identifiers,
 * the punctuation `(` `)` `,` `=` `::`, and one `string` token per literal; anything else inside
 * the brackets is ignored. An unterminated attribute ends at the end of the file (fail-safe: the
 * caller may blank that item, never crash). */
function readRustAttribute(source, hashIndex) {
  if (source[hashIndex] !== '#' || source[hashIndex + 1] !== '[') return null;
  const tokens = [];
  let depth = 0;
  let index = hashIndex + 2;
  while (index < source.length) {
    const skipped = skipRustToken(source, index);
    if (skipped !== index) {
      if (startsRustLiteral(source, index)) tokens.push({ type: 'string', value: '' });
      index = skipped + 1;
      continue;
    }
    const char = source[index];
    if (char === ']' && depth === 0) return { end: index + 1, tokens };
    if (char === '(') {
      depth += 1;
      tokens.push({ type: 'punct', value: '(' });
    } else if (char === ')') {
      depth -= 1;
      tokens.push({ type: 'punct', value: ')' });
    } else if (char === ',' || char === '=') {
      tokens.push({ type: 'punct', value: char });
    } else if (char === ':' && source[index + 1] === ':') {
      tokens.push({ type: 'punct', value: '::' });
      index += 1;
    } else if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_]/.test(source[end])) end += 1;
      tokens.push({ type: 'ident', value: source.slice(index, end) });
      index = end - 1;
    }
    index += 1;
  }
  return { end: source.length, tokens };
}

/** Split one comma-separated predicate argument list at the commas outside nested parentheses. */
function splitCfgArguments(tokens) {
  const args = [];
  let current = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.type === 'punct' && token.value === '(') depth += 1;
    if (token.type === 'punct' && token.value === ')') depth -= 1;
    if (token.type === 'punct' && token.value === ',' && depth === 0) {
      args.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) args.push(current);
  return args;
}

/** True when a `cfg(...)` predicate can be enabled for test code: a bare `test` identifier, or an
 * `all`/`any` branch that is. `not(...)` is production by construction and is not recursed into;
 * `feature = "test"` is a string value, never the `test` identifier. `all` and `any` share the
 * "any branch enables it" rule: blanking is the conservative direction here. */
function evaluateCfgPredicate(tokens) {
  if (tokens.length === 1 && tokens[0].type === 'ident' && tokens[0].value === 'test') return true;
  const opensCall =
    tokens.length >= 3 &&
    tokens[0].type === 'ident' &&
    (tokens[0].value === 'all' || tokens[0].value === 'any') &&
    tokens[1].type === 'punct' &&
    tokens[1].value === '(' &&
    tokens.at(-1).type === 'punct' &&
    tokens.at(-1).value === ')';
  if (!opensCall) return false;
  return splitCfgArguments(tokens.slice(2, -1)).some(evaluateCfgPredicate);
}

/** True when this attribute gates its item on test code: `#[test]`, `#[tokio::test]`, or a
 * `#[cfg(...)]` whose predicate evaluates true. Any other attribute (`#[ignore]`,
 * `#[should_panic]`, `#[cfg_attr(…)]`, `#[rstest]`) leaves its item production code. */
function isRustTestAttribute(tokens) {
  if (tokens.length === 1 && tokens[0].type === 'ident' && tokens[0].value === 'test') {
    return true;
  }
  if (
    tokens.length === 3 &&
    tokens[0].type === 'ident' &&
    tokens[0].value === 'tokio' &&
    tokens[1].type === 'punct' &&
    tokens[1].value === '::' &&
    tokens[2].type === 'ident' &&
    tokens[2].value === 'test'
  ) {
    return true;
  }
  if (
    tokens.length >= 4 &&
    tokens[0].type === 'ident' &&
    tokens[0].value === 'cfg' &&
    tokens[1].type === 'punct' &&
    tokens[1].value === '(' &&
    tokens.at(-1).type === 'punct' &&
    tokens.at(-1).value === ')'
  ) {
    return evaluateCfgPredicate(tokens.slice(2, -1));
  }
  return false;
}

/** Index just past the item an attribute ending at `startIndex` applies to: its block's closing
 * brace, or the `;` of a body-less declaration (`#[cfg(test)] mod tests;`). */
function endOfRustTestItem(source, startIndex) {
  for (let index = startIndex; index < source.length; index += 1) {
    const skipped = skipRustToken(source, index);
    if (skipped !== index) {
      index = skipped;
      continue;
    }
    if (source[index] === ';') return index + 1;
    if (source[index] === '{') return matchingBraceEnd(source, index);
  }
  return source.length;
}

/** True when only whitespace precedes `index` on its line — the shape of a real attribute, as
 * opposed to a comment or a string that merely mentions `#[cfg(test)]`. */
function isAttributeAtLineStart(source, index) {
  const lineStart = source.lastIndexOf('\n', index - 1) + 1;
  return /^[ \t]*$/.test(source.slice(lineStart, index));
}

/** The next test-item attribute at or after `fromIndex`: `{ index, end }`, its `#` and the index
 * just past its `]`, or `null`.
 *
 * The scan reuses `skipRustToken`, so comments, strings and raw strings are jumped over whole: a
 * `#[cfg(test)]` quoted inside one is plain text, never an attribute. Anything else is skipped one
 * byte at a time, so a non-test attribute's contents and whatever follows it are still scanned. */
function findRustTestAttribute(source, fromIndex) {
  let index = fromIndex;
  while (index < source.length) {
    const skipped = skipRustToken(source, index);
    if (skipped !== index) {
      index = skipped + 1;
      continue;
    }
    if (
      source[index] === '#' &&
      source[index + 1] === '[' &&
      isAttributeAtLineStart(source, index)
    ) {
      const attribute = readRustAttribute(source, index);
      if (attribute !== null && isRustTestAttribute(attribute.tokens)) {
        return { index, end: attribute.end };
      }
    }
    index += 1;
  }
  return null;
}

/** Blank every Rust item gated on a test attribute out of `source`.
 *
 * The attribute leads a whole module (`#[cfg(test)] mod tests { … }`) or a single item inside an
 * impl block (`    #[cfg(test)] fn helper(…) { … }`), and production code follows both — so the
 * item's own braces are matched and the rest of the file is kept. The attribute is found and
 * parsed token-wise (`findRustTestAttribute`), so the same text inside a comment or a raw string
 * blanks nothing.
 *
 * Deliberately fail-closed: `#[cfg(any(test, feature = "x"))]` (or `all(test, …)`) can compile in
 * a production build when the feature is enabled, so blanking it reports a real metric as
 * undefined. That is a false failure, never a false pass, and no such form exists in `proxy/src`
 * today. */
function stripRustTestItems(source) {
  let kept = '';
  let cursor = 0;
  let searchFrom = 0;
  for (;;) {
    const found = findRustTestAttribute(source, searchFrom);
    if (found === null) return kept + source.slice(cursor);
    kept += source.slice(cursor, found.index);
    cursor = endOfRustTestItem(source, found.end);
    searchFrom = cursor;
  }
}

function isEmitted(corpus, name) {
  return (
    corpus.includes(`'${name}'`) || corpus.includes(`"${name}"`) || corpus.includes(`\`${name}\``)
  );
}

/** `_bucket` / `_sum` / `_count` are prom-client histogram suffixes; the literal in the source is
 * the base name. Only strip a documented suffix, never a `_total` (counter) or a plain name. */
function baseMetricName(selector) {
  return selector.replace(/_(bucket|sum|count)$/, '');
}

/** Every metric selector an expression reads.
 *
 * Both strips are required: without them `min by (pod)` reports `by`/`pod` and `by (le)` reports
 * `le`. Everything followed by `(` is a function call (`rate(`, `scalar(`, `histogram_quantile(`,
 * `vector(`), and the remaining keywords are operators/modifiers — what is left selects a series. */
function metricSelectors(expression) {
  let stripped = expression
    // Label matchers: `{state="used"}`, `{pod=~"sardeenz-proxy-.*"}`.
    .replace(/\{[^{}]*\}/g, ' ')
    // Range/subquery selectors: `[10m]`, `[5m:1m]`. Their duration suffixes (`m`, `h`) would
    // otherwise read as metric names — `m` even resolves against any `'m'` literal in the tree.
    .replace(/\[[^\]]*\]/g, ' ')
    // Label lists of grouping modifiers: `by (pod)`, `on(pod)`, `group_left (x)`.
    .replace(new RegExp(`\\b(?:${labelListKeywords.join('|')})\\s*\\([^)]*\\)`, 'g'), ' ');

  const selectors = new Set();
  for (const match of stripped.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    const name = match[0];
    const after = stripped.slice(match.index + name.length);
    // A call, not a series. Checked after optional whitespace so `sum (x)`-style spacing is
    // still recognised as a call; a metric selector never precedes a parenthesised expression.
    if (/^\s*\(/.test(after)) continue;
    if (promqlKeywords.has(name)) continue;
    selectors.add(baseMetricName(name));
  }
  return selectors;
}

/** GitHub-style heading slugs: lowercase, non-alphanumerics dropped, whitespace to `-`. */
function headingSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-');
}

function documentedAnchors() {
  const page = readFileSync(operationsPagePath, 'utf8');
  const slugs = new Set();
  for (const line of page.split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) slugs.add(headingSlug(heading[1]));
  }
  return slugs;
}

function main() {
  let options;
  try {
    options = parseArguments(argv.slice(2));
  } catch (err) {
    error(`verify-prometheus-rules: ${err.message}`);
    error(usage);
    exit(1);
  }

  if (options.help) {
    log(usage);
    return;
  }

  const failures = [];

  let document;
  try {
    document = parseYaml(readFileSync(options.rules, 'utf8'));
  } catch (err) {
    error(`verify-prometheus-rules: cannot read or parse ${options.rules}: ${err.message}`);
    exit(1);
  }

  if (document === null || typeof document !== 'object') {
    error(`verify-prometheus-rules: ${options.rules} does not parse to a YAML document`);
    exit(1);
  }
  if (document.kind !== 'PrometheusRule') {
    failures.push(`manifest kind is ${JSON.stringify(document.kind)}, expected "PrometheusRule"`);
  }

  const groups = document.spec?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    // Loud, never silent: an empty extraction would make `promtool check rules` pass on nothing.
    error(
      `verify-prometheus-rules: ${options.rules} has no spec.groups (or an empty one) — ` +
        'nothing would be checked',
    );
    exit(1);
  }

  const rules = groups.flatMap((group, groupIndex) => {
    const groupRules = group?.rules;
    if (!Array.isArray(groupRules) || groupRules.length === 0) {
      failures.push(`group #${groupIndex} (${JSON.stringify(group?.name)}) has no rules`);
      return [];
    }
    return groupRules.map((rule, ruleIndex) => ({
      rule,
      where: `group ${JSON.stringify(group.name)} rule #${ruleIndex}`,
    }));
  });

  if (rules.length === 0) {
    error(`verify-prometheus-rules: ${options.rules} contains no rules — refusing to pass`);
    exit(1);
  }

  const corpus = buildEmissionCorpus(options.sourceRoot);
  const pageAnchors = documentedAnchors();
  const allSelectors = new Set();

  for (const { rule, where } of rules) {
    const name = typeof rule?.alert === 'string' ? rule.alert : '<unnamed>';
    const label = `${name} (${where})`;

    if (typeof rule?.alert !== 'string' || rule.alert.trim() === '') {
      failures.push(`${label}: missing alert name`);
    }
    const expression = rule?.expr;
    if (typeof expression !== 'string' || expression.trim() === '') {
      failures.push(`${label}: missing expr`);
      continue;
    }

    const severity = rule.labels?.severity;
    if (severity !== 'critical' && severity !== 'warning') {
      failures.push(
        `${label}: labels.severity must be critical or warning, got ${JSON.stringify(severity)}`,
      );
    }
    const component = rule.labels?.component;
    if (component !== 'proxy' && component !== 'control-plane') {
      failures.push(
        `${label}: labels.component must be proxy or control-plane, got ${JSON.stringify(component)}`,
      );
    }

    const summary = rule.annotations?.summary;
    const description = rule.annotations?.description;
    if (typeof summary !== 'string' || summary.trim() === '') {
      failures.push(`${label}: annotations.summary is required`);
    }
    if (typeof description !== 'string' || description.trim() === '') {
      failures.push(`${label}: annotations.description is required`);
    }

    const runbookUrl = rule.annotations?.runbook_url;
    if (typeof runbookUrl !== 'string' || !runbookUrl.startsWith(`${runbookBase}#`)) {
      failures.push(`${label}: annotations.runbook_url must point at ${runbookBase}#<anchor>`);
    } else {
      const anchor = runbookUrl.slice(`${runbookBase}#`.length);
      if (!anchors.includes(anchor)) {
        failures.push(`${label}: runbook anchor #${anchor} is not one of the fixed #250 anchors`);
      } else if (!pageAnchors.has(anchor)) {
        failures.push(
          `${label}: runbook anchor #${anchor} has no matching heading in docs/usage/operations.md`,
        );
      }
    }

    const selectors = metricSelectors(expression);
    if (selectors.size === 0) {
      failures.push(`${label}: expression selects no metric — nothing to check`);
    }
    for (const selector of selectors) {
      allSelectors.add(selector);
      const clusterProvided =
        clusterProvidedMetrics.has(selector) ||
        clusterProvidedPrefixes.some((prefix) => selector.startsWith(prefix));
      if (!clusterProvided && !isEmitted(corpus, selector)) {
        failures.push(
          `${label}: metric ${selector} is not defined in proxy/src or control-plane/src ` +
            'and is not on the cluster-provided allowlist',
        );
      }
    }

    const leaderOnly = [...selectors].filter((selector) => leaderOnlyMetrics.includes(selector));
    if (leaderOnly.length > 0 && !expression.includes(leaderGateMetric)) {
      failures.push(
        `${label}: reads leader-only gauge(s) ${leaderOnly.join(', ')} without the ` +
          `\`${leaderGateMetric}\` gate — a follower's stale value would be alerted on`,
      );
    }
  }

  if (rules.length !== expectedAlerts) {
    failures.push(
      `expected ${expectedAlerts} alerts, found ${rules.length} — update expectedAlerts when the ` +
        'set changes on purpose',
    );
  }

  if (failures.length > 0) {
    for (const failure of failures) error(`verify-prometheus-rules: ${failure}`);
    error(`verify-prometheus-rules: ${failures.length} failure(s)`);
    exit(1);
  }

  const outDirectory = dirname(options.out);
  mkdirSync(outDirectory, { recursive: true });
  writeFileSync(options.out, stringifyYaml({ groups }), 'utf8');

  log(`verified ${rules.length} alerts, ${allSelectors.size} metrics`);
  log(`rules for promtool: ${options.out}`);
}

main();
