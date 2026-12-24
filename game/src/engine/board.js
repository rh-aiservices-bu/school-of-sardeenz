// Departures board: the routing map. One row per model in the level. With two trays the status has a
// column for each GPU, and a coral dot marks the instance that gets the model's orders.

import { G, P, box, sign, roundRect, F } from './kit.js';
import { RN, east, room } from './world.js';
import { instances, models, status, oldest } from './models.js';
import { engineOf } from './bay.js';

export const boardOpts = { clocks: false }; // clocks: mark the awake model asked for longest ago
const X = 3.9;
const LOOK = {
  'ON SHELF': [P.blueL, P.navy],
  LOADING: [P.sun, P.navy],
  AWAKE: [P.blue, P.white],
  ASLEEP: [P.grey, P.navy],
  DRAINING: [P.pale, P.navy], // its orders go to another instance now
};
// The instance of a model on one tray, if there is one.
const on = (m, tray) => instances.find((i) => i.id === m.id && i.tray === tray);

export function age(m) {
  if (m.lastAsked === null) return 'never';
  const s = Math.max(0, Math.floor(G.T - m.lastAsked));
  return s < 2 ? 'now' : s < 60 ? s + ' s ago' : Math.floor(s / 60) + ' min ago';
}

box(5.9, 3.1, 0.16, P.navy, X, 4.75, RN + 0.06, east, 0.08);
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
    const wide = room.trays > 1;
    const cols = wide
      ? [16, W * 0.15, W * 0.33, W * 0.56, W * 0.795]
      : [16, W * 0.17, W * 0.42, W * 0.7];
    const last = cols.length - 1;
    const pillW = wide ? W * 0.21 : W * 0.22;
    g.font = F(H * 0.066, 700);
    g.fillStyle = P.blueL;
    const heads = wide ? ['GPU 0', 'GPU 1'] : ['STATUS'];
    ['MODEL', 'ENGINE', ...heads, wide ? 'ASKED' : 'LAST ASKED'].forEach((t, i) =>
      g.fillText(t, cols[i], H * 0.24, wide && !i ? W * 0.1 : undefined),
    );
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
      g.fillText(engineOf(m), cols[1], mid, W * 0.17);
      const pill = (i, x) => {
        if (!i) return;
        const st = status(i);
        g.fillStyle = LOOK[st][0];
        roundRect(g, x, y + 4, pillW, rowH - 13, 7);
        g.fill();
        g.fillStyle = LOOK[st][1];
        g.textAlign = 'center';
        const dot = wide && i === m && i.awake;
        g.fillText(st, x + pillW / 2 + (dot ? 9 : 0), mid, pillW - (dot ? 34 : 12));
        if (!dot) return;
        g.fillStyle = P.coral;
        g.beginPath();
        g.arc(x + 15, mid - 2, 7, 0, 7);
        g.fill();
      };
      if (!wide) pill(m, cols[2]);
      else if (m.deployed) [0, 1].forEach((n) => pill(on(m, n), cols[2 + n]));
      else pill(m, cols[2]);
      if (m === old) {
        g.fillStyle = P.sun;
        roundRect(g, cols[last] - 8, y + 4, W - 10 - cols[last], rowH - 13, 7);
        g.fill();
      }
      g.textAlign = 'left';
      g.fillStyle = m === old ? P.navy : P.cream;
      g.fillText(age(m), cols[last], mid, wide ? W * 0.18 : W * 0.27);
    }
  },
  X,
  4.75,
  RN + 0.15,
  0,
  east,
);
let drawn = '';
export function drawBoard() {
  const old = boardOpts.clocks ? oldest() : null;
  const key =
    room.trays +
    models()
      .map((m) => m.id + engineOf(m) + status(m) + age(m) + m.key)
      .join() +
    '|' +
    (room.trays > 1 ? instances.map((i) => i.key + i.tray + status(i)).join() : '') +
    (old ? old.id : '');
  if (key === drawn) return;
  drawn = key;
  board.redraw();
}
