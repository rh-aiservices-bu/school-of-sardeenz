// Shift 1, "First fish": import a runner, add weights, deploy one model, serve one request.

import { plural } from '../engine/kit.js';

export default {
  id: 1,
  title: 'First fish',
  blurb:
    'You are the new hand. One tray, 24 GB of room. Fit an engine, pack your first model with the crane, and serve an order.',
  cast: [{ id: 'B' }],
  engines: [],
  settings: { handRouting: true },

  // The bay has room for both engines, but this job needs one of them.
  rejectEngine: (name) =>
    name === 'MLServer'
      ? 'Wrong engine. MLServer cannot run a language model. Bring the blue vLLM crate.'
      : null,

  steps: [
    {
      quest: 'Fit the vLLM engine in the engine bay',
      say: 'Welcome aboard. Model B is a language model, so it needs the vLLM engine. Fetch that crate from the runner catalog.',
      on: {
        cratePicked(e, game) {
          game.say(
            e.engine === 'vLLM'
              ? 'That is the one. Carry it to the engine bay at the end of the tray.'
              : 'That crate is MLServer. It runs predictive models, not language models.',
          );
        },
      },
      doneOn: { type: 'engineInstalled', engine: 'vLLM' },
      demo: (game) => game.plan.install('vLLM'),
    },
    {
      quest: 'Hook Model B with the crane',
      say: 'Engine in. It arrives once, then every model of its kind can use it. Now take the crane controls.',
      on: {
        craneEntered(e, game) {
          game.say(
            "Model B's weights are asleep on the pantry shelf. Line the claw up over the fish and grab it.",
          );
        },
      },
      done: (game) => game.crane.has || game.model('B').place === 'tray',
      demo: () => ({ do: 'grab', model: 'B' }),
    },
    {
      quest: 'Lower it into GPU 0',
      say: 'Got it. Now swing it over the tray and lower it. It needs 12 GB, and it has to fit inside.',
      done: (game) => game.model('B').awake,
      demo: (game) => game.plan.deploy('B'),
    },
    {
      quest: 'Send the first order',
      say: 'Packed against the edge and awake. 12 of 24 GB in use, 12 still free. An order is on its way: step back from the crane.',
      enter: (game) => game.sendOrder('B'),
      on: {
        craneLeft(e, game) {
          game.say('Dispatch desk, by the far wall. Pull the lever to send the order on.');
        },
        leverPulled(e, game) {
          game.say('The desk reads the name, checks the board, and sends it down the pipe.');
        },
        orderParked(e, game) {
          game.say('B is not awake, so the order waits. Lower B back into the tray.');
        },
      },
      doneOn: 'orderServed',
      demo: (game) => game.plan.deploy('B') || game.plan.walkAway() || { do: 'walk', to: 'desk' },
      exit: (game) =>
        game.say('Served. The caller knows one address. The cannery found the model.'),
    },
  ],

  end: (game) => ({
    text: 'One model packed, one order served. Here is what each job stands for.',
    tiles: [
      [game.used() + ' / 24 GB', 'tray in use'],
      [game.clock(), 'on the clock'],
      [game.fumbles, plural(game.fumbles, 'fumble')],
    ],
    rows: [
      ['Carried the vLLM crate to the engine bay', 'Import a runner from the catalog'],
      ['Hooked the fish on the pantry shelf', "Add the model's weights"],
      ['Lowered it into the tray', 'Deploy the model: 12 GB placed on GPU 0'],
      ['Pulled the lever at the dispatch desk', 'One request to the proxy, at /openai/v1'],
    ],
  }),
};
