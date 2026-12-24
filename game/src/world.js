// The cannery floor: the room and every fixed station in it.
// Each station is a real part of Sardeenz; docs/DESIGN.md has the translation table.

import {
  THREE,
  P,
  G,
  V3,
  lin,
  clamp,
  scene,
  glow,
  add,
  rbox,
  box,
  cyl,
  ball,
  capsule,
  sign,
  roundRect,
  plate,
  F,
} from './kit.js';

// ---------- Scale ----------
export const RX = 13; // half-width of the room (x)
export const RZ = 8; // half-depth of the room (z); the camera stands to the south (+z)
export const GB = 0.35; // world units per gigabyte
export const TRAY_GB = 24;
export const TRAY = (TRAY_GB * GB) / 2; // half-length of the tray
export const TZ = -3; // the crane line: tray, pantry and gantry share this z
export const WATER = 1.36;
export const FISH_Y = 1.47; // a fish floating in the tray
export const PANTRY_X = 8.5;
export const PANTRY_Y = 1.5; // a fish resting on the pantry cradle

// Solid things the player bumps into: [x0, x1, z0, z1]
export const solids = [
  [-4.55, 4.55, -4.4, -1.6], // tray
  [-6.4, -4.5, -3.95, -2.05], // engine bay
  [6.1, 10.9, -4.0, -2.0], // pantry
  [5.35, 7.05, 0.1, 1.15], // crane console
  [-13, -10.9, -4.7, 0.3], // runner catalog
  [-13, -6.3, -8, -6.25], // belt and dispatch desk
  [2.15, 3.05, -0.75, 0.15], // foreman
  [9.6, 13, 3.6, 8], // barrels
  [-13, -10.2, 4.3, 8], // tin stack
];

// ---------- Light ----------
scene.add(new THREE.HemisphereLight(0xe6f1ff, 0x3b5f8f, 0.82));
const sun = new THREE.DirectionalLight(0xfff1d0, 0.95);
sun.position.set(7, 16, 9);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -17, right: 17, top: 13, bottom: -13, near: 1, far: 45 });
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.03;
scene.add(sun);
for (const [x, z] of [
  [-6.5, 2],
  [5.5, 2.5],
]) {
  const lamp = new THREE.PointLight(0xffe2a6, 0.55, 15, 1.6);
  lamp.position.set(x, 6.2, z);
  scene.add(lamp);
}

// ---------- Floor: tiles, the crane's hazard band and painted names ----------
(function floor() {
  const PX = 64;
  const W = 26 * PX;
  const H = 16 * PX;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  const X = (x) => (x + 13) * PX;
  const Z = (z) => (z + 8) * PX;
  for (let i = 0; i < 26; i++) {
    for (let j = 0; j < 16; j++) {
      g.fillStyle = (i + j) % 2 ? '#3a78b6' : '#3572ae';
      g.fillRect(i * PX, j * PX, PX, PX);
    }
  }
  g.strokeStyle = 'rgba(11,47,85,.28)';
  g.lineWidth = 3;
  for (let i = 0; i <= 26; i++) {
    g.beginPath();
    g.moveTo(i * PX, 0);
    g.lineTo(i * PX, H);
    g.stroke();
  }
  for (let j = 0; j <= 16; j++) {
    g.beginPath();
    g.moveTo(0, j * PX);
    g.lineTo(W, j * PX);
    g.stroke();
  }
  const hx = X(-6.9);
  const hz = Z(-4.9);
  const hw = X(11.6) - hx;
  const hh = Z(-1.1) - hz;
  g.save();
  g.beginPath();
  g.rect(hx, hz, hw, hh);
  g.rect(hx + 22, hz + 22, hw - 44, hh - 44);
  g.clip('evenodd');
  g.fillStyle = P.sun;
  g.fillRect(hx, hz, hw, hh);
  g.strokeStyle = P.navy;
  g.lineWidth = 14;
  for (let k = -hh; k < hw + hh; k += 46) {
    g.beginPath();
    g.moveTo(hx + k, hz + hh);
    g.lineTo(hx + k + hh, hz);
    g.stroke();
  }
  g.restore();
  g.fillStyle = 'rgba(255,254,218,.92)';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = F(92);
  g.fillText('GPU 0', X(0), Z(-0.35));
  g.font = F(56);
  g.fillText('PANTRY', X(8.6), Z(-0.5));
  g.fillText('ENGINE BAY', X(-6), Z(-0.5));
  for (const [px, pz] of [
    [6.2, 2.05],
    [-7.4, -5.2],
    [-5.5, -1.15],
  ]) {
    g.strokeStyle = P.sun;
    g.lineWidth = 12;
    g.beginPath();
    g.arc(X(px), Z(pz), 44, 0, 7);
    g.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.encoding = THREE.sRGBEncoding;
  tex.anisotropy = 8;
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(26, 16),
    new THREE.MeshStandardMaterial({ map: tex, roughness: 0.55 }),
  );
  m.rotation.x = -Math.PI / 2;
  m.receiveShadow = true;
  scene.add(m);
  box(30, 1, 20, P.navyD, 0, -0.52, 0, null, 0.02).castShadow = false;
})();

// ---------- Walls: cream above, navy wainscot below ----------
box(26.6, 5.9, 0.3, P.wall, 0, 4.15, -RZ - 0.15, null, 0.03);
box(26.6, 1.25, 0.42, P.navy, 0, 0.62, -RZ - 0.12, null, 0.05);
for (const s of [-1, 1]) {
  box(0.3, 5.9, 16.3, P.wall, s * (RX + 0.15), 4.15, 0, null, 0.03);
  box(0.42, 1.25, 16.3, P.navy, s * (RX + 0.12), 0.62, 0, null, 0.05);
}
box(26.6, 0.3, 0.5, P.navy, 0, 7.2, -RZ - 0.1, null, 0.05);
// The south wall is only drawn while the camera is inside the room, so it never blocks the view.
export const southWall = new THREE.Group();
scene.add(southWall);
box(26.6, 5.9, 0.3, P.wall, 0, 4.15, RZ + 0.15, southWall, 0.03);
box(26.6, 1.25, 0.42, P.navy, 0, 0.62, RZ + 0.12, southWall, 0.05);
box(26.6, 0.3, 0.5, P.navy, 0, 7.2, RZ + 0.1, southWall, 0.05);
for (const x of [-3.4, 9.2]) {
  box(2.5, 1.9, 0.12, P.navy, x, 4.7, -RZ + 0.02, null, 0.04);
  add(rbox(2.2, 1.6, 0.1, 0.04), glow('#ffe89a', 0.75), x, 4.7, -RZ + 0.06).castShadow = false;
  box(0.09, 1.6, 0.14, P.navy, x, 4.7, -RZ + 0.08, null, 0.02);
  box(2.2, 0.09, 0.14, P.navy, x, 4.7, -RZ + 0.08, null, 0.02);
}
for (const y of [5.6, 6.1]) {
  cyl(0.11, 15.6, y > 6 ? P.coral : P.tinD, -RX + 0.25, y, 0).rotation.x = Math.PI / 2;
}

// ---------- GPU 0: a tray of brine with a ruler (one GPU's memory) ----------
box(8.9, 0.2, 2.7, P.tin, 0, 0.78, TZ, null, 0.08);
for (const s of [-1, 1]) {
  box(8.9, 0.78, 0.2, P.tin, 0, 1.22, TZ + s * 1.25, null, 0.08);
  box(0.2, 0.78, 2.7, P.tin, s * 4.35, 1.22, TZ, null, 0.08);
  box(8.94, 0.14, 0.24, P.navy, 0, 1.62, TZ + s * 1.25, null, 0.06);
  box(0.24, 0.14, 2.74, P.navy, s * 4.35, 1.62, TZ, null, 0.06);
  for (const z of [-0.9, 0.9]) box(0.3, 0.72, 0.3, P.navy, s * 3.6, 0.36, TZ + z, null, 0.08);
}
export const water = add(
  new THREE.PlaneGeometry(8.5, 2.3),
  new THREE.MeshStandardMaterial({
    color: lin('#6fb6ee'),
    transparent: true,
    opacity: 0.62,
    roughness: 0.12,
  }),
  0,
  WATER,
  TZ,
);
water.rotation.x = -Math.PI / 2;
water.castShadow = false;
sign(
  8.4,
  0.5,
  (g, W, H) => {
    g.fillStyle = P.white;
    g.fillRect(0, 0, W, H);
    g.fillStyle = P.navy;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let i = 0; i <= TRAY_GB; i++) {
      const x = 6 + (i * (W - 12)) / TRAY_GB;
      const big = i % 6 === 0;
      g.fillRect(x - (big ? 3 : 1.5), 0, big ? 6 : 3, big ? H * 0.42 : H * 0.24);
      if (big) {
        g.font = F(H * 0.5);
        g.fillText(String(i), clamp(x, 16, W - 22), H * 0.72);
      }
    }
  },
  0,
  1.2,
  TZ + 1.36,
);
// The landing outline under a carried fish: mint when it fits, coral when it does not.
export const ghost = add(
  new THREE.PlaneGeometry(1, 0.95),
  new THREE.MeshBasicMaterial({
    color: lin(P.mint),
    transparent: true,
    opacity: 0.6,
    depthWrite: false,
  }),
  0,
  WATER + 0.03,
  TZ,
);
ghost.rotation.x = -Math.PI / 2;
ghost.castShadow = ghost.receiveShadow = false;
ghost.visible = false;
// Gauge board behind the tray: measured memory in use.
for (const x of [0.4, 2.9]) cyl(0.07, 2.6, P.navy, x, 2.9, TZ - 1.75);
box(3.3, 1.4, 0.14, P.navy, 1.65, 3.75, TZ - 1.75, null, 0.06);
export const gauge = sign(
  3.05,
  1.15,
  (g, W, H) => {
    g.fillStyle = P.white;
    roundRect(g, 0, 0, W, H, 10);
    g.fill();
    g.fillStyle = P.navy;
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    g.font = F(H * 0.26);
    g.fillText('GPU 0', 14, H * 0.27);
    g.textAlign = 'right';
    g.fillStyle = G.usedGB ? P.blue : P.navy;
    g.font = F(H * 0.31);
    g.fillText(G.usedGB + ' / ' + TRAY_GB + ' GB', W - 14, H * 0.27);
    const cell = (W - 28) / TRAY_GB;
    for (let i = 0; i < TRAY_GB; i++) {
      g.fillStyle = i < G.usedGB ? P.blue : '#dfe7ef';
      g.fillRect(14 + i * cell + 1.5, H * 0.56, cell - 3, H * 0.32);
    }
  },
  1.65,
  3.75,
  TZ - 1.67,
);

// ---------- Engine bay (an imported runner) and runner catalog ----------
export const BAY = V3(-5.5, 0, TZ);
box(1.55, 1.3, 1.75, P.navy, BAY.x, 0.65, BAY.z, null, 0.12);
box(1.15, 0.12, 1.15, P.tin, BAY.x, 1.34, BAY.z, null, 0.05);
cyl(0.13, 0.5, P.tinD, -4.6, 1.0, TZ).rotation.z = Math.PI / 2;
sign(1.25, 0.42, plate('Engine bay'), BAY.x, 0.48, BAY.z + 0.885);
export const bayLamp = add(
  new THREE.SphereGeometry(0.13, 14, 10),
  glow(P.coral, 0.25),
  BAY.x,
  1.02,
  BAY.z + 0.89,
);
bayLamp.castShadow = false;

box(0.25, 3.2, 4.8, P.navy, -12.6, 1.6, -2.2, null, 0.08);
for (const y of [0.48, 2.15, 3.2]) box(1.6, 0.14, 4.8, P.navy, -11.85, y, -2.2, null, 0.06);
for (const z of [-4.5, 0.1]) box(0.14, 3.2, 0.14, P.navy, -11.15, 1.6, z, null, 0.05);
for (const [z, c] of [
  [-3.6, P.tinD],
  [-2.2, P.pale],
  [-0.8, P.tinD],
]) {
  box(0.8, 0.8, 0.8, c, -11.9, 2.62, z, null, 0.1);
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
export const crateV = makeCrate(
  'vLLM',
  'LLMs · embeddings',
  P.blue,
  P.blueD,
  V3(-11.75, 1.06, -3.2),
);
export const crateM = makeCrate(
  'MLServer',
  'predictive',
  P.orange,
  P.orangeD,
  V3(-11.75, 1.06, -1.2),
);

// ---------- Pantry shelf: host RAM, where sleeping models are kept ----------
box(4.9, 0.3, 1.7, P.navy, PANTRY_X, 0.15, TZ, null, 0.1);
for (const dx of [-1.35, 1.35]) {
  box(0.34, 0.62, 1.4, P.navy, PANTRY_X + dx, 0.6, TZ, null, 0.1);
  box(0.34, 0.3, 0.3, P.navy, PANTRY_X + dx, 1.02, TZ - 0.55, null, 0.1);
  box(0.34, 0.3, 0.3, P.navy, PANTRY_X + dx, 1.02, TZ + 0.55, null, 0.1);
}
sign(3.6, 0.95, plate('Pantry shelf', 'Host RAM'), RX - 0.02, 4.4, TZ, -Math.PI / 2);

// ---------- Overhead crane: the sleep and wake commands ----------
export const PIV_Y = 5.78; // where the rope leaves the trolley
export const GRIP = 0.8; // claw to the centre of the fish it holds
export const ROPE_IDLE = 1.3;
export const ROPE_CARRY = 2.5;
export const CRANE_XMIN = -4.4;
export const CRANE_XMAX = 10.3;
box(18.4, 0.36, 0.5, P.sun, 3, 6.3, TZ, null, 0.1);
box(18.4, 0.1, 0.56, P.navy, 3, 6.1, TZ, null, 0.04);
for (const x of [-5.6, 3, 11.6]) {
  cyl(0.09, 4, P.navy, x, 8.4, TZ);
  box(0.6, 0.5, 0.7, P.navy, x, 6.45, TZ, null, 0.1);
}
export const trolley = new THREE.Group();
scene.add(trolley);
box(1.5, 0.5, 1.2, P.sun, 0, 5.86, 0, trolley, 0.14);
box(1.56, 0.14, 1.26, P.navy, 0, 5.86, 0, trolley, 0.05);
for (const dx of [-0.5, 0.5]) {
  for (const dz of [-0.45, 0.45]) {
    cyl(0.16, 0.14, P.steel, dx, 6.08, dz, trolley).rotation.x = Math.PI / 2;
  }
}
export const swing = new THREE.Group(); // pivots at the trolley; rotation.z is the swing angle
scene.add(swing);
export const rope = cyl(0.045, 1, P.steel, 0, 0, 0, swing);
export const claw = new THREE.Group();
swing.add(claw);
box(1.7, 0.2, 0.5, P.sun, 0, 0, 0, claw, 0.09);
cyl(0.13, 0.3, P.navy, 0, 0.2, 0, claw);
export const jaws = [];
for (const s of [-1, 1]) {
  const jaw = new THREE.Group();
  jaw.position.set(s * 0.7, -0.05, 0);
  claw.add(jaw);
  box(0.16, 0.72, 0.44, P.navy, 0, -0.34, 0, jaw, 0.07);
  box(0.36, 0.14, 0.44, P.navy, -s * 0.14, -0.68, 0, jaw, 0.06);
  jaws.push(jaw);
}
// x: trolley position, v: its speed, th/om: swing angle and rate, rope: hoist length
export const crane = { x: 6.2, v: 0, th: 0, om: 0, rope: ROPE_IDLE, has: false, busy: false };

export const CON = V3(6.2, 0, 0.6); // crane console
box(1.55, 1, 0.95, P.navy, CON.x, 0.5, CON.z, null, 0.12);
box(1.45, 0.14, 0.9, P.tin, CON.x, 1.06, CON.z, null, 0.05).rotation.x = 0.3;
export const levers = [];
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

// ---------- Dispatch desk (routing proxy), belt and the glass order tube ----------
export const DESK = V3(-7.3, 0, -6.9);
box(4.7, 0.26, 0.95, P.steel, -10.5, 1.02, -6.9, null, 0.08);
for (const x of [-12.3, -10.5, -8.7]) box(0.2, 0.9, 0.8, P.navy, x, 0.45, -6.9, null, 0.06);
export const beltTex = (function () {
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
  -10.5,
  1.156,
  -6.9,
);
beltTop.rotation.x = -Math.PI / 2;
beltTop.castShadow = false;
box(1.1, 1.2, 0.3, P.navy, -12.75, 1.5, -6.9, null, 0.08);
box(1.9, 1.1, 1.15, P.tin, DESK.x, 0.55, DESK.z, null, 0.1);
box(2, 0.14, 1.25, P.navy, DESK.x, 1.14, DESK.z, null, 0.06);
export const deskLever = new THREE.Group();
deskLever.position.set(-6.75, 1.2, -6.5);
scene.add(deskLever);
cyl(0.05, 0.6, P.steel, 0, 0.3, 0, deskLever);
ball(0.15, P.coral, 0, 0.64, 0, deskLever);
box(0.36, 0.14, 0.36, P.navy, -6.75, 1.24, -6.5, null, 0.05);
export const deskLamp = add(
  new THREE.SphereGeometry(0.16, 14, 10),
  glow(P.coral, 0.2),
  -7.95,
  1.38,
  -6.55,
);
deskLamp.castShadow = false;
sign(4.2, 0.95, plate('Dispatch desk', 'Routing proxy'), -9.6, 3.5, -RZ + 0.02);

// Orders leave the desk through this tube and drop in beside the model they name.
export const TUBE = new THREE.CatmullRomCurve3(
  [
    V3(-7.2, 1.35, -6.9),
    V3(-7.2, 4.5, -6.9),
    V3(-6.6, 5.25, -6.9),
    V3(-2.9, 5.25, -6.9),
    V3(-2.1, 5.25, -6.2),
    V3(-2.1, 5.25, -4.6),
    V3(-2.1, 4.7, -3.92),
    V3(-2.1, 1.95, -3.92),
  ],
  false,
  'catmullrom',
  0.18,
);
add(
  new THREE.TubeGeometry(TUBE, 140, 0.24, 14, false),
  new THREE.MeshStandardMaterial({
    color: lin('#ff8f9d'),
    transparent: true,
    opacity: 0.42,
    roughness: 0.15,
    depthWrite: false,
  }),
).castShadow = false;
for (const k of [0.02, 0.2, 0.34, 0.5, 0.62, 0.8, 0.97]) {
  const p = TUBE.getPointAt(k);
  const ring = add(new THREE.TorusGeometry(0.27, 0.055, 8, 18), P.navy, p.x, p.y, p.z);
  ring.quaternion.setFromUnitVectors(V3(0, 0, 1), TUBE.getTangentAt(k));
}
cyl(0.4, 0.3, P.navy, -7.2, 1.33, -6.9, null, 0.26);
export const order = new THREE.Group(); // one inference request
scene.add(order);
add(capsule(0.15, 0.3), P.coral, 0.15, 0, 0, order).rotation.z = Math.PI / 2;
box(0.14, 0.34, 0.34, P.white, 0, 0, 0, order, 0.06);
export const tokens = []; // the answer, streaming back
for (let i = 0; i < 6; i++) {
  const t = add(new THREE.SphereGeometry(0.12, 12, 8), glow(P.coral, 0.6));
  t.visible = false;
  tokens.push(t);
}

// ---------- Departures board: the routing map ----------
box(4.6, 2.3, 0.16, P.navy, 3, 4.5, -RZ + 0.06, null, 0.08);
export const board = sign(
  4.3,
  2,
  (g, W, H) => {
    g.fillStyle = '#0d335c';
    g.fillRect(0, 0, W, H);
    g.fillStyle = P.cream;
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    g.font = F(H * 0.17);
    g.fillText('DEPARTURES', 16, H * 0.14);
    const cols = [16, W * 0.2, W * 0.43, W * 0.7];
    g.font = F(H * 0.1, 700);
    g.fillStyle = P.blueL;
    ['MODEL', 'ENGINE', 'TRAY', 'STATUS'].forEach((t, i) => g.fillText(t, cols[i], H * 0.34));
    g.fillStyle = '#17477a';
    g.fillRect(10, H * 0.44, W - 20, H * 0.24);
    g.fillStyle = P.cream;
    g.font = F(H * 0.15);
    g.fillText('B', 22, H * 0.57);
    g.fillText(G.usedGB ? 'vLLM' : '—', cols[1], H * 0.57);
    g.fillText(G.usedGB ? 'GPU 0' : '—', cols[2], H * 0.57);
    g.fillStyle = G.boardAwake ? P.blue : P.pale;
    roundRect(g, W * 0.69, H * 0.47, W * 0.28, H * 0.19, 8);
    g.fill();
    g.fillStyle = G.boardAwake ? P.white : P.navy;
    g.textAlign = 'center';
    g.fillText(G.boardAwake ? 'AWAKE' : 'ASLEEP', W * 0.83, H * 0.575);
    g.fillStyle = 'rgba(255,254,218,.25)';
    g.fillRect(10, H * 0.74, W - 20, H * 0.18);
  },
  3,
  4.5,
  -RZ + 0.15,
);

// ---------- Props ----------
for (const [x, z, c] of [
  [11.2, 5.6, P.coral],
  [12, 4.5, P.navy],
  [10.4, 6.6, P.navy],
  [11.6, 6.9, P.sun],
]) {
  cyl(0.5, 1.3, c, x, 0.65, z);
  cyl(0.53, 0.1, P.tinD, x, 0.25, z);
  cyl(0.53, 0.1, P.tinD, x, 1.05, z);
}
box(2.6, 0.2, 2.2, '#b98a52', -11.6, 0.1, 6, null, 0.05);
for (const [dx, dz, level] of [
  [0, 0, 0],
  [1.2, 0, 0],
  [0, 0.8, 0],
  [1.2, 0.8, 0],
  [0.6, 0.4, 1],
  [0, 0, 2],
  [1.2, 0.8, 1],
]) {
  const y = 0.42 + level * 0.44;
  box(1.1, 0.42, 0.72, P.cream, -12.2 + dx, y, 5.5 + dz, null, 0.16);
  box(1.12, 0.16, 0.74, P.coral, -12.2 + dx, y, 5.5 + dz, null, 0.06);
}

// ---------- Waypoint marker ----------
export const marker = new THREE.Group();
scene.add(marker);
const cone = add(new THREE.ConeGeometry(0.3, 0.6, 4), glow(P.sun, 0.9), 0, 0, 0, marker);
cone.rotation.x = Math.PI;
cone.castShadow = false;
export const markerRing = add(new THREE.TorusGeometry(0.75, 0.07, 8, 28), glow(P.sun, 0.7));
markerRing.rotation.x = Math.PI / 2;
markerRing.castShadow = false;
