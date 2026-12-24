// The automatic operator: the control plane at the crane. It wakes a model on request, and when that
// model does not fit it first puts the least recently used ones to sleep, as many as it takes.
// It drives through the crane's own hooks (`pilot` and `servo`), so it can do nothing a player
// could not do: it only never hesitates and never swings.

import { craneGoal } from './bot.js';

const IN_HAND = ['released', 'pipe', 'working']; // orders past the waiting room
// Orders a model is answering, or that are on their way to it.
const busy = (game, m) =>
  game.orders.some((o) => o.model === m.id && IN_HAND.includes(o.state)) || m.working > 0;

// Who sleeps next: the awake model asked for longest ago. One that is in the middle of an answer is
// passed over as long as another one is not.
export function leastRecentlyUsed(game, keep) {
  const asked = (m) => (m.lastAsked === null ? -1e9 : m.lastAsked);
  const awake = game.models.filter((m) => m.awake && m.id !== keep);
  awake.sort((a, b) => asked(a) - asked(b));
  return awake.find((m) => !busy(game, m)) || awake[0] || null;
}

// The next crane job on the way to waking model `id`, as an intent of the demo bot, or null when
// there is nothing to do. Worked out from how things stand, so it can be asked at any moment.
export function nextMove(game, id) {
  const has = game.crane.has;
  if (has) return { do: 'place', on: has.id === id && game.hasRoom(has) ? 'tray' : 'shelf' };
  const m = id && game.model(id);
  if (!m || m.place === 'tray') return null;
  if (game.hasRoom(m)) return { do: 'grab', model: id };
  const victim = leastRecentlyUsed(game, id);
  return victim && { do: 'grab', model: victim.id };
}

// Hands the crane to the operator. Returns { queue, wakes, ask(id) }.
// `ask` is the only thing anyone can say to it: this model is wanted. Asking twice changes nothing.
export function startOperator(game) {
  const op = {
    queue: [], // models to wake, first come first served
    wakes: 0,
    ask(id) {
      const m = game.model(id);
      if (m.awake || m.place === 'tray' || op.queue.includes(id)) return;
      op.queue.push(id);
      op.wakes++;
    },
  };
  for (const o of game.parked()) op.ask(o.model);
  game.crane.servo = true;
  game.crane.haste = 1.8;
  game.crane.pilot = () => {
    // In the brine is as good as done: it wakes by itself.
    while (op.queue.length && game.model(op.queue[0]).place === 'tray') op.queue.shift();
    const move = nextMove(game, op.queue[0]);
    return move && { x: craneGoal(move), act: true };
  };
  return op;
}
