// The scene of Shifts 7 and 8: two trays with co-location on, three language models sharing GPU 0, two
// small models with plenty of room on GPU 1, and orders that keep coming.

import { elastic } from '../engine/elastic.js';
import { rebalancer } from '../engine/rebalancer.js';
import { rebalancingBoard, modeSwitch } from '../engine/rebalancing.js';
import { home } from '../engine/crane.js';

export const CAST = [
  { id: 'B', at: 'tray' },
  { id: 'C', at: 'tray' },
  { id: 'D', at: 'tray' },
  { id: 'E', at: 'tray', tray: 1 },
  { id: 'P', at: 'tray', tray: 1 },
];
export const ENGINES = ['vLLM', 'MLServer'];
export const SETTINGS = { patience: 20, hangUp: 16, counters: true, tickets: true };

// Orders that come in as long as the stream runs: `rates` is orders per second for each model.
export function traffic(game) {
  const due = {};
  const state = {
    rates: {},
    sent: 0,
    set(rates) {
      // The first order of a new stream comes soon, those of different models apart.
      Object.keys(rates).forEach((id, i) => {
        if (!state.rates[id]) due[id] = 0.8 - i * 0.35;
      });
      state.rates = rates;
    },
    step(dt) {
      for (const [id, rate] of Object.entries(state.rates)) {
        due[id] += dt * rate;
        if (due[id] < 1) continue;
        due[id] -= 1;
        state.sent++;
        game.sendOrder(id);
      }
    },
  };
  return state;
}

// Builds the scene. `rebalance`: the rebalancer's options; `maySwitch`: whether the player may use the
// mode switch now.
export function build(game, { rebalance, maySwitch } = {}) {
  const cache = elastic(game, {
    fixed: { B: 6, C: 4, D: 4 },
    perOrder: 1.4,
    serve: 5,
    slow: 8,
    queue: true,
  });
  game.settings.serveTime = cache.serveTime;
  cache.open();
  const reb = rebalancer(game, rebalance);
  const orders = traffic(game);
  const wall = rebalancingBoard(game, reb);
  const lever = modeSwitch(game, reb, maySwitch);
  // A replacement needs the model's whole declared size: a move never counts on room to grow. And it
  // makes no sense on the tray the model is already on.
  game.setFits((m, free, tray) => {
    if (m.place === 'tray') return game.need(m) <= free + 1e-6;
    const twin = game.instances.some((i) => i !== m && i.id === m.id && i.tray === tray);
    return !twin && m.gb <= free + 1e-6;
  });
  Object.assign(game.data, { cache, reb, orders, wall, lever });
}
export function step(dt, game) {
  const { cache, reb, orders, wall, lever } = game.data;
  orders.step(dt);
  cache.step(dt);
  reb.step(dt);
  wall.step();
  lever.step(dt);
  // Left alone, the empty crane rolls out of the way of the boards.
  const { crane } = game;
  if (!crane.pilot && game.mode !== 'crane' && !crane.has && !crane.busy) {
    crane.x += (home() - crane.x) * (1 - Math.exp(-dt * 1.5));
  }
}

// What the camera frames on foot: x0 to x1 of the crane line or, on a phone held upright, where that
// would be tiny, only `half` to either side of `middle`.
export function frame(x0, x1, middle, half) {
  const tall = window.innerHeight > window.innerWidth;
  return tall ? [middle - half, middle + half] : [x0, x1];
}
