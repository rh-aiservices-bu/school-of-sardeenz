// Overhead crane: the sleep and wake commands. A trolley with momentum, a load that swings, and the
// two jobs it does: lift a model out (it sleeps) and lower one in (it wakes).

import { THREE, G, P, lin, clamp, scene, glow, add, box, cyl, ball, sign, plate } from './kit.js';
import { say, sfx, burst, anim, emit } from './kit.js';
import { GB, TZ, TRAY_X, TRAY_L, TRAY_R, PANTRY_L, WATER, CON } from './world.js';
import { cast, lengthOf, floatY, shelfY, fallAsleep, wakeUp } from './models.js';
import { put, take, check, landing, over, free, ghost } from './tray.js';
import { installed, buzz } from './bay.js';
import { inHand } from './orders.js';
import { addSpot } from './player.js';

// ---------- Gantry ----------
const PIV_Y = 6.38; // where the rope leaves the trolley
const ROPE_IDLE = 1.3;
const ROPE_CARRY = 2.5;
export const CRANE_MIN = TRAY_L - 0.2;
export const CRANE_MAX = 13.8;
const HOME = 0.2;
box(27.4, 0.36, 0.5, P.sun, 1.4, 6.9, TZ, null, 0.1);
box(27.4, 0.1, 0.56, P.navy, 1.4, 6.7, TZ, null, 0.04);
for (const x of [-11.6, -2.5, 6, 14.4]) {
  cyl(0.09, 4, P.navy, x, 9, TZ);
  box(0.6, 0.5, 0.7, P.navy, x, 7.05, TZ, null, 0.1);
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
box(1.55, 1, 0.95, P.navy, CON.x, 0.5, CON.z, null, 0.12);
box(1.45, 0.14, 0.9, P.tin, CON.x, 1.06, CON.z, null, 0.05).rotation.x = 0.3;
const levers = [];
for (const dx of [-0.4, 0.4]) {
  const lever = new THREE.Group();
  lever.position.set(CON.x + dx, 1.1, CON.z + 0.05);
  scene.add(lever);
  cyl(0.04, 0.42, P.steel, 0, 0.2, 0, lever);
  ball(0.11, P.coral, 0, 0.44, 0, lever);
  levers.push(lever);
}
add(new THREE.SphereGeometry(0.09, 12, 8), glow(P.mint, 0.9), CON.x, 1.2, CON.z - 0.25).castShadow =
  false;
sign(1.2, 0.42, plate('Crane'), CON.x, 0.5, CON.z + 0.485);

// ---------- State ----------
// x: trolley position, v: its speed, th/om: swing angle and rate, rope: hoist length.
export const crane = {
  x: HOME,
  v: 0,
  th: 0,
  om: 0,
  rope: ROPE_IDLE,
  has: null, // the model it carries
  busy: false, // hoisting: the trolley does not take orders
  // Hooks for a level that drives the crane itself:
  pilot: null, // (dt) => ({ x: target, act: bool }) or null: drives instead of the player
  servo: false, // no swing, faster trolley and hoist
  haste: 1, // how many times faster than that the whole crane runs
};
// Where the load hangs right now, swing included.
export const loadX = () => crane.x + Math.sin(crane.th) * crane.rope;
const grip = (m) => 0.22 + 0.58 * m.mesh.girth; // claw to the centre of the model it holds
let spread = 0.7; // how far apart the jaws are; small models need a narrow claw
let held = null; // { m, lift }: the claw is closed on a model that is still answering
let toldDrain = false; // the foreman explains draining once per shift

export function resetCrane() {
  Object.assign(crane, { x: HOME, v: 0, th: 0, om: 0, rope: ROPE_IDLE, has: null, busy: false });
  Object.assign(crane, { pilot: null, servo: false, haste: 1 });
  held = null;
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
addSpot({
  name: 'console',
  x: CON.x,
  z: CON.z + 1.45,
  r: 1.4,
  label: () => 'Use crane',
  can: () => !crane.pilot,
  act() {
    if (G.carry) {
      sfx.bad();
      say('Your hands are full. That crate goes in the engine bay first.');
    } else enterCrane();
  },
  mark: [CON.x, 2.3, CON.z],
});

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
    // The model may slide in the tray while it finishes: the closed claw goes with it.
    crane.x += (held.m.mesh.position.x - loadX()) * (1 - Math.exp(-dt * 6));
    if (!inHand(held.m.id).length) {
      const { lift } = held;
      held = null;
      lift();
    }
  }
  let drive = 0;
  if (crane.pilot) {
    if (G.mode === 'crane') leaveCrane();
    const order = crane.busy ? null : crane.pilot(dt);
    if (order) {
      drive = steer(order.x);
      if (order.act && settledAt(order.x)) {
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
  if (crane.x < CRANE_MIN || crane.x > CRANE_MAX) {
    crane.x = clamp(crane.x, CRANE_MIN, CRANE_MAX);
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
  const want = near ? clamp(lengthOf(near) * 0.36, 0.3, 0.7) : 0.7;
  spread += (want - spread) * (1 - Math.exp(-dt * 9));
  bar.scale.x = (spread + 0.15) / 0.85;
  jaws[0].position.x = -spread;
  jaws[1].position.x = spread;
  for (const j of jaws) j.scale.setScalar(clamp(spread / 0.7, 0.62, 1));
  const open = crane.has || held ? 0.02 : 0.32;
  jaws[0].rotation.z += (open - jaws[0].rotation.z) * 0.2;
  jaws[1].rotation.z = -jaws[0].rotation.z;
  levers[0].rotation.z = levers[1].rotation.z = G.mode === 'crane' ? -input.x * 0.5 : 0;
  drawGhost();
}

function drawGhost() {
  const m = crane.has;
  ghost.visible = !!m && !(crane.busy && crane.rope > ROPE_CARRY + 0.6);
  if (!ghost.visible) return;
  const x = loadX();
  const len = lengthOf(m);
  const inTray = over(x, len);
  const good = inTray ? installed(m.engine) && check(m, x) === 'ok' : overBerth(m, x);
  ghost.scale.x = len;
  ghost.position.set(x, inTray ? WATER + 0.03 : x > PANTRY_L ? 0.95 : 0.04, TZ);
  ghost.material.color.copy(lin(good ? P.mint : P.coral));
}

// ---------- Jobs ----------
const overBerth = (m, x) => Math.abs(x - m.berth) < 0.9;
// The model under the empty claw, if any.
export function under() {
  const x = loadX();
  let best = null;
  let gap = 0.25;
  for (const m of cast) {
    if (m === crane.has) continue;
    const d = Math.abs(x - m.mesh.position.x) - lengthOf(m) / 2;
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

function grab() {
  const m = under();
  if (!m) {
    nope('Nothing under the claw. Line it up with a fish.');
    return;
  }
  crane.busy = true;
  const from = m.place;
  const lift = () => {
    crane.has = m;
    m.place = 'crane';
    if (from === 'tray') {
      take(m);
      sfx.splash();
      burst(18, m.mesh.position.x, WATER + 0.1, TZ, '#d7ecff', 4, 4, 0.8);
      fallAsleep(m);
    } else m.epoch++;
    m.mood = 'hooked';
    m.thrash = 1;
    claw.attach(m.mesh);
    const off = m.mesh.position.x;
    anim(0.3, (k) => {
      if (crane.has === m) m.mesh.position.set(off * (1 - k), -grip(m), 0);
    });
    sfx.pick();
    burst(8, m.berth, 2, TZ, P.white, 2, 2, from === 'tray' ? 0.01 : 0.5);
    hoist(ROPE_CARRY, 0.9, () => {
      crane.busy = false;
      emit('grabbed', { model: m.id, from });
    });
  };
  hoist(PIV_Y - m.mesh.position.y - grip(m), 0.9, () => {
    if (!m.awake || !inHand(m.id).length) {
      lift();
      return;
    }
    // Drain first: it finishes the orders it has in hand, and the desk refuses new ones.
    m.draining = true;
    held = { m, lift };
    if (!toldDrain) {
      toldDrain = true;
      say(
        `${m.id} finishes what it is answering first, then it sleeps. A new order for it gets a 503 meanwhile.`,
      );
    }
    emit('draining', { model: m.id });
  });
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
    const side = reason === 'rim' && x > TRAY_X ? 1 : -1;
    crane.om -= side * 1.2;
    burst(14, x + (side * lengthOf(m)) / 2, 2, TZ, P.sun, 4, 3, 0.6);
    if (reason === 'engine') buzz();
    say(text);
    hoist(ROPE_CARRY, 0.4, () => (crane.busy = false));
    emit('bonk', { model: m.id, reason });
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
    const room = Math.round(free());
    bounce(m, 'full', `No room. Model ${m.id} needs ${m.size} GB and only ${room} are free.`);
    return;
  }
  if (verdict !== 'ok') {
    const hit = verdict === 'rim' ? 'It hit the rim' : 'It landed on a neighbour';
    bounce(m, verdict, `Clang. ${hit}. Move over the free stretch until the outline turns green.`);
    return;
  }
  crane.busy = true;
  hoist(PIV_Y - floatY(m) - grip(m), 1.1, () => {
    const span = landing(m) || [x, x];
    const at = clamp(loadX(), span[0], span[1]);
    release(m, at, floatY(m));
    m.place = 'tray';
    put(m);
    sfx.splash();
    burst(34, at, WATER + 0.1, TZ, '#d7ecff', 5, 5, 0.9);
    burst(14, at, WATER + 0.1, TZ, P.white, 3, 6, 0.9);
    wakeUp(m, crane.servo);
    hoist(ROPE_IDLE, 1, () => (crane.busy = false));
    emit('placedInTray', { model: m.id });
  });
}

function setDown() {
  const m = crane.has;
  if (!overBerth(m, loadX())) {
    nope(`Every model has its own berth. Look for the ${m.id} on the shelf.`);
    return;
  }
  crane.busy = true;
  hoist(PIV_Y - shelfY(m) - grip(m), 0.9, () => {
    release(m, m.berth, shelfY(m));
    m.place = 'shelf';
    m.mood = 'asleep';
    sfx.pick();
    burst(8, m.berth, 1.2, TZ, P.white, 3, 1.5, 0.5);
    hoist(ROPE_IDLE, 0.8, () => (crane.busy = false));
    emit('placedOnShelf', { model: m.id });
  });
}
function release(m, x, y) {
  scene.attach(m.mesh);
  m.mesh.rotation.set(0, 0, 0);
  m.mesh.position.set(x, y, TZ);
  crane.has = null;
}

// What the action button does while driving: { label, act, wait }.
export function cranePrompt() {
  const m = crane.has;
  const wait = crane.busy;
  if (!m) return { label: 'Grab', act: grab, wait };
  const x = loadX();
  if (over(x, lengthOf(m)) && x < PANTRY_L) return { label: 'Lower', act: lower, wait };
  if (x > PANTRY_L - 0.5) return { label: 'Set down', act: setDown, wait };
  return { label: 'Lower', act: () => nope('That is the floor. Bring it over the tray.'), wait };
}
// The same act, for whoever holds the levers (the player, the demo or a pilot).
export function craneAct() {
  const p = cranePrompt();
  if (!p.wait) p.act();
}
// Where to hang a model to lower it into the tray: the middle of the span that fits, or the middle
// of the free stretch when it does not fit.
export function trayGoal(m) {
  const span = landing(m);
  return span ? (span[0] + span[1]) / 2 : TRAY_R - (free() * GB) / 2;
}
