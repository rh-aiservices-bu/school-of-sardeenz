// The rush of Shifts 4 and 5: the same models, the same orders, the same patience. Only the hands
// on the crane differ.

import { nextMove } from '../engine/autopilot.js';

// 34 GB of models on a 24 GB tray: B, C and E fill it exactly.
export const CAST = [
  { id: 'B', at: 'tray', askedAgo: 6 },
  { id: 'C', at: 'tray', askedAgo: 14 },
  { id: 'E', at: 'tray', askedAgo: 3 },
  { id: 'D', isNew: false },
  { id: 'P', isNew: false },
];
export const ENGINES = ['vLLM', 'MLServer'];
export const SETTINGS = {
  patience: 20,
  clocks: true,
  counters: true,
  tickets: true,
  wideCrane: true,
};

// Ninety seconds of orders. Each line is a mood of the crowd: from when, how far apart, and who is
// asked for. The popular models change from line to line, so whoever is awake is soon the wrong one.
const MOODS = [
  [0, 1.9, 'EDBDED'],
  [11.5, 1.9, 'DEDBD'],
  [21, 1.9, 'DCDCD'],
  [31, 1.9, 'CDCDE'],
  [41, 1.9, 'PDPBP'],
  [51, 1.9, 'BPBPB'],
  [61, 1.9, 'PCPCP'],
  [71, 1.9, 'CPDCD'],
  [81, 1.9, 'DPDBD'],
];
export const RUSH = MOODS.flatMap(([from, gap, who]) =>
  [...who].map((model, i) => ({ t: from + i * gap, model })),
);

// How the demo plays the rush by hand: serve whoever has waited longest, and make room with the
// least recently used. The right idea, at human speed.
export function byHand(game) {
  const { data, crane } = game;
  const want = data.want && game.model(data.want);
  const settled = !want || want.place === 'tray';
  if (settled || (crane.has !== want && !game.parked(want.id).length)) {
    const next = game.parked().find((o) => game.model(o.model).place !== 'tray');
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
