// Entry point: input (touch, keyboard, mouse), the frame loop, the camera and the HUD.

import {
  G,
  P,
  $,
  V3,
  lin,
  clamp,
  canvas,
  renderer,
  scene,
  cam,
  signs,
  tick,
  updateParticles,
  burst,
  audio,
  toggleMute,
  sfx,
} from './kit.js';
import {
  RX,
  RZ,
  TRAY,
  TZ,
  WATER,
  FISH_Y,
  PANTRY_X,
  CON,
  PIV_Y,
  CRANE_XMIN,
  CRANE_XMAX,
  solids,
  water,
  ghost,
  crane,
  trolley,
  swing,
  rope,
  claw,
  jaws,
  levers,
  beltTex,
  deskLamp,
  crateV,
  marker,
  markerRing,
  southWall,
} from './world.js';
import { poseGuy } from './actors.js';
import {
  FL,
  fish,
  snores,
  player,
  foreman,
  begin,
  reset,
  prompt,
  target,
  botInput,
  loadX,
  fits,
  spots,
} from './shift1.js';

// ---------- Input ----------
const input = { x: 0, y: 0 };
const keys = {};
const view = { pitch: 0.5, dist: 12 }; // third-person camera: G.yaw turns it, these tilt and zoom it
let stick = null; // left thumb: movement
let look = null; // any other pointer: camera
const coarse = !!window.matchMedia && window.matchMedia('(pointer:coarse)').matches;
const stickEl = $('stick');
const knob = $('knob');
const locked = () => document.pointerLockElement === canvas;
const playing = () => G.mode !== 'title' && G.mode !== 'done';

function press() {
  audio();
  if (G.auto) return;
  const p = prompt();
  if (p && !p.wait) p.act();
}
function turn(dx, dy, speed) {
  if (G.mode !== 'walk' || G.auto) return;
  G.yaw -= dx * speed;
  view.pitch = clamp(view.pitch + dy * speed * 0.7, 0.18, 1.15);
}

canvas.addEventListener('pointerdown', (e) => {
  audio();
  if (e.pointerType === 'mouse') {
    // Desktop: the first click captures the mouse, later clicks act.
    if (locked()) {
      if (e.button === 0) press();
      return;
    }
    if (playing() && !G.auto && canvas.requestPointerLock) {
      try {
        const asked = canvas.requestPointerLock();
        if (asked && asked.catch) asked.catch(() => {});
      } catch {
        // Capture refused: dragging still turns the camera.
      }
    }
    look = { id: e.pointerId, x: e.clientX, y: e.clientY };
    return;
  }
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch {
    // Not fatal: the pointer just is not captured.
  }
  if (e.clientX < window.innerWidth * 0.45 && !stick) {
    stick = { id: e.pointerId, ox: e.clientX, oy: e.clientY, x: 0, y: 0 };
  } else if (!look) look = { id: e.pointerId, x: e.clientX, y: e.clientY };
});
canvas.addEventListener('pointermove', (e) => {
  if (locked()) {
    turn(e.movementX, e.movementY, 0.0026);
    return;
  }
  if (stick && e.pointerId === stick.id) {
    let dx = e.clientX - stick.ox;
    let dy = e.clientY - stick.oy;
    const m = Math.hypot(dx, dy);
    const R = 50;
    if (m > R) {
      dx *= R / m;
      dy *= R / m;
    }
    stick.x = dx / R;
    stick.y = -dy / R;
  } else if (look && e.pointerId === look.id) {
    turn(e.clientX - look.x, e.clientY - look.y, 0.006);
    look.x = e.clientX;
    look.y = e.clientY;
  }
});
function release(e) {
  if (stick && e.pointerId === stick.id) stick = null;
  if (look && e.pointerId === look.id) look = null;
}
canvas.addEventListener('pointerup', release);
canvas.addEventListener('pointercancel', release);
canvas.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    view.dist = clamp(view.dist + Math.sign(e.deltaY) * 0.9, 7, 17);
  },
  { passive: false },
);
window.addEventListener('keydown', (e) => {
  keys[e.code] = true;
  const act = e.code === 'Space' || e.code === 'KeyE' || e.code === 'Enter';
  if (act && !e.repeat && playing()) {
    e.preventDefault();
    press();
  }
});
window.addEventListener('keyup', (e) => {
  keys[e.code] = false;
});
$('act').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  press();
});
$('mute').onclick = () => {
  $('mute').style.opacity = toggleMute() ? 0.45 : 1;
};
function startGame(demo) {
  audio();
  if (document.exitPointerLock && locked()) document.exitPointerLock();
  begin(demo);
}
$('play').onclick = () => startGame(false);
$('demo').onclick = () => startGame(true);
$('again').onclick = () => startGame(false);
$('watch').onclick = () => startGame(true);
$('how').textContent = coarse
  ? 'Left thumb to walk and to drive the crane. The round button acts. Drag on the right to look around.'
  : 'WASD to walk and to drive the crane. Click the game to look around with the mouse (Esc frees it). Left click, E or Space acts. Wheel zooms.';
$('keys').textContent = coarse ? '' : 'WASD · mouse · click or E';

function readInput(dt) {
  if (G.auto) {
    Object.assign(input, botInput(dt));
    return;
  }
  let x = stick ? stick.x : 0;
  let y = stick ? stick.y : 0;
  if (keys.KeyA || keys.ArrowLeft) x -= 1;
  if (keys.KeyD || keys.ArrowRight) x += 1;
  if (keys.KeyW || keys.ArrowUp) y += 1;
  if (keys.KeyS || keys.ArrowDown) y -= 1;
  const m = Math.hypot(x, y);
  if (m > 1) {
    x /= m;
    y /= m;
  }
  input.x = x;
  input.y = y;
}

// ---------- Frame ----------
const camPos = V3(0, 10, 16);
const camAt = V3(0, 2, -3);
const wantPos = V3();
const wantAt = V3();
const tmp = V3();
const vel = V3();
const PLAYER_R = 0.45;
let snap = true;
const turnTo = (obj, angle, rate, dt) => {
  const d = angle - obj.rotation.y;
  obj.rotation.y += Math.atan2(Math.sin(d), Math.cos(d)) * (1 - Math.exp(-dt * rate));
};

function movePlayer(dt) {
  const fx = -Math.sin(G.yaw);
  const fz = -Math.cos(G.yaw);
  const rx = Math.cos(G.yaw);
  const rz = -Math.sin(G.yaw);
  const wantX = (rx * input.x + fx * input.y) * 5.4;
  const wantZ = (rz * input.x + fz * input.y) * 5.4;
  const k = 1 - Math.exp(-dt * 12);
  vel.x += (wantX - vel.x) * k;
  vel.z += (wantZ - vel.z) * k;
  const p = player.position;
  p.x = clamp(p.x + vel.x * dt, -RX + PLAYER_R + 0.3, RX - PLAYER_R - 0.3);
  p.z = clamp(p.z + vel.z * dt, -RZ + PLAYER_R + 0.3, RZ - PLAYER_R - 0.2);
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

// A trolley with momentum and a swinging load.
function stepCrane(dt) {
  const drive = G.mode === 'crane' && !crane.busy ? input.x : 0;
  let a = drive * 9 - crane.v * (drive ? 2.3 : 5.5); // coasting brakes harder than driving
  const v0 = crane.v;
  crane.v += a * dt;
  crane.x += crane.v * dt;
  if (crane.x < CRANE_XMIN || crane.x > CRANE_XMAX) {
    crane.x = clamp(crane.x, CRANE_XMIN, CRANE_XMAX);
    if (Math.abs(v0) > 1.5) {
      sfx.clang();
      G.camShake = 0.25;
    }
    a = clamp(-v0 / Math.max(dt, 0.001), -40, 40);
    crane.v = 0;
  }
  const damp = crane.busy ? 3.5 : 1.5;
  crane.om +=
    (-(15 / crane.rope) * Math.sin(crane.th) -
      0.4 * (a / crane.rope) * Math.cos(crane.th) -
      damp * crane.om) *
    dt;
  crane.th = clamp(crane.th + crane.om * dt, -0.85, 0.85);
  trolley.position.set(crane.x, 0, TZ);
  swing.position.set(crane.x, PIV_Y, TZ);
  swing.rotation.z = crane.th;
  rope.scale.y = crane.rope;
  rope.position.y = -crane.rope / 2;
  claw.position.y = -crane.rope;
  const open = crane.has ? 0.02 : 0.32;
  jaws[0].rotation.z += (open - jaws[0].rotation.z) * 0.2;
  jaws[1].rotation.z = -jaws[0].rotation.z;
  if (ghost.visible) {
    const fx = loadX();
    const overTray = Math.abs(fx) < TRAY + FL / 2;
    ghost.position.set(fx, overTray ? WATER + 0.03 : 0.04, TZ);
    ghost.material.color.copy(lin(fits() ? P.mint : P.coral));
  }
}

function animateFish(dt) {
  const T = G.T;
  const s = G.fishState;
  const awake = s === 'awake' || s === 'working';
  fish.tail.rotation.y =
    Math.sin(T * (awake ? 5 : s === 'hooked' ? 13 : 1.2)) *
    (awake ? 0.38 : s === 'hooked' ? 0.5 : 0.06);
  fish.fins[0].rotation.z = fish.fins[1].rotation.z =
    Math.sin(T * (awake ? 6 : 2)) * (awake ? 0.4 : 0.08);
  if (s === 'asleep') fish.scale.set(1, 1 + Math.sin(T * 1.8) * 0.025, 1);
  if (s === 'hooked') fish.rotation.z = Math.sin(T * 9) * 0.05;
  if (s === 'awake') {
    fish.position.y = FISH_Y + Math.sin(T * 1.7) * 0.035;
    fish.rotation.y = Math.sin(T * 1.1) * 0.03;
    fish.eyes(T % 3.4 > 0.13); // blink
    if (Math.random() < dt * 1.4) {
      burst(
        1,
        fish.position.x - 1.9,
        WATER,
        TZ + (Math.random() - 0.5) * 0.4,
        P.white,
        0.3,
        0.9,
        1,
        -1,
      );
    }
  }
  snores.forEach((z, i) => {
    const k = (T * 0.45 + i / 3) % 1;
    z.visible = s === 'asleep';
    z.position.set(PANTRY_X - 1.5 + k * 0.5, 2.3 + k * 1.3, TZ + 0.3);
    z.scale.setScalar(0.25 + k * 0.4);
    z.material.opacity = 1 - k;
  });
  water.position.y = WATER + Math.sin(T * 1.6) * 0.012;
}

function aimCamera(dt) {
  const tall = window.innerHeight > window.innerWidth;
  if (G.mode === 'title') {
    const a = G.T * 0.13;
    wantPos.set(Math.sin(a) * 8, 9.5, 17 + Math.cos(a) * 2);
    wantAt.set(0, 1.8, -2.5);
  } else if (G.mode === 'crane') {
    // Side-on view of the gantry while driving it.
    const lx = G.stage === 'waking' ? fish.position.x : loadX();
    wantPos.set(clamp(lx * 0.55 + 1.6, -1, 7.5), tall ? 7 : 5.6, tall ? 21 : 12.2);
    wantAt.set(clamp(lx * 0.6 + 1.2, -1.2, 7.8), 2.7, TZ);
  } else if (G.focusObj) {
    const f = G.focusObj.position;
    wantPos.set(f.x * 0.4 + 0.6, 10.6, 5.6);
    wantAt.copy(f);
  } else {
    const p = player.position;
    const dist = view.dist * (tall ? 1.5 : 1);
    const flat = Math.cos(view.pitch) * dist;
    wantAt.set(p.x - Math.sin(G.yaw), 1.3, p.z - Math.cos(G.yaw));
    wantPos.set(
      clamp(wantAt.x + Math.sin(G.yaw) * flat, -RX + 0.6, RX - 0.6),
      1.3 + Math.sin(view.pitch) * dist,
      Math.max(-RZ + 0.6, wantAt.z + Math.cos(G.yaw) * flat),
    );
  }
  const following = G.mode === 'walk' && !G.focusObj;
  const k = snap ? 1 : 1 - Math.exp(-dt * (following ? 7 : 2.6));
  snap = false;
  camPos.lerp(wantPos, k);
  camAt.lerp(wantAt, k);
  G.camShake = Math.max(0, G.camShake - dt);
  cam.position.copy(camPos);
  if (G.camShake > 0) {
    cam.position.x += (Math.random() - 0.5) * G.camShake * 0.5;
    cam.position.y += (Math.random() - 0.5) * G.camShake * 0.5;
  }
  cam.lookAt(camAt);
  southWall.visible = camPos.z < RZ - 0.2;
}

function drawHud(dt) {
  if (G.sayT * 46 < G.said.length + 2) {
    G.sayT += dt;
    $('line').textContent = G.said.slice(0, Math.floor(G.sayT * 46));
  }
  const p = G.auto ? null : prompt();
  const b = $('act');
  if (p) {
    b.classList.add('on');
    b.classList.toggle('wait', !!p.wait);
    if (b.textContent !== p.label) b.textContent = p.label;
  } else b.classList.remove('on');
  const place = (x, y, kx, ky) => {
    stickEl.style.transform = 'translate(' + x + 'px,' + y + 'px)';
    knob.style.transform = 'translate(' + kx + 'px,' + ky + 'px)';
  };
  if (stick) {
    stickEl.style.opacity = 1;
    place(stick.ox, stick.oy, stick.x * 40, -stick.y * 40);
  } else {
    stickEl.style.opacity = coarse && !G.auto ? 0.55 : 0;
    place(84, window.innerHeight - 84, 0, 0);
  }
}

function frame(dt) {
  tick(dt);
  readInput(dt);
  let moving = false;
  if (G.mode === 'walk') moving = movePlayer(dt);
  else {
    vel.set(0, 0, 0);
    if (G.mode === 'crane') {
      // Stand at the console, hands on the levers.
      player.position.lerp(tmp.set(CON.x, 0, CON.z + 0.95), 1 - Math.exp(-dt * 8));
      turnTo(player, Math.PI, 8, dt);
    }
  }
  poseGuy(player, moving, dt, !!G.carry, G.mode === 'crane');
  levers[0].rotation.z = levers[1].rotation.z = G.mode === 'crane' ? -input.x * 0.5 : 0;

  // The foreman watches you, and waves an arm while he talks.
  turnTo(
    foreman,
    Math.atan2(player.position.x - foreman.position.x, player.position.z - foreman.position.z),
    4,
    dt,
  );
  poseGuy(foreman, false, dt, false, false);
  foreman.arms[1].rotation.x = G.sayT < 1.2 ? -2.3 + Math.sin(G.T * 14) * 0.25 : 0;

  stepCrane(dt);
  animateFish(dt);
  beltTex.offset.x = -((G.T * 0.5) % 1);
  if (G.stage === 'toDesk' && G.orderReady) {
    deskLamp.material.emissiveIntensity = 0.7 + Math.sin(G.T * 8) * 0.5;
  }
  if (G.installed) crateV.position.y = 1.9 + Math.sin(G.T * 24) * 0.006; // the engine hums
  updateParticles(dt);

  const t = G.mode === 'walk' || G.mode === 'crane' ? target() : null;
  marker.visible = !!t;
  markerRing.visible = !!t && t.length > 3;
  if (t) {
    marker.position.set(t[0], t[1] + Math.sin(G.T * 4) * 0.15, t[2]);
    marker.rotation.y = G.T * 2;
    if (t.length > 3) {
      markerRing.position.set(t[3], 0.06, t[4]);
      markerRing.scale.setScalar(1 + Math.sin(G.T * 4) * 0.08);
    }
  }

  aimCamera(dt);
  if (!window.__skipRender) renderer.render(scene, cam);
  drawHud(dt);
}

function resize() {
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  cam.aspect = window.innerWidth / window.innerHeight;
  cam.fov = window.innerWidth < window.innerHeight ? 52 : 46;
  cam.updateProjectionMatrix();
}
window.addEventListener('resize', resize);

// ---------- Boot ----------
function start() {
  resize();
  reset();
  G.mode = 'title';
  G.stage = 'title';
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => signs.forEach((s) => s.redraw()));
  }
  if (window.__manual) {
    // Test hook (tests/playthrough.mjs): the test steps the clock itself.
    window.__game = {
      G,
      frame,
      begin,
      press,
      keys,
      input,
      view,
      player,
      crane,
      spots,
      fits,
      loadX,
    };
    frame(0);
    return;
  }
  let last = window.performance.now();
  const loop = (now) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    frame(dt);
    window.requestAnimationFrame(loop);
  };
  window.requestAnimationFrame(loop);
}
// claude.ai artifacts reload the page on a new version; `hot` hands state across when present.
const hot = window.claude && window.claude.hot;
if (hot && hot.snapshot) hot.snapshot(() => ({ stage: G.stage }));
if (hot && hot.ready) hot.ready(start);
else start();
