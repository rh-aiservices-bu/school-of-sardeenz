// Shared by every shift's test: a static server, a headless browser, and a player with a keyboard.
// The game clock is stepped with drawing switched off; only captured frames are rendered.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

export const PHONE = [844, 390];
export const PORTRAIT = [390, 844];
export const DESKTOP = [1280, 720];

export async function launch({ shots, threeJs }) {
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
  const base = 'http://127.0.0.1:' + server.address().port + '/';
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
  const failures = [];
  const check = (ok, what) => {
    console.log((ok ? '  ok   ' : '  FAIL ') + what);
    if (!ok) failures.push(what);
  };

  // Opens the game at a size. Everything a test needs is on the object it returns.
  async function open([width, height], prefix) {
    const touch = width !== DESKTOP[0]; // phones get the touch HUD
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: touch,
      isMobile: touch,
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => {
      if (m.type() === 'error' && !m.text().includes('ERR_FAILED')) errors.push(m.text());
    });
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.includes('three.min.js')) return route.fulfill({ path: threeJs });
      if (url.startsWith(base)) return route.continue();
      return route.abort(); // fonts and anything else off-site
    });
    await page.addInitScript(() => {
      window.__manual = true;
    });
    await page.goto(base);
    await page
      .waitForFunction(() => window.__game, null, { timeout: 15000 })
      .catch(() => {
        throw new Error('the game did not start: ' + errors.join(' | '));
      });

    // Evaluate an expression with `g` (window.__game) and `game` (the level API) in scope.
    const get = (expr) =>
      page.evaluate('(() => { const g = window.__game, game = g.game; return ' + expr + '; })()');
    // Step the clock without drawing.
    const adv = (seconds) =>
      page.evaluate((s) => {
        window.__skipRender = true;
        for (let i = 0; i < Math.round(s * 30); i++) window.__game.frame(1 / 30);
        window.__skipRender = false;
      }, seconds);
    // Step until an expression holds; false when it takes longer than `limit` game seconds.
    const until = (expr, limit = 20) =>
      page.evaluate(
        ([source, n]) => {
          const g = window.__game;
          const test = new Function('g', 'game', 'return ' + source);
          window.__skipRender = true;
          let ok = false;
          for (let i = 0; i < n && !(ok = !!test(g, g.game)); i++) g.frame(1 / 30);
          window.__skipRender = false;
          return ok;
        },
        [expr, limit * 30],
      );
    const shot = async (name) => {
      if (!shots) return;
      await page.evaluate(() => window.__game.frame(0));
      const file = path.join(shots, prefix + '-' + name + '.jpg');
      await page.screenshot({ path: file, type: 'jpeg', quality: 82 });
    };

    // ---------- A player at the keyboard ----------
    // Walk to a named spot or [x, z] with WASD, around the furniture.
    const walkTo = (to) =>
      page.evaluate((where) => {
        const g = window.__game;
        const p = g.player.position;
        const s = Array.isArray(where) ? where : [g.spot(where).x, g.spot(where).z];
        const path = g.route([p.x, p.z], s);
        const k = g.keys;
        window.__skipRender = true;
        for (let i = 0; i < 25 * 30 && path.length; i++) {
          const dx = path[0][0] - p.x;
          const dz = path[0][1] - p.z;
          if (Math.hypot(dx, dz) < 0.3) path.shift();
          k.KeyA = dx < -0.12;
          k.KeyD = dx > 0.12;
          k.KeyW = dz < -0.12;
          k.KeyS = dz > 0.12;
          g.frame(1 / 30);
        }
        k.KeyA = k.KeyD = k.KeyW = k.KeyS = false;
        for (let i = 0; i < 6; i++) g.frame(1 / 30);
        window.__skipRender = false;
        return path.length === 0;
      }, to);
    // Drive the crane with A and D until the load hangs still over x (a number, or an expression).
    const driveTo = async (x) => {
      const goal = typeof x === 'number' ? x : await get(x);
      return page.evaluate((to) => {
        const g = window.__game;
        const k = g.keys;
        const c = g.crane;
        window.__skipRender = true;
        let still = 0;
        for (let i = 0; i < 25 * 30 && still < 12; i++) {
          const err = to - (c.x + c.v * 0.22); // let go early: it coasts
          k.KeyA = err < -0.12;
          k.KeyD = err > 0.12;
          g.frame(1 / 30);
          const calm = Math.abs(to - g.loadX()) < 0.25 && Math.abs(c.th) < 0.05;
          still = calm && Math.abs(c.v) < 0.2 ? still + 1 : 0;
        }
        k.KeyA = k.KeyD = false;
        window.__skipRender = false;
        return still >= 12;
      }, goal);
    };
    const act = () => page.keyboard.press('Space');
    const back = () => page.keyboard.press('KeyQ');
    // Whole crane jobs, for the parts of a run that are not under test.
    // Lift a copy off a blueprint.
    const grab = async (id) => {
      await driveTo(`game.model('${id}').berth`);
      await act();
      return until(`game.crane.has && game.crane.has.id === '${id}' && !game.crane.busy`, 5);
    };
    // Pat a model in the tray: asleep, or awake. A busy one finishes its orders first.
    const pat = async (id, state) => {
      await adv(1); // the tray may still be closing up
      await driveTo(`game.model('${id}').mesh.position.x`);
      await act();
      return until(`game.model('${id}').${state} && !game.crane.busy`, state === 'awake' ? 5 : 25);
    };
    const sleep = (id) => pat(id, 'asleep');
    const wake = (id) => pat(id, 'awake');
    // `tray`: which GPU.
    const lower = async (tray = 0) => {
      const id = await get('game.crane.has.id');
      await driveTo(
        `(() => { const s = g.landing(game.crane.has, ${tray}); return s ? (s[0] + s[1]) / 2 : -4.4; })()`,
      );
      await act();
      const there = `game.instances.some((m) => m.id === '${id}' && m.tray === ${tray} && m.awake)`;
      return until(`${there} && !game.crane.busy`, 8);
    };
    // Take out the instance on that tray; a busy one finishes its orders first.
    const remove = async (id, tray) => {
      const it = `game.instances.find((m) => m.id === '${id}' && m.tray === ${tray})`;
      await driveTo(it + '.mesh.position.x');
      await act();
      return until(`!${it} && !game.crane.busy`, 30);
    };
    const shelve = async () => {
      const id = await get('game.crane.has.id');
      await driveTo('game.crane.has.berth');
      await act();
      return until(`game.model('${id}').place === 'shelf' && !game.crane.busy`, 6);
    };
    const noErrors = () =>
      check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors[0] : ''));
    return {
      page,
      errors,
      noErrors,
      get,
      adv,
      until,
      shot,
      walkTo,
      driveTo,
      act,
      back,
      grab,
      sleep,
      wake,
      lower,
      remove,
      shelve,
      check,
      close: () => page.close(),
    };
  }

  // The demo bot plays a shift unaided. `limit`: game seconds; `fumbles`: how many are expected.
  async function demo(id, { limit = 180, size = PHONE, every = true, after } = {}) {
    const name = size === PORTRAIT ? 'portrait' : 'demo';
    console.log(`Shift ${id}: demo (${size.join('x')})`);
    const t = await open(size, `s${id}-${name}`);
    await t.page.evaluate((n) => window.__game.begin(n, true), id);
    let last = '';
    let n = 0;
    let time = 0;
    while (time < limit) {
      await t.adv(0.5);
      time += 0.5;
      const at = await t.get("game.step + '-' + game.mode + (game.crane.has ? '-carry' : '')");
      if (at !== last) {
        last = at;
        if (every) {
          await t.adv(1);
          time += 1;
          await t.shot(String(++n).padStart(2, '0') + '-step' + at);
        }
      }
      if ((await t.get('game.mode')) === 'done') break;
    }
    check((await t.get('game.mode')) === 'done', `the demo reaches the end card (${time} s)`);
    const left = await t.page.locator('#ql li:not(.ok)').count();
    check(left === 0, 'every quest is ticked');
    check((await t.get('game.fumbles')) === 0, 'the demo makes no fumbles');
    // The whole card can be read, with its buttons in reach.
    const card = await t.page.evaluate(() => {
      const body = document.getElementById('end-body');
      const row = document.querySelector('#end .row').getBoundingClientRect();
      body.scrollTop = 1e6;
      const last = [...body.children].filter((e) => e.offsetHeight && e.textContent).pop();
      const end = last.getBoundingClientRect().bottom;
      body.scrollTop = 0;
      return row.bottom <= window.innerHeight && end <= row.top + 1;
    });
    check(card, 'the end card scrolls to its last line above the buttons');
    if (after) await after(t);
    t.noErrors();
    if (every) await t.shot('end');
    await t.close();
  }
  // Start a shift by hand, from the title card.
  async function play(id, size = DESKTOP) {
    console.log(`Shift ${id}: keyboard run with mistakes (${size.join('x')})`);
    const t = await open(size, `s${id}-keys`);
    await t.adv(0.3);
    await t.page.click(`[data-shift="${id}"]`);
    await t.shot('00-title');
    await t.page.click('#play');
    await t.adv(0.3);
    return t;
  }
  const close = async () => {
    await browser.close();
    server.close();
  };
  return { open, demo, play, check, failures, close, PHONE, PORTRAIT, DESKTOP };
}
