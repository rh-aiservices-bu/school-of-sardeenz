// The cast: blueprints on the pantry shelf and the instances made from them, and how they live
// (snores, thrashes, yawns, blinks).
//
// A blueprint is a model's weights on disk. It stays on its berth for the whole shift. The crane
// lifts a copy off it; lowered into the tray, the copy loads and becomes an instance. An instance
// that is put to sleep stays in the tray, grey and at KEEP of its size.
//
// An instance is told apart by its `key`, never by its letter: `id` names the model it runs. By
// default a model has one instance at most (`modelRules.copies`).

import { G, P, clamp, scene, sfx, burst, anim, emit } from './kit.js';
import { GB, TZ, WATER, SHELF_TOP, room, buildPantry } from './world.js';
import { makeCreature, makeSnores, girth, GHOST } from './actors.js';

export const CAST = [
  { id: 'B', kind: 'generative', engine: 'vLLM', gb: 12 },
  { id: 'C', kind: 'generative', engine: 'vLLM', gb: 8 },
  { id: 'D', kind: 'generative', engine: 'vLLM', gb: 8 },
  { id: 'E', kind: 'embedding', engine: 'vLLM', gb: 4 },
  { id: 'P', kind: 'predictive', engine: 'MLServer', gb: 2 },
];
const berths = buildPantry(CAST);
export const KEEP = 0.4; // the part of its size a sleeping model still holds on the GPU
const keptOf = (gb) => Math.round(gb * KEEP * 100) / 100;
const GHOST_USED = 0.2; // a blueprint whose model is already deployed
export const modelRules = { copies: 1 }; // how many instances one model may have: number or (id) => number
const berthOf = (i) => berths[i].x + room.shift; // the shelf stands further east in a wide room

export const lengthOf = (m) => (m.shown + m.swell) * GB;
export const floatY = (m) => WATER + 0.11 * girth(lengthOf(m));
export const shelfY = (m) =>
  SHELF_TOP + (m.kind === 'predictive' ? 0.27 : 0.52 * girth(lengthOf(m)));

// ---------- Blueprints: one per model, fixed on the shelf ----------
const prints = CAST.map((c, i) => {
  const mesh = makeCreature(c.kind, c.id, c.gb * GB);
  scene.add(mesh);
  const look = { shown: c.gb, swell: 0, faint: 0, slim: null };
  return { ...c, index: i, mesh, berth: berthOf(i), place: 'shelf', blueprint: true, ...look };
});
export const blueprints = []; // the ones this level shows
export const blueprint = (id) => blueprints.find((b) => b.id === id);

// ---------- Instances ----------
// One record per model exists from the start and waits, unseen, at its berth (place 'shelf').
// Others are made when a level allows more copies and the crane lifts one.
const records = [];
function makeRecord(c, n) {
  const mesh = makeCreature(c.kind, c.id, c.gb * GB);
  mesh.visible = false;
  scene.add(mesh);
  const m = {
    ...c, // id, kind, engine, gb (declared size)
    key: n ? `${c.id}#${n + 1}` : c.id, // its own name: 'B', 'B#2'
    index: CAST.indexOf(c),
    mesh,
    snores: makeSnores(),
    berth: berthOf(CAST.indexOf(c)),
    full: c.gb, // GB it needs awake; a level may change it
    kept: keptOf(c.gb), // GB it keeps while asleep
    size: c.gb, // what the ledger counts now
    shown: c.gb, // what the mesh shows, easing towards `size`
    swell: 0, // GB added to the mesh for a moment: a wake that found no room
    place: 'shelf', // shelf (there is no instance) | crane | tray
    tray: null, // the GPU it is on, by number
    mood: 'blueprint', // blueprint | hooked | loading | waking | awake | working | asleep
    deployed: false, // instantiated: it has been lowered into a tray
    awake: false, // can serve
    asleep: false, // in the tray, shrunk
    rising: false, // loading or waking: will be awake in a moment
    draining: false, // about to sleep or go: finishes what it is answering and takes nothing new
    replaced: false, // the model's orders go to another instance now: this one may be removed
    awakeSince: 0, // game clock when it could last begin to serve
    lastAsked: null, // game clock when it was last asked for
    working: 0, // requests it is serving
    epoch: 0, // bumped when its story changes, so older animations let go
    thrash: 0,
  };
  records.push(m);
  return m;
}
CAST.forEach((c) => makeRecord(c, 0));

export const instances = []; // every record of this level's models, idle ones included
const copiesOf = (id) => instances.filter((m) => m.id === id);
// The instance that stands for a model: the one that can serve, else the one closest to it.
const RANK = [
  (m) => m.awake && !m.draining && !m.replaced,
  (m) => m.awake && !m.draining,
  (m) => m.awake,
  (m) => m.rising,
  (m) => m.deployed,
  (m) => m.place === 'crane',
  () => true,
];
export function model(id) {
  const list = copiesOf(id);
  for (const test of RANK) {
    const m = list.find(test);
    if (m) return m;
  }
  return undefined;
}
export const models = () => blueprints.map((b) => model(b.id)); // one per model, in cast order
// Whether the crane may lift a copy off this blueprint.
export function available(id) {
  const { copies } = modelRules;
  const most = typeof copies === 'function' ? copies(id) : copies;
  return copiesOf(id).filter((m) => m.place !== 'shelf').length < most;
}

// The routing map's word for it. A model on its way up reads ASLEEP or LOADING until it can serve.
export function status(m) {
  if (m.replaced && m.deployed) return 'DRAINING';
  if (m.awake) return 'AWAKE';
  if (!m.deployed) return 'ON SHELF';
  return m.asleep || m.mood === 'waking' ? 'ASLEEP' : 'LOADING';
}
// A level changes what an instance needs: `full` GB awake, `kept` GB asleep.
export function setSize(m, full, kept) {
  m.full = full;
  m.kept = kept === undefined ? keptOf(full) : kept;
  m.size = m.asleep ? m.kept : m.full;
}

// The awake model nobody has asked for in the longest time: the next one to make room.
export function oldest() {
  const asked = (m) => (m.lastAsked === null ? -1e9 : m.lastAsked);
  return instances.filter((m) => m.awake).sort((a, b) => asked(a) - asked(b))[0] || null;
}

export function resetModels(list) {
  instances.length = blueprints.length = 0;
  for (const b of prints) {
    b.mesh.visible = list.some((c) => c.id === b.id);
    if (!b.mesh.visible) continue;
    b.berth = berthOf(b.index);
    b.shown = b.gb;
    b.faint = 0;
    b.slim = null;
    b.mesh.setLength(lengthOf(b));
    b.mesh.position.set(b.berth, shelfY(b), TZ);
    b.mesh.eyes(true);
    b.mesh.gape(0);
    blueprints.push(b);
  }
  for (const m of records) {
    const want = m.key === m.id && list.find((c) => c.id === m.id);
    m.epoch++;
    scene.attach(m.mesh);
    m.mesh.visible = false;
    m.snores.forEach((z) => (z.visible = false));
    m.berth = berthOf(m.index);
    if (!want) continue;
    const inTray = want.at === 'tray';
    const asleep = inTray && !!want.asleep;
    clear(m);
    Object.assign(m, {
      place: inTray ? 'tray' : 'shelf',
      tray: inTray ? want.tray || 0 : null,
      awakeSince: G.T,
      mood: asleep ? 'asleep' : inTray ? 'awake' : 'blueprint',
      deployed: inTray,
      awake: inTray && !asleep,
      asleep,
      lastAsked: want.askedAgo === undefined ? null : G.T - want.askedAgo,
    });
    setSize(m, want.size || m.gb);
    m.shown = m.size;
    m.mesh.setLength(lengthOf(m));
    if (inTray) m.mesh.position.y = floatY(m);
    m.mesh.paint(inTray ? 1 : 0, asleep ? 0 : 1);
    m.mesh.eyes(!asleep);
    m.mesh.visible = inTray;
    instances.push(m);
  }
}
// No instance: an unseen record at its berth.
function clear(m) {
  m.epoch++;
  Object.assign(m, { place: 'shelf', tray: null, mood: 'blueprint', working: 0, thrash: 0 });
  Object.assign(m, { deployed: false, awake: false, asleep: false, rising: false });
  Object.assign(m, { replaced: false });
  Object.assign(m, { draining: false, swell: 0, size: m.full, shown: m.full });
  m.mesh.setLength(lengthOf(m));
  m.mesh.position.set(m.berth, shelfY(m), TZ);
  m.mesh.rotation.set(0, 0, 0);
  m.mesh.scale.setScalar(1);
  m.mesh.paint(0, 1);
  m.mesh.eyes(true);
  m.mesh.gape(0);
  m.mesh.visible = false;
}

// ---------- A copy comes off the shelf, and goes back into it ----------
export function lift(id) {
  let m = copiesOf(id).find((x) => x.place === 'shelf');
  if (!m) {
    const spare = records.find((x) => x.id === id && !instances.includes(x));
    const first = copiesOf(id)[0];
    m = spare || makeRecord(CAST[first.index], copiesOf(id).length);
    setSize(m, first.full, first.kept);
    m.lastAsked = null;
    instances.push(m);
  }
  clear(m);
  m.mesh.visible = true;
  return m;
}
export function dissolve(m) {
  const e = ++m.epoch;
  m.place = 'shelf';
  m.deployed = m.awake = m.asleep = m.rising = m.draining = m.replaced = false;
  m.mood = 'blueprint';
  anim(
    0.5,
    (k) => e === m.epoch && m.mesh.paint(0, 1, GHOST * (1 - k)),
    () => e === m.epoch && clear(m),
  );
}

// ---------- Loading, falling asleep and waking ----------
// It stays where it is, gives back most of its memory and turns grey.
export function fallAsleep(m) {
  const e = ++m.epoch;
  m.awake = m.draining = m.rising = false;
  m.asleep = true;
  m.mood = 'asleep';
  m.size = m.kept;
  m.working = 0;
  m.mesh.rotation.set(0, 0, 0);
  m.mesh.eyes(false);
  m.mesh.gape(0);
  anim(0.6, (k) => e === m.epoch && m.mesh.paint(1, 1 - k));
  emit('slept', { model: m.id, instance: m });
}
// A yawn, and it can serve.
function yawn(m, e, dur, type) {
  m.mesh.eyes(true);
  sfx.yawn();
  anim(
    dur,
    (_, k) => {
      if (e !== m.epoch) return;
      const s = Math.sin(k * Math.PI);
      m.mesh.gape(s);
      m.mesh.position.y = floatY(m) + s * 0.3 * m.mesh.girth;
    },
    () => {
      if (e !== m.epoch) return;
      m.mood = 'awake';
      m.awake = true;
      m.awakeSince = G.T;
      m.rising = false;
      sfx.ok();
      burst(10, m.mesh.position.x - lengthOf(m) * 0.38, WATER, TZ, P.white, 1, 2, 0.9, -2);
      emit(type, { model: m.id, instance: m });
    },
  );
}
// Grows back and takes its colours again. Its memory counts in full from this moment.
export function wakeUp(m, quick) {
  const e = ++m.epoch;
  const speed = quick ? 0.6 : 1;
  m.asleep = false;
  m.rising = true;
  m.mood = 'waking';
  m.size = m.full;
  anim(
    0.6 * speed,
    (k) => e === m.epoch && m.mesh.paint(1, k),
    () => e === m.epoch && yawn(m, e, 0.6 * speed, 'woke'),
  );
}
// The copy fills in. The haul from the shelf stood for the load from disk; this is the short end of it.
export function load(m, quick) {
  const e = ++m.epoch;
  const speed = quick ? 0.5 : 1;
  m.deployed = m.rising = true;
  m.mood = 'loading';
  anim(
    1.5 * speed,
    (_, k) => e === m.epoch && m.mesh.paint(clamp(k * 1.15 - 0.15, 0, 1), 1),
    () => e === m.epoch && yawn(m, e, 0.7 * speed, 'deployed'),
  );
}
// Patted without the room to wake: it swells, bumps into its neighbours and shrinks back.
export function bumpAwake(m, room, bump, done) {
  const by = Math.min(m.full - m.size, room + 0.7);
  m.mesh.eyes(true);
  anim(
    0.35,
    (k) => (m.swell = by * k),
    () => {
      bump();
      anim(
        0.5,
        (k) => (m.swell = by * (1 - k)),
        () => {
          m.mesh.eyes(false);
          done();
        },
      );
    },
  );
}

// ---------- Life ----------
// The mesh follows a size smoothly.
function resize(m, size, dt, rate) {
  if (Math.abs(size - m.shown) < 0.001 && m.swell === m.swollen) return;
  m.shown += (size - m.shown) * (1 - Math.exp(-dt * rate));
  if (Math.abs(size - m.shown) < 0.01) m.shown = size;
  m.swollen = m.swell;
  m.mesh.setLength(lengthOf(m));
  m.mesh.gape(0);
}
function animateBlueprints(dt) {
  for (const b of blueprints) {
    const m = model(b.id);
    if (!m.deployed || b.slim) {
      resize(b, b.slim || m.full, dt, 3);
      b.mesh.position.y = shelfY(b);
    }
    // One in use is fainter than one that is still to be had.
    b.faint += ((m.deployed ? 1 : 0) - b.faint) * (1 - Math.exp(-dt * 4));
    b.mesh.paint(0, 1, GHOST + (GHOST_USED - GHOST) * b.faint);
  }
}
export function animateModels(dt) {
  const T = G.T;
  animateBlueprints(dt);
  for (const m of instances) {
    const f = m.mesh;
    const seen = m.place !== 'shelf';
    if (seen) resize(m, m.size, dt, m.mood === 'waking' ? 6 : 3);
    const up = m.mood === 'awake' || m.mood === 'working';
    const hooked = m.mood === 'hooked';
    // A copy only sways on the hook; an instance fights it.
    const calmest = m.deployed ? 0.35 : 0.12;
    m.thrash = hooked ? Math.max(calmest, m.thrash - dt * (m.deployed ? 0.25 : 4)) : 1;
    const t = T + m.index * 1.7; // nobody moves in step
    f.tail.rotation.y =
      Math.sin(t * (up ? 5 : hooked ? 13 : 1.2)) * (up ? 0.38 : hooked ? 0.5 * m.thrash : 0.06);
    f.fins.forEach((x) => (x.rotation.z = Math.sin(t * (up ? 6 : 2)) * (up ? 0.4 : 0.08)));
    f.scale.y = m.mood === 'asleep' ? 1 + Math.sin(t * 1.8) * 0.025 : 1;
    if (hooked) f.rotation.z = Math.sin(t * 9) * 0.05 * m.thrash;
    if (m.mood === 'asleep') f.position.y = floatY(m) + Math.sin(t * 1.2) * 0.02;
    if (m.mood === 'loading' && Math.random() < dt * 9) {
      const x = f.position.x + (Math.random() - 0.5) * lengthOf(m);
      burst(1, x, WATER, TZ + 0.5 * f.girth, P.white, 0.3, 1.2, 0.8, -1);
    }
    if (up) {
      const busy = m.mood === 'working';
      f.position.y = floatY(m) + Math.sin(t * (busy ? 11 : 1.7)) * (busy ? 0.06 : 0.035);
      f.rotation.z = busy ? Math.sin(t * 15) * 0.07 : 0;
      f.rotation.y = Math.sin(t * 1.1) * 0.03;
      f.eyes(t % 3.4 > 0.13); // blink
      if (Math.random() < dt * (busy ? 6 : 1.2)) {
        const x = f.position.x - lengthOf(m) * 0.45;
        burst(1, x, WATER, TZ + (Math.random() - 0.5) * 0.4, P.white, 0.3, 0.9, 1, -1);
      }
    }
    const s = f.girth;
    m.snores.forEach((z, i) => {
      const k = (t * 0.45 + i / 3) % 1;
      z.visible = m.mood === 'asleep';
      z.position.set(
        f.position.x - lengthOf(m) * 0.36 + k * 0.5 * s,
        f.position.y + (0.75 + k * 1.3) * s,
        TZ + 0.3,
      );
      z.scale.setScalar((0.25 + k * 0.4) * Math.max(s, 0.6));
      z.material.opacity = 1 - k;
    });
  }
}
