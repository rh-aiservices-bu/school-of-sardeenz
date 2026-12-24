// The cannery floor: where everything stands, the room itself, the pantry shelf and the props.
// Each station is a real part of Sardeenz; docs/DESIGN.md has the translation table. Stations with
// moving parts live in their own module: bay.js, tray.js, crane.js, orders.js, board.js.
//
// The room comes in two sizes. With a second tray (GPU 1) everything from the pantry eastwards moves
// WING units to the east and the tray stands in the space that leaves. `layRoom(n)` switches.

import { THREE, P, V3, scene, glow, add, rbox, box, cyl, sign, plate, F } from './kit.js';

// ---------- Layout ----------
// The crane line runs west to east along z = TZ: engine bay, tray or trays, pantry shelf.
export const RX = 16; // west wall at -RX, east wall at eastX()
export const RN = -9; // north wall (z)
export const RS = 8; // south wall (z); the camera stands on this side
export const GB = 0.3; // world units per gigabyte
export const TZ = -3; // the crane line
export const TRAY_GB = 24;
export const TRAY_X = -4.4; // centre of the tray
export const TRAY_L = TRAY_X - (TRAY_GB * GB) / 2; // where the ledger starts
export const TRAY_R = TRAY_X + (TRAY_GB * GB) / 2;
export const WATER = 1.36;
export const BAY_X = [-9.4, -10.95]; // the two engine slots
export const WING = 10; // how much wider the room is with a second tray
// The trays by number: GPU 0 and, in a wide room, GPU 1. L and R are where the ledger starts and ends.
export const TRAYS = [0, WING].map((dx, n) => ({
  n,
  X: TRAY_X + dx,
  L: TRAY_L + dx,
  R: TRAY_R + dx,
}));
const PANTRY_L = 1.2; // west end of the shelf in the small room
export const BERTH_GAP = 0.45;
export const SHELF_TOP = 0.92; // top of the cradles
export const DESK = V3(-10.4, 0, -7.6); // dispatch desk
// What stands elsewhere in the wide room, by number of trays.
const PLACES = {
  1: { con: [1.65, 0.6], foreman: [3.3, 2.6], start: [-3, 4.2] },
  2: { con: [0.6, 0.6], foreman: [11.9, 1.9], start: [0.6, 4.6] },
};
export const CON = V3(1.65, 0, 0.6); // crane console: clear of the gap east of GPU 0
export const FOREMAN = V3(3.3, 0, 2.6);
export const START = V3(-3, 0, 4.2); // where the player begins a shift
export const room = { trays: 1, shift: 0 }; // shift: how far the east side has moved
export const eastX = () => RX + room.shift;
export const pantryL = () => PANTRY_L + room.shift;
export const east = new THREE.Group(); // all that moves with it
export const wing = new THREE.Group(); // all that is only there with a second tray
wing.visible = false;
scene.add(east, wing);
// The tray that x belongs to: the space between two trays is split down the middle.
export const trayAt = (x) => (room.trays > 1 && x > (TRAY_R + TRAYS[1].L) / 2 ? 1 : 0);

// Solid things people bump into: [x0, x1, z0, z1]. Levels may add their own (game.addSolid).
export const solids = [];
const furniture = () => [
  ...TRAYS.slice(0, room.trays).map(({ L, R }) => [L - 0.3, R + 0.3, -4.4, -1.6]),
  [-11.8, -8.5, -3.95, -2.05], // engine bay
  [pantryL(), pantryL() + 12.45, -4, -2], // pantry shelf
  [CON.x - 0.85, CON.x + 0.85, 0.1, 1.15], // crane console
  [-RX, -13.9, -4.7, 0.3], // runner catalog
  [-RX, -4.5, RN, -6.95], // belt, dispatch desk, waiting room
  [FOREMAN.x - 0.45, FOREMAN.x + 0.45, FOREMAN.z - 0.45, FOREMAN.z + 0.45],
  [12.6 + room.shift, eastX(), 3.6, RS], // barrels
  [-RX, -13.2, 4.3, RS], // tin stack
];
const movers = []; // modules whose furniture stands elsewhere in the wide room
export function onLayout(fn) {
  movers.push(fn);
  fn();
}
export function layRoom(trays) {
  const { con, foreman, start } = PLACES[trays];
  CON.set(con[0], 0, con[1]);
  FOREMAN.set(foreman[0], 0, foreman[1]);
  START.set(start[0], 0, start[1]);
  const shift = WING * (trays - 1);
  room.trays = trays;
  room.shift = shift;
  east.position.x = shift;
  wing.visible = trays > 1;
  solids.length = 0;
  solids.push(...furniture());
  movers.forEach((fn) => fn());
}

// ---------- Light ----------
scene.add(new THREE.HemisphereLight(0xe6f1ff, 0x3b5f8f, 0.82));
const sun = new THREE.DirectionalLight(0xfff1d0, 0.95);
sun.position.set(7, 16, 9);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -20, right: 20, top: 13, bottom: -13, near: 1, far: 45 });
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.03;
scene.add(sun, sun.target);
const lamps = [-8, 7].map((x) => {
  const lamp = new THREE.PointLight(0xffe2a6, 0.55, 17, 1.6);
  scene.add(lamp);
  return { lamp, x };
});
onLayout(() => {
  const half = room.shift / 2;
  sun.position.x = 7 + half;
  sun.target.position.x = half;
  sun.shadow.camera.left = -20 - half;
  sun.shadow.camera.right = 20 + half;
  sun.shadow.camera.updateProjectionMatrix();
  lamps.forEach(({ lamp, x }, i) => {
    lamp.position.set(x + (i ? room.shift : half * 0.6), 6.2, 2 + i * 0.5);
    lamp.distance = 17 + half;
  });
});

// ---------- Floor: tiles, the crane's hazard band and painted names ----------
function paintFloor() {
  const PX = 64;
  const { shift } = room;
  const across = 2 * RX + shift;
  const W = across * PX;
  const D = RS - RN;
  const H = D * PX;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  const X = (x) => (x + RX) * PX;
  const Z = (z) => (z - RN) * PX;
  for (let i = 0; i < across; i++) {
    for (let j = 0; j < D; j++) {
      g.fillStyle = (i + j) % 2 ? '#3a78b6' : '#3572ae';
      g.fillRect(i * PX, j * PX, PX, PX);
    }
  }
  g.strokeStyle = 'rgba(11,47,85,.28)';
  g.lineWidth = 3;
  for (let i = 0; i <= across; i++) {
    g.beginPath();
    g.moveTo(i * PX, 0);
    g.lineTo(i * PX, H);
    g.stroke();
  }
  for (let j = 0; j <= D; j++) {
    g.beginPath();
    g.moveTo(0, j * PX);
    g.lineTo(W, j * PX);
    g.stroke();
  }
  const hx = X(-12.2);
  const hz = Z(-4.9);
  const hw = X(14.1 + shift) - hx;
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
  TRAYS.slice(0, room.trays).forEach((t) => g.fillText('GPU ' + t.n, X(t.X), Z(-0.35)));
  g.font = F(56);
  g.fillText('PANTRY', X(8.6 + shift), Z(-0.45));
  g.fillText('ENGINE BAY', X(-10.2), Z(0.15));
  g.fillText('DISPATCH', X(-13.2), Z(-5.9));
  g.fillText('WAITING ROOM', X(-6.7), Z(-6.25));
  for (const [px, pz] of [
    [CON.x, CON.z + 1.45],
    [DESK.x, DESK.z + 1.55],
    [BAY_X[0], -1.15],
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
    new THREE.PlaneGeometry(across, D),
    new THREE.MeshStandardMaterial({ map: tex, roughness: 0.55 }),
  );
  m.position.set(shift / 2, 0, (RN + RS) / 2);
  m.rotation.x = -Math.PI / 2;
  m.receiveShadow = true;
  scene.add(m);
  return m;
}
const floors = {}; // by number of trays, painted when first needed
onLayout(() => {
  for (const f of Object.values(floors)) f.visible = false;
  floors[room.trays] = floors[room.trays] || paintFloor();
  floors[room.trays].visible = true;
});
box(100, 1, 60, P.navyD, 0, -0.52, 18, null, 0.02).castShadow = false;

// ---------- Walls: cream above, navy wainscot below ----------
const WW = 2 * RX + 0.6;
const WD = RS - RN + 0.3;
const MZ = (RN + RS) / 2;
box(WW, 5.9, 0.3, P.wall, 0, 4.15, RN - 0.15, null, 0.03);
box(WW, 1.25, 0.42, P.navy, 0, 0.62, RN - 0.12, null, 0.05);
for (const s of [-1, 1]) {
  const side = s > 0 ? east : null;
  box(0.3, 5.9, WD, P.wall, s * (RX + 0.15), 4.15, MZ, side, 0.03);
  box(0.42, 1.25, WD, P.navy, s * (RX + 0.12), 0.62, MZ, side, 0.05);
}
box(WW, 0.3, 0.5, P.navy, 0, 7.2, RN - 0.1, null, 0.05);
// The stretch of wall the wide room adds, north or south.
function widen(z, d, parent) {
  const x = RX + WING / 2; // overlaps the wall that is there, so that no joint shows
  box(WING + 0.6, 5.9, 0.3, P.wall, x, 4.15, z + d * 0.15, parent, 0.03);
  box(WING + 0.6, 1.25, 0.42, P.navy, x, 0.62, z + d * 0.12, parent, 0.05);
  box(WING + 0.6, 0.3, 0.5, P.navy, x, 7.2, z + d * 0.1, parent, 0.05);
}
widen(RN, -1, wing);
// The south wall is only drawn while the camera is inside the room, so it never blocks the view.
export const southWall = new THREE.Group();
scene.add(southWall);
box(WW, 5.9, 0.3, P.wall, 0, 4.15, RS + 0.15, southWall, 0.03);
box(WW, 1.25, 0.42, P.navy, 0, 0.62, RS + 0.12, southWall, 0.05);
box(WW, 0.3, 0.5, P.navy, 0, 7.2, RS + 0.1, southWall, 0.05);
const wide = new THREE.Group();
southWall.add(wide);
widen(RS, 1, wide);
onLayout(() => (wide.visible = room.trays > 1));
// Two windows in the north wall. The inspector looks in through one of them in a later shift.
const PANES = [9.6, 13.2];
export const WINDOWS = PANES.map((x) => V3(x, 4.7, RN));
onLayout(() => WINDOWS.forEach((w, i) => (w.x = PANES[i] + room.shift)));
for (const x of PANES) {
  box(2.5, 1.9, 0.12, P.navy, x, 4.7, RN + 0.02, east, 0.04);
  add(rbox(2.2, 1.6, 0.1, 0.04), glow('#ffe89a', 0.75), x, 4.7, RN + 0.06, east).castShadow = false;
  box(0.09, 1.6, 0.14, P.navy, x, 4.7, RN + 0.08, east, 0.02);
  box(2.2, 0.09, 0.14, P.navy, x, 4.7, RN + 0.08, east, 0.02);
}
for (const y of [5.6, 6.1]) {
  cyl(0.11, WD - 0.6, y > 6 ? P.coral : P.tinD, -RX + 0.25, y, MZ).rotation.x = Math.PI / 2;
}

// ---------- Pantry shelf: model weights on disk, a catalogue of blueprints ----------
// One berth per cast model, always in the same place: {id, gb} in, {id, x, len} out. The shelf is
// part of the east side, so where a berth is in the room is x + room.shift.
export function layBerths(cast) {
  let x = PANTRY_L;
  return cast.map(({ id, gb }) => {
    const len = gb * GB;
    const berth = { id, len, x: x + BERTH_GAP / 2 + len / 2 };
    x += len + BERTH_GAP;
    return berth;
  });
}
export function buildPantry(cast) {
  const berths = layBerths(cast);
  const last = berths[berths.length - 1];
  const right = last.x + last.len / 2 + BERTH_GAP / 2;
  box(right - PANTRY_L, 0.42, 1.7, P.navy, (PANTRY_L + right) / 2, 0.21, TZ, east, 0.1);
  berths.forEach(({ id, len, x }, i) => {
    const w = Math.min(0.34, len * 0.3);
    const side = 0.3 + 0.07 * len; // how far apart the cradle's arms stand
    for (const s of len > 1 ? [-1, 1] : [0]) {
      const dx = s * len * 0.31;
      box(w, 0.5, 1.4, P.navy, x + dx, 0.67, TZ, east, 0.08);
      for (const dz of [-side, side]) {
        box(w, 0.26, 0.24, P.navy, x + dx, SHELF_TOP + 0.1, TZ + dz, east, 0.08);
      }
    }
    // The berth's placard on the shelf's front edge.
    sign(
      Math.max(len, 0.72),
      0.34,
      (g, W, H) => {
        g.fillStyle = P.white;
        g.fillRect(0, 0, W, H);
        g.fillStyle = P.navy;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.font = F(H * 0.82);
        g.fillText(id + ' · ' + cast[i].gb + ' GB', W / 2, H * 0.55, W - 8);
      },
      x,
      0.21,
      TZ + 0.86,
      0,
      east,
    );
  });
  return berths;
}
const diskSign = plate('Pantry shelf', 'Model weights on disk');
sign(3.6, 0.95, diskSign, RX - 0.02, 4.4, TZ, -Math.PI / 2, east);

// ---------- Props ----------
for (const [x, z, c] of [
  [14.2, 5.6, P.coral],
  [15, 4.5, P.navy],
  [13.4, 6.6, P.navy],
  [14.6, 6.9, P.sun],
]) {
  cyl(0.5, 1.3, c, x, 0.65, z, east);
  cyl(0.53, 0.1, P.tinD, x, 0.25, z, east);
  cyl(0.53, 0.1, P.tinD, x, 1.05, z, east);
}
box(2.6, 0.2, 2.2, '#b98a52', -14.6, 0.1, 6, null, 0.05);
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
  box(1.1, 0.42, 0.72, P.cream, -15.2 + dx, y, 5.5 + dz, null, 0.16);
  box(1.12, 0.16, 0.74, P.coral, -15.2 + dx, y, 5.5 + dz, null, 0.06);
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

layRoom(1);
