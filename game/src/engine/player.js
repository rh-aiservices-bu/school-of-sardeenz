// The player on foot: moving, bumping into things, and the spots where the action button works.

import { G, P, V3, clamp, scene } from './kit.js';
import { RX, RN, RS, CON, DESK, FOREMAN, START, solids, eastX, onLayout } from './world.js';
import { makeGuy, poseGuy } from './actors.js';

export const player = makeGuy(P.coral, false);
scene.add(player);
export const foreman = makeGuy(P.sun, true);
foreman.scale.setScalar(1.14);
onLayout(() => foreman.position.copy(FOREMAN));
scene.add(foreman);
export const deskHand = makeGuy(P.navy, false); // pulls the lever when orders are routed for you
deskHand.position.set(DESK.x - 0.35, 0, DESK.z - 0.95);
deskHand.pull = 0; // 1 right after pulling the lever, fades to 0
scene.add(deskHand);

export const PLAYER_R = 0.45;
const SPEED = 5.4;
const vel = V3();
const tmp = V3();

export const turnTo = (obj, angle, rate, dt) => {
  const d = angle - obj.rotation.y;
  obj.rotation.y += Math.atan2(Math.sin(d), Math.cos(d)) * (1 - Math.exp(-dt * rate));
};

export function resetPlayer() {
  player.position.copy(START);
  player.rotation.y = Math.PI;
  deskHand.rotation.y = 0;
  deskHand.pull = 0;
  vel.set(0, 0, 0);
}

function walk(input, dt) {
  const fx = -Math.sin(G.yaw);
  const fz = -Math.cos(G.yaw);
  const rx = Math.cos(G.yaw);
  const rz = -Math.sin(G.yaw);
  const wantX = (rx * input.x + fx * input.y) * SPEED;
  const wantZ = (rz * input.x + fz * input.y) * SPEED;
  const k = 1 - Math.exp(-dt * 12);
  vel.x += (wantX - vel.x) * k;
  vel.z += (wantZ - vel.z) * k;
  const p = player.position;
  p.x = clamp(p.x + vel.x * dt, -RX + PLAYER_R + 0.3, eastX() - PLAYER_R - 0.3);
  p.z = clamp(p.z + vel.z * dt, RN + PLAYER_R + 0.3, RS - PLAYER_R - 0.2);
  for (const b of solids) {
    const cx = clamp(p.x, b[0], b[1]);
    const cz = clamp(p.z, b[2], b[3]);
    const dx = p.x - cx;
    const dz = p.z - cz;
    const d = Math.hypot(dx, dz);
    if (d < PLAYER_R && d > 1e-4) {
      p.x = cx + (dx / d) * PLAYER_R;
      p.z = cz + (dz / d) * PLAYER_R;
    } else if (d <= 1e-4) {
      // Inside the box: leave by the nearest side.
      const sides = [p.x - b[0], b[1] - p.x, p.z - b[2], b[3] - p.z];
      const m = Math.min(...sides);
      if (m === sides[0]) p.x = b[0] - PLAYER_R;
      else if (m === sides[1]) p.x = b[1] + PLAYER_R;
      else if (m === sides[2]) p.z = b[2] - PLAYER_R;
      else p.z = b[3] + PLAYER_R;
    }
  }
  const moving = Math.hypot(vel.x, vel.z) > 0.5;
  if (moving) turnTo(player, Math.atan2(vel.x, vel.z), 14, dt);
  return moving;
}

export function stepPeople(input, dt) {
  let moving = false;
  if (G.mode === 'walk') moving = walk(input, dt);
  else {
    vel.set(0, 0, 0);
    if (G.mode === 'crane') {
      // Stand at the console, hands on the levers.
      player.position.lerp(tmp.set(CON.x, 0, CON.z + 0.95), 1 - Math.exp(-dt * 8));
      turnTo(player, Math.PI, 8, dt);
    }
  }
  poseGuy(player, moving, dt, !!G.carry, G.mode === 'crane');

  // The foreman watches you, and waves an arm while he talks.
  const dx = player.position.x - foreman.position.x;
  const dz = player.position.z - foreman.position.z;
  turnTo(foreman, Math.atan2(dx, dz), 4, dt);
  poseGuy(foreman, false, dt, false, false);
  foreman.arms[1].rotation.x = G.sayT < 1.2 ? -2.3 + Math.sin(G.T * 14) * 0.25 : 0;

  if (deskHand.visible) {
    poseGuy(deskHand, false, dt, false, false);
    deskHand.pull = Math.max(0, deskHand.pull - dt * 2.2);
    deskHand.arms[0].rotation.x = -0.5 - deskHand.pull * 0.9;
    deskHand.arms[1].rotation.x = -0.5;
  }
}

// ---------- Spots: places the player can walk up to ----------
// {name, x, z, r, label: () => text, can: () => bool, act: () => void, mark: [x, y, z]}
// `mark` is where the waypoint cone floats when a level points at the spot.
export const spots = [];
export const addSpot = (s) => spots.push(s);
export const spot = (name) => spots.find((s) => s.name === name);
export function dropLevelSpots() {
  for (let i = spots.length - 1; i >= 0; i--) if (spots[i].level) spots.splice(i, 1);
}
export function spotPrompt() {
  let best = null;
  let bestDist = 9;
  for (const s of spots) {
    const d = Math.hypot(player.position.x - s.x, player.position.z - s.z);
    if (d < (s.r || 1.5) && d < bestDist && s.can()) {
      best = s;
      bestDist = d;
    }
  }
  return best ? { label: best.label(), act: () => best.act(), spot: best.name } : null;
}
