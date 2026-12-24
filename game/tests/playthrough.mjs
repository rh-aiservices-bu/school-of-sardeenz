// Headless playthrough of the cannery game. Every built shift has a file in tests/shifts/ that
// proves it can be finished two ways: by the demo bot, unaided and without a fumble, and by
// keyboard, making the shift's mistakes on purpose.
//
// Usage:  node tests/playthrough.mjs [--shift N | --engine] [--shots <dir>]
// Needs:  playwright (npm i, or a global install on NODE_PATH) and a Chromium/Chrome.
//         CHROME_PATH   use this browser binary instead of Playwright's own
//         THREE_MIN_JS  local three.min.js (r128) to serve in place of the CDN copy;
//                       defaults to node_modules/three/build/three.min.js
// tests/engine.mjs checks what no built shift uses yet (parking, 503s, sizes, the crane's hooks); it
// runs first when no shift is named, or alone with --engine.
// The game never needs a build step: the harness serves game/ as static files.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const shots = option('--shots');
const only = option('--shift');
const threeJs =
  process.env.THREE_MIN_JS || path.join(HERE, '../node_modules/three/build/three.min.js');

if (!fs.existsSync(threeJs)) {
  console.error('three.min.js (r128) not found at ' + threeJs + '. Set THREE_MIN_JS.');
  process.exit(2);
}
if (shots) fs.mkdirSync(shots, { recursive: true });
const files = args.includes('--engine')
  ? ['../engine.mjs']
  : fs
      .readdirSync(path.join(HERE, 'shifts'))
      .filter((f) => /^shift\d+\.mjs$/.test(f) && (!only || f === `shift${only}.mjs`))
      .sort();
if (!files.length) {
  console.error('No test for shift ' + only + '.');
  process.exit(2);
}

if (!only && !args.includes('--engine')) files.unshift('../engine.mjs');

const t = await launch({ shots, threeJs });
for (const file of files) {
  const { default: test } = await import('./shifts/' + file);
  try {
    await test(t);
  } catch (e) {
    t.check(false, file + ' stopped: ' + e.message);
  }
}
await t.close();
if (t.failures.length) {
  console.error('\n' + t.failures.length + ' check(s) failed.');
  process.exit(1);
}
console.log('\nAll checks passed.');
