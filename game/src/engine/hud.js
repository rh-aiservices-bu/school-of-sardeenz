// The HUD (quest list, foreman's line, counters, tickets, buttons) and the two cards.

import { G, P, $, clamp } from './kit.js';
import { crane } from './crane.js';
import { tally, parkedFor, rules } from './orders.js';
import { save } from './save.js';
import { drawKeys } from './legend.js';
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
  let current = 0; // the line small screens show; a finished one stays until the next opens
  starts.forEach((from, n) => {
    if (at >= from) current = n;
    const to = n + 1 < starts.length ? starts[n + 1] : level.steps.length;
    const over = at >= to || (stepDone && at === to - 1);
    const now = !over && at >= from;
    list.append(el('li', over ? 'ok' : now ? 'now' : '', level.steps[from].quest));
  });
  if (!starts.length) return;
  list.children[current].classList.add('at');
  $('qn').textContent = current + 1 + ' / ' + starts.length;
}

// ---------- Cards ----------
let picked = LEVELS[0];
let starter = () => {};
export const onStart = (fn) => (starter = fn);
let leaver = () => {};
export const onLeave = (fn) => (leaver = fn);
export const pickedLevel = () => picked;

export function pick(level) {
  picked = level;
  $('blurb').textContent = level.blurb;
  drawShifts();
}
function drawShifts() {
  const box = $('shifts');
  box.textContent = '';
  box.style.setProperty('--across', LEVELS.length > 6 ? 4 : 3); // phones always have three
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
  sureUntil = 0;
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
  $('end-body').scrollTop = 0;
}

// Leaving in the middle of a shift takes two presses, so that a stray thumb does not end it.
let sureUntil = 0;
export function askLeave() {
  if (G.T < sureUntil) leaver();
  else sureUntil = G.T + 3;
}

$('play').onclick = () => starter(picked, false);
$('demo').onclick = () => starter(picked, true);
$('again').onclick = () => starter(picked, false);
$('watch').onclick = () => starter(picked, true);
$('next').onclick = () => next() && starter(next(), false);
$('all').onclick = () => leaver();
$('menu').onclick = () => {
  $('menu').blur(); // or the space bar would press it again
  askLeave();
};

// ---------- Every frame ----------
let tickets = '';
let fit = 0; // how many tickets two rows hold
function drawTickets(show) {
  const all = show ? parkedFor() : []; // oldest first
  const bars = $('tickets');
  const key = all.map((o) => o.id).join() + '|' + window.innerWidth + 'x' + window.innerHeight;
  if (key !== tickets) {
    tickets = key;
    bars.textContent = '';
    const ticket = (text) => {
      const t = el('div', 'ticket');
      t.append(el('b', 'd', text), el('i'));
      bars.append(t);
      return t;
    };
    all.forEach((o) => ticket(o.model));
    if (all.length) {
      const gap = parseFloat(window.getComputedStyle(bars).columnGap) || 0;
      const each = bars.firstChild.offsetWidth + gap;
      fit = 2 * Math.max(1, Math.floor((bars.clientWidth + gap) / each));
    }
    if (all.length > fit) {
      while (bars.children.length >= fit) bars.lastChild.remove();
      ticket('+' + (all.length - fit + 1)).classList.add('more');
    }
  }
  const list = all.length > fit ? all.slice(0, fit - 1) : all;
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

// The foreman's line types itself out. The panel takes the height of the whole text at once, up to the
// line's max-height; what does not fit follows on a fresh page, after a pause for reading.
let page = 0; // where the page starts in the text
let reading = 0; // seconds left before the next page
function openLine() {
  page = reading = 0;
  const line = $('line');
  line.style.minHeight = '';
  line.textContent = G.said;
  line.style.minHeight = line.clientHeight + 'px';
  $('face').classList.remove('new');
  $('face').getBoundingClientRect(); // restarts the nod
  $('face').classList.add('new');
}
window.addEventListener('resize', () => ($('line').style.minHeight = ''));
function drawLine(dt) {
  if (G.sayT === 0) openLine();
  if (reading > 0) {
    reading -= dt;
    return;
  }
  if (G.sayT * 46 >= G.said.length + 2) return;
  G.sayT += dt;
  const line = $('line');
  const end = Math.floor(G.sayT * 46);
  line.textContent = G.said.slice(page, end);
  if (line.scrollHeight <= line.clientHeight + 2) return;
  const cut = G.said.lastIndexOf(' ', end - 1);
  if (cut <= page) return;
  line.textContent = G.said.slice(page, cut);
  page = cut + 1;
  reading = 2;
}

export function drawHud(dt, settings, prompt) {
  drawLine(dt);
  const sure = G.T < sureUntil;
  setText('menu', sure ? 'leave?' : 'menu');
  $('menu').classList.toggle('sure', sure);
  const b = $('act');
  const p = G.auto ? null : prompt;
  b.classList.toggle('on', !!p);
  if (p) {
    b.classList.toggle('wait', !!p.wait);
    setText('act', p.label);
  }
  $('back').classList.toggle('on', G.mode === 'crane' && !G.auto && !crane.busy);
  drawKeys(G.auto ? null : G.mode);
  $('counters').classList.toggle('on', settings.counters);
  if (settings.counters) {
    setText('c-served', String(tally.served));
    setText('c-lost', String(tally.timedOut));
    const waits = parkedFor().map((o) => o.waited);
    setText('c-wait', Math.round(Math.max(tally.longestWait, ...waits)) + ' s');
  }
  drawTickets(settings.tickets);
}
