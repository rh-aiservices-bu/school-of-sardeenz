// Shift 6, "Room to breathe": with co-location on, language models can be placed beyond the sum of
// their declared sizes, because each one's cache grows and shrinks with its traffic.

import { THREE, P, box, cyl, ball, add, sign, roundRect, plural, F } from '../engine/kit.js';
import { TZ, TRAY_R } from '../engine/world.js';
import { gb } from '../engine/tray.js';
import { player, deskHand } from '../engine/player.js';
import { elastic } from '../engine/elastic.js';

const VX = 0.35; // the valve stands between the tray and the pantry
const VZ = TZ + 0.55;
const RUSH = ['B', 'C', 'D', 'B', 'D', 'C', 'B', 'C', 'D', 'B', 'D', 'C'];

const allAwake = (game) => game.models.every((m) => m.awake);
// The next thing to do to get every model awake in the tray.
const packAll = (game) =>
  game.plan.deploy('B') || game.plan.deploy('C') || game.plan.deploy('D') || { do: 'wait' };

function buildValve(game) {
  const s = game.stage;
  box(1.1, 0.9, 0.7, P.navy, VX, 0.45, VZ, s, 0.1);
  cyl(0.15, VX - TRAY_R, P.tinD, (VX + TRAY_R) / 2, 1.05, VZ, s).rotation.z = Math.PI / 2;
  cyl(0.22, 0.6, P.tin, VX, 1.15, VZ, s);
  const wheel = new THREE.Group();
  wheel.position.set(VX, 1.45, VZ + 0.42);
  s.add(wheel);
  cyl(0.07, 0.4, P.steel, 0, 0, -0.2, wheel).rotation.x = Math.PI / 2;
  add(new THREE.TorusGeometry(0.42, 0.075, 10, 28), P.sun, 0, 0, 0, wheel);
  for (let i = 0; i < 3; i++) {
    box(0.8, 0.09, 0.09, P.sun, 0, 0, 0, wheel, 0.03).rotation.z = (i * Math.PI) / 3;
  }
  ball(0.12, P.navy, 0, 0, 0.03, wheel);
  game.data.valveSign = sign(
    1.05,
    0.6,
    (g, W, H) => {
      const { on } = game.data.cache;
      g.fillStyle = on ? P.mint : P.white;
      roundRect(g, 2, 2, W - 4, H - 4, 8);
      g.fill();
      g.fillStyle = P.navy;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = F(H * 0.3, 800);
      g.fillText('CO-LOCATION', W / 2, H * 0.24, W - 12);
      g.font = F(H * 0.56);
      g.fillText(on ? 'ON' : 'OFF', W / 2, H * 0.68);
    },
    VX,
    0.46,
    VZ + 0.36,
    0,
    s,
  );
  game.data.wheel = wheel;
  game.addSolid(VX - 0.6, VX + 0.6, VZ - 0.4, VZ + 0.45);
  game.addSpot({
    name: 'valve',
    x: VX,
    z: VZ + 1.35,
    r: 1.3,
    label: () => 'Open valve',
    can: () => !game.data.cache.on,
    act() {
      game.data.cache.open();
      game.data.valveSign.redraw();
      game.data.turn = 1;
      game.sfx.ok();
      game.sfx.whoosh();
      game.emit('valveOpened');
    },
    mark: [VX, 2.7, VZ],
  });
}

export default {
  id: 6,
  title: 'Room to breathe',
  blurb:
    'Three language models that ask for 28 GB, one 24 GB tray, and nobody goes to sleep. Let their caches grow and shrink with the work.',
  cast: [{ id: 'B', at: 'tray' }, { id: 'C', at: 'tray' }, { id: 'D' }],
  engines: ['vLLM'],
  settings: { patience: 20, counters: true, tickets: true },

  setup(game) {
    const cache = elastic(game, {
      fixed: { B: 6, C: 4, D: 4 },
      perOrder: 1.4,
      serve: 5,
      slow: 8,
    });
    Object.assign(game.data, { cache, turn: 0, rush: false, dry: false, lost: {} });
    game.settings.serveTime = cache.serveTime;
    buildValve(game);
  },

  tick(dt, game) {
    const d = game.data;
    d.cache.step(dt);
    if (d.turn > 0) {
      d.turn = Math.max(0, d.turn - dt * 0.8);
      d.wheel.rotation.z -= dt * 7 * d.turn;
    }
    // Left alone, the empty crane rolls off to the pantry side, so that it does not hang in front
    // of the board.
    const { crane } = game;
    if (d.cache.on && game.mode !== 'crane' && !crane.has && !crane.busy && crane.x < 1) {
      crane.x += (1 - crane.x) * (1 - Math.exp(-dt * 1.5));
    }
    // At the desk during the rush, the picture holds both the lever and the tray.
    const atDesk = player.position.x < -6 && player.position.z < -4.6;
    game.framing = d.rush && atDesk ? [-11.4, -0.8] : null;
    if (d.rush && !d.dry && d.cache.room() < 0.25) {
      d.dry = true;
      game.say(
        'No room left to grow. Those orders take longer, until a cache shrinks. Keep going.',
      );
    }
  },

  on: {
    bonk(e, game) {
      if (e.reason !== 'full' && e.reason !== 'wake') return;
      if (!game.data.cache.on) {
        game.say(
          `${e.model} needs ${gb(game.need(game.model(e.model)))} GB and ${gb(game.free())} GB is free. Leave the others awake: step back and open the valve.`,
        );
      } else {
        game.say(
          'The caches are using that memory right now. It comes back when their orders are done.',
        );
      }
    },
    slept(e, game) {
      if (!game.data.cache.on) {
        game.say('That makes room, but nobody has to sleep today. Try the valve by the tray.');
      } else if (game.data.rush) {
        game.say(
          `${e.model} is asleep, so its orders wait. Nobody had to sleep: the caches shrink by themselves. Pat ${e.model} awake.`,
        );
      }
    },
    orderTimedOut(e, game) {
      // One mistake is one fumble, however many orders it costs.
      if (game.data.lost[e.model]) return;
      game.data.lost[e.model] = true;
      game.fumble(
        `An order for ${e.model} gave up waiting. No need to make room: caches shrink by themselves.`,
      );
    },
    woke(e, game) {
      game.data.lost[e.model] = false;
    },
  },

  steps: [
    {
      quest: 'Open the co-location valve',
      say: 'We need D too, and nobody goes to sleep. D needs 8 GB, 4 GB is free. Open the valve by the tray.',
      done: (game) => game.data.cache.on,
      demo: () => ({ do: 'walk', to: 'valve' }),
      pause: 2,
    },
    {
      quest: 'Deploy Model D',
      say: (game) =>
        `They slimmed down. Before the belt: weights, a fixed size. Behind it: cache, almost empty. ${gb(game.free())} GB of room to grow. Load D.`,
      done: allAwake,
      demo: packAll,
      pause: 0.5,
    },
    {
      quest: 'Watch B swell and slim',
      say: (game) =>
        `Three in the tray, ${gb(game.data.cache.room())} GB of room to grow. Now orders for B. Watch its belly: that is its KV cache, the memory it needs for the answers it is writing. It grows with the work.`,
      enter(game) {
        game.sendOrder('B');
        game.schedule([{ t: 0.5, model: 'B' }]);
        game.later(1, () => game.watch(game.sendOrder('B')));
        game.data.sent = false;
        game.later(1.1, () => (game.data.sent = true));
      },
      on: {
        orderServed(e, game) {
          if (!game.ordersLeft())
            game.say(
              'Orders done. B gives its cache back and slims down, so the room to grow returns for everyone.',
            );
        },
      },
      done: (game) =>
        game.data.sent && !game.ordersLeft() && allAwake(game) && game.data.cache.calm(),
      demo: packAll,
      target: (game) => (allAwake(game) ? null : packAll(game)),
      pause: 0.5,
    },
    {
      quest: 'Put the rush through',
      say: 'Now a rush for all three, and the desk hand is on his break. Go to the dispatch desk and pull the lever for every order.',
      enter(game) {
        game.data.rush = true;
        game.settings.handRouting = true;
        game.settings.followLever = false;
        deskHand.visible = false;
        game.schedule(RUSH.map((model, i) => ({ t: 1 + i * 0.7, model })));
      },
      done: (game) => !game.ordersLeft() && allAwake(game) && game.data.cache.calm(),
      demo: () => ({ do: 'walk', to: 'desk' }),
      // Someone asleep comes first: its orders are waiting.
      target: (game) => (allAwake(game) ? 'desk' : packAll(game)),
      exit(game) {
        game.say(
          `Rush over. The caches shrank, and ${gb(game.data.cache.room())} GB of room to grow is back. Nobody slept.`,
        );
      },
      pause: 0,
    },
  ],

  end: (game) => {
    const { served, timedOut } = game.tally;
    return {
      text: 'Three language models that declare 28 GB, awake together on one 24 GB GPU.',
      tiles: [
        [
          timedOut ? `${served} / ${served + timedOut}` : served,
          plural(served + timedOut, 'order') + ' served',
        ],
        [gb(game.data.cache.lowest) + ' GB', 'least room to grow'],
        [game.clock(), 'on the clock'],
        [game.fumbles, plural(game.fumbles, 'fumble')],
      ],
      rows: [
        [
          'Opened the co-location valve',
          'Co-location is opt-in, and only for language models on a suitable engine, such as vLLM here',
        ],
        [
          'Lowered D in: 12 + 8 + 8 GB on a 24 GB tray',
          'A model may be placed beyond the simple sum of declared sizes',
        ],
        [
          'A busy fish swelled, then slimmed',
          'A model’s KV cache is the memory it needs for the requests it is answering. A library called kvcached grows it with traffic and gives it back afterwards, instead of reserving the most it could ever need',
        ],
        [
          'Read the board above the tray',
          'The dashboard shows a GPU’s cache as used, preallocated and room to grow',
        ],
        [
          'Room to grow shrank for everyone at once',
          'The models share the GPU’s free memory: a new model or more traffic leaves less for the rest',
        ],
      ],
      note: 'Cache sizes and speeds are made up for play. At zero room no cache can grow; the game shows that as slower orders.',
    };
  },
};
