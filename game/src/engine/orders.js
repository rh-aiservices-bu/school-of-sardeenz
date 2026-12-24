// Orders (inference requests): the belt, the dispatch desk (routing proxy), the waiting room
// (connection parking), the glass pipe to the tray, and the answers streaming back.
//
// An order goes: belt -> desk -> pipe -> its model -> served, or, when its model is not awake:
// desk -> waiting room -> (model wakes) -> pipe, or -> (patience runs out) -> 503.
// A model on its way to sleep drains first: what it has in hand is finished, and an order that
// reaches the desk for it meanwhile is refused with a 503.
// An order for a model that is not deployed has nothing to wait for: it leaves at once with a 404.

import {
  THREE,
  G,
  P,
  V3,
  lin,
  scene,
  sfx,
  burst,
  anim,
  later,
  emit,
  listen,
  glow,
  add,
  box,
  cyl,
  ball,
  capsule,
  sign,
  plate,
  F,
} from './kit.js';
import { RX, RN, TZ, TRAYS, TRAY_L, TRAY_R, WATER, DESK, wing, trayAt } from './world.js';
import { model } from './models.js';
import { addSpot, deskHand } from './player.js';

const Z = DESK.z;
const BELT_Y = 1.32;
const BELT_IN = -RX + 0.7; // where orders come through the wall
const BELT_OUT = DESK.x - 1.25; // where they stop, in front of the desk

// ---------- Belt and desk ----------
box(4.7, 0.26, 0.95, P.steel, -13.5, 1.02, Z, null, 0.08);
for (const x of [-15.3, -13.5, -11.7]) box(0.2, 0.9, 0.8, P.navy, x, 0.45, Z, null, 0.06);
const beltTex = (function () {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = '#3a3d4a';
  g.fillRect(0, 0, 64, 64);
  g.strokeStyle = '#62667a';
  g.lineWidth = 7;
  g.beginPath();
  g.moveTo(14, 6);
  g.lineTo(40, 32);
  g.lineTo(14, 58);
  g.stroke();
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(9, 1);
  tex.encoding = THREE.sRGBEncoding;
  return tex;
})();
const beltTop = add(
  new THREE.PlaneGeometry(4.6, 0.8),
  new THREE.MeshStandardMaterial({ map: beltTex, roughness: 0.8 }),
  -13.5,
  1.156,
  Z,
);
beltTop.rotation.x = -Math.PI / 2;
beltTop.castShadow = false;
box(1.1, 1.2, 0.3, P.navy, -15.75, 1.5, Z, null, 0.08).rotation.y = Math.PI / 2;
box(1.9, 1.1, 1.15, P.tin, DESK.x, 0.55, Z, null, 0.1);
box(2, 0.14, 1.25, P.navy, DESK.x, 1.14, Z, null, 0.06);
const lever = new THREE.Group();
lever.position.set(DESK.x - 0.6, 1.2, Z + 0.35);
scene.add(lever);
cyl(0.05, 0.6, P.steel, 0, 0.3, 0, lever);
ball(0.15, P.coral, 0, 0.64, 0, lever);
box(0.36, 0.14, 0.36, P.navy, DESK.x - 0.6, 1.24, Z + 0.35, null, 0.05);
const lampMesh = add(
  new THREE.SphereGeometry(0.16, 14, 10),
  glow(P.coral, 0.2),
  DESK.x + 0.65,
  1.38,
  Z + 0.35,
);
lampMesh.castShadow = false;
const lamp = (hex, k) => {
  lampMesh.material.color.copy(lin(hex));
  lampMesh.material.emissive.copy(lin(hex));
  lampMesh.material.emissiveIntensity = k;
};
sign(4.2, 0.95, plate('Dispatch desk', 'Routing proxy'), -13.2, 3.5, RN + 0.02);

// ---------- Waiting room: parked orders sit on a rack behind a barrier ----------
const WAIT_L = -8.9;
const WAIT_R = -4.8;
box(WAIT_R - WAIT_L, 0.3, 1.2, P.navy, (WAIT_L + WAIT_R) / 2, 0.95, Z, null, 0.08);
box(WAIT_R - WAIT_L - 0.1, 0.08, 1.1, P.tin, (WAIT_L + WAIT_R) / 2, 1.12, Z, null, 0.03);
for (const x of [WAIT_L + 0.3, WAIT_R - 0.3]) box(0.24, 0.84, 1, P.navy, x, 0.42, Z, null, 0.06);
sign(3.6, 0.95, plate('Waiting room', 'Parked requests'), -6.85, 3.5, RN + 0.02);
const boom = new THREE.Group(); // the barrier: lifts while parked orders are released
boom.position.set(WAIT_R + 0.05, 1.42, Z + 0.66);
scene.add(boom);
cyl(0.09, 1.5, P.navy, WAIT_R + 0.05, 0.75, Z + 0.66);
ball(0.13, P.sun, 0, 0, 0, boom);
for (let i = 0; i < 8; i++) {
  box(0.5, 0.13, 0.09, i % 2 ? P.navy : P.sun, -0.32 - i * 0.5, 0, 0, boom, 0.03);
}
let boomUp = 0; // seconds the barrier stays up
const bell = new THREE.Group();
bell.position.set(WAIT_R + 0.05, 2.45, Z);
scene.add(bell);
cyl(0.06, 2.5, P.navy, WAIT_R + 0.35, 1.25, Z);
box(0.5, 0.08, 0.1, P.navy, WAIT_R + 0.15, 2.5, Z, null, 0.03);
cyl(0.24, 0.3, P.sun, 0, -0.2, 0, bell, 0.12);
ball(0.12, P.sun, 0, -0.05, 0, bell);
ball(0.07, P.navy, 0, -0.38, 0, bell);
let bellT = 0;
const slotPos = (i) =>
  V3(
    WAIT_L + 0.42 + (i % 6) * 0.66,
    1.36 + Math.floor(i / 12) * 0.42,
    Z - 0.28 + (Math.floor(i / 6) % 2) * 0.56,
  );

// ---------- The glass pipe: desk to a manifold along the tray, with a tap every 2 GB ----------
const MAN_Y = 2.7;
const MAN_Z = TZ - 1.32;
const pipe = new THREE.CatmullRomCurve3(
  [
    V3(DESK.x + 0.1, 1.35, Z),
    V3(DESK.x + 0.1, 4.2, Z),
    V3(DESK.x + 0.35, 5, Z + 0.35),
    V3(DESK.x + 1.2, 5.2, Z + 1.4),
    V3(TRAY_L - 0.6, 5, -4.9),
    V3(TRAY_L - 0.45, 4.2, MAN_Z - 0.05),
    V3(TRAY_L - 0.4, 3.2, MAN_Z),
    V3(TRAY_L - 0.15, 2.76, MAN_Z),
    V3(TRAY_L + 0.15, MAN_Y, MAN_Z),
  ],
  false,
  'catmullrom',
  0.2,
);
pipe.arcLengthDivisions = 400;
const glass = new THREE.MeshStandardMaterial({
  color: lin('#ff8f9d'),
  transparent: true,
  opacity: 0.42,
  roughness: 0.15,
  depthWrite: false,
});
add(new THREE.TubeGeometry(pipe, 140, 0.24, 14, false), glass).castShadow = false;
const manL = pipe.getPointAt(1).x;
const manifold = cyl(0.24, TRAY_R - manL, glass, (TRAY_R + manL) / 2, MAN_Y, MAN_Z);
manifold.rotation.z = Math.PI / 2;
manifold.castShadow = false;
ball(0.27, P.navy, TRAY_R, MAN_Y, MAN_Z);
for (const k of [0.03, 0.28, 0.5, 0.72, 0.97]) {
  const p = pipe.getPointAt(k);
  const ring = add(new THREE.TorusGeometry(0.27, 0.055, 8, 18), P.navy, p.x, p.y, p.z);
  ring.quaternion.setFromUnitVectors(V3(0, 0, 1), pipe.getTangentAt(k));
}
for (const { n, L, R } of TRAYS) {
  const parent = n ? wing : null;
  for (let i = 0; i < 12; i++) {
    cyl(0.12, 0.3, P.navy, L + 0.3 + i * 0.6, MAN_Y - 0.3, MAN_Z, parent, 0.15);
  }
  for (const x of [L + 1.8, R - 1.8]) cyl(0.05, 1.3, P.navy, x, 2.0, MAN_Z - 0.02, parent);
  if (!n) continue;
  // The manifold goes on to the second tray.
  const more = cyl(0.24, R - TRAY_R, glass, (R + TRAY_R) / 2, MAN_Y, MAN_Z, wing);
  more.rotation.z = Math.PI / 2;
  more.castShadow = false;
  ball(0.27, P.navy, R, MAN_Y, MAN_Z, wing);
}
cyl(0.4, 0.3, P.navy, DESK.x + 0.1, 1.33, Z, null, 0.26);

// A point `d` units down the pipe towards the tap above x.
const pipeLen = pipe.getLength();
function tapX(x) {
  const from = TRAYS[trayAt(x)].L + 0.3;
  return from + Math.round((x - from) / 0.6) * 0.6;
}
const DROP = 1.4;
const routeLen = (x) => pipeLen + Math.max(0, tapX(x) - manL) + DROP;
function along(d, x, out) {
  if (d <= pipeLen) return pipe.getPointAt(Math.max(0, d / pipeLen), out);
  const run = Math.max(0, tapX(x) - manL);
  d -= pipeLen;
  if (d <= run) return out.set(manL + d, MAN_Y, MAN_Z);
  const k = Math.min(1, (d - run) / DROP);
  // Out of the tap and into the brine, just behind the model.
  return out.set(tapX(x), MAN_Y - k * (MAN_Y - WATER), MAN_Z + 0.65 * k);
}

// ---------- One order: a capsule with the model's letter, and a ring for its patience ----------
const ringGeo = new THREE.RingGeometry(0.27, 0.37, 30, 1, Math.PI / 2, -Math.PI * 2);
const pool = [];
function makeOrder() {
  const g = new THREE.Group();
  scene.add(g);
  const tube = new THREE.Group();
  g.add(tube);
  add(capsule(0.16, 0.24), P.coral, 0.12, 0, 0, tube).rotation.z = Math.PI / 2;
  const o = { g, tube, letter: '' };
  add(new THREE.CylinderGeometry(0.2, 0.2, 0.08, 18), P.white, 0, 0, 0.15, g).rotation.x =
    Math.PI / 2;
  o.face = sign(
    0.36,
    0.36,
    (c, W, H) => {
      c.fillStyle = P.navy;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.font = F(H * (o.letter.length > 1 ? 0.6 : 0.95));
      c.fillText(o.letter, W / 2, H * 0.56, W);
    },
    0,
    0,
    0.2,
    0,
    g,
    true,
  );
  o.ring = new THREE.Mesh(
    ringGeo.clone(),
    new THREE.MeshBasicMaterial({ color: lin(P.mint), side: THREE.DoubleSide }),
  );
  o.ring.position.z = 0.16;
  g.add(o.ring);
  return o;
}
const label = (o, text) => {
  o.letter = text;
  o.face.redraw();
};

const tokens = []; // the answers, streaming back
for (let i = 0; i < 36; i++) {
  const t = add(new THREE.SphereGeometry(0.12, 12, 8), glow(P.coral, 0.6));
  t.visible = false;
  tokens.push(t);
}

// ---------- State ----------
export const orders = []; // live orders, oldest first
export const tally = { served: 0, timedOut: 0, parked: 0, longestWait: 0 };
export const rules = { byHand: false, patience: 0, serveTime: 2.1, hangUp: 0 };
const rung = new Set(); // models the bell has rung for and that are not awake yet
let schedule = [];
let deskFree = 0; // when the desk hand can take the next order
let nextId = 1;

export function resetOrders() {
  for (const o of orders) retire(o);
  orders.length = 0;
  tokens.forEach((t) => (t.visible = false));
  Object.assign(tally, { served: 0, timedOut: 0, parked: 0, longestWait: 0 });
  rung.clear();
  schedule = [];
  deskFree = 0;
  boomUp = bellT = 0;
  lamp(P.coral, 0.2);
  lever.rotation.x = -0.55;
  deskHand.visible = !rules.byHand;
}
function retire(o) {
  o.tok++;
  o.g.visible = false;
  pool.push(o);
}
// Add orders to come: [{ t: seconds from now, model }].
export function addSchedule(list) {
  for (const s of list) schedule.push({ at: G.T + s.t, model: s.model });
  schedule.sort((a, b) => a.at - b.at);
}
export const pending = () => schedule.length;

// An order comes through the wall and rides the belt.
export function spawn(id) {
  const o = pool.pop() || makeOrder();
  Object.assign(o, {
    id: nextId++,
    model: id,
    state: 'belt', // belt | ready | pipe | working | parked | gone
    slot: -1,
    to: null, // the instance that answers it, once it is known
    left: rules.patience, // patience remaining, seconds (0 means no limit)
    waited: 0,
    tok: (o.tok || 0) + 1,
    arrived: G.T,
    begun: 0, // when its model started on it
  });
  o.g.visible = true;
  o.tube.visible = true;
  o.ring.visible = false;
  o.g.position.set(BELT_IN, BELT_Y, Z);
  o.g.rotation.set(0, 0, 0);
  label(o, id);
  orders.push(o);
  emit('orderArrived', { order: o, model: id });
  return o;
}

function drop(o) {
  orders.splice(orders.indexOf(o), 1);
  retire(o);
}
// Runs an animation for as long as nothing else happens to the order.
function move(o, dur, fn, done) {
  const tok = ++o.tok;
  anim(
    dur,
    (e, k) => tok === o.tok && fn(e, k),
    () => tok === o.tok && done && done(),
  );
}
function hop(o, to, dur, height, done) {
  const from = o.g.position.clone();
  move(
    o,
    dur,
    (k) => {
      o.g.position.lerpVectors(from, to, k);
      o.g.position.y += Math.sin(k * Math.PI) * height;
    },
    done,
  );
}

// The desk reads the name, looks at the board, and sends the order on or parks it.
function dispatch(o) {
  const m = model(o.model);
  const known = !!m && m.deployed;
  if (known) m.lastAsked = G.T;
  deskHand.pull = 1;
  anim(
    0.3,
    (k) => (lever.rotation.x = -0.55 + 1.1 * k),
    () => anim(0.4, (k) => (lever.rotation.x = 0.55 - 1.1 * k)),
  );
  lamp(known && m.awake && !m.draining ? P.mint : P.coral, 1.2);
  if (!known) turnAway(o);
  else if (m.draining) refuse(o);
  else if (m.awake) route(o, m);
  else park(o);
}
function route(o, m) {
  o.state = 'pipe';
  o.to = m;
  o.slot = -1;
  o.ring.visible = false;
  hop(o, pipe.getPointAt(0), 0.4, 0.6, () => {
    sfx.whoosh();
    emit('orderSent', { order: o, model: o.model });
    move(
      o,
      routeLen(m.mesh.position.x) / 6.2,
      (_, k) => along(k * routeLen(m.mesh.position.x), m.mesh.position.x, o.g.position),
      () => work(o, m),
    );
  });
}
function work(o, m) {
  o.state = 'working';
  o.begun = G.T;
  o.g.visible = false;
  m.working++;
  m.mood = 'working';
  const x = tapX(m.mesh.position.x);
  sfx.splash();
  burst(12, x, WATER, MAN_Z + 0.6, '#d7ecff', 2, 3, 0.7);
  for (let i = 0; i < 6; i++) later(0.5 + i * 0.16, () => o.state === 'working' && stream(m));
  move(
    o,
    typeof rules.serveTime === 'function' ? rules.serveTime(m) : rules.serveTime,
    () => {},
    () => {
      letGo(m);
      m.lastAsked = G.T;
      tally.served++;
      lamp(P.mint, 1.2);
      sfx.ding();
      const done = { order: o, model: o.model, waited: o.waited };
      drop(o);
      emit('orderServed', done);
    },
  );
}
// An instance has one order less in hand.
function letGo(m) {
  m.working = Math.max(0, m.working - 1);
  if (!m.working && m.awake) m.mood = 'awake';
}
// The answer takes too long and the caller hangs up.
function hangUp(o) {
  const m = o.to;
  letGo(m);
  o.g.position.set(tapX(m.mesh.position.x), WATER + 0.9, MAN_Z + 0.65);
  o.g.visible = true;
  leave(o, 'late');
  emit('orderTimedOut', { order: o, model: o.model });
}
// One token of an answer goes back up the pipe.
function stream(m) {
  const t = tokens.find((x) => !x.visible);
  if (!t) return;
  t.visible = true;
  const x = m.mesh.position.x;
  const len = routeLen(x);
  anim(
    len / 8,
    (_, k) => along((1 - k) * len, x, t.position),
    () => (t.visible = false),
  );
}

function park(o) {
  o.state = 'parked';
  const taken = new Set(orders.map((x) => x.slot));
  let i = 0;
  while (taken.has(i)) i++;
  o.slot = i;
  o.ring.visible = o.left > 0;
  drawRing(o);
  hop(o, slotPos(i), 0.6, 0.8);
  tally.parked++;
  const first = !rung.has(o.model);
  if (first) {
    rung.add(o.model);
    bellT = 1.6;
    sfx.bell();
  }
  emit('orderParked', { order: o, model: o.model, first });
}
export const parkedFor = (id) =>
  orders.filter((o) => o.state === 'parked' && (!id || o.model === id));
// Orders past the desk or the barrier that this instance still has to answer.
const IN_HAND = ['released', 'pipe', 'working'];
export const inHand = (m) => orders.filter((o) => o.to === m && IN_HAND.includes(o.state));

// Off the desk or the rack, with an error code on it.
function leave(o, code) {
  tally.timedOut++;
  o.state = 'gone';
  o.slot = -1;
  o.ring.visible = false;
  label(o, code);
  sfx.bad();
  const to = o.g.position.clone().add(V3(0, 0.9, 0.9));
  hop(o, to, 0.7, 0.5, () => {
    burst(14, to.x, to.y, to.z, P.pale, 2.5, 2, 0.8, 1);
    drop(o);
  });
}
function expire(o) {
  tally.longestWait = Math.max(tally.longestWait, o.waited);
  leave(o, '503');
  if (!parkedFor(o.model).length) rung.delete(o.model);
  emit('orderTimedOut', { order: o, model: o.model });
}
// Its model is draining: turned away at the desk, without a wait.
function refuse(o) {
  leave(o, '503');
  emit('orderRefused', { order: o, model: o.model });
}
// Nobody deployed that model: the desk does not know the name.
function turnAway(o) {
  leave(o, '404');
  emit('orderNotFound', { order: o, model: o.model });
}

listen((e) => {
  if (e.type !== 'woke' && e.type !== 'deployed') return;
  // Everyone who was waiting for this model goes through together.
  const list = parkedFor(e.model);
  rung.delete(e.model);
  if (!list.length) return;
  boomUp = 1.6;
  list.forEach((o, i) => {
    o.state = 'released';
    o.to = e.instance;
    tally.longestWait = Math.max(tally.longestWait, o.waited);
    o.ring.visible = false;
    later(0.35 + i * 0.18, () => route(o, e.instance));
  });
  emit('ordersReleased', { model: e.model, count: list.length });
});

// ---------- By hand: the player pulls the lever ----------
export const readyOrder = () => orders.find((o) => o.state === 'ready');
addSpot({
  name: 'desk',
  x: DESK.x,
  z: Z + 1.55,
  r: 1.6,
  label: () => 'Send order',
  can: () => rules.byHand && !!readyOrder(),
  act() {
    const o = readyOrder();
    sfx.pick();
    dispatch(o);
    emit('leverPulled', { order: o, model: o.model });
  },
  mark: [DESK.x, 2.5, Z],
});

// ---------- Every frame ----------
function drawRing(o) {
  const k = rules.patience ? Math.max(0, o.left / rules.patience) : 1;
  o.ring.geometry.setDrawRange(0, Math.ceil(k * 30) * 6);
  o.ring.material.color.copy(lin(k > 0.5 ? P.mint : k > 0.25 ? P.sun : P.coral));
}
export function stepOrders(dt) {
  while (schedule.length && G.T >= schedule[0].at) spawn(schedule.shift().model);
  // The belt: orders queue up behind the one at the desk.
  let stop = BELT_OUT;
  for (const o of orders) {
    if (o.state !== 'belt' && o.state !== 'ready') continue;
    const p = o.g.position;
    p.x = Math.min(stop, p.x + dt * 1.9);
    if (o.state === 'belt' && p.x >= BELT_OUT - 0.01) {
      if (rules.byHand) {
        o.state = 'ready';
        sfx.ding();
        emit('orderReady', { order: o, model: o.model });
      } else if (G.T >= deskFree) {
        deskFree = G.T + 0.45;
        dispatch(o);
      }
    }
    stop = p.x - 0.62;
  }
  if (rules.byHand && readyOrder()) lamp(P.sun, 0.7 + Math.sin(G.T * 8) * 0.5);
  for (const o of orders.slice()) {
    if (o.state === 'working' && rules.hangUp && G.T - o.begun > rules.hangUp) hangUp(o);
    if (o.state !== 'parked') continue;
    o.waited += dt;
    if (o.left > 0) {
      o.left -= dt;
      drawRing(o);
      if (o.left <= 0) expire(o);
    }
  }
  boomUp = Math.max(0, boomUp - dt);
  boom.rotation.z += ((boomUp > 0 ? -1.25 : 0) - boom.rotation.z) * (1 - Math.exp(-dt * 7));
  bellT = Math.max(0, bellT - dt);
  bell.rotation.z = Math.sin(G.T * 22) * 0.5 * Math.min(1, bellT);
  beltTex.offset.x = -((G.T * 0.5) % 1);
}
