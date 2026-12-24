// Overhead crane: the deploy, sleep and wake commands. A trolley with momentum, a load that swings,
// and two kinds of job: carry a copy of a blueprint into the tray (deploy), and pat a model that is in
// the tray (sleep, or wake). An instance that another one has replaced is taken out (remove). Lifting a model out of the tray is off unless a level allows it.

import { THREE, G, P, lin, clamp, scene, glow, add, box, cyl, ball, sign, plate } from './kit.js';
import { say, sfx, burst, anim, emit } from './kit.js';
import { RX, GB, TZ, TRAYS, TRAY_L, WATER, WING, CON } from './world.js';
import { room, wing, trayAt, pantryL, onLayout } from './world.js';
import { instances, blueprints, available, lift, dissolve } from './models.js';
import { lengthOf, floatY, shelfY, fallAsleep, wakeUp, load, bumpAwake } from './models.js';
import { put, take, check, landing, over, free, need, hasRoom, gb, ghost } from './tray.js';
import { installed, buzz } from './bay.js';
import { inHand } from './orders.js';
import { addSpot } from './player.js';

// ---------- Gantry ----------
const PIV_Y = 6.38; // where the rope leaves the trolley
const ROPE_IDLE = 1.3;
const ROPE_CARRY = 2.5;
export const CRANE_MIN = TRAY_L - 0.2;
export const craneMax = () => 13.8 + room.shift;
export const home = () => (room.trays > 1 ? pantryL() - 1 : 0.2); // out of the way of the gauge boards
box(27.4, 0.36, 0.5, P.sun, 1.4, 6.9, TZ, null, 0.1);
box(27.4, 0.1, 0.56, P.navy, 1.4, 6.7, TZ, null, 0.04);
// Longer than the gap by a little, so that no joint shows.
box(WING + 1, 0.36, 0.5, P.sun, 14.6 + WING / 2, 6.9, TZ, wing, 0.1);
box(WING + 1, 0.1, 0.56, P.navy, 14.6 + WING / 2, 6.7, TZ, wing, 0.04);
for (const x of [-11.6, -2.5, 6, 14.4, 14.4 + WING]) {
  const parent = x > RX ? wing : null;
  cyl(0.09, 4, P.navy, x, 9, TZ, parent);
  box(0.6, 0.5, 0.7, P.navy, x, 7.05, TZ, parent, 0.1);
}
const trolley = new THREE.Group();
scene.add(trolley);
box(1.5, 0.5, 1.2, P.sun, 0, 6.46, 0, trolley, 0.14);
box(1.56, 0.14, 1.26, P.navy, 0, 6.46, 0, trolley, 0.05);
for (const dx of [-0.5, 0.5]) {
  for (const dz of [-0.45, 0.45]) {
    cyl(0.16, 0.14, P.steel, dx, 6.68, dz, trolley).rotation.x = Math.PI / 2;
  }
}
const swing = new THREE.Group(); // pivots at the trolley; rotation.z is the swing angle
scene.add(swing);
const rope = cyl(0.045, 1, P.steel, 0, 0, 0, swing);
const claw = new THREE.Group();
swing.add(claw);
const bar = box(1.7, 0.2, 0.5, P.sun, 0, 0, 0, claw, 0.09);
cyl(0.13, 0.3, P.navy, 0, 0.2, 0, claw);
const jaws = [];
for (const s of [-1, 1]) {
  const jaw = new THREE.Group();
  jaw.position.set(s * 0.7, -0.05, 0);
  claw.add(jaw);
  box(0.16, 0.72, 0.44, P.navy, 0, -0.34, 0, jaw, 0.07);
  box(0.36, 0.14, 0.44, P.navy, -s * 0.14, -0.68, 0, jaw, 0.06);
  jaws.push(jaw);
}

// ---------- Console ----------
const stand = new THREE.Group();
scene.add(stand);
onLayout(() => stand.position.copy(CON));
box(1.55, 1, 0.95, P.navy, 0, 0.5, 0, stand, 0.12);
box(1.45, 0.14, 0.9, P.tin, 0, 1.06, 0, stand, 0.05).rotation.x = 0.3;
const levers = [];
for (const dx of [-0.4, 0.4]) {
  const lever = new THREE.Group();
  lever.position.set(dx, 1.1, 0.05);
  stand.add(lever);
  cyl(0.04, 0.42, P.steel, 0, 0.2, 0, lever);
  ball(0.11, P.coral, 0, 0.44, 0, lever);
  levers.push(lever);
}
add(new THREE.SphereGeometry(0.09, 12, 8), glow(P.mint, 0.9), 0, 1.2, -0.25, stand).castShadow =
  false;
sign(1.2, 0.42, plate('Crane'), 0, 0.5, 0.485, 0, stand);

// ---------- State ----------
// x: trolley position, v: its speed, th/om: swing angle and rate, rope: hoist length.
export const crane = {
  x: home(),
  v: 0,
  th: 0,
  om: 0,
  rope: ROPE_IDLE,
  has: null, // the model it carries
  busy: false, // hoisting: the trolley does not take orders
  // Hooks for a level that drives the crane itself:
  // (dt) => ({ x: target, act: bool, over: what must be under the empty claw }) or null: drives
  // instead of the player
  pilot: null,
  servo: false, // no swing, faster trolley and hoist
  haste: 1, // how many times faster than that the whole crane runs
};
// Where the load hangs right now, swing included.
export const loadX = () => crane.x + Math.sin(crane.th) * crane.rope;
const grip = (m) => 0.22 + 0.58 * m.mesh.girth; // claw to the centre of the model it holds
let spread = 0.7; // how far apart the jaws are; small models need a narrow claw
let held = null; // { m, then }: the claw stays with this model; `then` runs once it has drained
let patting = false; // claw shut
let toldDrain = false; // the foreman explains draining once per shift

export const craneRules = {
  lift: false, // bool or (model) => bool: may it leave the tray, to be put down elsewhere?
  remove: null, // (instance) => bool: which ones the button offers to remove before they are replaced
};

export function resetCrane() {
  Object.assign(crane, { x: home(), v: 0, th: 0, om: 0, rope: ROPE_IDLE, has: null, busy: false });
  Object.assign(crane, { pilot: null, servo: false, haste: 1 });
  held = null;
  patting = false;
  toldDrain = false;
  ghost.visible = false;
}
export function enterCrane() {
  G.mode = 'crane';
  sfx.pick();
  emit('craneEntered');
}
export function leaveCrane() {
  if (G.mode !== 'crane') return;
  G.mode = 'walk';
  emit('craneLeft');
}
const consoleSpot = {
  name: 'console',
  r: 1.4,
  label: () => 'Use crane',
  can: () => !crane.pilot,
  act() {
    if (G.carry) {
      sfx.bad();
      say('Your hands are full. That crate goes in the engine bay first.');
    } else enterCrane();
  },
};
addSpot(consoleSpot);
onLayout(() =>
  Object.assign(consoleSpot, { x: CON.x, z: CON.z + 1.45, mark: [CON.x, 2.3, CON.z] }),
);

// Steers the trolley to x without overshooting. Returns the stick value, -1 to 1.
export function steer(x) {
  const err = x - crane.x;
  return Math.abs(err) < 0.1 ? 0 : clamp(err * 1.3 - crane.v * 0.45, -1, 1);
}
export const settledAt = (x, tolerance) =>
  Math.abs(x - loadX()) < (tolerance || 0.3) &&
  Math.abs(crane.v) < 0.3 &&
  Math.abs(crane.th) < 0.07;

export function stepCrane(input, dt) {
  dt *= crane.haste;
  if (held) {
    // The model may slide in the tray meanwhile: the claw goes with it.
    crane.x += (held.m.mesh.position.x - loadX()) * (1 - Math.exp(-dt * 6));
    if (held.then && !inHand(held.m).length) {
      const { then } = held;
      held.then = null;
      then();
    }
  }
  let drive = 0;
  if (crane.pilot) {
    if (G.mode === 'crane') leaveCrane();
    const order = crane.busy ? null : crane.pilot(dt);
    if (order) {
      drive = steer(order.x);
      const right = !order.over || crane.has || under() === order.over;
      if (order.act && right && settledAt(order.x)) {
        drive = 0;
        craneAct();
      }
    }
  } else if (G.mode === 'crane' && !crane.busy) drive = input.x;

  const push = crane.servo ? 26 : 9;
  const drag = crane.servo ? 3.2 : 2.3;
  let a = drive * push - crane.v * (drive ? drag : 5.5); // coasting brakes harder than driving
  const v0 = crane.v;
  crane.v += a * dt;
  crane.x += crane.v * dt;
  if (crane.x < CRANE_MIN || crane.x > craneMax()) {
    crane.x = clamp(crane.x, CRANE_MIN, craneMax());
    if (Math.abs(v0) > 1.5) {
      sfx.clang();
      G.camShake = 0.25;
    }
    a = clamp(-v0 / Math.max(dt, 0.001), -40, 40);
    crane.v = 0;
  }
  if (crane.servo) crane.th = crane.om = 0;
  else {
    const damp = crane.busy ? 3.5 : 1.5;
    crane.om +=
      (-(15 / crane.rope) * Math.sin(crane.th) -
        0.4 * (a / crane.rope) * Math.cos(crane.th) -
        damp * crane.om) *
      dt;
    crane.th = clamp(crane.th + crane.om * dt, -0.85, 0.85);
  }
  trolley.position.set(crane.x, 0, TZ);
  swing.position.set(crane.x, PIV_Y, TZ);
  swing.rotation.z = crane.th;
  rope.scale.y = crane.rope;
  rope.position.y = -crane.rope / 2;
  claw.position.y = -crane.rope;

  const near = crane.has || under();
  const want = patting ? 0.3 : near ? clamp(lengthOf(near) * 0.36, 0.3, 0.7) : 0.7;
  spread += (want - spread) * (1 - Math.exp(-dt * 9));
  bar.scale.x = (spread + 0.15) / 0.85;
  jaws[0].position.x = -spread;
  jaws[1].position.x = spread;
  for (const j of jaws) j.scale.setScalar(clamp(spread / 0.7, 0.62, 1));
  const open = crane.has || patting ? 0.02 : 0.32;
  jaws[0].rotation.z += (open - jaws[0].rotation.z) * 0.2;
  jaws[1].rotation.z = -jaws[0].rotation.z;
  levers[0].rotation.z = levers[1].rotation.z = G.mode === 'crane' ? -input.x * 0.5 : 0;
  drawGhost();
}

function drawGhost() {
  const m = crane.has;
  // With an empty claw: which model in the tray the button is for.
  const pick = !m && !crane.busy && G.mode === 'crane' && under();
  if (pick && pick.place === 'tray') {
    ghost.visible = true;
    ghost.scale.x = lengthOf(pick);
    ghost.position.set(pick.mesh.position.x, WATER + 0.03, TZ);
    ghost.material.color.copy(lin(P.sun));
    return;
  }
  ghost.visible = !!m && !(crane.busy && crane.rope > ROPE_CARRY + 0.6);
  if (!ghost.visible) return;
  const x = loadX();
  const len = lengthOf(m);
  const inTray = over(x, len);
  const good = inTray ? installed(m.engine) && check(m, x) === 'ok' : overBerth(m, x);
  ghost.scale.x = len;
  ghost.position.set(x, inTray ? WATER + 0.03 : x > pantryL() ? 0.95 : 0.04, TZ);
  ghost.material.color.copy(lin(good ? P.mint : P.coral));
}

// ---------- Jobs ----------
const overBerth = (m, x) => Math.abs(x - m.berth) < 0.9;
// What is under the empty claw, if anything: an instance in the tray or a blueprint on the shelf.
export function under() {
  const x = loadX();
  let best = null;
  let gap = 0.25;
  for (const m of [...instances.filter((i) => i.place === 'tray'), ...blueprints]) {
    const d = Math.abs(x - m.mesh.position.x) - Math.max(lengthOf(m) / 2, 0.22);
    if (d < gap) {
      gap = d;
      best = m;
    }
  }
  return best;
}
function hoist(length, dur, then) {
  const from = crane.rope;
  sfx.servo();
  anim(
    (dur * (crane.servo ? 0.45 : 1)) / crane.haste,
    (k) => (crane.rope = from + (length - from) * k),
    then,
  );
}
function nope(text) {
  sfx.bad();
  G.camShake = 0.15;
  say(text);
}

// Before a model stops serving it finishes the orders it has in hand, and the desk refuses new ones.
function drain(m, then, why) {
  if (!m.awake || !inHand(m).length) {
    then();
    return;
  }
  m.draining = true;
  held = { m, then };
  if (!toldDrain) {
    toldDrain = true;
    say(
      why ||
        `${m.id} finishes what it is answering first, then it sleeps. A new order for it gets a 503 meanwhile.`,
    );
  }
  emit('draining', { model: m.id, instance: m });
}

// Off the shelf comes a copy of the blueprint; out of the tray (when a level allows it), the
// instance itself.
function grab() {
  const thing = under();
  if (!thing) {
    nope('Nothing under the claw. Line it up with a fish.');
    return;
  }
  crane.busy = true;
  const from = thing.place;
  held = from === 'tray' ? { m: thing, then: null } : null;
  const raise = () => {
    const m = from === 'tray' ? thing : lift(thing.id);
    held = null;
    crane.has = m;
    m.place = 'crane';
    m.epoch++;
    if (from === 'tray') {
      // Still instantiated, but out of the tray it cannot serve.
      take(m);
      m.awake = m.draining = false;
      sfx.splash();
      burst(18, m.mesh.position.x, WATER + 0.1, TZ, '#d7ecff', 4, 4, 0.8);
    } else burst(8, m.berth, 2, TZ, P.white, 2, 2, 0.5);
    m.mood = 'hooked';
    m.thrash = 1;
    claw.attach(m.mesh);
    const off = m.mesh.position.x;
    anim(0.3, (k) => {
      if (crane.has === m) m.mesh.position.set(off * (1 - k), -grip(m), 0);
    });
    sfx.pick();
    hoist(ROPE_CARRY, 0.9, () => {
      crane.busy = false;
      emit('grabbed', { model: m.id, instance: m, from });
    });
  };
  hoist(PIV_Y - thing.mesh.position.y - grip(thing), 0.9, () => drain(thing, raise));
}

// Sleep or wake: the claw comes down and pats the model where it lies.
function pat() {
  const m = under();
  crane.busy = patting = true;
  held = { m, then: null };
  const up = () => {
    held = null;
    patting = false;
    hoist(ROPE_IDLE, 0.6, () => (crane.busy = false));
  };
  hoist(PIV_Y - m.mesh.position.y - 0.5 - 0.6 * m.mesh.girth, 0.7, () => {
    sfx.pick();
    burst(6, m.mesh.position.x, WATER + 0.7 * m.mesh.girth, TZ, P.white, 2, 1.5, 0.5);
    if (m.awake) {
      drain(m, () => {
        fallAsleep(m);
        up();
      });
    } else if (hasRoom(m)) {
      wakeUp(m, crane.servo);
      up();
    } else {
      bumpAwake(m, free(m.tray), () => noRoomToWake(m), up);
    }
  });
}
function noRoomToWake(m) {
  G.bonks++;
  sfx.clang();
  G.camShake = 0.45;
  burst(14, m.mesh.position.x + lengthOf(m) / 2, 1.8, TZ, P.sun, 4, 3, 0.6);
  const left = free(m.tray);
  const short = gb(need(m) - left);
  say(
    `No room to wake. ${m.id} needs ${gb(need(m))} GB more, ${gb(left)} GB free: ${short} short.`,
  );
  emit('bonk', { model: m.id, instance: m, reason: 'wake' });
}

// Lowering where it cannot go: it touches, clangs and comes back up. Nothing breaks.
function bounce(m, reason, text) {
  crane.busy = true;
  G.bonks++;
  const x = loadX();
  const drop = clamp(PIV_Y - ROPE_CARRY - grip(m) - 0.5 * m.mesh.girth - 2.1, 0.25, 1);
  hoist(ROPE_CARRY + drop, 0.3, () => {
    sfx.clang();
    G.camShake = 0.45;
    const side = reason === 'rim' && x > TRAYS[trayAt(x)].X ? 1 : -1;
    crane.om -= side * 1.2;
    burst(14, x + (side * lengthOf(m)) / 2, 2, TZ, P.sun, 4, 3, 0.6);
    if (reason === 'engine') buzz();
    say(text);
    hoist(ROPE_CARRY, 0.4, () => (crane.busy = false));
    emit('bonk', { model: m.id, instance: m, reason });
  });
}

function lower() {
  const m = crane.has;
  const x = loadX();
  if (!installed(m.engine)) {
    const what = m.kind === 'predictive' ? 'a predictive model' : 'a language model';
    const kind = m.kind === 'embedding' ? 'an embedding model' : what;
    bounce(
      m,
      'engine',
      `No engine for it. Model ${m.id} is ${kind}: it needs ${m.engine} in the engine bay.`,
    );
    return;
  }
  const verdict = check(m, x);
  if (verdict === 'full') {
    bounce(
      m,
      'full',
      `No room. Model ${m.id} needs ${gb(need(m))} GB, and ${gb(free(trayAt(x)))} GB is free.`,
    );
    return;
  }
  if (verdict !== 'ok') {
    const hit = verdict === 'rim' ? 'It hit the rim' : 'It landed on a neighbour';
    bounce(m, verdict, `Clang. ${hit}. Move over the free stretch until the outline turns green.`);
    return;
  }
  const n = trayAt(x);
  crane.busy = true;
  hoist(PIV_Y - floatY(m) - grip(m), 1.1, () => {
    const span = landing(m, n) || [x, x];
    const at = clamp(loadX(), span[0], span[1]);
    release(m, at, floatY(m));
    m.place = 'tray';
    put(m, n);
    sfx.splash();
    burst(34, at, WATER + 0.1, TZ, '#d7ecff', 5, 5, 0.9);
    burst(14, at, WATER + 0.1, TZ, P.white, 3, 6, 0.9);
    settle(m);
    hoist(ROPE_IDLE, 1, () => (crane.busy = false));
    emit('placedInTray', { model: m.id, instance: m });
  });
}

// In the tray: a copy loads; a model that was lifted out goes on as it was.
function settle(m) {
  if (!m.deployed) load(m, crane.servo);
  else if (m.asleep) m.mood = 'asleep';
  else wakeUp(m, crane.servo);
}

// Over its own berth, what the crane holds goes back into the blueprint.
function setDown() {
  const m = crane.has;
  if (!overBerth(m, loadX())) {
    nope(`Every model has its own berth. Look for the ${m.id} on the shelf.`);
    return;
  }
  crane.busy = true;
  hoist(PIV_Y - shelfY(m) - grip(m), 0.9, () => {
    release(m, m.berth, shelfY(m));
    dissolve(m);
    sfx.pick();
    burst(8, m.berth, 1.2, TZ, P.white, 3, 1.5, 0.5);
    hoist(ROPE_IDLE, 0.8, () => (crane.busy = false));
    emit('placedOnShelf', { model: m.id, instance: m });
  });
}
function release(m, x, y) {
  scene.attach(m.mesh);
  m.mesh.rotation.set(0, 0, 0);
  m.mesh.position.set(x, y, TZ);
  crane.has = null;
}

// Out of the tray and gone: only for an instance whose model is served by another one now. It finishes
// what it has in hand first. It is not put to sleep, and nothing goes back to the shelf.
function remove() {
  const m = under();
  crane.busy = patting = true;
  held = { m, then: null };
  hoist(PIV_Y - m.mesh.position.y - grip(m), 0.9, () => {
    if (!m.replaced) {
      keep(m);
      return;
    }
    const why = `The old ${m.id} finishes what it has in hand, then it goes. New orders already go to the other one.`;
    drain(m, () => unload(m), why);
  });
}
function unload(m) {
  held = null;
  patting = false;
  take(m);
  crane.has = m;
  m.place = 'crane';
  m.epoch++;
  m.awake = m.draining = false;
  m.mood = 'hooked';
  m.thrash = 0.3;
  sfx.splash();
  burst(18, m.mesh.position.x, WATER + 0.1, TZ, '#d7ecff', 4, 4, 0.8);
  claw.attach(m.mesh);
  hoist(ROPE_CARRY, 0.9, () => {
    scene.attach(m.mesh);
    crane.has = null;
    dissolve(m);
    sfx.pick();
    burst(20, m.mesh.position.x, m.mesh.position.y, TZ, P.white, 3, 1.5, 0.7);
    hoist(ROPE_IDLE, 0.5, () => (crane.busy = false));
    emit('removed', { model: m.id, instance: m });
  });
}
// It still carries its model's traffic: the claw lets go.
function keep(m) {
  G.bonks++;
  sfx.clang();
  G.camShake = 0.3;
  burst(14, m.mesh.position.x, WATER + 0.7 * m.mesh.girth, TZ, P.sun, 4, 3, 0.6);
  say(`Not that one: ${m.id}'s orders still go to it. No request may be dropped.`);
  held = null;
  patting = false;
  hoist(ROPE_IDLE, 0.6, () => (crane.busy = false));
  emit('bonk', { model: m.id, instance: m, reason: 'traffic' });
}

const mayLift = (m) =>
  typeof craneRules.lift === 'function' ? !!craneRules.lift(m) : craneRules.lift;
// What the action button does while driving: { label, act, wait }, or null when it does nothing.
export function cranePrompt() {
  const m = crane.has;
  const wait = crane.busy;
  if (!m) {
    const u = under();
    if (!u) return { label: 'Grab', act: grab, wait };
    if (u.blueprint) return available(u.id) ? { label: 'Grab', act: grab, wait } : null;
    if (u.rising) return null;
    const going = u.replaced || (craneRules.remove && craneRules.remove(u));
    if (going) return { label: 'Remove', act: remove, wait };
    if (mayLift(u)) return { label: 'Lift', act: grab, wait };
    return { label: u.awake ? 'Sleep' : 'Wake', act: pat, wait };
  }
  const x = loadX();
  if (over(x, lengthOf(m))) return { label: 'Lower', act: lower, wait };
  if (x > pantryL() - 0.5) return { label: 'Set down', act: setDown, wait };
  return { label: 'Lower', act: () => nope('That is the floor. Bring it over the tray.'), wait };
}
// The same act, for whoever holds the levers (the player, the demo or a pilot).
export function craneAct() {
  const p = cranePrompt();
  if (p && !p.wait) p.act();
}
// Where to hang a model to lower it into the tray: the middle of the span that fits, or the middle
// of the free stretch when it does not fit.
export function trayGoal(m, n = 0) {
  const span = landing(m, n);
  return span ? (span[0] + span[1]) / 2 : TRAYS[n].R - (free(n) * GB) / 2;
}
