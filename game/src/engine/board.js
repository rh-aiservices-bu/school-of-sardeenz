// Departures board: the routing map. One row per model in the level.

import { G, P, box, sign, roundRect, F } from './kit.js';
import { RN } from './world.js';
import { models, status, oldest } from './models.js';
import { engineOf } from './bay.js';

export const boardOpts = { clocks: false }; // clocks: mark the awake model asked for longest ago
const X = 3.9;
const LOOK = {
  'ON SHELF': [P.blueL, P.navy],
  LOADING: [P.sun, P.navy],
  AWAKE: [P.blue, P.white],
  ASLEEP: [P.grey, P.navy],
};

export function age(m) {
  if (m.lastAsked === null) return 'never';
  const s = Math.max(0, Math.floor(G.T - m.lastAsked));
  return s < 2 ? 'now' : s < 60 ? s + ' s ago' : Math.floor(s / 60) + ' min ago';
}

box(5.9, 3.1, 0.16, P.navy, X, 4.75, RN + 0.06, null, 0.08);
const board = sign(
  5.6,
  2.8,
  (g, W, H) => {
    g.fillStyle = '#0d335c';
    g.fillRect(0, 0, W, H);
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    g.fillStyle = P.cream;
    g.font = F(H * 0.13);
    g.fillText('DEPARTURES', 16, H * 0.1);
    const cols = [16, W * 0.17, W * 0.42, W * 0.7];
    g.font = F(H * 0.066, 700);
    g.fillStyle = P.blueL;
    ['MODEL', 'ENGINE', 'STATUS', 'LAST ASKED'].forEach((t, i) => g.fillText(t, cols[i], H * 0.24));
    const rowH = H * 0.138;
    const cast = models();
    const old = boardOpts.clocks ? oldest() : null;
    for (let i = 0; i < 5; i++) {
      const y = H * 0.3 + i * rowH;
      const m = cast[i];
      g.fillStyle = m ? '#17477a' : 'rgba(255,254,218,.10)';
      g.fillRect(10, y, W - 20, rowH - 5);
      if (!m) continue;
      const mid = y + rowH / 2;
      g.textAlign = 'left';
      g.fillStyle = P.cream;
      g.font = F(H * 0.11);
      g.fillText(m.id, 24, mid);
      g.font = F(H * 0.09);
      g.fillText(engineOf(m), cols[1], mid);
      const st = status(m);
      g.fillStyle = LOOK[st][0];
      roundRect(g, cols[2], y + 4, W * 0.22, rowH - 13, 7);
      g.fill();
      g.fillStyle = LOOK[st][1];
      g.textAlign = 'center';
      g.fillText(st, cols[2] + W * 0.11, mid, W * 0.2);
      if (m === old) {
        g.fillStyle = P.sun;
        roundRect(g, cols[3] - 8, y + 4, W * 0.28, rowH - 13, 7);
        g.fill();
      }
      g.textAlign = 'left';
      g.fillStyle = m === old ? P.navy : P.cream;
      g.fillText(age(m), cols[3], mid, W * 0.27);
    }
  },
  X,
  4.75,
  RN + 0.15,
);
let drawn = '';
export function drawBoard() {
  const old = boardOpts.clocks ? oldest() : null;
  const key =
    models()
      .map((m) => m.id + engineOf(m) + status(m) + age(m))
      .join() +
    '|' +
    (old ? old.id : '');
  if (key === drawn) return;
  drawn = key;
  board.redraw();
}
