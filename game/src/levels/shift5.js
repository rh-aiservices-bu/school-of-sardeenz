// Shift 5, "Hand over the keys": the rush of Shift 4 again, with the control plane at the crane. The
// player pulls the switch, asks for one more model, and watches.

import {
  P,
  box,
  cyl,
  ball,
  sign,
  plate,
  glow,
  add,
  THREE,
  roundRect,
  plural,
  F,
} from '../engine/kit.js';
import { RN, TZ, TRAY_X, WINDOWS } from '../engine/world.js';
import { makeGuy, poseGuy } from '../engine/actors.js';
import { startOperator } from '../engine/autopilot.js';
import { CAST, ENGINES, SETTINGS, RUSH, aside } from './rush.js';

const NEWCOMER = 'P'; // the model the player deploys in the middle of the rush
const LOOKOUT = [-3.4, 1.2]; // where the demo stands to watch: the tray in full view
const seconds = (s) => Math.round(s) + ' s';

// Words painted straight on a surface, without a plate.
const paint = (text) => (g, W, H) => {
  g.fillStyle = P.navy;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.font = F(H * 0.8);
  g.fillText(text.toUpperCase(), W / 2, H * 0.55, W);
};

// ---------- The foreman's booth, with the master switch ----------
const BOOTH = { x: 4.9, z: 1.55, w: 4 };
const SWITCH_X = 4.95;
function buildBooth(game) {
  const { stage, data } = game;
  const { x, z, w } = BOOTH;
  box(w, 2.1, 0.2, P.navy, x, 1.05, z, stage, 0.06);
  for (const s of [-1, 1]) cyl(0.08, 3.3, P.navy, x + (s * w) / 2, 1.65, z, stage);
  for (let i = 0; i < 8; i++) {
    const at = x - w / 2 + (i + 0.5) * (w / 8);
    box(w / 8, 0.12, 0.5, i % 2 ? P.navy : P.sun, at, 3.32, z + 0.05, stage, 0.03);
  }
  sign(3.7, 0.8, plate("Foreman's booth", 'Control plane'), x, 2.6, z + 0.12, 0, stage);

  // The lever on the left of its panel, the two positions painted beside it.
  box(2.1, 1.6, 0.2, P.tin, SWITCH_X + 0.6, 1.2, z + 0.18, stage, 0.07);
  const word = (text, y) => sign(1.35, 0.4, paint(text), SWITCH_X + 0.92, y, z + 0.29, 0, stage);
  word('By hand', 1.62);
  word('Automatic', 0.78);
  box(0.34, 0.6, 0.1, P.navy, SWITCH_X, 1.2, z + 0.32, stage, 0.04);
  const lever = new THREE.Group();
  lever.position.set(SWITCH_X, 1.2, z + 0.38);
  stage.add(lever);
  cyl(0.05, 0.42, P.steel, 0, 0.21, 0, lever);
  ball(0.13, P.sun, 0, 0.45, 0, lever);
  data.lever = lever;
  data.lamp = add(new THREE.SphereGeometry(0.11, 14, 10), glow(P.sun, 0.7), 0, 0, 0, stage);
  data.lamp.position.set(SWITCH_X + 0.92, 1.2, z + 0.32);

  game.addSolid(x - w / 2, x + w / 2, z - 0.25, z + 0.35);
  game.addSpot({
    name: 'switch',
    x: SWITCH_X,
    z: z + 1.35,
    label: () => 'Pull',
    can: () => !data.op,
    act: () => handOver(game),
    mark: [SWITCH_X, 3.9, z + 0.4],
  });
}

// ---------- The pantry terminal ----------
const DESK_X = 11.4;
const DESK_Z = -0.75;
function buildTerminal(game) {
  const { stage, data } = game;
  box(1.1, 1.05, 0.6, P.navy, DESK_X, 0.52, DESK_Z, stage, 0.1);
  box(0.3, 0.6, 0.16, P.steel, DESK_X, 1.3, DESK_Z, stage, 0.04);
  box(1.75, 1.05, 0.2, P.tin, DESK_X, 2.05, DESK_Z, stage, 0.08);
  box(0.9, 0.08, 0.36, P.tin, DESK_X, 1.1, DESK_Z + 0.22, stage, 0.03);
  data.screen = sign(
    1.6,
    0.9,
    (g, W, H) => {
      const m = game.model(NEWCOMER);
      const asked = data.asked;
      const awake = asked && m && m.awake;
      g.fillStyle = P.navyD;
      g.fillRect(0, 0, W, H);
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillStyle = P.cream;
      g.font = F(H * 0.3);
      g.fillText(`MODEL ${NEWCOMER} · 2 GB`, W / 2, H * 0.28, W - 16);
      g.fillStyle = awake ? P.mint : P.sun;
      roundRect(g, 14, H * 0.52, W - 28, H * 0.38, 9);
      g.fill();
      g.fillStyle = P.navy;
      g.font = F(H * 0.28);
      g.fillText(awake ? 'AWAKE' : asked ? 'ASKED' : 'DEPLOY', W / 2, H * 0.73, W - 40);
    },
    DESK_X,
    2.05,
    DESK_Z + 0.11,
    0,
    stage,
    true,
  );
  game.addSolid(DESK_X - 0.9, DESK_X + 0.9, DESK_Z - 0.35, DESK_Z + 0.45);
  game.addSpot({
    name: 'terminal',
    x: DESK_X,
    z: DESK_Z + 1.5,
    label: () => 'Deploy',
    can: () => data.open && !data.asked,
    act: () => deploy(game),
    mark: [DESK_X, 3.2, DESK_Z],
  });
}

// ---------- The inspector (Kubernetes), at the window with his clipboard ----------
const WHEN = ['Before', 'During', 'After'];
function buildInspector(game) {
  const { stage, data } = game;
  const { x, y } = WINDOWS[0];
  const guy = makeGuy(P.steel, false);
  guy.scale.set(1.05, 1.05, 0.5);
  guy.position.set(x, y - 1.32, RN + 0.42);
  guy.legs.forEach((leg) => (leg.visible = false));
  stage.add(guy);
  data.inspector = guy;
  data.ticks = 1;
  sign(2.5, 0.72, plate('Inspector', 'Kubernetes'), x, y + 1.36, RN + 0.12, 0, stage);
  data.board = new THREE.Group();
  data.board.position.set(x, y - 1.35, RN + 0.75);
  stage.add(data.board);
  box(2.5, 1.3, 0.1, P.steel, 0, 0, 0, data.board, 0.05);
  box(0.7, 0.16, 0.14, P.tinD, 0, 0.66, 0.02, data.board, 0.04);
  data.view = new THREE.Group(); // what the camera looks at: the man and his clipboard
  data.view.position.set(x, y - 0.1, RN + 0.6);
  stage.add(data.view);
  data.clipboard = sign(
    2.3,
    1.1,
    (g, W, H) => {
      g.fillStyle = P.white;
      g.fillRect(0, 0, W, H);
      g.fillStyle = P.navy;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = F(H * 0.38);
      g.fillText('GPU × 1, IN USE', W / 2, H * 0.28, W - 16);
      WHEN.forEach((word, i) => {
        const at = (W * (i + 0.5)) / 3;
        g.fillStyle = P.navy;
        g.font = F(H * 0.15, 700);
        g.fillText(word.toUpperCase(), at, H * 0.88);
        const s = H * 0.2;
        g.lineWidth = 4;
        g.strokeStyle = P.navy;
        g.strokeRect(at - s / 2, H * 0.55, s, s);
        if (i >= data.ticks) return;
        g.lineWidth = 8;
        g.strokeStyle = P.mintD;
        g.beginPath();
        g.moveTo(at - s * 0.4, H * 0.55 + s * 0.4);
        g.lineTo(at - s * 0.05, H * 0.55 + s * 0.8);
        g.lineTo(at + s * 0.7, H * 0.55 - s * 0.25);
        g.stroke();
      });
    },
    0,
    -0.02,
    0.06,
    0,
    data.board,
  );
}
function tickClipboard(game) {
  game.data.ticks++;
  game.data.scribble = 1;
  game.data.clipboard.redraw();
}

// ---------- What the player does ----------
function handOver(game) {
  const { data } = game;
  data.op = startOperator(game);
  data.lamp.material = glow(P.mint, 1);
  game.sfx.clang();
  game.schedule(RUSH.filter((o) => o.model !== NEWCOMER));
  data.rushAt = game.time;
}
function deploy(game) {
  const { data } = game;
  data.asked = true;
  data.op.ask(NEWCOMER);
  game.sfx.pick();
  data.screen.redraw();
  tickClipboard(game);
  game.say(`Model ${NEWCOMER}, 2 GB. Asking is enough. I find the room and load it.`);
  data.quietUntil = game.time + 5;
}
// Nobody can ask for a model that is not deployed yet: its orders are let in once it is in the tray.
// A player who takes long gets the late ones one after the other.
function openTheDoor(game) {
  const gone = game.time - game.data.rushAt;
  const list = RUSH.filter((o) => o.model === NEWCOMER);
  game.schedule(list.map((o, i) => ({ ...o, t: Math.max(o.t - gone, 2 + i * 1.9) })));
}

export default {
  id: 5,
  title: 'Hand over the keys',
  blurb:
    'The same rush, order for order, with Sardeenz at the crane. Pull the switch, ask for one more model, and watch.',
  // One difference from Shift 4: the prawn has not been deployed yet, only its blueprint is there.
  cast: CAST.map((m) => (m.id === NEWCOMER ? { id: m.id } : m)),
  engines: ENGINES,
  settings: { ...SETTINGS, wideCrane: false },

  setup(game) {
    game.crane.pilot = () => null; // hands off the crane today
    buildBooth(game);
    buildTerminal(game);
    buildInspector(game);
  },

  tick(dt, game) {
    const { data } = game;
    const down = data.op ? 2.5 : 0.35;
    data.lever.rotation.x += (down - data.lever.rotation.x) * (1 - Math.exp(-dt * 9));
    poseGuy(data.inspector, false, dt, false, true);
    data.scribble = Math.max(0, (data.scribble || 0) - dt * 0.6);
    data.inspector.arms[1].rotation.z = Math.sin(game.time * 22) * 0.3 * data.scribble;
  },

  on: {
    deployed(e, game) {
      if (e.model === NEWCOMER) game.data.screen.redraw();
    },
    placedInTray(e, game) {
      game.data.out = 0;
      if (e.model === NEWCOMER) openTheDoor(game);
    },
    woke(e, game) {
      game.data.out = 0;
    },
    slept(e, game) {
      game.data.out = (game.data.out || 0) + 1;
      if (game.data.out > 1) {
        aside(game, 'two', 'One was not enough, so another one sleeps too. As many as it takes.');
      }
    },
    orderParked(e, game) {
      if (!game.data.op) return;
      game.data.op.ask(e.model);
      const n = game.parked(e.model).length;
      if (n > 2) aside(game, 'one', `${n} orders waiting for ${e.model}, and one wake for all.`);
    },
  },

  steps: [
    {
      quest: 'Pull the master switch',
      say: 'Same rush, same orders. This time the crane is mine: pull the master switch in my booth.',
      done: (game) => !!game.data.op,
      demo: () => ({ do: 'walk', to: 'switch' }),
    },
    {
      quest: 'Watch the crane work',
      say: 'An order parks, I wake its model. No room to grow? Whoever was asked for longest ago sleeps first.',
      enter(game) {
        game.data.quietUntil = game.time + 7;
        // The first swap, seen whole: the oldest one to sleep, the wanted one awake.
        const middle = new THREE.Group();
        middle.position.set(TRAY_X, 3.4, TZ);
        game.stage.add(middle);
        game.show(middle, 9, [1.5, 3.4, 11]);
      },
      done: (game) => game.time > game.data.rushAt + 24,
      demo: () => ({ do: 'walk', to: LOOKOUT }),
      target: null,
    },
    {
      quest: 'Deploy Model P',
      say: 'One more model for the books: P, 2 GB. Ask for it at the pantry terminal. Finding the room is my problem.',
      enter(game) {
        game.data.open = true;
        game.data.quietUntil = game.time + 7;
      },
      done: (game) => game.model(NEWCOMER).awake,
      demo: (game) => (game.data.asked ? { do: 'wait' } : { do: 'walk', to: 'terminal' }),
    },
    {
      quest: 'Let the rush run',
      say: 'P is awake. You asked, I found the room. Now keep an eye on the waiting room.',
      enter: (game) => (game.data.quietUntil = game.time + 6),
      done: (game) => game.ordersLeft() === 0,
      demo: () => ({ do: 'walk', to: LOOKOUT }),
      target: null,
    },
    {
      quest: 'Look at the clipboard',
      say: 'All served. And the inspector? One GPU, in use, same as before. No Pod was created, deleted or rescheduled.',
      enter(game) {
        game.sfx.whistle();
        game.show(game.data.view, 7, [0, 0.4, 7.5]);
        game.later(1.8, () => tickClipboard(game));
        game.data.over = game.time;
      },
      done: (game) => game.time > game.data.over + 6.4,
      target: null,
    },
  ],

  end(game) {
    const { served, timedOut, longestWait } = game.tally;
    const hand = game.save.get('tally:4', null);
    const beside = (before, now) => (hand ? `${before} → ${now}` : String(now));
    const { wakes } = game.data.op;
    return {
      text: hand
        ? `The same ${RUSH.length} orders, by hand in Shift 4 → by Sardeenz in Shift 5. You only said what you wanted.`
        : `${served} of ${RUSH.length} orders served, and you only said what you wanted. Shift 4 is the same rush by hand: play it to compare.`,
      tiles: [
        [beside(hand && hand.served, served), 'served'],
        [beside(hand && hand.timedOut, timedOut), 'timed out'],
        [beside(hand && Math.round(hand.longestWait), seconds(longestWait)), 'longest wait'],
      ],
      rows: [
        [
          'Orders waited at the barrier, and the crane woke their model',
          `Wake on request: one wake per model, however many requests are parked. ${wakes} ${plural(wakes, 'wake')} this rush`,
        ],
        [
          'Whoever was asked for longest ago went to sleep first',
          'Automatic eviction: the least recently used models sleep, as many as it takes. They stay on their GPU and give back most of their memory',
        ],
        [
          'Asked for Model P at the terminal, and it found a place',
          'You deploy a model with its required memory; the control plane makes room and has its weights loaded from disk',
        ],
        [
          'The inspector’s clipboard never changed',
          'Kubernetes saw the same worker Pod holding the same GPU. No Pod was created, deleted or rescheduled',
        ],
      ],
      note: 'Simplified: one GPU only, waiting time shortened, and a crane faster than life. Sardeenz also picks among workers by engine, hardware and free memory.',
    };
  },
};
