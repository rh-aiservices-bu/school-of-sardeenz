// The automatic operator: the control plane at the crane. It wakes a model on request (or deploys one
// that has no instance yet), and when that model does not fit it first puts the least recently used
// ones to sleep, as many as it takes.
// It drives through the crane's own hooks (`pilot` and `servo`), so it can do nothing a player
// could not do: it only never hesitates and never swings.

import { craneGoal, aim } from './bot.js';
import { inHand } from './orders.js';

// Who sleeps next: the awake model asked for longest ago. One that is in the middle of an answer is
// passed over as long as another one is not.
export function leastRecentlyUsed(game, keep) {
  const asked = (m) => (m.lastAsked === null ? -1e9 : m.lastAsked);
  const awake = game.models.filter((m) => m.awake && m.id !== keep);
  awake.sort((a, b) => asked(a) - asked(b));
  return awake.find((m) => !inHand(m).length) || awake[0] || null;
}

// The next crane job on the way to waking model `id`, as an intent of the demo bot, or null when
// there is nothing to do. Worked out from how things stand, so it can be asked at any moment.
export function nextMove(game, id) {
  const has = game.crane.has;
  if (has) return { do: 'place', on: has.id === id && game.hasRoom(has) ? 'tray' : 'shelf' };
  const m = id && game.model(id);
  if (!m || m.awake || m.rising) return null;
  if (game.hasRoom(m)) return { do: m.deployed ? 'wake' : 'grab', model: id };
  const victim = leastRecentlyUsed(game, id);
  return victim && { do: 'sleep', model: victim.id };
}

const HOLD = 8; // seconds
// Hands the crane to the operator. Returns { queue, wakes, ask(id) }.
// `ask` is the only thing anyone can say to it: this model is wanted. Asking twice changes nothing.
export function startOperator(game) {
  let waited = 0; // seconds it has held back for a busy model
  const op = {
    queue: [], // models to wake, first come first served
    wakes: 0,
    ask(id) {
      const m = game.model(id);
      if (m.awake || m.rising || op.queue.includes(id)) return;
      op.queue.push(id);
      op.wakes++;
    },
  };
  for (const o of game.parked()) op.ask(o.model);
  game.crane.servo = true;
  game.crane.haste = 1.8;
  game.crane.pilot = (dt) => {
    // Loading or waking is as good as done.
    const up = (m) => m.awake || m.rising;
    while (op.queue.length && up(game.model(op.queue[0]))) op.queue.shift();
    const move = nextMove(game, op.queue[0]);
    // Everyone is in the middle of an answer: hold back a moment, then sleep one all the same.
    const busy = !!move && move.do === 'sleep' && inHand(game.model(move.model)).length > 0;
    waited = busy ? waited + dt : 0;
    if (busy && waited < HOLD) return null;
    return move && { x: craneGoal(move), act: true, over: aim(move) };
  };
  return op;
}
