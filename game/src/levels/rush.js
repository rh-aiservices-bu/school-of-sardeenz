// The rush of Shifts 4 and 5: the same models, the same orders, the same patience. Only the hands
// on the crane differ.

import { nextMove } from '../engine/autopilot.js';

// 34 GB of models on a 24 GB tray, every one of them deployed: 23.2 GB with C and D awake.
export const CAST = [
  { id: 'B', at: 'tray', asleep: true },
  { id: 'C', at: 'tray', askedAgo: 14 },
  { id: 'D', at: 'tray', askedAgo: 6 },
  { id: 'E', at: 'tray', asleep: true },
  { id: 'P', at: 'tray', asleep: true },
];
export const ENGINES = ['vLLM', 'MLServer'];
export const SETTINGS = {
  patience: 20,
  clocks: true,
  counters: true,
  tickets: true,
  wideCrane: 'tray',
};

// Ninety seconds of orders. Each line is a mood of the crowd: from when, how far apart, and who is
// asked for. The popular models change from line to line, so whoever is awake is soon the wrong one.
const MOODS = [
  [0, 1.9, 'EDECED'],
  [11.5, 1.9, 'BCBBB'],
  [21, 1.9, 'CDCBC'],
  [31, 1.9, 'EDECE'],
  [41, 1.9, 'PDPDP'],
  [51, 1.9, 'BPBPB'],
  [61, 1.9, 'PEPEP'],
  [71, 1.9, 'PBPBP'],
  [81, 1.9, 'ECECE'],
];
export const RUSH = MOODS.flatMap(([from, gap, who]) =>
  [...who].map((model, i) => ({ t: from + i * gap, model })),
);

// How the demo plays the rush by hand: serve whoever has waited longest, and make room with the
// least recently used. The right idea, at human speed.
export function byHand(game) {
  const { data } = game;
  const up = (id) => game.model(id).awake || game.model(id).rising;
  if (!data.want || up(data.want) || !game.parked(data.want).length) {
    const next = game.parked().find((o) => !up(o.model));
    data.want = next ? next.model : null;
  }
  return nextMove(game, data.want);
}

// A remark from the foreman: once per shift, and never on the heels of another line.
export function aside(game, key, text) {
  const { data, time } = game;
  data.said = data.said || {};
  if (data.said[key] || time < (data.quietUntil || 0)) return;
  data.said[key] = true;
  data.quietUntil = time + 6;
  game.say(text);
}
