// Headless playthrough of the cannery game. Proves a level can be finished, two ways:
//   1. the demo bot completes it unaided;
//   2. a keyboard-driven run completes it after making both classic mistakes
//      (wrong engine crate, fish dropped on the tray rim).
//
// Usage:  node tests/playthrough.mjs [--shots <dir>]
// Needs:  playwright (npm i, or a global install on NODE_PATH) and a Chromium/Chrome.
//         CHROME_PATH   use this browser binary instead of Playwright's own
//         THREE_MIN_JS  local three.min.js (r128) to serve in place of the CDN copy;
//                       defaults to node_modules/three/build/three.min.js
// The game never needs a build step: this script serves game/ as static files.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const SHOTS = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
const THREE_JS =
  process.env.THREE_MIN_JS || path.join(ROOT, 'node_modules/three/build/three.min.js');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

if (!fs.existsSync(THREE_JS)) {
  console.error('three.min.js (r128) not found at ' + THREE_JS + '. Set THREE_MIN_JS.');
  process.exit(2);
}
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(ROOT, rel === '/' ? 'index.html' : rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const URL_BASE = 'http://127.0.0.1:' + server.address().port + '/';

const failures = [];
const check = (ok, what) => {
  console.log((ok ? '  ok   ' : '  FAIL ') + what);
  if (!ok) failures.push(what);
};

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  args: [
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
    '--no-sandbox',
  ],
});

async function open(width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.includes('three.min.js')) return route.fulfill({ path: THREE_JS });
    if (url.startsWith(URL_BASE)) return route.continue();
    return route.abort(); // fonts and anything else off-site
  });
  await page.addInitScript(() => {
    window.__manual = true;
  });
  await page.goto(URL_BASE);
  await page.waitForFunction(() => window.__game, null, { timeout: 15000 });
  // Step the game clock without drawing, then draw one frame.
  const adv = (seconds) =>
    page.evaluate((s) => {
      window.__skipRender = true;
      for (let i = 0; i < Math.round(s * 30); i++) window.__game.frame(1 / 30);
      window.__skipRender = false;
      window.__game.frame(0);
    }, seconds);
  const get = (expr) =>
    page.evaluate('(() => { const g = window.__game; return ' + expr + '; })()');
  const shot = async (name) => {
    if (SHOTS)
      await page.screenshot({ path: path.join(SHOTS, name + '.jpg'), type: 'jpeg', quality: 82 });
  };
  return { page, errors, adv, get, shot };
}

// ---------- 1. The demo finishes the level, at phone-landscape size ----------
console.log('Demo run (844x390)');
{
  const { page, errors, adv, get, shot } = await open(844, 390);
  await adv(0.5);
  await shot('demo-00-title');
  await page.evaluate(() => window.__game.begin(true));
  const seen = new Set();
  let t = 0;
  while (t < 120) {
    await adv(0.5);
    t += 0.5;
    const where = await get("g.G.stage + '-' + g.G.mode");
    if (!seen.has(where)) {
      seen.add(where);
      await adv(1.2);
      t += 1.2;
      await shot('demo-' + String(seen.size).padStart(2, '0') + '-' + where);
    }
    if (where.startsWith('done')) break;
  }
  check(
    (await get('g.G.stage')) === 'done',
    'demo reaches the end card (' + t.toFixed(0) + ' s of game time)',
  );
  check((await get('g.G.quest')) === 4, 'all four objectives ticked');
  check((await get('g.G.bonks')) === 0, 'the demo makes no fumbles');
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors[0] : ''));
  await page.close();
}

// ---------- 2. Played by keyboard, mistakes included, at desktop size ----------
console.log('Keyboard run with mistakes (1280x720)');
{
  const { page, errors, adv, get, shot } = await open(1280, 720);
  await page.click('#play');
  await adv(0.3);
  const walkTo = async (x, z) => {
    for (let i = 0; i < 12 * 30; i++) {
      const arrived = await page.evaluate(
        ([gx, gz]) => {
          const g = window.__game;
          const p = g.player.position;
          const dx = gx - p.x;
          const dz = gz - p.z;
          const k = g.keys;
          if (Math.hypot(dx, dz) < 0.3) {
            k.KeyA = k.KeyD = k.KeyW = k.KeyS = false;
            return true;
          }
          k.KeyA = dx < -0.15;
          k.KeyD = dx > 0.15;
          k.KeyW = dz < -0.15;
          k.KeyS = dz > 0.15;
          window.__skipRender = true;
          g.frame(1 / 30);
          window.__skipRender = false;
          return false;
        },
        [x, z],
      );
      if (arrived) return true;
    }
    return false;
  };
  const driveUntil = async (key, test) => {
    await page.evaluate((k) => (window.__game.keys[k] = true), key);
    for (let i = 0; i < 300; i++) {
      await adv(1 / 30);
      if (await get(test)) break;
    }
    await page.evaluate((k) => (window.__game.keys[k] = false), key);
  };
  const act = () => page.keyboard.press('Space');

  check(await walkTo(-10.4, -1.2), 'walk to the MLServer crate');
  await act();
  await adv(0.6);
  check((await get('g.G.carry && g.G.carry.name')) === 'MLServer', 'pick up the wrong crate');
  await shot('keys-01-wrong-crate');
  await walkTo(-5.5, -1.15);
  await act();
  await adv(1.2);
  check(
    (await get('g.G.stage')) === 'getEngine' && (await get('g.G.bonks')) === 1,
    'the engine bay rejects it',
  );
  await walkTo(-10.4, -3.2);
  await act();
  await adv(0.5);
  await walkTo(-5.5, -1.15);
  await act();
  await adv(1.5);
  check((await get('g.G.stage')) === 'toConsole', 'vLLM crate installs');
  await shot('keys-02-installed');
  check(await walkTo(6.2, 2.05), 'walk to the crane console');
  await act();
  await adv(1.5);
  check((await get('g.G.mode')) === 'crane', 'take the crane controls');
  await driveUntil('KeyD', 'g.loadX() > 7.9');
  await adv(1.6);
  await act();
  await adv(2.4);
  check((await get('g.G.stage')) === 'lower', 'grab the fish');
  await shot('keys-03-hooked');
  await driveUntil('KeyA', 'g.loadX() < 3.9');
  await adv(2);
  check((await get('g.fits()')) === false, 'stopping short leaves the fish over the rim');
  await act();
  await adv(1.7);
  check(
    (await get('g.G.bonks')) === 2 && (await get('g.G.stage')) === 'lower',
    'lowering there bounces off the rim',
  );
  await shot('keys-04-bonk');
  await driveUntil('KeyA', 'g.loadX() < 1.4');
  await adv(2.2);
  check((await get('g.fits()')) === true, 'over the tray, the outline says it fits');
  await act();
  await adv(1.5);
  await shot('keys-05-splash');
  await adv(9);
  check(
    (await get('g.G.stage')) === 'toDesk' && (await get('g.G.fishState')) === 'awake',
    'fish lands, wakes, and an order arrives',
  );
  await shot('keys-06-awake');
  await walkTo(-6.8, 0.3);
  check(await walkTo(-7.4, -5.2), 'walk to the dispatch desk');
  await adv(0.3);
  await act();
  await adv(1.9);
  await shot('keys-07-tube');
  await adv(9.5);
  check((await get('g.G.stage')) === 'done', 'order served, end card shown');
  await shot('keys-08-end');
  check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors[0] : ''));
  await page.close();
}

await browser.close();
server.close();
if (failures.length) {
  console.error('\n' + failures.length + ' check(s) failed.');
  process.exit(1);
}
console.log('\nAll checks passed.');
