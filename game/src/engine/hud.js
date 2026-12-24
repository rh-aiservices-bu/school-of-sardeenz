// The HUD (quest list, foreman's line, counters, tickets, buttons) and the two cards.

import { G, P, $, clamp } from './kit.js';
import { crane } from './crane.js';
import { tally, parkedFor, rules } from './orders.js';
import { save } from './save.js';
import { LEVELS } from '../levels/index.js';

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// ---------- Quests ----------
// A step with a `quest` opens a line; steps without one belong to the line above.
export function drawQuests(level, at, stepDone) {
  const list = $('ql');
  list.textContent = '';
  const starts = level.steps.map((s, i) => (s.quest ? i : -1)).filter((i) => i >= 0);
  starts.forEach((from, n) => {
    const to = n + 1 < starts.length ? starts[n + 1] : level.steps.length;
    const over = at >= to || (stepDone && at === to - 1);
    const now = !over && at >= from;
    list.append(el('li', over ? 'ok' : now ? 'now' : '', level.steps[from].quest));
  });
}

// ---------- Cards ----------
let picked = LEVELS[0];
let starter = () => {};
export const onStart = (fn) => (starter = fn);
export const pickedLevel = () => picked;

export function pick(level) {
  picked = level;
  $('blurb').textContent = level.blurb;
  drawShifts();
}
function drawShifts() {
  const box = $('shifts');
  box.textContent = '';
  for (const level of LEVELS) {
    const b = el('button', 'shift d' + (level === picked ? ' on' : ''));
    b.type = 'button';
    b.dataset.shift = level.id;
    b.disabled = !level.steps;
    const done = level.steps && save.get('done:' + level.id, false);
    const name = el('span', '', level.title);
    if (!level.steps) name.append(el('small', '', 'Not built yet'));
    b.append(el('b', '', String(level.id)), name);
    if (done) b.append(el('i', 'tick', '✓'));
    b.setAttribute('aria-pressed', String(level === picked));
    b.onclick = () => pick(level);
    box.append(b);
  }
}
export function showTitle() {
  G.mode = 'title';
  $('end').classList.remove('on');
  $('hud').classList.remove('on');
  $('title').classList.add('on');
  pick(picked);
}
export function closeCards() {
  $('title').classList.remove('on');
  $('end').classList.remove('on');
}
export function openHud(level) {
  picked = level;
  $('hud').classList.add('on');
  $('shift').textContent = 'Shift ' + level.id + ' · ' + level.title;
}

const next = () => {
  const n = LEVELS[LEVELS.indexOf(picked) + 1];
  return n && n.steps ? n : null;
};
// end: { title, text, tiles: [[value, label]], rows: [[in the cannery, in Sardeenz]], note }
export function showEnd(level, end) {
  $('end-title').textContent = end.title || 'Shift ' + level.id + ' complete';
  $('end-text').textContent = end.text;
  const score = $('score');
  score.textContent = '';
  for (const [value, label] of end.tiles) {
    const d = el('div');
    d.append(el('b', 'd', String(value)), label);
    score.append(d);
  }
  const map = $('map');
  map.textContent = '';
  const head = el('tr');
  head.append(el('th', 'd', 'In the cannery'), el('th', 'd', 'In Sardeenz'));
  map.append(head);
  for (const [game, real] of end.rows) {
    const tr = el('tr');
    tr.append(el('td', '', game), el('td', '', real));
    map.append(tr);
  }
  $('end-note').textContent = end.note || '';
  const n = next();
  $('next').style.display = n ? '' : 'none';
  $('again').classList.toggle('alt', !!n);
  $('hud').classList.remove('on');
  $('end').classList.add('on');
  $('end').scrollTop = 0;
}

$('play').onclick = () => starter(picked, false);
$('demo').onclick = () => starter(picked, true);
$('again').onclick = () => starter(picked, false);
$('watch').onclick = () => starter(picked, true);
$('next').onclick = () => next() && starter(next(), false);
$('all').onclick = showTitle;

// ---------- Every frame ----------
let tickets = '';
function drawTickets(show) {
  const list = show ? parkedFor() : [];
  const bars = $('tickets');
  const key = list.map((o) => o.id).join();
  if (key !== tickets) {
    tickets = key;
    bars.textContent = '';
    for (const o of list) {
      const t = el('div', 'ticket');
      t.append(el('b', 'd', o.model), el('i'));
      bars.append(t);
    }
  }
  list.forEach((o, i) => {
    const bar = bars.children[i].lastChild;
    const k = rules.patience ? clamp(o.left / rules.patience, 0, 1) : 1;
    bar.style.width = Math.round(k * 34) + 'px';
    bar.style.background = k > 0.5 ? P.mint : k > 0.25 ? P.sun : P.coral;
  });
}
const setText = (id, text) => {
  if ($(id).textContent !== text) $(id).textContent = text;
};

export function drawHud(dt, settings, prompt) {
  if (G.sayT * 46 < G.said.length + 2) {
    G.sayT += dt;
    $('line').textContent = G.said.slice(0, Math.floor(G.sayT * 46));
  }
  const b = $('act');
  const p = G.auto ? null : prompt;
  b.classList.toggle('on', !!p);
  if (p) {
    b.classList.toggle('wait', !!p.wait);
    setText('act', p.label);
  }
  $('back').classList.toggle('on', G.mode === 'crane' && !G.auto && !crane.busy);
  $('counters').classList.toggle('on', settings.counters);
  if (settings.counters) {
    setText('c-served', String(tally.served));
    setText('c-lost', String(tally.timedOut));
    const waits = parkedFor().map((o) => o.waited);
    setText('c-wait', Math.round(Math.max(tally.longestWait, ...waits)) + ' s');
  }
  drawTickets(settings.tickets);
}
