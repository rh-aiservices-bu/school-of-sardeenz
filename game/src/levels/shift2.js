// Shift 2, "The full tray": memory is the limit, different engines share one GPU, and asleep is
// not gone.

import { plural } from '../engine/kit.js';

export default {
  id: 2,
  title: 'The full tray',
  blurb:
    'Four models, 30 GB of appetite, one 24 GB tray. Pack them by size, mix two engines, and find out who has to sleep.',
  cast: [{ id: 'B', at: 'tray' }, { id: 'C' }, { id: 'D' }, { id: 'P' }],
  engines: ['vLLM'],

  on: {
    placedOnShelf(e, game) {
      if (!game.model(e.model).isNew) {
        game.say(`${e.model} is asleep on the shelf, not gone. Waking it is just a copy back.`);
      }
    },
  },

  steps: [
    {
      quest: 'Deploy Model C (8 GB)',
      say: 'Model B is awake and uses 12 of the 24 GB. Take the crane and pack Model C beside it. C needs 8.',
      done: (game) => game.model('C').awake,
      demo: (game) => game.plan.deploy('C'),
    },
    {
      quest: 'Deploy Model P (2 GB)',
      say: (game) =>
        game.installed('MLServer')
          ? '20 of 24. Model P is next, the little prawn. It is a predictive model, and its engine is already in.'
          : '20 of 24. Model P is next, the little prawn. It is a predictive model: step back and fetch the MLServer crate.',
      on: {
        engineInstalled(e, game) {
          game.say(
            'Two engines, side by side. Each model brings its own, and they share the tray. Now pack Model P.',
          );
        },
      },
      done: (game) => game.model('P').awake,
      demo: (game) => game.plan.deploy('P'),
    },
    {
      quest: 'Make room: put B or C to sleep',
      say: (game) =>
        `${game.used()} of 24, two engines on one GPU. Now Model D needs 8 GB and ${game.free()} are free. Someone has to sleep: lift B or C out and set it on its berth.`,
      on: {
        bonk(e, game) {
          if (e.model === 'D' && e.reason === 'full') {
            game.say(
              `D needs 8 GB and only ${game.free()} are free. Put D back on its berth, then lift B or C out.`,
            );
          }
        },
        placedOnShelf(e, game) {
          if (game.free() < 8 && !game.model(e.model).isNew) {
            game.say(`${game.free()} GB free now. D needs 8, so B or C has to sleep.`);
          }
        },
      },
      done: (game) => game.model('D').place === 'tray' || (game.free() >= 8 && !game.crane.has),
      target: (game) => {
        const has = game.crane.has;
        if (has) return { do: 'place', on: 'shelf' };
        return { do: 'grab', model: game.model('C').place === 'tray' ? 'C' : 'B' };
      },
      demo: (game) => game.plan.sleep('C'),
    },
    {
      quest: 'Deploy Model D (8 GB)',
      say: (game) => `Asleep on the shelf, not gone. ${game.free()} GB free now. Lower Model D in.`,
      done: (game) => game.model('D').awake,
      demo: (game) => game.plan.deploy('D'),
    },
    {
      quest: 'Watch the first order for D',
      say: 'D is awake, and here comes an order for it. The desk hand has this one. Just watch.',
      enter: (game) => game.watch(game.sendOrder('D')),
      doneOn: { type: 'orderServed', model: 'D' },
      target: null,
      demo: () => ({ do: 'wait' }),
      exit: (game) =>
        game.say('Served. Four models on the books, one GPU, and the one nobody needed is asleep.'),
    },
  ],

  end: (game) => {
    const asleep = game.models.filter((m) => !m.awake).map((m) => m.id);
    return {
      text: `Four models that need 30 GB, on one 24 GB GPU. Asleep on the shelf: ${asleep.join(', ')}.`,
      tiles: [
        [game.used() + ' / 24 GB', 'tray in use'],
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
          'D did not fit: too few gigabytes free',
          'A model is placed only where the ledger has room for it',
        ],
        [
          'Lifted a fish out and set it on the pantry shelf',
          'Sleep: the model moves to host RAM and its GPU memory is free',
        ],
        [
          'It can be lowered back in at any time',
          'Wake: a copy back onto the GPU, far quicker than loading from disk',
        ],
      ],
    };
  },
};
