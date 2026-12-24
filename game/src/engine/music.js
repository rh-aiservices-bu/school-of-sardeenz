// The music: a tune of our own in the manner of a sea shanty, in D Dorian, 6/8 time. A concertina
// carries it over a plain bass, off-beat chords, and a stomp and a clap. Everything is synthesised.
//
// Notes are booked on the audio clock well ahead of time by a timer, not by the frame loop: a slow
// frame cannot delay one, and an interval that comes late only shortens the lead.

import { withAudio } from './kit.js';

const EIGHTH = 60 / 92 / 3; // 92 dotted quarters a minute
const AHEAD = 1.4; // seconds booked in advance
const LEVEL = 0.38; // the whole band; the effects play at 1

// 32 bars: the tune, the tune again, a middle part, the tune once more with another ending.
// A bar is its chord, then notes as name and length in eighths ('-' is a rest).
const TUNE = `
Dm D4 1 F4 1 A4 1 B4 2 A4 1 | Dm G4 2 E4 1 F4 2 D4 1 | G G4 1 B4 1 D5 1 C5 2 B4 1 | Dm A4 4 A4 1 G4 1
F F4 2 A4 1 C5 2 A4 1 | C G4 2 E4 1 C4 2 E4 1 | Am E4 2 A4 1 G4 2 E4 1 | Dm D4 4 - 2
Dm D4 1 F4 1 A4 1 B4 2 A4 1 | Dm G4 2 E4 1 F4 2 D4 1 | G G4 1 B4 1 D5 1 E5 2 D5 1 | Dm A4 4 A4 1 B4 1
F C5 2 A4 1 F4 2 A4 1 | C G4 1 A4 1 G4 1 E4 2 C4 1 | Am E4 1 F4 1 E4 1 C4 2 E4 1 | Dm D4 4 - 2
F A4 2 C5 1 F5 2 E5 1 | C E5 2 C5 1 G4 3 | G B4 2 D5 1 E5 1 D5 1 B4 1 | Dm A4 4 - 2
F A4 2 C5 1 F5 2 E5 1 | G D5 2 B4 1 G4 2 B4 1 | Am C5 1 B4 1 A4 1 G4 2 E4 1 | Dm F4 3 D4 2 - 1
Dm D4 1 F4 1 A4 1 D5 2 C5 1 | G B4 2 G4 1 A4 1 G4 1 D4 1 | F F4 2 A4 1 C5 2 D5 1 | Dm A4 4 - 2
F C5 2 A4 1 F4 2 A4 1 | G G4 1 A4 1 B4 1 G4 2 D4 1 | Am E4 2 G4 1 E4 1 D4 1 C4 1 | Dm D4 4 - 2`;
// [bass on the first beat, bass on the second, the chord]
const CHORDS = {
  Dm: ['D2', 'A2', ['F3', 'A3', 'D4']],
  F: ['F2', 'C3', ['F3', 'A3', 'C4']],
  G: ['G2', 'D2', ['G3', 'B3', 'D4']],
  C: ['C2', 'G2', ['E3', 'G3', 'C4']],
  Am: ['A2', 'E2', ['E3', 'A3', 'C4']],
};
const SEMITONE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const hz = (name) => 440 * 2 ** (SEMITONE[name[0]] / 12 + Number(name[1]) - 4 - 9 / 12);
const BARS = TUNE.trim()
  .split(/[|\n]/)
  .map((text) => {
    const [chord, ...rest] = text.trim().split(/\s+/);
    const notes = [];
    let at = 0;
    for (let i = 0; i < rest.length; i += 2) {
      const long = Number(rest[i + 1]);
      if (rest[i] !== '-') notes.push([at, rest[i], long]);
      at += long;
    }
    return { chord: CHORDS[chord], notes, eighths: at };
  });

// on: the switch. notes: how many have been booked so far; the tests read it.
export const music = { on: false, playing: false, notes: 0, bars: BARS };
let ctx = null;
let out = null; // the band's volume
let wobble = null; // the concertina's vibrato, shared by all its notes
let noise = null; // half a second of noise, for the clap
let timer = 0;
let bar = 0; // the next bar to book; kept when the music stops, so it goes on from there
let due = 0; // when that bar starts, on the audio clock
const live = new Set(); // booked and not finished

function play(source, gain, at, until) {
  source.connect(gain);
  source.start(at);
  source.stop(until);
  live.add(source);
  source.onended = () => live.delete(source);
}
function envelope(at, attack, hold, release, volume, to) {
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.linearRampToValueAtTime(volume, at + attack);
  gain.gain.setValueAtTime(volume, at + Math.max(attack, hold));
  gain.gain.linearRampToValueAtTime(0.0001, at + Math.max(attack, hold) + release);
  gain.connect(to);
  return gain;
}
// Two reeds a little out of tune with each other, through a low-pass.
function reed(name, at, long, volume, cutoff) {
  const soft = ctx.createBiquadFilter();
  soft.type = 'lowpass';
  soft.frequency.value = cutoff;
  soft.connect(out);
  const gain = envelope(at, 0.03, long - 0.05, 0.07, volume, soft);
  for (const [type, cents] of [
    ['sawtooth', -6],
    ['square', 6],
  ]) {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = hz(name);
    osc.detune.value = cents;
    wobble.connect(osc.detune);
    play(osc, gain, at, at + long + 0.1);
  }
  music.notes++;
}
function bass(name, at) {
  const osc = ctx.createOscillator();
  osc.type = 'triangle';
  osc.frequency.value = hz(name);
  play(osc, envelope(at, 0.012, 0.16, 0.3, 0.085, out), at, at + 0.5);
  music.notes++;
}
function stomp(at) {
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(120, at);
  osc.frequency.exponentialRampToValueAtTime(46, at + 0.12);
  play(osc, envelope(at, 0.004, 0.03, 0.16, 0.13, out), at, at + 0.22);
  music.notes++;
}
function clap(at) {
  const source = ctx.createBufferSource();
  const band = ctx.createBiquadFilter();
  source.buffer = noise;
  band.type = 'bandpass';
  band.frequency.value = 1500;
  band.connect(out);
  play(source, envelope(at, 0.003, 0.012, 0.09, 0.07, band), at, at + 0.12);
  music.notes++;
}

function bookBar(n, at) {
  const { chord, notes } = BARS[n % BARS.length];
  const [low, high, triad] = chord;
  // Every other time round the concertina leaves the first eight bars to the band.
  const rest = n % (2 * BARS.length) >= BARS.length && n % BARS.length < 8;
  if (!rest)
    for (const [e, name, long] of notes) reed(name, at + e * EIGHTH, long * EIGHTH, 0.028, 1700);
  bass(low, at);
  bass(high, at + 3 * EIGHTH);
  for (const e of [2, 5]) {
    for (const name of triad) reed(name, at + e * EIGHTH, 0.12, 0.008, 1100);
  }
  stomp(at);
  clap(at + 3 * EIGHTH);
}
function book() {
  const now = ctx.currentTime;
  // The page was held up for longer than the lead: go on from here, without a burst of late notes.
  if (due < now) due = now + 0.05;
  while (due < now + AHEAD) {
    bookBar(bar, due);
    due += 6 * EIGHTH;
    bar++;
  }
}

function start() {
  if (music.playing || !ctx || !music.on || document.hidden) return;
  try {
    out = ctx.createGain();
    out.gain.value = LEVEL;
    out.connect(ctx.destination);
    noise = ctx.createBuffer(1, Math.floor(ctx.sampleRate / 2), ctx.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    const lfo = ctx.createOscillator();
    wobble = ctx.createGain();
    lfo.frequency.value = 5.2;
    wobble.gain.value = 7; // cents
    lfo.connect(wobble);
    lfo.start();
    live.add(lfo);
    due = ctx.currentTime + 0.1;
    music.playing = true;
    book();
    timer = window.setInterval(book, 200);
  } catch {
    stop(); // sound is optional: a refused node must never stop the game
  }
}
// Silent at once: what is booked is withdrawn, not left to play out.
function stop() {
  window.clearInterval(timer);
  if (!music.playing) return;
  music.playing = false;
  const now = ctx.currentTime;
  // The next start goes on from the bar that was cut off.
  bar = Math.max(0, bar - Math.max(0, Math.ceil((due - now) / (6 * EIGHTH))));
  out.gain.setValueAtTime(LEVEL, now);
  out.gain.linearRampToValueAtTime(0, now + 0.04);
  for (const source of live) {
    try {
      source.stop(now + 0.05);
    } catch {
      // Already over.
    }
  }
  live.clear();
}

export function setMusic(on) {
  music.on = on;
  if (on) start();
  else stop();
}
withAudio((context) => {
  ctx = context;
  start();
});
document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
