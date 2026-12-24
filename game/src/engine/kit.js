// Shared kit: palette, renderer, shape and sign helpers, particles, sound, the game clock and
// the one mutable state object every other module reads and writes.
// three.js r128 is loaded by a classic <script> tag in index.html and used as a global.

export const THREE = window.THREE;
export const $ = (id) => document.getElementById(id);

// The cannery film's colours (docs/assets/films/cannery/lib.js), plus a few game-only tones.
export const P = {
  navy: '#113f6f',
  navyD: '#0b2f55',
  cream: '#fffeda',
  white: '#ffffff',
  wall: '#f6f2d6',
  blue: '#4394e5',
  blueD: '#357abd',
  blueL: '#a9cdf3',
  coral: '#ff5a6e',
  coralD: '#d63a52',
  sun: '#ffcf40',
  sunD: '#e3a800',
  mint: '#3cc7a6',
  mintD: '#23967c', // the film's darker embedding green: fins and stripes of an embedding model
  orange: '#ff9a4d',
  orangeD: '#d9722a',
  pale: '#c4d6ea',
  paleD: '#9db6d1',
  grey: '#a4a8ae', // asleep: the fish, its cells on the gauge, its word on the board
  greyD: '#80858d',
  skin: '#ffd9b8',
  tin: '#dfe7ef',
  tinD: '#b9c9da',
  steel: '#4a4d5c',
  belly: '#f2f7fc',
  dark: '#1b2330',
};

export const lin = (hex) => new THREE.Color(hex).convertSRGBToLinear();
export const V3 = (x, y, z) => new THREE.Vector3(x, y, z);
export const plural = (n, word) => (n === 1 ? word : word + 's'); // plural(1, 'fumble')
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------- Shared state ----------
// One object, so modules can share live values without import cycles. Anything a single module owns
// (the tray, the crane, the orders) lives in that module instead.
export const G = {
  T: 0, // game clock, seconds
  run: 0, // bumped on every reset; pending timers of an older run are dropped
  mode: 'title', // title | walk | crane | cine | done
  auto: false, // the demo is playing
  carry: null, // engine crate in the player's arms
  bonks: 0, // fumbles
  t0: 0, // when this shift started
  focusObj: null, // object the camera follows while mode is 'cine'
  focusFrom: null, // [x, y, z] from that object to the camera, or null for the usual view
  camShake: 0,
  yaw: 0,
  said: '',
  sayT: 0,
};
export function say(text) {
  G.said = text;
  G.sayT = 0;
}

// Engine events. The engine's own modules listen first, then engine/game.js hands them to the level.
const listeners = [];
export const listen = (fn) => listeners.push(fn);
export function emit(type, data) {
  const e = Object.assign({ type }, data);
  for (const fn of listeners) fn(e);
}

// ---------- Renderer ----------
export const canvas = $('c');
export const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.outputEncoding = THREE.sRGBEncoding;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.setClearColor(P.navyD); // the clear colour skips the sRGB encoding: no lin()
export const scene = new THREE.Scene();
export const cam = new THREE.PerspectiveCamera(46, 1, 0.5, 200);

// ---------- Materials and shapes ----------
const mats = {};
export function mat(hex, rough) {
  const key = hex + '|' + (rough || '');
  if (!mats[key]) {
    mats[key] = new THREE.MeshStandardMaterial({
      color: lin(hex),
      roughness: rough || 0.62,
      metalness: 0,
    });
  }
  return mats[key];
}
export function glow(hex, intensity) {
  return new THREE.MeshStandardMaterial({
    color: lin(hex),
    emissive: lin(hex),
    emissiveIntensity: intensity,
    roughness: 0.4,
  });
}
const asMat = (c) => (typeof c === 'string' ? mat(c) : c);

export function add(geo, material, x, y, z, parent) {
  const mesh = new THREE.Mesh(geo, asMat(material));
  mesh.position.set(x || 0, y || 0, z || 0);
  mesh.castShadow = mesh.receiveShadow = true;
  (parent || scene).add(mesh);
  return mesh;
}

// A box with every edge rounded: the chunky toy look comes from this one shape.
const geos = {};
export function rbox(w, h, d, r) {
  r = Math.min(r === undefined ? 0.07 : r, w / 2 - 0.005, h / 2 - 0.005, d / 2 - 0.005);
  const key = [w, h, d, r].join();
  if (geos[key]) return geos[key];
  const x = w / 2 - r;
  const y = h / 2 - r;
  const c = Math.min(r * 0.9, x, y);
  const s = new THREE.Shape();
  s.moveTo(-x + c, -y);
  s.lineTo(x - c, -y);
  s.quadraticCurveTo(x, -y, x, -y + c);
  s.lineTo(x, y - c);
  s.quadraticCurveTo(x, y, x - c, y);
  s.lineTo(-x + c, y);
  s.quadraticCurveTo(-x, y, -x, y - c);
  s.lineTo(-x, -y + c);
  s.quadraticCurveTo(-x, -y, -x + c, -y);
  const g = new THREE.ExtrudeGeometry(s, {
    depth: d - 2 * r,
    bevelEnabled: true,
    bevelThickness: r,
    bevelSize: r,
    bevelSegments: 3,
    curveSegments: 4,
  });
  g.translate(0, 0, -(d - 2 * r) / 2);
  geos[key] = g;
  return g;
}
export const box = (w, h, d, c, x, y, z, parent, r) => add(rbox(w, h, d, r), c, x, y, z, parent);
export const cyl = (r, h, c, x, y, z, parent, rTop) =>
  add(new THREE.CylinderGeometry(rTop === undefined ? r : rTop, r, h, 20), c, x, y, z, parent);
export const ball = (r, c, x, y, z, parent) =>
  add(new THREE.SphereGeometry(r, 20, 14), c, x, y, z, parent);
export function capsule(r, len) {
  const pts = [];
  for (let i = 0; i <= 6; i++) {
    const a = -Math.PI / 2 + ((i / 6) * Math.PI) / 2;
    pts.push(new THREE.Vector2(Math.cos(a) * r, Math.sin(a) * r));
  }
  for (let i = 0; i <= 6; i++) {
    const a = ((i / 6) * Math.PI) / 2;
    pts.push(new THREE.Vector2(Math.cos(a) * r, len + Math.sin(a) * r));
  }
  return new THREE.LatheGeometry(pts, 14);
}

// ---------- Painted signs: canvas textures on planes that live in the world ----------
export const signs = [];
const SIGN_PX = 96; // canvas pixels per world unit
export const F = (px, weight) =>
  (weight || 900) + ' ' + px + 'px "Big Shoulders Display",Impact,"Arial Narrow",sans-serif';
export function sign(w, h, draw, x, y, z, ry, parent, unlit) {
  const c = document.createElement('canvas');
  c.width = Math.round(w * SIGN_PX);
  c.height = Math.round(h * SIGN_PX);
  const g = c.getContext('2d');
  const tex = new THREE.CanvasTexture(c);
  tex.encoding = THREE.sRGBEncoding;
  tex.anisotropy = 4;
  const material = unlit
    ? new THREE.MeshBasicMaterial({ map: tex, transparent: true })
    : new THREE.MeshStandardMaterial({ map: tex, roughness: 0.85, transparent: true });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), material);
  mesh.position.set(x, y, z);
  mesh.rotation.y = ry || 0;
  mesh.receiveShadow = !unlit;
  (parent || scene).add(mesh);
  mesh.redraw = () => {
    g.clearRect(0, 0, c.width, c.height);
    draw(g, c.width, c.height);
    tex.needsUpdate = true;
  };
  mesh.redraw();
  signs.push(mesh);
  return mesh;
}
export function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}
// A white placard with a navy border, a title and an optional second line.
export function plate(title, sub) {
  return (g, W, H) => {
    g.fillStyle = P.white;
    roundRect(g, 5, 5, W - 10, H - 10, 14);
    g.fill();
    g.lineWidth = 9;
    g.strokeStyle = P.navy;
    g.stroke();
    g.fillStyle = P.navy;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = F(sub ? H * 0.44 : H * 0.58);
    g.fillText(title.toUpperCase(), W / 2, sub ? H * 0.38 : H * 0.54, W - 30);
    if (sub) {
      g.font = F(H * 0.22, 700);
      g.fillText(sub.toUpperCase(), W / 2, H * 0.76, W - 30);
    }
  };
}

// ---------- Particles ----------
const parts = [];
const partGeo = new THREE.SphereGeometry(0.08, 8, 6);
const partMats = {};
export function burst(n, x, y, z, hex, spread, up, life, grav) {
  if (!partMats[hex]) partMats[hex] = new THREE.MeshBasicMaterial({ color: lin(hex) });
  for (let i = 0; i < n; i++) {
    const m = new THREE.Mesh(partGeo, partMats[hex]);
    m.position.set(x, y, z);
    scene.add(m);
    parts.push({
      m,
      v: V3(
        (Math.random() - 0.5) * spread,
        up * (0.4 + Math.random() * 0.8),
        (Math.random() - 0.5) * spread,
      ),
      t: 0,
      life: life * (0.6 + Math.random() * 0.6),
      grav: grav === undefined ? 10 : grav,
      s: 0.7 + Math.random() * 0.9,
    });
  }
}
export function updateParticles(dt) {
  for (const p of parts.slice()) {
    p.t += dt;
    p.v.y -= p.grav * dt;
    p.m.position.addScaledVector(p.v, dt);
    p.m.scale.setScalar(p.s * Math.max(0.01, 1 - p.t / p.life));
    if (p.t >= p.life) {
      scene.remove(p.m);
      parts.splice(parts.indexOf(p), 1);
    }
  }
}
export function clearParticles() {
  for (const p of parts) scene.remove(p.m);
  parts.length = 0;
}

// ---------- Sound: a tiny synth, created on the first tap ----------
let AC = null;
export const sound = { fx: true }; // the effects; music.js has a switch of its own
const audioWaiters = [];
// fn(context) runs once there is a context: at once, or at the first click or key.
export const withAudio = (fn) => (AC ? fn(AC) : audioWaiters.push(fn));
export function audio() {
  if (AC) {
    if (AC.state === 'suspended') AC.resume().catch(() => {});
    return;
  }
  try {
    AC = new (window.AudioContext || window.webkitAudioContext)();
  } catch {
    AC = null;
    return;
  }
  audioWaiters.splice(0).forEach((fn) => fn(AC));
}
function tone(freq, dur, type, vol, slide, delay) {
  if (!AC || !sound.fx) return;
  try {
    const t = AC.currentTime + (delay || 0);
    const osc = AC.createOscillator();
    const gain = AC.createGain();
    osc.type = type || 'square';
    osc.frequency.setValueAtTime(freq, t);
    if (slide) osc.frequency.exponentialRampToValueAtTime(Math.max(30, freq + slide), t + dur);
    gain.gain.setValueAtTime(vol || 0.05, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(gain);
    gain.connect(AC.destination);
    osc.start(t);
    osc.stop(t + dur + 0.03);
  } catch {
    // Sound is optional: a refused node must never stop the game.
  }
}
function hiss(dur, vol, cutoff) {
  if (!AC || !sound.fx) return;
  try {
    const n = Math.floor(AC.sampleRate * dur);
    const buf = AC.createBuffer(1, n, AC.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < n; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / n);
    const src = AC.createBufferSource();
    const filter = AC.createBiquadFilter();
    const gain = AC.createGain();
    src.buffer = buf;
    filter.type = 'lowpass';
    filter.frequency.value = cutoff || 1400;
    gain.gain.value = vol || 0.1;
    src.connect(filter);
    filter.connect(gain);
    gain.connect(AC.destination);
    src.start();
  } catch {
    // See tone().
  }
}
export const sfx = {
  pick() {
    tone(520, 0.08, 'square', 0.04);
    tone(780, 0.1, 'square', 0.04, 0, 0.07);
  },
  bad() {
    tone(170, 0.28, 'sawtooth', 0.06, -70);
  },
  ok() {
    [523, 659, 784].forEach((f, i) => tone(f, 0.16, 'triangle', 0.08, 0, i * 0.09));
  },
  splash() {
    hiss(0.5, 0.16, 1100);
  },
  clang() {
    tone(230, 0.32, 'triangle', 0.1, -130);
    hiss(0.1, 0.08, 3000);
  },
  ding() {
    tone(1320, 0.5, 'sine', 0.09);
    tone(1760, 0.6, 'sine', 0.05, 0, 0.09);
  },
  whoosh() {
    hiss(0.7, 0.07, 2200);
  },
  bell() {
    for (const d of [0, 0.22]) {
      tone(990, 0.5, 'triangle', 0.09, 0, d);
      tone(2480, 0.35, 'sine', 0.03, 0, d);
    }
  },
  servo() {
    tone(140, 0.5, 'sawtooth', 0.025, 60);
  },
  yawn() {
    tone(420, 0.5, 'sine', 0.06, -200);
  },
  whistle() {
    for (const f of [2100, 2230]) tone(f, 1.1, 'square', 0.03);
  },
  win() {
    [523, 659, 784, 1047, 1319].forEach((f, i) => tone(f, 0.24, 'triangle', 0.08, 0, i * 0.12));
  },
};

// ---------- Clock, tweens, timers ----------
const tweens = [];
const timers = [];
const ease = (k) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);
// fn(eased, linear) is called every frame for `dur` seconds, then `done`.
export function anim(dur, fn, done) {
  tweens.push({ t: 0, dur, fn, done });
}
export function later(seconds, fn) {
  const run = G.run;
  timers.push({
    at: G.T + seconds,
    fn: () => {
      if (run === G.run) fn();
    },
  });
}
export function tick(dt) {
  G.T += dt;
  for (const m of timers.slice()) {
    if (G.T >= m.at) {
      timers.splice(timers.indexOf(m), 1);
      m.fn();
    }
  }
  for (const w of tweens.slice()) {
    w.t += dt;
    const k = Math.min(1, w.t / w.dur);
    w.fn(ease(k), k);
    if (k >= 1) {
      tweens.splice(tweens.indexOf(w), 1);
      if (w.done) w.done();
    }
  }
}
export function clearClock() {
  tweens.length = 0;
  timers.length = 0;
}
