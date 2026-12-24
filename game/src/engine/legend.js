// The controls, drawn as key caps with a word each: the legend beside the game, which shows what works
// at that moment, and the "Controls" block of the title card. A touch screen has the stick and labelled
// buttons on it, so it gets three lines on the card and no legend.

import { $ } from './kit.js';

export const coarse = !!window.matchMedia && window.matchMedia('(pointer:coarse)').matches;
document.documentElement.classList.toggle('touch', coarse);

const glyph = (width, inside) =>
  `<svg class="glyph" viewBox="0 0 ${width} 32" aria-hidden="true">${inside}</svg>`;
const mouse = (button) =>
  glyph(
    24,
    `<rect x="2" y="2" width="20" height="28" rx="10"/>` +
      (button ? '<path class="hot" d="M12 2a10 10 0 0 0-10 10v2h10z"/>' : '') +
      '<path class="bare" d="M2 14h20M12 2v12"/>',
  );
const LOOK = glyph(
  56,
  '<path class="bare" d="M8 11l-5 5 5 5M3 16h8M48 11l5 5-5 5M53 16h-8"/>' +
    '<rect x="18" y="2" width="20" height="28" rx="10"/><path class="bare" d="M18 14h20M28 2v12"/>',
);
const STICK = glyph(
  32,
  '<circle cx="16" cy="16" r="14"/><circle class="hot" cx="16" cy="16" r="6"/>',
);
const ROUND = glyph(32, '<circle class="hot" cx="16" cy="16" r="14"/>');
const DRAG = glyph(
  40,
  '<path class="bare" d="M9 10l-6 6 6 6M3 16h34M31 10l6 6-6 6"/><circle cx="20" cy="16" r="6"/>',
);
const caps = (...keys) => keys.map((k) => `<kbd>${k}</kbd>`).join('');

// [what to press, what it does, class]
const WALK = [
  [caps('W', 'A', 'S', 'D'), 'Move', 'wasd'],
  [LOOK, 'Look'],
  [caps('E') + ' or ' + mouse(true), 'Act'],
];
const CRANE = [
  [caps('A', 'D'), 'Drive'],
  [caps('E'), 'Act'],
  [caps('Q'), 'Step back'],
];
const TOUCH = [
  [STICK, 'Left thumb: walk, drive the crane'],
  [ROUND, 'Round button: act'],
  [DRAG, 'Drag on the right: look around'],
];
const rows = (list) =>
  list
    .map(
      ([keys, word, cls]) =>
        `<div class="key-row"><span class="combo ${cls || ''}">${keys}</span>${word}</div>`,
    )
    .join('');

$('caps').innerHTML = coarse
  ? rows(TOUCH)
  : `<div><h3 class="d">On foot</h3>${rows(WALK)}</div>` +
    `<div><h3 class="d">At the crane</h3>${rows(CRANE)}</div>`;
$('how').textContent = coarse
  ? ''
  : 'Click the game to look around with the mouse; Esc frees it. Space works like E. The wheel zooms. Esc twice leaves the shift.';

// `mode` is the game's; in a camera shot, and while the demo plays, no key does anything.
let shown = null;
export function drawKeys(mode) {
  const now = !coarse && (mode === 'walk' || mode === 'crane') ? mode : '';
  if (now === shown) return;
  shown = now;
  $('keys').innerHTML = now ? rows(now === 'crane' ? CRANE : WALK) : '';
  $('keys').classList.toggle('on', !!now);
}
