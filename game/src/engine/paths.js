// Walking routes around the furniture, for the demo bot and the test. A* on a coarse grid of the
// floor, then straightened wherever the walker can see the next corner.

import { RX, RN, RS, WING, solids, eastX } from './world.js';
import { PLAYER_R } from './player.js';

const S = 0.4; // cell size
const NX = Math.floor((2 * RX + WING) / S); // the wide room; what lies outside a small one is blocked
const NZ = Math.floor((RS - RN) / S);
const cx = (i) => -RX + (i + 0.5) * S;
const cz = (j) => RN + (j + 0.5) * S;
const PAD = PLAYER_R + 0.08;

const blocked = (x, z) =>
  x < -RX + PAD + 0.3 ||
  x > eastX() - PAD - 0.3 ||
  z < RN + PAD + 0.3 ||
  z > RS - PAD - 0.2 ||
  solids.some((b) => x > b[0] - PAD && x < b[1] + PAD && z > b[2] - PAD && z < b[3] + PAD);

function clear(a, b) {
  const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.15);
  for (let i = 1; i < n; i++) {
    const k = i / n;
    if (blocked(a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k)) return false;
  }
  return true;
}
function nearestCell(x, z) {
  let best = 0;
  let bestD = 1e9;
  for (let j = 0; j < NZ; j++) {
    for (let i = 0; i < NX; i++) {
      const d = (cx(i) - x) ** 2 + (cz(j) - z) ** 2;
      if (d < bestD && !blocked(cx(i), cz(j))) {
        bestD = d;
        best = j * NX + i;
      }
    }
  }
  return best;
}

// Waypoints [[x, z], ...] from one spot to another; the last one is the goal itself.
export function route(from, to) {
  if (clear(from, to)) return [to];
  const start = nearestCell(from[0], from[1]);
  const goal = nearestCell(to[0], to[1]);
  const gi = goal % NX;
  const gj = Math.floor(goal / NX);
  const cost = new Map([[start, 0]]);
  const came = new Map();
  const open = [[0, start]];
  while (open.length) {
    let b = 0;
    for (let i = 1; i < open.length; i++) if (open[i][0] < open[b][0]) b = i;
    const [, at] = open.splice(b, 1)[0];
    if (at === goal) break;
    const i = at % NX;
    const j = Math.floor(at / NX);
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const ni = i + di;
        const nj = j + dj;
        if ((!di && !dj) || ni < 0 || nj < 0 || ni >= NX || nj >= NZ) continue;
        if (blocked(cx(ni), cz(nj)) || blocked(cx(ni), cz(j)) || blocked(cx(i), cz(nj))) continue;
        const next = nj * NX + ni;
        const c = cost.get(at) + Math.hypot(di, dj);
        if (c >= (cost.has(next) ? cost.get(next) : 1e9)) continue;
        cost.set(next, c);
        came.set(next, at);
        open.push([c + Math.hypot(ni - gi, nj - gj), next]);
      }
    }
  }
  const cells = [to];
  for (let at = goal; at !== undefined && at !== start; at = came.get(at)) {
    cells.unshift([cx(at % NX), cz(Math.floor(at / NX))]);
  }
  const out = [];
  let here = from;
  for (let i = 0; i < cells.length;) {
    let far = i;
    for (let k = cells.length - 1; k > i; k--) {
      if (clear(here, cells[k])) {
        far = k;
        break;
      }
    }
    out.push(cells[far]);
    here = cells[far];
    i = far + 1;
  }
  return out;
}
