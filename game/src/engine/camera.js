// The camera: behind the player on foot, side-on along the crane line at the console, over the
// shoulder of whatever is being watched in a 'cine' moment, and a slow drift on the title card.

import { G, V3, clamp, cam } from './kit.js';
import { RX, RN, RS, TZ, TRAYS, room, eastX, southWall } from './world.js';
import { player } from './player.js';
import { crane, loadX, craneMax } from './crane.js';
import { lengthOf } from './models.js';

// Third person: G.yaw turns it, these tilt and zoom. follow: stay behind the player as he walks.
export const view = { pitch: 0.5, dist: 12, follow: false };
// wide: the crane view always shows the whole crane line, or, with 'tray', every tray.
// span: [x0, x1] or null: on foot, stand back and show this stretch of it, desk included.
export const camOpts = { wide: false, span: null };
const pos = V3(0, 10, 16);
const at = V3(0, 2, -3);
const wantPos = V3();
const wantAt = V3();
let snap = true;
export const snapCamera = () => (snap = true);

// ---------- Follow ----------
const TURN = 2.6; // radians per second, at most
const LOOK = 1.6; // seconds a look around with the mouse or a finger holds the camera still
const chase = { hold: 0, rate: 0, x: 0, z: 0, pace: 0, walking: false };
export const looked = () => (chase.hold = LOOK);
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

// Turns G.yaw towards the way the player goes. The stick is relative to the yaw, so holding it sideways
// walks a curve. How fast it turns depends on the ground really covered, so that a player who stands
// still, or walks against a wall, does not move the picture.
function followPlayer(dt) {
  const p = player.position;
  const dx = p.x - chase.x;
  const dz = p.z - chase.z;
  if (!chase.walking) {
    // Back from the crane or a camera shot: start behind him.
    if (view.follow) G.yaw = wrap(player.rotation.y - Math.PI);
    chase.pace = chase.rate = 0;
  } else if (dt > 0) {
    const pace = Math.min(1, Math.hypot(dx, dz) / dt / 5);
    chase.pace += (pace - chase.pace) * (1 - Math.exp(-dt * 14));
  }
  chase.walking = true;
  chase.x = p.x;
  chase.z = p.z;
  chase.hold = Math.max(0, chase.hold - dt);
  let want = 0;
  if (view.follow && !chase.hold && Math.hypot(dx, dz) > 1e-4) {
    // From the picture's heading to the way he goes, and to the way he faces: along a wall they differ.
    const goes = wrap(Math.atan2(-dx, -dz) - G.yaw);
    const faces = wrap(player.rotation.y - Math.PI - G.yaw);
    // Fades out from square to the picture to well towards it: walking back must not spin the camera.
    const least = Math.min(Math.cos(goes), Math.cos(faces));
    want = Math.sin(goes) * clamp((least + 0.6) / 0.5, 0, 1) * chase.pace * TURN;
  }
  chase.rate = view.follow ? chase.rate + (want - chase.rate) * (1 - Math.exp(-dt * 13)) : 0;
  if (chase.hold) chase.rate = 0;
  G.yaw += chase.rate * dt;
}

// `goalX` is where the crane has to go next, or null.
export function aimCamera(dt, goalX) {
  const tall = window.innerHeight > window.innerWidth;
  const onFoot = G.mode === 'walk' && !G.focusObj && !camOpts.span;
  if (onFoot) followPlayer(dt);
  else chase.walking = false;
  if (G.mode === 'title') {
    const a = G.T * 0.13;
    const mid = room.shift / 2;
    wantPos.set(mid - 1 + Math.sin(a) * 8, 9.5, 17 + Math.cos(a) * 2);
    wantAt.set(mid - 0.5, 1.8, -2.5);
  } else if (G.mode === 'crane') {
    // Keep the load and where it is going in the picture, however far apart they are.
    const x = loadX();
    const half = crane.has ? lengthOf(crane.has) / 2 : 1;
    let lo = x - half;
    let hi = x + half;
    if (camOpts.wide === 'tray') {
      lo = Math.min(lo, TRAYS[0].L);
      hi = Math.max(hi, TRAYS[room.trays - 1].R);
    } else if (camOpts.wide) {
      lo = TRAYS[0].L;
      hi = craneMax();
    } else if (goalX !== null) {
      lo = Math.min(lo, goalX - half);
      hi = Math.max(hi, goalX + half);
    }
    const slope = Math.tan((cam.fov * Math.PI) / 360) * cam.aspect;
    const d = clamp((hi - lo + 3.4) / 2 / slope, tall ? 20 : 14.5, 40);
    const mid = (lo + hi) / 2;
    wantPos.set(mid, 3.1 + d * (tall ? 0.24 : 0.19), TZ + d);
    wantAt.set(mid, tall ? 3.6 : 3.1, TZ);
  } else if (G.focusObj) {
    const f = G.focusObj.position;
    if (G.focusFrom) {
      const [x, y, z] = G.focusFrom;
      const far = tall ? 1.7 : 1;
      wantPos.set(f.x + x * far, f.y + y * far, f.z + z * far);
    } else wantPos.set(f.x * 0.75 + 0.6, 8.6, 6.2);
    wantAt.copy(f);
  } else if (camOpts.span) {
    const [lo, hi] = camOpts.span;
    const slope = Math.tan((cam.fov * Math.PI) / 360) * cam.aspect;
    const d = clamp((hi - lo + 2) / 2 / slope, tall ? 20 : 14.5, 40);
    G.yaw *= Math.exp(-dt * 4); // the stick is relative to the yaw: turn it to match the picture
    wantPos.set((lo + hi) / 2, 3.1 + d * 0.45, TZ + d);
    wantAt.set((lo + hi) / 2, tall ? 3.6 : 3.1, TZ);
  } else {
    const p = player.position;
    const dist = view.dist * (tall ? 1.5 : 1);
    const flat = Math.cos(view.pitch) * dist;
    wantAt.set(p.x - Math.sin(G.yaw), 1.3, p.z - Math.cos(G.yaw));
    wantPos.set(
      clamp(wantAt.x + Math.sin(G.yaw) * flat, -RX + 0.6, eastX() - 0.6),
      1.3 + Math.sin(view.pitch) * dist,
      Math.max(RN + 0.6, wantAt.z + Math.cos(G.yaw) * flat),
    );
  }
  const following = G.mode === 'walk' && !G.focusObj;
  const k = snap ? 1 : 1 - Math.exp(-dt * (following ? 7 : 2.6));
  snap = false;
  pos.lerp(wantPos, k);
  at.lerp(wantAt, k);
  G.camShake = Math.max(0, G.camShake - dt);
  cam.position.copy(pos);
  if (G.camShake > 0) {
    cam.position.x += (Math.random() - 0.5) * G.camShake * 0.5;
    cam.position.y += (Math.random() - 0.5) * G.camShake * 0.5;
  }
  cam.lookAt(at);
  southWall.visible = pos.z < RS - 0.2;
}

export function resizeCamera() {
  cam.aspect = window.innerWidth / window.innerHeight;
  cam.fov = window.innerWidth < window.innerHeight ? 52 : 46;
  cam.updateProjectionMatrix();
}
