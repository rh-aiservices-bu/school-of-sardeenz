// Shift 8, "It moves itself": the same kind of pressure as in Shift 7, with the rebalancer in automatic
// mode. The player turns the switch and watches two moves, one from each tray.

import { plural } from '../engine/kit.js';
import { CAST, ENGINES, SETTINGS, build, step, frame } from './pressure.js';
import { buildInspector, stepInspector, tickClipboard } from './inspector.js';

const LOOKOUT = [0.6, 4.4]; // where the demo stands to watch
// Orders per second. First GPU 0 runs short, then, with D on it, GPU 1.
const CALM = { B: 0.25, D: 0.2 };
const FIRST = { B: 0.66, D: 0.54, E: 0.12 };
const SECOND = { B: 0.12, D: 1.32, E: 0.2 };

const reb = (game) => game.data.reb;
const calm = (game) => !reb(game).episodes.some(Boolean) && !reb(game).rec;

export default {
  id: 8,
  title: 'It moves itself',
  blurb:
    'The same two trays, busier. Set the mode switch to automatic and keep your hands off: the crane makes the moves by itself.',
  trays: 2,
  cast: CAST,
  engines: ENGINES,
  settings: SETTINGS,

  setup(game) {
    build(game, {
      rebalance: { mode: 'off' },
      maySwitch: () => reb(game).mode !== 'automatic',
    });
    game.settings.copies = (id) => (reb(game).rec && reb(game).rec.model === id ? 2 : 1);
    buildInspector(game, 2);
    game.data.view.position.y -= 0.7; // his clipboard stays clear of the foreman's panel
    Object.assign(game.data, { stage: 0, look: 0, pause: 0, after: 0 });
    game.data.orders.set(CALM);
  },
  tick(dt, game) {
    const { data, crane } = game;
    step(dt, game);
    stepInspector(dt, game);
    // The crowd turns to someone else once a move has done its work, not before (or after a while).
    if (!crane.pilot) crane.pilot = () => null; // hands off the crane today
    const settled = reb(game).done.length >= data.stage;
    data.after = data.stage && settled ? data.after + dt : 0;
    if (data.after && (calm(game) || data.after > 25)) {
      if (data.stage === 1 && game.step === 2) {
        data.stage = 2;
        data.orders.set(SECOND);
      } else if (data.stage === 2) data.orders.set({});
    }
    // While it works, both trays and wherever the crane goes; upright, the stretch the crane is at.
    data.look += (crane.x - data.look) * (1 - Math.exp(-dt * 2));
    game.framing = data.stage ? frame(-8, Math.max(9.2, data.look + 1.6), data.look, 4.4) : null;
  },

  on: {
    modeAsked(e, game) {
      game.data.pause = game.time + 3;
      game.say('Automatic acts without asking you. That is why the switch wants a second pull.');
    },
    modeChanged(e, game) {
      game.data.pause = game.time + 3;
      if (e.mode === 'advisory') {
        game.say('Advisory: I recommend, you carry it out. You know that one. One further.');
      }
      if (e.mode !== 'automatic') return;
      game.data.stage = 1;
      game.data.orders.set(FIRST);
    },
    recommended(e, game) {
      game.say(
        `GPU ${e.from} stayed over 80%. Moving ${e.model} to GPU ${e.to}. A second ${e.model} first.`,
      );
    },
    cutOver(e, game) {
      game.say(
        `The new ${e.model} serves, so its orders go to GPU ${e.to}. The old one finishes what it has and leaves.`,
      );
    },
    moveApplied(e, game) {
      game.say(`Done. GPU ${e.from} has its room back, and nobody had to sleep for it.`);
    },
  },

  steps: [
    {
      quest: 'Set the switch to automatic',
      say: 'Same trays, bigger crowd, and I am tired of asking. Go to my mode switch and turn it to automatic.',
      done: (game) => reb(game).mode === 'automatic',
      // The demo leaves time to read between the pulls.
      demo: (game) => (game.time < game.data.pause ? { do: 'wait' } : { do: 'walk', to: 'mode' }),
      target: 'mode',
    },
    {
      quest: 'Hands off: watch GPU 0',
      say: 'The crane is mine now. When a shared tray stays over 80%, I move one model. Watch the board between the trays.',
      done: (game) => reb(game).done.length > 0 && calm(game),
      demo: () => ({ do: 'walk', to: LOOKOUT }),
      target: null,
      pause: 3,
    },
    {
      quest: 'And again, on GPU 1',
      say: 'Now everybody wants D, and D is on GPU 1 with E and P. Keep watching.',
      done: (game) =>
        reb(game).done.length > 1 &&
        calm(game) &&
        !Object.keys(game.data.orders.rates).length &&
        !game.ordersLeft(),
      demo: () => ({ do: 'walk', to: LOOKOUT }),
      target: null,
    },
    {
      quest: 'Look at the clipboard',
      say: 'Two moves, and you did not touch the crane. And the inspector? Two GPUs, in use, the same Pods as before.',
      enter(game) {
        game.sfx.whistle();
        game.show(game.data.view, 7, [0, 0.4, 7.5]);
        game.later(0.8, () => tickClipboard(game));
        game.later(2, () => tickClipboard(game));
        game.data.over = game.time;
      },
      done: (game) => game.time > game.data.over + 6.4,
      target: null,
    },
  ],

  end(game) {
    const { served, timedOut } = game.tally;
    const [one, two] = reb(game).done;
    return {
      text: `${one.model} moved to GPU ${one.to}, then ${two.model} to GPU ${two.to}: the same move as in Shift 7, by itself. No model was stopped, put to sleep or evicted, and ${timedOut ? 'most callers' : 'callers'} saw no error.`,
      tiles: [
        [
          timedOut ? `${served} / ${served + timedOut}` : served,
          plural(served + timedOut, 'order') + ' served',
        ],
        [reb(game).done.length, 'moves by itself'],
        [timedOut, 'timed out'],
        [game.clock(), 'on the clock'],
      ],
      rows: [
        [
          'Turned the mode switch, with a second pull for automatic',
          'Rebalancing has three modes: off (the default), advisory and automatic. The dashboard asks you to confirm automatic',
        ],
        [
          'The crane set out when a tray stayed over 80%',
          'Automatic mode makes the same recommendation as advisory mode and starts it at once',
        ],
        [
          'A second instance first, then the traffic, then the old one out',
          'Each move is make-before-break: no request is dropped',
        ],
        [
          `The second time ${two.model} moved, not ${one.model}`,
          'A model that has just moved is left alone for a while, 15 minutes by default. One automatic move runs at a time',
        ],
        [
          'The inspector’s clipboard never changed',
          'Kubernetes saw the same worker Pod holding the same GPUs. No Pod was created, deleted or rescheduled',
        ],
      ],
      note: 'Simplified: seconds stand in for minutes, and there is one worker with two GPUs. When no GPU can take a model, Sardeenz tells the administrator and stops nothing.',
    };
  },
};
