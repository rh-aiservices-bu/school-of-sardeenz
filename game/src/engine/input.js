// Input: touch (floating stick, drag to look, buttons), keyboard and captured mouse.

import { G, $, clamp, canvas, audio, sound } from './kit.js';
import { view, looked } from './camera.js';
import { leaveCrane, crane } from './crane.js';
import { prompt } from './game.js';
import { askLeave } from './hud.js';
import { music, setMusic } from './music.js';
import { save } from './save.js';
import { coarse } from './legend.js';

export const keys = {};
const input = { x: 0, y: 0 };
let stick = null; // left thumb: movement
let look = null; // any other pointer: camera
const stickEl = $('stick');
const knob = $('knob');
const locked = () => document.pointerLockElement === canvas;
const playing = () => G.mode !== 'title' && G.mode !== 'done';
export function freeMouse() {
  if (document.exitPointerLock && locked()) document.exitPointerLock();
}

export function press() {
  audio();
  if (G.auto) return;
  const p = prompt();
  if (p && !p.wait) p.act();
}
export function stepBack() {
  audio();
  if (!G.auto && !crane.busy) leaveCrane();
}
function turn(dx, dy, speed) {
  if (G.mode !== 'walk' || G.auto) return;
  looked();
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
  if (!playing() || e.repeat) return;
  if (e.code === 'Space' || e.code === 'KeyE' || e.code === 'Enter') {
    e.preventDefault();
    press();
  } else if (e.code === 'KeyQ') stepBack();
  else if (e.code === 'Escape' && !locked()) askLeave();
});
window.addEventListener('keyup', (e) => {
  keys[e.code] = false;
});
window.addEventListener('blur', () => {
  for (const k of Object.keys(keys)) keys[k] = false;
});
$('act').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  press();
});
$('back').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  stepBack();
});
// ---------- The switches at the top right: remembered between visits ----------
// `set` is told the new state; `get` gives the one in force.
function toggle(id, fallback, get, set) {
  const b = $(id);
  const show = () => b.setAttribute('aria-pressed', String(get()));
  set(save.get(id, fallback));
  show();
  b.onclick = () => {
    b.blur(); // or the space bar would press it again
    set(!get());
    save.set(id, get());
    show();
  };
}
toggle(
  'follow',
  false,
  () => view.follow,
  (on) => (view.follow = on),
);
toggle('music', true, () => music.on, setMusic);
toggle(
  'fx',
  true,
  () => sound.fx,
  (on) => (sound.fx = on),
);
// Browsers let sound start from a click or a key only. Any will do, on the cards as well.
for (const type of ['click', 'keydown']) window.addEventListener(type, audio, true);

export function readInput() {
  let x = stick ? stick.x : 0;
  let y = stick ? stick.y : 0;
  if (keys.KeyA || keys.ArrowLeft) x -= 1;
  if (keys.KeyD || keys.ArrowRight) x += 1;
  if (keys.KeyW || keys.ArrowUp) y += 1;
  if (keys.KeyS || keys.ArrowDown) y -= 1;
  const m = Math.hypot(x, y);
  input.x = m > 1 ? x / m : x;
  input.y = m > 1 ? y / m : y;
  return input;
}

export function drawStick() {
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
