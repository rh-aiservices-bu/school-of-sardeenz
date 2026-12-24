// Runner catalog and engine bay: engines arrive as crates and plug into one of two slots.
// A model can only be lowered into the tray when its engine is in the bay.

import {
  THREE,
  G,
  P,
  V3,
  lin,
  scene,
  say,
  sfx,
  burst,
  anim,
  emit,
  glow,
  add,
  box,
  cyl,
  sign,
  roundRect,
  plate,
  F,
} from './kit.js';
import { RX, TZ, BAY_X, TRAY_L } from './world.js';
import { player, addSpot } from './player.js';

// ---------- The bay ----------
box(3.15, 1.3, 1.75, P.navy, (BAY_X[0] + BAY_X[1]) / 2, 0.65, TZ, null, 0.12);
for (const x of BAY_X) box(1.15, 0.12, 1.15, P.tin, x, 1.34, TZ, null, 0.05);
cyl(0.13, 0.6, P.tinD, TRAY_L - 0.5, 1, TZ).rotation.z = Math.PI / 2;
sign(1.9, 0.5, plate('Engine bay'), (BAY_X[0] + BAY_X[1]) / 2, 0.42, TZ + 0.885);
const lamps = BAY_X.map((x) => {
  const m = add(new THREE.SphereGeometry(0.13, 14, 10), glow(P.coral, 0.25), x, 1.0, TZ + 0.89);
  m.castShadow = false;
  return m;
});
const lamp = (i, hex, k) => {
  const m = lamps[i].material;
  m.color.copy(lin(hex));
  m.emissive.copy(lin(hex));
  m.emissiveIntensity = k;
};

// ---------- The catalog rack on the west wall ----------
const CX = -RX + 1.15;
box(0.25, 3.2, 4.8, P.navy, -RX + 0.4, 1.6, -2.2, null, 0.08);
for (const y of [0.48, 2.15, 3.2]) box(1.6, 0.14, 4.8, P.navy, CX, y, -2.2, null, 0.06);
for (const z of [-4.5, 0.1]) box(0.14, 3.2, 0.14, P.navy, CX + 0.7, 1.6, z, null, 0.05);
for (const [z, c] of [
  [-3.6, P.tinD],
  [-2.2, P.pale],
  [-0.8, P.tinD],
]) {
  box(0.8, 0.8, 0.8, c, CX - 0.05, 2.62, z, null, 0.1);
}
sign(3.6, 0.95, plate('Runner catalog', 'Engines'), -RX + 0.02, 4.4, -2.2, Math.PI / 2);

function makeCrate(name, sub, colour, band, home) {
  const g = new THREE.Group();
  box(1, 1, 1, colour, 0, 0, 0, g, 0.12);
  box(1.04, 0.16, 1.04, band, 0, 0.3, 0, g, 0.05);
  box(1.04, 0.16, 1.04, band, 0, -0.3, 0, g, 0.05);
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    sign(
      0.82,
      0.4,
      (c, W, H) => {
        c.fillStyle = P.white;
        roundRect(c, 2, 2, W - 4, H - 4, 8);
        c.fill();
        c.fillStyle = P.navy;
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        c.font = F(H * 0.5);
        c.fillText(name, W / 2, H * 0.36);
        c.font = F(H * 0.24, 700);
        c.fillText(sub.toUpperCase(), W / 2, H * 0.76);
      },
      Math.sin(a) * 0.505,
      0,
      Math.cos(a) * 0.505,
      a,
      g,
    );
  }
  g.position.copy(home);
  g.home = home.clone();
  g.name = name;
  scene.add(g);
  return g;
}
export const crates = {
  vLLM: makeCrate('vLLM', 'LLMs · embeddings', P.blue, P.blueD, V3(CX + 0.1, 1.06, -3.2)),
  MLServer: makeCrate('MLServer', 'predictive', P.orange, P.orangeD, V3(CX + 0.1, 1.06, -1.2)),
};

// ---------- State ----------
const slots = [null, null]; // engine names, by slot
export const bayRules = { reject: null }; // a level may refuse an engine: (name) => line or null
export const installed = (name) => slots.includes(name);
export const engineOf = (m) => (installed(m.engine) ? m.engine : '—');
const SLOT_Y = 1.9;

export function resetBay(engines) {
  slots.fill(null);
  for (const c of Object.values(crates)) {
    scene.attach(c);
    c.position.copy(c.home);
    c.rotation.set(0, 0, 0);
    c.settled = true;
  }
  lamps.forEach((_, i) => lamp(i, P.coral, 0.25));
  engines.forEach((name, i) => {
    slots[i] = name;
    crates[name].position.set(BAY_X[i], SLOT_Y, TZ);
    lamp(i, P.mint, 1.1);
  });
}
// Engines hum once they are in.
export function hum() {
  slots.forEach((name, i) => {
    const c = name && crates[name];
    if (c && c.parent === scene && c.settled !== false) {
      c.position.set(BAY_X[i], SLOT_Y + Math.sin(G.T * 24 + i) * 0.006, TZ);
    }
  });
}

// ---------- Carrying crates ----------
function pickUp(name) {
  if (G.carry) putBack(G.carry);
  const crate = crates[name];
  G.carry = crate;
  player.attach(crate);
  sfx.pick();
  anim(0.25, (k) => {
    if (G.carry !== crate) return;
    crate.position.lerp(V3(0, 1.2, 0.78), k);
    crate.rotation.set(0, 0, 0);
  });
  emit('cratePicked', { engine: name });
}
function putBack(crate) {
  scene.attach(crate);
  const from = crate.position.clone();
  anim(0.45, (k) => {
    if (G.carry === crate) return;
    crate.position.lerpVectors(from, crate.home, k);
    crate.position.y += Math.sin(k * Math.PI) * 0.8;
    crate.rotation.set(0, 0, 0);
  });
}
function install() {
  const crate = G.carry;
  const i = slots.indexOf(null);
  G.carry = null;
  scene.attach(crate);
  const from = crate.position.clone();
  const to = V3(BAY_X[i], SLOT_Y, TZ);
  const turn = crate.rotation.y;
  const hop = (k) => {
    crate.position.lerpVectors(from, to, k);
    crate.position.y += Math.sin(k * Math.PI) * 0.7;
  };
  sfx.servo();
  const why = bayRules.reject && bayRules.reject(crate.name);
  if (why) {
    // Not the engine this job needs: the bay spits it out.
    anim(0.5, hop, () => {
      buzz(i);
      G.bonks++;
      say(why);
      putBack(crate);
      emit('engineRejected', { engine: crate.name });
    });
    return;
  }
  slots[i] = crate.name;
  crate.settled = false;
  anim(
    0.6,
    (k) => {
      hop(k);
      crate.rotation.y = turn * (1 - k);
    },
    () => {
      crate.settled = true;
      crate.rotation.y = 0;
      sfx.ok();
      lamp(i, P.mint, 1.1);
      burst(14, BAY_X[i], 2.2, TZ, P.mint, 3, 3, 0.7);
      emit('engineInstalled', { engine: crate.name });
    },
  );
}
// The bay complains: a refused crate, or a model whose engine is not here.
export function buzz(i) {
  const slot = i === undefined ? Math.max(0, slots.indexOf(null)) : i;
  sfx.bad();
  G.camShake = 0.3;
  burst(16, BAY_X[slot], 2, TZ, P.sun, 5, 4, 0.6);
  lamp(slot, P.coral, 1.6);
  anim(0.9, (k) => slots[slot] === null && lamp(slot, P.coral, 1.6 - 1.35 * k));
}

for (const name of Object.keys(crates)) {
  addSpot({
    name: 'crate:' + name,
    x: CX + 1.45,
    z: crates[name].home.z,
    r: 1.5,
    label: () => (G.carry ? 'Swap' : 'Pick up'),
    can: () => !installed(name) && G.carry !== crates[name],
    act: () => pickUp(name),
    mark: [CX + 0.1, 2.3, crates[name].home.z],
  });
}
addSpot({
  name: 'bay',
  x: BAY_X[0],
  z: -1.15,
  r: 1.6,
  label: () => 'Install',
  can: () => !!G.carry,
  act: install,
  mark: [BAY_X[0], 2.9, TZ],
});
