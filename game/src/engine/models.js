// The cast: what each model is, where it is, and how it lives (snores, thrashes, yawns, blinks).
// A model's `size` is what the ledger counts; the mesh follows it smoothly when a level changes it.

import { G, P, scene, sfx, burst, anim, emit } from './kit.js';
import { GB, TZ, WATER, SHELF_TOP, buildPantry } from './world.js';
import { makeCreature, makeSnores, girth } from './actors.js';

export const CAST = [
  { id: 'B', kind: 'generative', engine: 'vLLM', gb: 12 },
  { id: 'C', kind: 'generative', engine: 'vLLM', gb: 8 },
  { id: 'D', kind: 'generative', engine: 'vLLM', gb: 8 },
  { id: 'E', kind: 'embedding', engine: 'vLLM', gb: 4 },
  { id: 'P', kind: 'predictive', engine: 'MLServer', gb: 2 },
];
const berths = buildPantry(CAST);

// Every model is built once; a level shows the ones it casts.
export const all = CAST.map((c, i) => {
  const mesh = makeCreature(c.kind, c.id, c.gb * GB);
  mesh.visible = false;
  scene.add(mesh);
  return {
    ...c, // id, kind, engine, gb (declared size)
    index: i,
    mesh,
    snores: makeSnores(),
    berth: berths[i].x,
    size: c.gb, // what the ledger counts now
    shown: c.gb, // what the mesh shows, easing towards `size`
    place: 'shelf', // shelf | crane | tray
    mood: 'asleep', // asleep | hooked | landing | awake | working
    awake: false, // can serve
    draining: false, // about to sleep: finishes what it is answering and takes nothing new
    isNew: true, // never been in the tray
    lastAsked: null, // game clock when it was last asked for
    working: 0, // requests it is serving
    epoch: 0, // bumped when its story changes, so older animations let go
    thrash: 0,
    alarm: 0,
  };
});
export const cast = []; // the models of the current level, in cast order
export const model = (id) => cast.find((m) => m.id === id);
export const lengthOf = (m) => m.shown * GB;
export const floatY = (m) => WATER + 0.11 * girth(lengthOf(m));
export const shelfY = (m) =>
  SHELF_TOP + (m.kind === 'predictive' ? 0.27 : 0.52 * girth(lengthOf(m)));
export const status = (m) => (m.awake ? 'AWAKE' : m.isNew && m.place !== 'tray' ? 'NEW' : 'ASLEEP');

// The awake model nobody has asked for in the longest time: the next one to make room.
export function oldest() {
  const asked = (m) => (m.lastAsked === null ? -1e9 : m.lastAsked);
  return cast.filter((m) => m.awake).sort((a, b) => asked(a) - asked(b))[0] || null;
}

export function resetModels(list) {
  cast.length = 0;
  for (const m of all) {
    const want = list.find((c) => c.id === m.id);
    m.epoch++;
    scene.attach(m.mesh);
    m.mesh.visible = !!want;
    m.snores.forEach((z) => (z.visible = false));
    if (!want) continue;
    const inTray = want.at === 'tray';
    m.size = m.shown = want.size || m.gb;
    m.mesh.setLength(lengthOf(m));
    Object.assign(m, {
      place: inTray ? 'tray' : 'shelf',
      mood: inTray ? 'awake' : 'asleep',
      awake: inTray,
      draining: false,
      isNew: want.isNew === undefined ? !inTray : want.isNew,
      lastAsked: want.askedAgo === undefined ? null : G.T - want.askedAgo,
      working: 0,
      thrash: 0,
      alarm: 0,
    });
    m.mesh.position.set(m.berth, shelfY(m), TZ);
    m.mesh.rotation.set(0, 0, 0);
    m.mesh.scale.setScalar(1);
    m.mesh.tint(inTray ? 1 : 0);
    m.mesh.eyes(inTray);
    m.mesh.gape(0);
    cast.push(m);
  }
}

// ---------- Falling asleep and waking ----------
export function fallAsleep(m) {
  const e = ++m.epoch;
  m.awake = m.draining = false;
  m.isNew = false;
  m.working = 0;
  m.mesh.eyes(false);
  m.mesh.gape(0);
  anim(0.6, (k) => e === m.epoch && m.mesh.tint(1 - k));
  emit('slept', { model: m.id });
}
// Colour comes back, then a yawn. The model can serve once the yawn is over.
export function wakeUp(m, quick) {
  const e = ++m.epoch;
  m.mood = 'landing';
  m.mesh.rotation.set(0, 0, 0);
  const speed = quick ? 0.5 : 1;
  anim(
    0.9 * speed,
    () => {},
    () => {
      if (e !== m.epoch) return;
      anim(
        1.1 * speed,
        (k) => e === m.epoch && m.mesh.tint(k),
        () => {
          if (e !== m.epoch) return;
          m.mesh.eyes(true);
          sfx.yawn();
          anim(
            0.9 * speed,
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
              m.isNew = false;
              sfx.ok();
              burst(10, m.mesh.position.x - lengthOf(m) * 0.38, WATER, TZ, P.white, 1, 2, 0.9, -2);
              emit('awake', { model: m.id });
            },
          );
        },
      );
    },
  );
}

// ---------- Life ----------
export function animateModels(dt) {
  const T = G.T;
  for (const m of cast) {
    const f = m.mesh;
    if (Math.abs(m.size - m.shown) > 0.001) {
      m.shown += (m.size - m.shown) * (1 - Math.exp(-dt * 3));
      if (Math.abs(m.size - m.shown) < 0.01) m.shown = m.size;
      f.setLength(lengthOf(m));
      f.gape(0);
    }
    const up = m.mood === 'awake' || m.mood === 'working';
    const hooked = m.mood === 'hooked';
    m.thrash = hooked ? Math.max(0.35, m.thrash - dt * 0.25) : 1;
    const t = T + m.index * 1.7; // nobody moves in step
    f.tail.rotation.y =
      Math.sin(t * (up ? 5 : hooked ? 13 : 1.2)) * (up ? 0.38 : hooked ? 0.5 * m.thrash : 0.06);
    f.fins.forEach((x) => (x.rotation.z = Math.sin(t * (up ? 6 : 2)) * (up ? 0.4 : 0.08)));
    f.scale.y = m.mood === 'asleep' ? 1 + Math.sin(t * 1.8) * 0.025 : 1;
    if (hooked) f.rotation.z = Math.sin(t * 9) * 0.05 * m.thrash;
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
