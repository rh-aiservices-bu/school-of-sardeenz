// Shift 2, "The full tray": memory is the limit, different engines share one GPU, and sleep gives
// back most of a model's memory, not all of it.

import { plural } from '../engine/kit.js';
import { gb } from '../engine/tray.js';
import { nextMove } from '../engine/autopilot.js';

const NEEDS = 8; // Model D
// The next thing to do to have a model awake: its engine, room for it, then the model itself.
function bring(game, id) {
  const m = game.model(id);
  if (m.awake) return null;
  if (!game.installed(m.engine)) return game.plan.deploy(id);
  return nextMove(game, id) || { do: 'wait' };
}

export default {
  id: 2,
  title: 'The full tray',
  blurb:
    'Four models, 30 GB of appetite, one 24 GB tray. Pack them by size, mix two engines, and find out what sleep gives back.',
  cast: [{ id: 'B', at: 'tray' }, { id: 'C' }, { id: 'D' }, { id: 'P' }],
  engines: ['vLLM'],

  steps: [
    {
      quest: 'Deploy Model C (8 GB)',
      say: 'Model B is awake and uses 12 of the 24 GB. Take the crane and load Model C beside it. C needs 8.',
      on: {
        grabbed(e, game) {
          if (game.data.told) return;
          game.data.told = true;
          game.say(
            'This haul is the load: weights coming from disk, the slow part. A wake is just a pat, because a sleeping model never left its GPU.',
          );
        },
      },
      done: (game) => game.model('C').awake,
      demo: (game) => bring(game, 'C'),
    },
    {
      quest: 'Deploy Model P (2 GB)',
      say: (game) =>
        game.installed('MLServer')
          ? `${gb(game.used())} of 24. Model P is next, the little prawn. It is a predictive model, and its engine is already in.`
          : `${gb(game.used())} of 24. Model P is next, the little prawn. It is a predictive model: step back and fetch the MLServer crate.`,
      on: {
        engineInstalled(e, game) {
          game.say(
            'Two engines, side by side. Each model brings its own, and they share the tray. Now load Model P.',
          );
        },
      },
      done: (game) => game.model('P').awake,
      demo: (game) => bring(game, 'P'),
    },
    {
      quest: 'Make room for D',
      say: (game) =>
        `${gb(game.used())} of 24, two engines on one GPU. Model D needs 8 GB and ${gb(game.free())} GB is free. Someone has to sleep: pat a fish with the empty claw.`,
      on: {
        bonk(e, game) {
          if (e.model === 'D' && e.reason === 'full') {
            game.say(
              `D needs 8 GB and ${gb(game.free())} GB is free. Set D down on its blueprint, then pat someone to sleep.`,
            );
          }
        },
        slept(e, game) {
          const m = game.model(e.model);
          const back = gb(m.full - m.kept);
          const short = NEEDS - game.free();
          if (short > 0) {
            game.say(
              `${m.id} gave back ${back} GB and keeps ${gb(m.kept)}. ${gb(game.free())} GB free, D needs 8: still ${gb(short)} short. Someone else too.`,
            );
          }
        },
      },
      done: (game) => game.model('D').place === 'tray' || (game.free() >= NEEDS && !game.crane.has),
      target: (game) => game.plan.sleep(['B', 'C', 'P'].find((id) => game.model(id).awake) || 'B'),
      demo: (game) => game.plan.sleep('B'),
    },
    {
      quest: 'Deploy Model D (8 GB)',
      say: (game) => {
        const m = game.models.find((x) => x.asleep);
        const nap = m
          ? `${m.id} still lies in the tray: asleep, it keeps ${gb(m.kept)} of its ${m.gb} GB. `
          : '';
        return `${nap}${gb(game.free())} GB free now. Lower Model D in.`;
      },
      done: (game) => game.model('D').awake,
      demo: (game) => bring(game, 'D'),
      exit: (game) =>
        game.say(`D is loaded. ${gb(game.used())} of 24 GB, awake and asleep side by side.`),
      pause: 5.5,
    },
    {
      quest: 'Watch the order for D',
      say: 'Here comes an order for D. The desk hand has this one. Just watch.',
      enter: (game) => game.watch(game.sendOrder('D')),
      on: {
        orderParked(e, game) {
          game.say('D is asleep, so its order waits. Wake D, and make room first if you have to.');
        },
      },
      doneOn: { type: 'orderServed', model: 'D' },
      target: (game) => bring(game, 'D'),
      demo: (game) => bring(game, 'D'),
      exit: (game) =>
        game.say('Served. Four models on one GPU, and the one nobody needed is asleep.'),
    },
  ],

  end: (game) => {
    const asleep = game.models.filter((m) => m.asleep).map((m) => m.id);
    return {
      text: `Four models that need 30 GB awake, on one 24 GB GPU. Asleep in the tray: ${asleep.join(', ')}.`,
      tiles: [
        [gb(game.used()) + ' / 24 GB', 'tray in use'],
        [game.clock(), 'on the clock'],
        [game.fumbles, plural(game.fumbles, 'fumble')],
      ],
      rows: [
        [
          'Packed fish side by side until the tray was full',
          'Each model declares its required memory, and a ledger adds it up for every GPU',
        ],
        [
          'Fitted MLServer beside vLLM',
          'Every runner brings its own engine, so different kinds of model share one GPU',
        ],
        [
          'Lowered a copy of a blueprint into the tray',
          'Deploy: load the model’s weights from disk onto a GPU with room for them',
        ],
        [
          'Patted a fish, and it shrank and turned grey',
          'Sleep: the model stays on its GPU and gives back most of its memory, here 60%. That part moves to the worker’s ordinary memory',
        ],
        [
          'Deploy: a trip from the shelf. Wake: just a pat',
          'Loading weights from disk is slow. A wake is quick: the model never left its GPU, and only the part it gave up is copied back',
        ],
      ],
    };
  },
};
