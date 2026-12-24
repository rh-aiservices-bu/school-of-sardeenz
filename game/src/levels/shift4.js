// Shift 4, "Rush hour": ninety seconds of orders for more models than the tray can hold. Nobody can
// do this by hand, and that is the point.

import { plural } from '../engine/kit.js';
import { CAST, ENGINES, SETTINGS, RUSH, byHand, aside } from './rush.js';

const seconds = (s) => Math.round(s) + ' s';

export default {
  id: 4,
  title: 'Rush hour',
  blurb:
    'Five models, 34 GB of appetite, one 24 GB tray and ninety seconds of orders. Nobody does this by hand. Try anyway.',
  cast: CAST,
  engines: ENGINES,
  settings: SETTINGS,

  on: {
    orderParked(e, game) {
      aside(
        game,
        'parked',
        `${e.model} is asleep, so its order waits. Make room with a pat on whoever was asked for longest ago, then pat ${e.model} awake.`,
      );
    },
    orderTimedOut(e, game) {
      aside(game, 'late', `Too late. The caller asking for ${e.model} got a 503. Keep going.`);
    },
  },

  steps: [
    {
      quest: 'Take the crane',
      say: 'Rush hour. All five are deployed, and awake they need 34 GB. The tray has 24. Take the crane, and it starts.',
      done: (game) => game.mode === 'crane',
      demo: () => ({ do: 'walk', to: 'console' }),
    },
    {
      quest: 'Keep up with the orders',
      say: 'Here they come. Tickets at the top are orders waiting for a sleeping model. Pat it awake before they run out.',
      enter(game) {
        game.schedule(RUSH);
        game.data.quietUntil = game.time + 6;
        game.data.lastIn = game.time + RUSH[RUSH.length - 1].t + 3;
      },
      done: (game) => game.ordersLeft() === 0,
      demo: byHand,
      target: (game) => (game.mode === 'walk' ? 'console' : null),
    },
    {
      quest: 'Hear the tally',
      say(game) {
        const { served, timedOut, longestWait } = game.tally;
        if (!timedOut) {
          return `All ${served} served! Now do that every minute, day and night. Nobody can, not by hand.`;
        }
        return `Whistle! ${served} served, ${timedOut} timed out, longest wait ${seconds(longestWait)}. Not your fault: nobody can do this by hand.`;
      },
      enter(game) {
        game.leaveCrane();
        game.sfx.whistle();
        game.data.over = game.time;
      },
      done: (game) => game.time > game.data.over + 6,
      target: null,
    },
  ],

  tick(dt, game) {
    const { lastIn } = game.data;
    if (lastIn && game.time > lastIn) {
      aside(game, 'last', 'That was the last order. See who you can still save.');
    }
  },

  end(game) {
    const { served, timedOut, longestWait } = game.tally;
    return {
      text: `${served} of ${RUSH.length} orders served. The favourites changed faster than any hand can move. This is a job for software: hand it over in Shift 5.`,
      tiles: [
        [served, `served, of ${RUSH.length}`],
        [timedOut, 'timed out'],
        [seconds(longestWait), 'longest wait'],
        [game.fumbles, plural(game.fumbles, 'fumble')],
      ],
      rows: [
        [
          'Saw an order in the waiting room and went to wake its model',
          'A request for a sleeping model rings the control plane, which wakes that model',
        ],
        [
          'Checked the board and patted whoever was asked for longest ago to sleep',
          'The control plane puts the least recently used model to sleep, and as many as it takes. Each stays on its GPU and keeps part of its memory',
        ],
        [
          'Some callers gave up at the barrier',
          'A parked request waits up to two minutes by default, then the caller gets a 503 and can retry',
        ],
        [
          'The favourites kept changing, so the job never ended',
          'The control plane keeps doing this for as long as requests arrive',
        ],
      ],
      note: 'Waiting time is shortened for play. A sleeping model keeps 40% of its size here.',
    };
  },
};
