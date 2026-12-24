// Elastic caches (co-location): each language model has a fixed part and a cache of its own that
// grows with the orders it is working on and is given back afterwards. What the models on a tray share
// is its free memory, so one cache's growth leaves less room for the others. Each tray counts for
// itself, and so does each instance of a model. A model without a `fixed` size stays rigid.
//
// A level creates one with `elastic(game, options)` in `setup`, calls `step(dt)` from its `tick`,
// and `open()` to switch co-location on. Until then the tray is as rigid as in every other shift.
// Everything here undoes itself when the level's stage is emptied.

import { THREE, P, lin, clamp, add, box, sign, roundRect, F } from './kit.js';
import { GB, TZ, TRAY_GB, TRAYS, room as floor, trayAt, pantryL } from './world.js';
import { girth } from './actors.js';
import { lengthOf, blueprint, KEEP as KEPT } from './models.js';

const IDLE = 0.5; // GB a model keeps preallocated when it has nothing to do
const KEEP = 1.5; // most it keeps preallocated right after a busy spell
const GROW = 1.6; // GB per second, up and down
const DRY = 0.25; // less room than this and no cache can grow

// options: fixed { B: GB, … } (weights and runtime), perOrder (GB of cache one order needs),
// serve (seconds for an order), slow (seconds for an order that finds no room to grow), queue (true:
// slower still, the more cache the tray's orders lack).
export function elastic(game, { fixed, perOrder, serve, slow, queue = false }) {
  const caches = [];
  let started = 0;
  const trays = TRAYS.slice(0, floor.trays);
  const state = {
    on: false,
    lowest: TRAY_GB, // the least room to grow so far
    caches,
    // By a model's letter, or one instance.
    of: (m) => caches.find((c) => c.m === (typeof m === 'string' ? game.model(m) : m)),
    // Memory no model on that tray holds: what every cache there can still grow into. A model on its
    // way down into the tray already has its place.
    room(n = 0) {
      const { has, busy, x } = game.crane;
      const coming = busy && has && x < pantryL() - 0.7 && trayAt(x) === n ? has.size : 0;
      return Math.max(0, game.free(n) - (has && has.deployed ? 0 : coming));
    },
    // A sleeping model keeps part of its fixed memory and no cache.
    total(part, n = 0) {
      const held = (m) => {
        const c = state.of(m);
        if (!c) return part === 'fixed' ? m.size : 0;
        return m.asleep ? (part === 'fixed' ? c.fixed * KEPT : 0) : c[part];
      };
      return game.packedOn(n).reduce((sum, m) => sum + held(m), 0);
    },
    calm: () => caches.every((c) => c.used < 0.05 && c.pre < IDLE + 0.05),
    // For settings.serveTime: an order that finds no room for its cache takes longer.
    serveTime(m) {
      const n = m.tray || 0;
      if (!state.on || state.room(n) >= DRY) return serve;
      if (!queue) return slow;
      const here = caches.filter((c) => c.m.tray === n);
      const want = here.reduce((sum, c) => sum + c.m.working * perOrder, 0);
      // Orders differ in length: when it gets bad, the short ones still make it.
      const length = 0.8 + 0.2 * (started++ % 3);
      return slow * Math.max(1, length * clamp(want / state.total('used', n), 1, 1.9));
    },
    open() {
      state.on = true;
      for (const c of caches) {
        c.pre = IDLE;
        resize(c);
        // The blueprint shows what a copy will need.
        if (floor.trays > 1) blueprint(c.m.id).slim = c.fixed + IDLE;
      }
      boards.forEach((b) => (b.visible = true));
    },
    step,
  };
  const resize = (c) => game.setSize(c.m, c.fixed + c.used + c.pre, c.fixed * KEPT);
  // Every instance has a cache of its own; one may turn up in the middle of a shift.
  function find() {
    for (const m of game.instances) {
      if (!fixed[m.id] || state.of(m)) continue;
      const c = { m, fixed: fixed[m.id], used: 0, pre: state.on ? IDLE : 0 };
      caches.push(c);
      belt(c);
    }
  }

  function step(dt) {
    find();
    if (state.on) {
      for (const c of caches) {
        if (!c.m.awake) {
          c.used = 0;
          c.pre = IDLE;
        } else flow(c, dt);
        resize(c);
      }
      if (caches.every((c) => c.m.awake)) state.lowest = Math.min(state.lowest, state.room());
      for (const { n } of trays) drawBoard(n);
    }
    caches.forEach(dress);
  }
  function flow(c, dt) {
    const gap = c.m.working * perOrder - c.used;
    if (gap > 0) {
      // Preallocated pages go first, then new ones out of the free memory.
      const want = Math.min(gap, GROW * dt);
      const ready = Math.min(want, Math.max(0, c.pre - IDLE));
      c.pre -= ready;
      const fresh = Math.min(want - ready, state.room(c.m.tray || 0));
      c.used += ready + fresh;
    } else {
      const drop = Math.min(-gap, GROW * dt);
      c.used -= drop;
      const kept = Math.min(drop * 0.5, Math.max(0, KEEP - c.pre));
      c.pre += kept;
      if (!kept) c.pre = Math.max(IDLE, c.pre - GROW * 0.5 * dt);
    }
  }

  // ---------- The fish: a firm front (fixed) with a belt, and a soft belly behind it (cache) ----------
  const soft = new THREE.MeshStandardMaterial({
    color: lin(P.coral),
    transparent: true,
    opacity: 0.8,
    roughness: 0.25,
  });
  function belt(c) {
    c.extra = new THREE.Group();
    c.extra.name = 'elastic';
    c.m.mesh.add(c.extra);
    c.belly = add(new THREE.SphereGeometry(1, 28, 18), soft, 0, 0, 0, c.extra);
    c.belt = add(new THREE.TorusGeometry(1, 0.09, 10, 36), P.navy, 0, 0, 0, c.extra);
    c.belt.rotation.y = Math.PI / 2;
  }
  function dress(c) {
    c.extra.visible = state.on && c.m.awake;
    if (!c.extra.visible) return;
    const L = lengthOf(c.m);
    const s = girth(L);
    const cache = Math.max(0, L - c.fixed * GB);
    const tail = clamp(0.21 * L, 0.24, 0.75) * 0.8;
    const from = -L / 2 + c.fixed * GB - tail; // the belt: the cache's length ends at the tail
    // The sardine's body is an ellipsoid; the belt sits on its skin.
    const nose = -0.485 * L;
    const end = L / 2 - tail;
    const half = (end - nose) / 2;
    const k = (from - (end + nose) / 2) / half;
    const skin = Math.sqrt(Math.max(0.05, 1 - k * k));
    c.belt.position.x = from;
    c.belt.scale.set(0.45 * s * skin, 0.58 * s * skin, 0.6);
    const swell = clamp(cache / 4, 0, 1);
    const wobble = c.m.working ? 1 + Math.sin(game.time * 9 + c.fixed) * 0.03 : 1;
    c.belly.position.set(from + cache / 2, -0.06 * s, 0);
    c.belly.scale.set(
      cache / 2 + 0.06,
      (0.3 + 0.42 * swell) * s * wobble,
      (0.26 + 0.52 * swell) * s * wobble,
    );
  }

  // ---------- The gauge board: fixed, used, preallocated, room to grow ----------
  const boards = trays.map(({ X }) => {
    const board = new THREE.Group();
    // Low enough for its figures to show under the crane's empty claw.
    board.position.set(X + 1.8, 4.34, TZ - 1.58);
    board.visible = false;
    game.stage.add(board);
    box(4.7, 2.75, 0.14, P.navy, 0, 0, 0, board, 0.06);
    return board;
  });
  const KEYS = [
    ['Fixed', P.blue, 'fixed'],
    ['Used', P.coral, 'used'],
    ['Preallocated', P.blueL, 'pre'],
    ['Room to grow', P.mint, 'room'],
  ];
  const gigs = (n) => {
    const v = KEYS.slice(0, 3).map(([, , part]) => state.total(part, n));
    v.push(Math.max(0, TRAY_GB - v[0] - v[1] - v[2]));
    return v;
  };
  const declared = (n) => game.packedOn(n).reduce((sum, m) => sum + m.gb, 0);
  const faces = boards.map((board, n) =>
    sign(
      4.46,
      2.51,
      (g, W, H) => {
        const v = gigs(n);
        g.fillStyle = P.white;
        roundRect(g, 0, 0, W, H, 10);
        g.fill();
        g.textBaseline = 'middle';
        g.fillStyle = P.navy;
        g.textAlign = 'left';
        g.font = F(H * 0.17);
        g.fillText('GPU ' + n, 14, H * 0.12);
        g.font = F(H * 0.1, 800);
        g.fillText('DECLARED ' + declared(n) + ' GB', 14, H * 0.3, W * 0.5);
        g.textAlign = 'right';
        g.font = F(H * 0.17);
        g.fillText('24 GB', W - 14, H * 0.12);
        let x = 14;
        KEYS.forEach(([name, colour], i) => {
          const w = (v[i] / TRAY_GB) * (W - 28);
          g.fillStyle = colour;
          g.fillRect(x, H * 0.4, w, H * 0.17);
          x += w;
          const cx = i % 2 ? W * 0.51 : 14;
          const cy = H * (i < 2 ? 0.7 : 0.88);
          g.fillRect(cx, cy - H * 0.055, H * 0.1, H * 0.1);
          g.fillStyle = P.navy;
          g.textAlign = 'left';
          g.font = F(H * 0.11, 800);
          g.fillText(
            name.toUpperCase(),
            cx + H * 0.13,
            cy,
            W * (i % 2 ? (v[i] < 9.95 ? 0.25 : 0.2) : 0.22),
          );
          g.textAlign = 'right';
          g.font = F(H * 0.13);
          g.fillText(v[i].toFixed(i || v[i] % 1 ? 1 : 0), i % 2 ? W - 14 : W * 0.465, cy);
        });
      },
      0,
      0,
      0.08,
      0,
      board,
    ),
  );
  const drawn = [];
  function drawBoard(n) {
    const key = gigs(n)
      .map((v) => v.toFixed(1))
      .concat(declared(n))
      .join();
    if (key === drawn[n]) return;
    drawn[n] = key;
    faces[n].redraw();
  }
  find();

  // The fish outlive the shift, so take the belts off when the stage is emptied.
  boards[0].addEventListener('removed', () => caches.forEach((c) => c.m.mesh.remove(c.extra)));
  return state;
}
