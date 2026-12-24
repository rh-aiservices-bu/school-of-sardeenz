// The game: loads a level, walks through its steps, and hands it the `game` object.
// docs/ENGINE.md is the guide to everything a level can use.

import { THREE, G, P, V3, scene, signs, sfx, say, burst, later, listen, emit } from './kit.js';
import { clearClock, clearParticles } from './kit.js';
import { solids, layRoom, TRAYS } from './world.js';
import { player, addSpot, dropLevelSpots, spotPrompt, resetPlayer } from './player.js';
import {
  instances,
  models,
  model,
  modelRules,
  oldest,
  resetModels,
  setSize,
  status,
} from './models.js';
import { packed, packedOn, used, free, need, hasRoom, ledger } from './tray.js';
import { resetTrays, gaugeExtra } from './tray.js';
import { installed, resetBay, bayRules } from './bay.js';
import { crane, craneRules, resetCrane, leaveCrane, cranePrompt } from './crane.js';
import * as desk from './orders.js';
import { boardOpts } from './board.js';
import { camOpts } from './camera.js';
import { plan, resetBot, waypoint } from './bot.js';
import { save } from './save.js';
import * as hud from './hud.js';

const DEFAULTS = {
  handRouting: false, // the player pulls the desk lever for every order
  patience: 0, // seconds a parked order waits before it leaves as a 503; 0 means for ever
  followLever: true, // with handRouting: the camera follows each order the player sends
  serveTime: 2.1, // seconds a model works on one order; may be (model) => seconds
  clocks: false, // the board marks the awake model asked for longest ago
  counters: false, // HUD: served, timed out, longest wait
  tickets: false, // HUD: one ticket per parked order
  lift: false, // the crane may lift a deployed model out of the tray; bool or (model) => bool
  copies: 1, // how many instances one model may have; number or (id) => number
  remove: null, // (instance) => bool: "Remove" is offered over it, though it is refused until replaced
  hangUp: 0, // seconds a caller waits for its answer before it hangs up; 0 means for ever
  wideCrane: false, // the crane view always shows the whole crane line; 'tray': the whole tray
};

const run = { level: null, i: 0, next: null, over: false, time: 0, watch: null, fromMode: 'walk' };
const stage = new THREE.Group();
scene.add(stage);

// ---------- What a level can see and do ----------
export const game = {
  // Scene
  THREE,
  P,
  V3,
  stage, // put a level's own props in here: it is emptied before every shift
  addSolid: (x0, x1, z0, z1) => solids.push([x0, x1, z0, z1]),
  addSpot: (s) => addSpot({ r: 1.5, can: () => true, ...s, level: true }),
  // State
  data: {}, // the level's scratch pad, emptied before every shift
  settings: { ...DEFAULTS }, // may be changed while playing
  save,
  tally: desk.tally, // { served, timedOut (refused ones too), parked, longestWait }
  crane, // .has, .busy, and the hooks .pilot and .servo
  gauge: gaugeExtra, // .text replaces the note on the gauge board
  // (id) => the instance that stands for that model: place, awake, size, gb, lastAsked, ...
  // While there is none it is an idle record with place 'shelf'.
  model,
  get models() {
    return models(); // one per model, in cast order
  },
  instances, // all of them, told apart by `key`
  get auto() {
    return G.auto;
  },
  get mode() {
    return G.mode;
  },
  get step() {
    return run.i;
  },
  get fumbles() {
    return G.bonks;
  },
  // Seconds since the shift started.
  get time() {
    return run.over ? run.time : G.T - G.t0;
  },
  status, // (model) => 'ON SHELF' | 'LOADING' | 'AWAKE' | 'ASLEEP'
  oldest, // () => the awake model asked for longest ago, or null
  packed, // the models on GPU 0, left to right
  packedOn, // (tray) => the models on that one
  trays: TRAYS, // { n, X, L, R } of each: number, centre, west and east end
  used, // (tray = 0) => GB in use there
  free, // (tray = 0)
  need, // (model) => GB the ledger must find for it to be awake in the tray
  hasRoom, // (model, tray) => whether it has them
  installed, // (engine name) => bool
  carrying: () => (G.carry ? G.carry.name : null), // the crate in the player's arms
  parked: desk.parkedFor, // (id?) => orders in the waiting room
  orders: desk.orders,
  ordersLeft: () => desk.pending() + desk.orders.length, // still to come or not finished
  // On foot, hold the camera on this stretch of the crane line, [x0, x1]; null follows the player.
  get framing() {
    return camOpts.span;
  },
  set framing(span) {
    camOpts.span = span;
  },
  // Actions
  say,
  sfx,
  later,
  sendOrder: desk.spawn, // (id) => an order arrives on the belt now
  schedule: desk.addSchedule, // ([{ t, model }]) => orders to come, in seconds from now
  watch, // (order) => the camera follows it until it is served, parked or gone
  show, // (object, seconds, [x, y, z]) => the camera looks at it from there; the player waits
  leaveCrane,
  // The first argument is a model's letter or one instance.
  setSize: (m, full, kept) => setSize(typeof m === 'string' ? model(m) : m, full, kept),
  setFits: (fn) => (ledger.fits = fn), // replace the fitting rule: (model, freeGB, tray) => bool
  fumble(text) {
    G.bonks++;
    sfx.bad();
    G.camShake = 0.3;
    if (text) say(text);
  },
  emit, // (type, data) => a level's own events reach its handlers too
  finish,
  plan,
  clock: () => clock(game.time),
};
export const clock = (s) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

// ---------- Loading a shift ----------
export function reset(level) {
  G.run++;
  layRoom(level.trays || 1);
  clearClock();
  clearParticles();
  Object.assign(G, { carry: null, bonks: 0, focusObj: null, focusFrom: null, yaw: 0, camShake: 0 });
  Object.assign(run, { level, i: 0, next: null, over: false, watch: null });
  game.settings = { ...DEFAULTS, ...level.settings };
  game.data = {};
  gaugeExtra.text = '';
  camOpts.span = null;
  ledger.fits = null;
  bayRules.reject = level.rejectEngine ? (name) => level.rejectEngine(name, game) : null;
  dropLevelSpots();
  stage.traverse((o) => {
    const i = signs.indexOf(o);
    if (i >= 0) signs.splice(i, 1);
  });
  stage.clear();
  applySettings();
  resetPlayer();
  resetBay(level.engines || []);
  resetCrane(); // before the models: it may still hold one
  resetModels(level.cast);
  resetTrays(instances.filter((m) => m.place === 'tray'));
  desk.resetOrders();
  hud.closeCards();
}
function applySettings() {
  const s = game.settings;
  desk.rules.byHand = s.handRouting;
  desk.rules.patience = s.patience;
  desk.rules.serveTime = s.serveTime;
  desk.rules.hangUp = s.hangUp;
  boardOpts.clocks = s.clocks;
  camOpts.wide = s.wideCrane;
  craneRules.lift = s.lift;
  craneRules.remove = s.remove;
  modelRules.copies = s.copies;
}

export function begin(level, demo) {
  reset(level);
  G.auto = demo;
  G.t0 = G.T;
  G.mode = 'walk';
  if (level.setup) level.setup(game);
  if (level.orders) desk.addSchedule(level.orders);
  hud.openHud(level);
  startStep(0);
}

// ---------- Steps ----------
const stepNow = () => run.level && !run.over && run.next === null && run.level.steps[run.i];
const read = (v) => (typeof v === 'function' ? v(game) : v);

function startStep(i) {
  run.i = i;
  run.next = null;
  const step = run.level.steps[i];
  resetBot();
  hud.drawQuests(run.level, i, false);
  if (step.say) say(read(step.say));
  if (step.enter) step.enter(game);
}
function completeStep() {
  const step = run.level.steps[run.i];
  const last = run.i === run.level.steps.length - 1;
  run.next = G.T + (step.pause || 0);
  hud.drawQuests(run.level, run.i, true);
  if (step.exit) step.exit(game);
  if (last) finish();
}
const matches = (want, e) =>
  typeof want === 'string' ? want === e.type : Object.keys(want).every((k) => want[k] === e[k]);

listen((e) => {
  if (!run.level || G.mode === 'title' || G.mode === 'done') return;
  if (run.watch && e.order === run.watch) {
    const over = ['orderParked', 'orderServed', 'orderTimedOut', 'orderRefused', 'orderNotFound'];
    if (over.includes(e.type)) stopWatching();
  }
  if (e.type === 'leverPulled' && game.settings.followLever) watch(e.order);
  const step = stepNow();
  if (run.level.on && run.level.on[e.type]) run.level.on[e.type](e, game);
  if (!step || run.over) return;
  if (step.on && step.on[e.type]) step.on[e.type](e, game);
  if (run.next === null && step.doneOn && matches(step.doneOn, e)) completeStep();
});

export function stepLevel(dt) {
  if (!run.level || G.mode === 'title' || G.mode === 'done') return;
  applySettings();
  if (run.watch) {
    const o = run.watch;
    G.focusObj = o.state === 'working' ? o.to.mesh : o.g;
  }
  if (run.over) return;
  if (run.level.tick) run.level.tick(dt, game);
  if (run.over) return;
  if (run.next !== null) {
    if (G.T >= run.next) startStep(run.i + 1);
    return;
  }
  const step = run.level.steps[run.i];
  if (step.done && step.done(game)) completeStep();
}

function watch(order) {
  if (G.mode !== 'cine') run.fromMode = G.mode;
  run.watch = order;
  G.mode = 'cine';
  G.focusObj = order.g;
}
function stopWatching() {
  run.watch = null;
  G.focusObj = null;
  if (G.mode === 'cine') G.mode = run.fromMode;
}

function show(object, seconds, from) {
  if (G.mode !== 'cine') run.fromMode = G.mode;
  G.mode = 'cine';
  G.focusObj = object;
  G.focusFrom = from || null;
  later(seconds, () => {
    if (G.focusObj !== object) return;
    G.focusFrom = null;
    stopWatching();
  });
}

// ---------- The end of a shift ----------
function finish() {
  if (run.over) return;
  run.time = G.T - G.t0;
  run.over = true;
  hud.drawQuests(run.level, run.level.steps.length, false);
  const p = G.mode === 'crane' ? { x: crane.x, z: -2 } : player.position;
  for (const hex of [P.sun, P.coral, P.blueL]) burst(34, p.x, 2.6, p.z, hex, 6, 6, 1.4);
  sfx.win();
  const level = run.level;
  if (!G.auto) {
    save.set('done:' + level.id, true);
    save.set('tally:' + level.id, { ...desk.tally, time: Math.round(run.time), fumbles: G.bonks });
  }
  later(2.6, () => {
    G.mode = 'done';
    hud.showEnd(level, level.end(game));
  });
}

// ---------- What the buttons do, what the demo wants, where the marker points ----------
export function prompt() {
  if (G.mode === 'crane') return cranePrompt();
  return G.mode === 'walk' ? spotPrompt() : null;
}
export function intent() {
  const step = stepNow();
  return step && step.demo ? step.demo(game) : null;
}
export function marker() {
  const step = stepNow();
  if (!step || (G.mode !== 'walk' && G.mode !== 'crane')) return null;
  const goal = step.target === undefined ? step.demo && step.demo(game) : read(step.target);
  return waypoint(goal);
}
