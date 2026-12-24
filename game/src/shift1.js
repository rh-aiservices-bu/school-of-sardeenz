// Shift 1, "First fish": import a runner, add weights, deploy one model, serve one request.
// Everything the player can do, and the demo bot that does the same things by the same rules.

import {
  G,
  P,
  $,
  V3,
  clamp,
  say,
  sfx,
  burst,
  glow,
  anim,
  later,
  scene,
  clearClock,
  clearParticles,
} from './kit.js';
import {
  GB,
  TRAY,
  TZ,
  WATER,
  FISH_Y,
  PANTRY_X,
  PANTRY_Y,
  BAY,
  CON,
  DESK,
  TUBE,
  PIV_Y,
  GRIP,
  ROPE_IDLE,
  ROPE_CARRY,
  crane,
  claw,
  ghost,
  gauge,
  board,
  bayLamp,
  deskLamp,
  deskLever,
  crateV,
  crateM,
  order,
  tokens,
} from './world.js';
import { makeFish, makeSnores, makeGuy } from './actors.js';

export const FISH_GB = 12;
export const FL = FISH_GB * GB; // fish length
export const PACK_X = -TRAY + FL / 2; // packed against the tray's left edge

export const fish = makeFish(FL, 'B');
scene.add(fish);
export const snores = makeSnores();
export const player = makeGuy(P.coral, false);
scene.add(player);
export const foreman = makeGuy(P.sun, true);
foreman.scale.setScalar(1.14);
foreman.position.set(2.6, 0, -0.3);
scene.add(foreman);
ghost.scale.x = FL;

const QUESTS = [
  'Fit the vLLM engine in the engine bay',
  'Hook Model B with the crane',
  'Lower it into GPU 0',
  'Send the first order',
];
// Where the demo walks for each stage: [x, z] waypoints, the last one is the spot to act at.
const ROUTES = {
  getEngine: [[-10.4, -3.2]],
  installEngine: [[-5.5, -1.15]],
  toConsole: [[6.2, 2.05]],
  toDesk: [
    [-6.8, 0.3],
    [-7.4, -5.2],
  ],
};

function drawQuests() {
  $('ql').innerHTML = QUESTS.map((q, i) => {
    const cls = i < G.quest ? 'ok' : i === G.quest ? 'now' : '';
    return '<li class="' + cls + '">' + q + '</li>';
  }).join('');
}
function done(n) {
  G.quest = n;
  drawQuests();
}
function setStage(stage) {
  G.stage = stage;
  G.botWait = 0.7;
  G.botPath = (ROUTES[stage] || []).slice();
}
const lamp = (mesh, hex, intensity) => (mesh.material = glow(hex, intensity));

export function reset() {
  G.run++;
  clearClock();
  clearParticles();
  Object.assign(G, {
    carry: null,
    installed: false,
    fishState: 'asleep',
    orderReady: false,
    quest: 0,
    bonks: 0,
    focusObj: null,
    yaw: 0,
    usedGB: 0,
    boardAwake: false,
  });
  for (const c of [crateV, crateM]) {
    scene.attach(c);
    c.position.copy(c.home);
    c.rotation.set(0, 0, 0);
  }
  scene.attach(fish);
  fish.position.set(PANTRY_X, PANTRY_Y, TZ);
  fish.rotation.set(0, 0, 0);
  fish.scale.setScalar(1);
  fish.tint(0);
  fish.eyes(false);
  fish.mouth.scale.set(0.6, 1, 1.6);
  Object.assign(crane, { x: 6.2, v: 0, th: 0, om: 0, rope: ROPE_IDLE, has: false, busy: false });
  order.visible = false;
  tokens.forEach((t) => (t.visible = false));
  ghost.visible = false;
  lamp(bayLamp, P.coral, 0.25);
  lamp(deskLamp, P.coral, 0.2);
  deskLever.rotation.x = -0.55;
  player.position.set(1, 0, 4.2);
  player.rotation.y = Math.PI;
  gauge.redraw();
  board.redraw();
  drawQuests();
  $('end').classList.remove('on');
}

export function begin(demo) {
  reset();
  G.auto = demo;
  G.t0 = G.T;
  G.mode = 'walk';
  $('title').classList.remove('on');
  $('hud').classList.add('on');
  say(
    'Welcome aboard. Model B is a language model, so it needs the vLLM engine. Fetch that crate from the runner catalog.',
  );
  setStage('getEngine');
}

// ---------- Crates and the engine bay ----------
function pickUp(crate) {
  G.carry = crate;
  player.attach(crate);
  sfx.pick();
  anim(0.25, (k) => {
    crate.position.lerp(V3(0, 1.2, 0.78), k);
    crate.rotation.set(0, 0, 0);
  });
  if (crate === crateV) say('That is the one. Carry it to the engine bay at the end of the tray.');
  else say('That crate is MLServer. It runs predictive models, not language models.');
  setStage('installEngine');
}
function putBack(crate) {
  scene.attach(crate);
  const from = crate.position.clone();
  anim(0.45, (k) => {
    crate.position.lerpVectors(from, crate.home, k);
    crate.position.y += Math.sin(k * Math.PI) * 0.8;
    crate.rotation.set(0, 0, 0);
  });
}
function takeFromShelf(crate) {
  if (G.carry) putBack(G.carry);
  pickUp(crate);
}
function install() {
  const crate = G.carry;
  G.carry = null;
  scene.attach(crate);
  const from = crate.position.clone();
  const to = V3(BAY.x, 1.9, BAY.z);
  const hop = (k) => {
    crate.position.lerpVectors(from, to, k);
    crate.position.y += Math.sin(k * Math.PI) * 0.7;
  };
  sfx.servo();
  if (crate === crateM) {
    // The wrong runner: the bay spits it out.
    anim(0.5, hop, () => {
      sfx.bad();
      G.bonks++;
      G.camShake = 0.3;
      burst(16, BAY.x, 2, BAY.z, P.sun, 5, 4, 0.6);
      say('Wrong engine. MLServer cannot run a language model. Bring the blue vLLM crate.');
      putBack(crate);
      setStage('getEngine');
    });
    return;
  }
  G.installed = true;
  anim(
    0.6,
    (k) => {
      hop(k);
      crate.rotation.y = (k * Math.PI) / 2;
    },
    () => {
      sfx.ok();
      done(1);
      lamp(bayLamp, P.mint, 1.1);
      burst(14, BAY.x, 2.2, BAY.z, P.mint, 3, 3, 0.7);
      say(
        'Engine in. It arrives once, then every model of its kind can use it. Now take the crane controls.',
      );
      setStage('toConsole');
    },
  );
}

// Places the player can walk up to. `can` decides whether the action button shows.
export const spots = [
  {
    x: -10.4,
    z: -3.2,
    r: 1.5,
    label: () => (G.carry ? 'Swap' : 'Pick up'),
    can: () => !G.installed && G.carry !== crateV,
    act: () => takeFromShelf(crateV),
  },
  {
    x: -10.4,
    z: -1.2,
    r: 1.5,
    label: () => (G.carry ? 'Swap' : 'Pick up'),
    can: () => !G.installed && G.carry !== crateM,
    act: () => takeFromShelf(crateM),
  },
  { x: -5.5, z: -1.15, r: 1.5, label: () => 'Install', can: () => !!G.carry, act: install },
  {
    x: 6.2,
    z: 2.05,
    r: 1.4,
    label: () => 'Use crane',
    can: () => G.stage === 'toConsole',
    act() {
      G.mode = 'crane';
      sfx.pick();
      say(
        "Model B's weights are asleep on the pantry shelf. Line the claw up over the fish and grab it.",
      );
      setStage('grab');
    },
  },
  {
    x: -7.4,
    z: -5.2,
    r: 1.6,
    label: () => 'Send order',
    can: () => G.stage === 'toDesk' && G.orderReady,
    act: sendOrder,
  },
];

// ---------- Crane jobs ----------
// Where the load hangs right now, swing included.
export const loadX = () => crane.x + Math.sin(crane.th) * crane.rope;
export const fits = () => Math.abs(loadX()) <= TRAY - FL / 2 + 0.14;
function ropeTo(length, dur, then) {
  const from = crane.rope;
  sfx.servo();
  anim(dur, (k) => (crane.rope = from + (length - from) * k), then);
}
function grab() {
  if (crane.busy) return;
  if (Math.abs(loadX() - PANTRY_X) > 0.9) {
    sfx.bad();
    G.camShake = 0.15;
    say('Not over the fish yet. Line the claw up with Model B.');
    return;
  }
  crane.busy = true;
  ropeTo(PIV_Y - PANTRY_Y - GRIP, 0.9, () => {
    crane.has = true;
    G.fishState = 'hooked';
    claw.attach(fish);
    fish.position.set(fish.position.x, -GRIP, 0);
    sfx.pick();
    burst(8, PANTRY_X, 2, TZ, P.white, 2, 2, 0.5);
    ropeTo(ROPE_CARRY, 0.9, () => {
      crane.busy = false;
      done(2);
      ghost.visible = true;
      say(
        'Got it. Now swing it over the tray and lower it. It needs 12 GB, and it has to fit inside.',
      );
      setStage('lower');
    });
  });
}
function lower() {
  if (crane.busy) return;
  const fx = loadX();
  if (fx > TRAY + 1.2) {
    sfx.bad();
    G.camShake = 0.15;
    say('That is the floor, not the tray. Bring it over GPU 0.');
    return;
  }
  if (!fits()) {
    // Over the rim: it bounces, nothing breaks.
    crane.busy = true;
    G.bonks++;
    ropeTo(ROPE_CARRY + 0.33, 0.28, () => {
      sfx.clang();
      G.camShake = 0.45;
      crane.om += (fx > 0 ? -1 : 1) * 1.2;
      burst(14, fx + ((fx > 0 ? 1 : -1) * FL) / 2, 1.7, TZ, P.sun, 4, 3, 0.6);
      say(
        'Clang. It hit the rim. The whole fish has to sit inside the tray: move until the outline turns green.',
      );
      ropeTo(ROPE_CARRY, 0.4, () => (crane.busy = false));
    });
    return;
  }
  crane.busy = true;
  ghost.visible = false;
  say('Easy does it.');
  ropeTo(PIV_Y - FISH_Y - GRIP, 1.1, () => {
    const x = loadX();
    scene.attach(fish);
    fish.rotation.set(0, 0, 0);
    fish.position.set(x, FISH_Y, TZ);
    crane.has = false;
    G.fishState = 'landing';
    G.usedGB = FISH_GB;
    gauge.redraw();
    sfx.splash();
    burst(34, x, WATER + 0.1, TZ, '#d7ecff', 5, 5, 0.9);
    burst(14, x, WATER + 0.1, TZ, P.white, 3, 6, 0.9);
    done(3);
    setStage('waking');
    ropeTo(ROPE_IDLE, 1, () => (crane.busy = false));
    // Packed by size: it slides against the edge, then wakes.
    anim(
      0.9,
      (k) => (fish.position.x = x + (PACK_X - x) * k),
      () => anim(1.1, (k) => fish.tint(k), wake),
    );
  });
}
function wake() {
  G.fishState = 'awake';
  fish.eyes(true);
  G.boardAwake = true;
  board.redraw();
  sfx.yawn();
  anim(
    0.9,
    (e, k) => {
      const s = Math.sin(k * Math.PI);
      fish.mouth.scale.set(0.6 + s * 1.6, 1 + s * 2.2, 1.6 + s * 1.2);
      fish.position.y = FISH_Y + s * 0.3;
    },
    () => {
      sfx.ok();
      burst(10, PACK_X - 1.6, WATER, TZ, P.white, 1, 2, 0.9, -2);
      say(
        'Packed against the edge and awake. 12 of 24 GB in use, 12 still free for the next model.',
      );
      later(2.6, () => {
        G.mode = 'walk';
        orderIn();
      });
    },
  );
}

// ---------- Orders ----------
function orderIn() {
  order.visible = true;
  order.position.set(-12.3, 1.32, DESK.z);
  order.rotation.set(0, 0, 0);
  say('Hear that? An order just came in. Dispatch desk, by the far wall.');
  setStage('toDesk');
  anim(
    2.2,
    (k) => (order.position.x = -12.3 + 3.6 * k),
    () => {
      G.orderReady = true;
      sfx.ding();
      lamp(deskLamp, P.sun, 1.2);
    },
  );
}
function sendOrder() {
  G.orderReady = false;
  G.mode = 'cine';
  sfx.pick();
  say('The desk reads the name, checks the board, and sends it down the right tube.');
  anim(0.3, (k) => (deskLever.rotation.x = -0.55 + 1.1 * k));
  const from = order.position.clone();
  const mouth = TUBE.getPointAt(0);
  anim(
    0.5,
    (k) => {
      order.position.lerpVectors(from, mouth, k);
      order.position.y += Math.sin(k * Math.PI) * 0.5;
    },
    () => {
      sfx.whoosh();
      G.focusObj = order;
      anim(
        2.6,
        (e, k) => {
          TUBE.getPointAt(k, order.position);
          order.lookAt(TUBE.getPointAt(Math.min(1, k + 0.02)));
          order.rotateY(-Math.PI / 2);
        },
        orderArrived,
      );
    },
  );
}
function orderArrived() {
  order.visible = false;
  G.focusObj = fish;
  sfx.splash();
  burst(16, -2.1, WATER, TZ - 0.9, '#d7ecff', 2, 3, 0.7);
  G.fishState = 'working';
  anim(
    1.2,
    (e, k) => {
      fish.rotation.z = Math.sin(k * Math.PI * 6) * 0.12 * (1 - k);
      fish.position.y = FISH_Y + Math.sin(k * Math.PI) * 0.25;
    },
    () => {
      G.fishState = 'awake';
      fish.rotation.z = 0;
    },
  );
  // The answer streams back up the same tube.
  tokens.forEach((t, i) =>
    later(0.7 + i * 0.16, () => {
      t.visible = true;
      anim(
        1.7,
        (e, k) => TUBE.getPointAt(1 - k, t.position),
        () => (t.visible = false),
      );
    }),
  );
  later(3.2, served);
}
function served() {
  sfx.ding();
  lamp(deskLamp, P.mint, 1.2);
  done(4);
  say('Served. The caller knows one address. The cannery found the model.');
  G.focusObj = null;
  G.mode = 'walk';
  const p = player.position;
  for (const hex of [P.sun, P.coral, P.blueL]) burst(34, p.x, 2.4, p.z, hex, 6, 6, 1.4);
  sfx.win();
  later(2.6, () => {
    setStage('done');
    G.mode = 'done';
    const s = Math.round(G.T - G.t0);
    $('s-time').textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    $('s-bonk').textContent = G.bonks;
    $('end').classList.add('on');
    $('hud').classList.remove('on');
  });
}

// ---------- What the action button does right now ----------
export function prompt() {
  if (G.mode === 'crane') {
    if (G.stage === 'grab') return { label: 'Grab', act: grab, wait: crane.busy };
    if (G.stage === 'lower') return { label: 'Lower', act: lower, wait: crane.busy };
    return null;
  }
  if (G.mode !== 'walk') return null;
  let best = null;
  let bestDist = 9;
  for (const s of spots) {
    const d = Math.hypot(player.position.x - s.x, player.position.z - s.z);
    if (d < s.r && d < bestDist && s.can()) {
      best = s;
      bestDist = d;
    }
  }
  return best ? { label: best.label(), act: () => best.act() } : null;
}

// Waypoint: [x, y, z] of the marker, plus [x, z] of the floor ring when there is a spot to stand.
export function target() {
  switch (G.stage) {
    case 'getEngine':
      return [-11.75, 2.3, -3.2, -10.4, -3.2];
    case 'installEngine':
      return G.carry === crateM
        ? [-11.75, 2.3, -3.2, -10.4, -3.2]
        : [BAY.x, 2.9, BAY.z, -5.5, -1.15];
    case 'toConsole':
      return [CON.x, 2.3, CON.z, 6.2, 2.05];
    case 'grab':
      return [PANTRY_X, 3, TZ];
    case 'lower':
      return [0.4, 3.4, TZ];
    case 'toDesk':
      return [DESK.x, 2.5, DESK.z, -7.4, -5.2];
  }
  return null;
}

// ---------- The demo: walks to the marker and presses the button, like a player would ----------
export function botInput(dt) {
  let x = 0;
  let y = 0;
  if (G.mode === 'walk') {
    const goal = G.botPath[0];
    if (goal) {
      const dx = goal[0] - player.position.x;
      const dz = goal[1] - player.position.z;
      const d = Math.hypot(dx, dz);
      if (d < 0.3) G.botPath.shift();
      else {
        x = dx / d;
        y = -dz / d;
      }
    } else {
      G.botWait -= dt;
      const p = prompt();
      if (p && G.botWait < 0) {
        p.act();
        G.botWait = 0.7;
      }
    }
  } else if (G.mode === 'crane' && !crane.busy && (G.stage === 'grab' || G.stage === 'lower')) {
    const goal = G.stage === 'grab' ? PANTRY_X : 0.5;
    const err = goal - crane.x;
    x = Math.abs(err) < 0.12 ? 0 : clamp(err * 1.3 - crane.v * 0.45, -1, 1);
    const settled =
      Math.abs(goal - loadX()) < 0.3 && Math.abs(crane.v) < 0.3 && Math.abs(crane.th) < 0.07;
    if (settled) {
      G.botWait -= dt;
      if (G.botWait < 0) {
        (G.stage === 'grab' ? grab : lower)();
        G.botWait = 0.8;
      }
    } else G.botWait = 0.5;
  }
  return { x, y };
}
