// Shift 7, "Next tray over": a shared GPU runs short, and the answer is to move a model to a GPU that
// has room. The rebalancer only advises: the player carries the move out, replacement first.

import { plural } from '../engine/kit.js';
import { CAST, ENGINES, SETTINGS, build, step, frame } from './pressure.js';

// Orders per second. BUSY fills the tray; with PEAK, which comes to those who wait, callers hang up.
const CALM = { B: 0.3, D: 0.25 };
const BUSY = { B: 0.6, D: 0.48 };
const PEAK = { B: 0.68, D: 0.56 };
const PATIENCE = 30; // seconds the recommendation may stand before the orders pick up once more
const percent = (v) => Math.round(v * 100) + '%';

const rec = (game) => game.data.reb.rec;
// Someone people ask for, put to sleep by mistake.
const asleep = (game) => ['B', 'D'].map(game.model).find((m) => m.asleep);
// The next thing to do for the move that is open: wake whoever was put to sleep by mistake first.
function next(game) {
  const { model, to } = rec(game) || {};
  const sleeper = asleep(game);
  if (sleeper) return game.plan.wake(sleeper.id);
  return (model && game.plan.move(model, to)) || { do: 'wait' };
}

export default {
  id: 7,
  title: 'Next tray over',
  blurb:
    'Three busy models share GPU 0, and it runs short of memory. GPU 1 has room. Move a model over without dropping an order.',
  trays: 2,
  cast: CAST,
  engines: ENGINES,
  settings: {
    ...SETTINGS,
    // Only the model that is being moved may have a second instance.
    copies: 1,
  },

  setup(game) {
    build(game, { rebalance: { mode: 'advisory', debounce: 6 } });
    game.settings.copies = (id) => (rec(game) && rec(game).model === id ? 2 : 1);
    game.settings.remove = (m) => !!rec(game) && rec(game).instance === m;
    Object.assign(game.data, { peak: 0, late: false, slow: false, after: 0, advised: 0 });
  },
  tick(dt, game) {
    const { data } = game;
    // The orders ease off once the move has done its work, not before; or, whatever a player has done
    // to the trays meanwhile, after a while.
    if (data.reb.done.length) data.after += dt;
    if (data.after && (!data.reb.episodes[0] || data.after > 20)) data.orders.set({});
    step(dt, game);
    data.peak = Math.max(data.peak, data.reb.ratio(0));
    game.framing = game.step ? null : frame(-8, 9.2, -1, 5);
    // Said once, and not on the heels of the advice.
    const late = rec(game) && rec(game).status === 'proposed' && game.time > data.advised + 14;
    if (!data.slow && late && data.cache.room(0) < 0.25) {
      data.slow = true;
      const { model, to } = rec(game);
      game.say(
        `GPU 0 is full now, and its orders take longer. Lower a second ${model} into GPU ${to}.`,
      );
    }
  },

  on: {
    bonk(e, game) {
      const { model } = e;
      if (e.reason === 'full') {
        const r = rec(game);
        const same = r && r.model === model && game.crane.x < 0.6;
        game.say(
          same
            ? `Not into GPU 0: that is the tray that runs short, and the first ${model} is in it. GPU 1 is the next tray over.`
            : `No room there. A replacement needs ${model}'s full ${e.instance.gb} GB.`,
        );
      }
      if (e.reason === 'traffic') {
        game.say(
          `Not yet. That ${model} still carries all of ${model}'s traffic, and no request may be dropped. First a second ${model} in GPU 1.`,
        );
      }
    },
    slept(e, game) {
      game.say(
        `${e.model} is asleep, and its orders wait. A move needs nobody to sleep: pat ${e.model} awake.`,
      );
    },
    orderTimedOut(e, game) {
      // However many hang up, it is one mistake.
      if (game.data.late) return;
      game.data.late = true;
      const r = rec(game);
      game.fumble(
        r
          ? `Too slow: a caller hung up. GPU 0 has no room to grow. The board says it: move ${r.model} to GPU ${r.to}.`
          : `An order for ${e.model} gave up waiting.`,
      );
    },
    recommended(e, game) {
      game.data.advised = game.time;
      if (game.step) game.say(`My advice stands again: move ${e.model} to GPU ${e.to}.`);
    },
    cutOver(e, game) {
      game.say(
        `The new ${e.model} serves. I sent its traffic there: look at the board. The old one only finishes what it has.`,
      );
    },
  },

  steps: [
    {
      quest: 'Watch GPU 0 fill up',
      say: 'Two trays today. B, C and D share GPU 0. Each belly swells with its orders, as in the last shift, so a busy tray fills up. Watch the board between the trays: 80% is the mark.',
      enter(game) {
        const { data } = game;
        data.orders.set(CALM);
        game.later(3, () => data.orders.set(BUSY));
      },
      done: (game) => !!rec(game),
      demo: () => ({ do: 'wait' }),
      target: (game) => (asleep(game) ? next(game) : null),
    },
    {
      quest: 'Start a second one in GPU 1',
      say: (game) =>
        `Over 80% for a while, so here is my advice: move ${rec(game).model} to GPU 1. Lower a second ${rec(game).model} there first. The old one keeps serving.`,
      enter(game) {
        game.later(PATIENCE, () => rec(game) && game.data.orders.set(PEAK));
        if (game.mode === 'walk') game.show(game.data.wall.mesh, 4.5, [0.4, 0.6, 10.5]);
      },
      done: (game) => !!rec(game) && !!rec(game).replacement,
      demo: next,
      pause: 0.2,
    },
    {
      quest: 'Remove the old one',
      done: (game) => game.data.reb.done.length > 0,
      demo: next,
    },
    {
      quest: 'See the pressure fall',
      say: 'It is out, and GPU 0 gets its room back. At 70% the case is closed.',
      done: (game) =>
        !game.data.reb.episodes[0] &&
        !Object.keys(game.data.orders.rates).length &&
        !game.ordersLeft() &&
        !asleep(game),
      demo: (game) => (asleep(game) ? next(game) : { do: 'wait' }),
      target: (game) => (asleep(game) ? next(game) : null),
      exit: (game) =>
        game.say(
          `GPU 0 is down to ${percent(game.data.reb.ratio(0))}, and nobody was turned away.`,
        ),
    },
  ],

  end(game) {
    const { served, timedOut } = game.tally;
    const [move] = game.data.reb.done;
    return {
      text: `Model ${move.model} moved from GPU ${move.from} to GPU ${move.to} while it was serving, and GPU 0 is down to ${percent(game.data.reb.ratio(0))}.`,
      tiles: [
        [
          timedOut ? `${served} / ${served + timedOut}` : served,
          plural(served + timedOut, 'order') + ' served',
        ],
        [percent(game.data.peak), 'GPU 0 at its peak'],
        [game.clock(), 'on the clock'],
        [game.fumbles, plural(game.fumbles, 'fumble')],
      ],
      rows: [
        [
          'GPU 0 stayed above 80%, and the board named a model and a tray',
          'Automatic rebalancing in advisory mode: one recommendation for each stretch of memory pressure on a shared GPU. An administrator applies or dismisses it',
        ],
        [
          `It picked ${move.model}, not a bigger one`,
          'The smallest model whose memory is enough to get the GPU back to 70%, and the emptiest GPU that can take it',
        ],
        [
          'Lowered a second one into GPU 1 first',
          'A move starts a replacement instance on the target GPU. It needs the model’s full required memory there',
        ],
        [
          'The coral dot on the board changed column',
          'Traffic cuts over to the replacement once it serves',
        ],
        [
          'The old one finished its orders, then left',
          'The source is drained and removed. Rebalancing never stops, sleeps or evicts a model',
        ],
      ],
      note: 'Simplified: seconds stand in for minutes. In Sardeenz pressure has to last for three checks, about 90 seconds, and applying a recommendation is one click.',
    };
  },
};
