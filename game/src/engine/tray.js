// GPU 0: a tray of brine with a ruler (one GPU's memory), its gauge board, and the ledger.
// The ledger only adds up sizes. Fish are packed from the left edge with no gaps, so the free
// memory is always one stretch at the right end.

import { THREE, G, P, lin, clamp, add, box, cyl, sign, roundRect, F } from './kit.js';
import { GB, TZ, TRAY_GB, TRAY_X, TRAY_L, TRAY_R, WATER } from './world.js';
import { lengthOf } from './models.js';

// ---------- The ledger ----------
export const packed = []; // models in the tray, left to right
const round = (v) => Math.round(v * 1e6) / 1e6; // sizes are tenths: keep the sums clean
export const gb = (v) => String(Math.round(v * 10) / 10); // how a size is written: 4.8, 12
const total = (list) => round(list.reduce((sum, m) => sum + m.size, 0));
export const used = () => total(packed);
export const free = () => round(TRAY_GB - used());
// What the ledger has to find for a model to be awake in the tray. A sleeping one is part paid for.
export function need(m) {
  if (m.place === 'tray') return round(m.full - m.size);
  return m.deployed ? m.size : m.full;
}
export const ledger = { fits: null }; // a level may replace the fitting rule: (model, free) => bool
export const hasRoom = (m) => (ledger.fits ? ledger.fits(m, free()) : need(m) <= free() + 1e-6);
// Where the free stretch starts, as drawn.
export const freeFrom = () => TRAY_L + packed.reduce((sum, m) => sum + lengthOf(m), 0);

const SLOP = 0.42; // how far over an edge a fish may hang and still slide in
// Where a carried model's centre may be when it is lowered: [min, max], or null when it cannot fit.
export function landing(m) {
  if (!hasRoom(m)) return null;
  const half = lengthOf(m) / 2;
  const from = Math.min(freeFrom(), TRAY_R - 2 * half);
  return [from + half, TRAY_R - half];
}
// 'ok', or why not: 'full' (no room at all), 'neighbour' (on top of a fish), 'rim'.
export function check(m, x) {
  const span = landing(m);
  if (!span) return 'full';
  if (x > span[1] + SLOP) return 'rim';
  if (x < span[0] - SLOP) return packed.length ? 'neighbour' : 'rim';
  return 'ok';
}
export const over = (x, len) => x > TRAY_L - len / 2 - 0.2 && x < TRAY_R + len / 2 + 0.2;

export function put(m) {
  m.tray = 0;
  packed.push(m);
}
export function take(m) {
  m.tray = null;
  const i = packed.indexOf(m);
  if (i >= 0) packed.splice(i, 1);
}
export function resetTray(models) {
  packed.length = 0;
  packed.push(...models);
  packTray(1e6);
}
// Slide every fish against the one on its left.
export function packTray(dt) {
  const k = 1 - Math.exp(-dt * 4.5);
  let x = TRAY_L;
  for (const m of packed) {
    const half = lengthOf(m) / 2;
    m.mesh.position.x += (x + half - m.mesh.position.x) * k;
    x += half * 2;
  }
  drawGauge();
}

// ---------- The tray itself ----------
const L = TRAY_GB * GB;
box(L + 0.5, 0.2, 2.7, P.tin, TRAY_X, 0.78, TZ, null, 0.08);
for (const s of [-1, 1]) {
  box(L + 0.5, 0.78, 0.2, P.tin, TRAY_X, 1.22, TZ + s * 1.25, null, 0.08);
  box(0.2, 0.78, 2.7, P.tin, TRAY_X + s * (L / 2 + 0.15), 1.22, TZ, null, 0.08);
  box(L + 0.54, 0.14, 0.24, P.navy, TRAY_X, 1.62, TZ + s * 1.25, null, 0.06);
  box(0.24, 0.14, 2.74, P.navy, TRAY_X + s * (L / 2 + 0.15), 1.62, TZ, null, 0.06);
  for (const z of [-0.9, 0.9]) {
    box(0.3, 0.72, 0.3, P.navy, TRAY_X + s * (L / 2 - 0.55), 0.36, TZ + z, null, 0.08);
  }
}
const water = add(
  new THREE.PlaneGeometry(L + 0.1, 2.3),
  new THREE.MeshStandardMaterial({
    color: lin('#6fb6ee'),
    transparent: true,
    opacity: 0.62,
    roughness: 0.12,
  }),
  TRAY_X,
  WATER,
  TZ,
);
water.rotation.x = -Math.PI / 2;
water.castShadow = false;
export const ripple = () => (water.position.y = WATER + Math.sin(G.T * 1.6) * 0.012);
sign(
  L,
  0.5,
  (g, W, H) => {
    g.fillStyle = P.white;
    g.fillRect(0, 0, W, H);
    g.fillStyle = P.navy;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let i = 0; i <= TRAY_GB; i++) {
      const x = clamp((i * W) / TRAY_GB, 3, W - 3);
      const big = i % 6 === 0;
      g.fillRect(x - (big ? 3 : 1.5), 0, big ? 6 : 3, big ? H * 0.42 : H * 0.24);
      if (big) {
        g.font = F(H * 0.5);
        g.fillText(String(i), clamp(x, 16, W - 20), H * 0.72);
      }
    }
  },
  TRAY_X,
  1.2,
  TZ + 1.36,
);

// The landing outline under a carried fish: mint when it fits, coral when it does not.
export const ghost = add(
  new THREE.PlaneGeometry(1, 0.95),
  new THREE.MeshBasicMaterial({
    color: lin(P.mint),
    transparent: true,
    opacity: 0.6,
    depthWrite: false,
  }),
  0,
  WATER + 0.03,
  TZ,
);
ghost.rotation.x = -Math.PI / 2;
ghost.castShadow = ghost.receiveShadow = false;
ghost.visible = false;

// ---------- Gauge board: memory in use, a cell per gigabyte, awake in blue and asleep in grey ----------
const GX = -2.6;
const GZ = TZ - 1.7;
for (const x of [-1.2, 1.2]) cyl(0.07, 3.8, P.navy, GX + x, 2.85, GZ);
box(3.5, 1.75, 0.14, P.navy, GX, 4.83, GZ, null, 0.06);
export const gaugeExtra = { text: '' }; // a level may add a short note to the board
const gauge = sign(
  3.25,
  1.5,
  (g, W, H) => {
    const awake = total(packed.filter((m) => !m.asleep));
    const asleep = total(packed.filter((m) => m.asleep));
    g.fillStyle = P.white;
    roundRect(g, 0, 0, W, H, 10);
    g.fill();
    g.fillStyle = P.navy;
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    g.font = F(H * 0.18);
    g.fillText('GPU 0', 14, H * 0.16);
    g.textAlign = 'right';
    g.font = F(H * 0.23);
    g.fillText(gb(used()) + ' / ' + TRAY_GB + ' GB', W - 14, H * 0.16, W * 0.58);
    const cell = (W - 28) / TRAY_GB;
    for (let i = 0; i < TRAY_GB; i++) {
      const x = 14 + i * cell + 1.5;
      const w = cell - 3;
      const part = (upTo) => w * clamp(upTo - i, 0, 1);
      g.fillStyle = P.tin;
      g.fillRect(x, H * 0.31, w, H * 0.21);
      g.fillStyle = P.greyD;
      g.fillRect(x, H * 0.31, part(awake + asleep), H * 0.21);
      g.fillStyle = P.blue;
      g.fillRect(x, H * 0.31, part(awake), H * 0.21);
    }
    [
      ['Awake', awake, P.blue],
      ['Asleep', asleep, P.greyD],
    ].forEach(([word, v, colour], i) => {
      const x = i ? W * 0.52 : 14;
      g.fillStyle = colour;
      g.fillRect(x, H * 0.61, H * 0.11, H * 0.11);
      g.fillStyle = P.navy;
      g.textAlign = 'left';
      g.font = F(H * 0.15, 800);
      g.fillText(`${word} ${gb(v)}`.toUpperCase(), x + H * 0.16, H * 0.675);
    });
    g.font = F(H * 0.16, 800);
    g.fillText((gaugeExtra.text || gb(free()) + ' GB free').toUpperCase(), 14, H * 0.88, W - 28);
  },
  GX,
  4.83,
  GZ + 0.08,
);
let drawn = '';
function drawGauge() {
  const key = packed.map((m) => m.key + m.asleep + m.size.toFixed(1)).join() + gaugeExtra.text;
  if (key === drawn) return;
  drawn = key;
  gauge.redraw();
}
