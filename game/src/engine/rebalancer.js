// Automatic rebalancing between the two trays, after ADR-045 (docs/architecture/adrs/) and
// docs/usage/operations.md, "Automatic rebalancing". It watches the measured memory of each shared tray.
// When that stays high it recommends moving one model to the other tray, and in automatic mode it
// carries the move out itself, with the crane. A move starts the replacement first, cuts the traffic
// over, and only then drains and removes the original.
//
// It never stops, sleeps or evicts a model: when nothing can be moved, nothing happens.
//
// A level creates one with `rebalancer(game, options)` in `setup` and calls `step(dt)` from `tick`.
// Everything it needs to know about a model it reads off the instances, so what the player does by
// hand counts just as well.

import { G } from './kit.js';
import { TRAY_GB } from './world.js';
import { blueprint } from './models.js';
import { trayGoal, home } from './crane.js';

export const MODES = ['off', 'advisory', 'automatic'];
const TIE = 1.1; // footprints this close count as equal: then the one asked for longest ago goes

// The defaults for the marks are those of Sardeenz. The times are not: see DESIGN.md.
export function rebalancer(
  game,
  {
    mode = 'off',
    threshold = 0.8, // an episode opens when a tray stays at or above this
    release = 0.7, // and closes at or below this
    debounce = 4, // seconds it has to stay there (Sardeenz: 3 checks, about 90 s)
    minActive = 8, // seconds a model must have been awake to be moved (300 s)
    cooldown = 60, // seconds before a moved model may be moved again (900 s)
  } = {},
) {
  const trays = game.trays.slice(0, 2);
  const high = [0, 0]; // seconds each tray has been at or above the threshold
  const moved = {}; // model id: game time of its last move
  const state = {
    mode,
    threshold,
    release,
    episodes: [null, null], // { since } while a tray is under pressure
    // The open recommendation: { model, instance, from, to, status, replacement, auto } or null.
    // status: 'proposed', then 'applying' from the moment a replacement is on the crane.
    rec: null,
    done: [], // recommendations that were carried out, oldest first
    ratio: (n) => game.used(n) / TRAY_GB,
    setMode,
    choose,
    step,
  };

  const shared = (n) => game.packedOn(n).length > 1;
  const asked = (m) => (m.lastAsked === null ? -1e9 : m.lastAsked);

  // Where a model could go: another tray that is calm, has its whole declared size free, and stays at
  // or below the release mark with it. Emptiest first.
  function targetFor(m) {
    const fits = ({ n }) =>
      n !== m.tray &&
      !state.episodes[n] &&
      game.free(n) >= m.gb &&
      game.used(n) + m.size <= release * TRAY_GB + 1e-6;
    const [best] = trays.filter(fits).sort((a, b) => game.free(b.n) - game.free(a.n));
    return best ? best.n : null;
  }
  // The smallest model whose memory is enough to get the tray down to the release mark. When no single
  // one is enough, the largest that can be placed; the tray is looked at again afterwards.
  function choose(n) {
    const excess = game.used(n) - release * TRAY_GB;
    const able = game
      .packedOn(n)
      .filter((m) => m.awake && !m.replaced && !m.draining)
      .filter((m) => G.T - m.awakeSince >= minActive)
      .filter((m) => moved[m.id] === undefined || game.time - moved[m.id] >= cooldown)
      .map((m) => ({ m, to: targetFor(m) }))
      .filter(({ to }) => to !== null)
      .sort((a, b) => a.m.size - b.m.size);
    if (!able.length) return null;
    const enough = able.filter(({ m }) => m.size >= excess);
    if (!enough.length) return able[able.length - 1];
    const tied = enough.filter(({ m }) => m.size <= enough[0].m.size * TIE);
    return tied.sort((a, b) => asked(a.m) - asked(b.m))[0];
  }

  function step(dt) {
    follow();
    if (state.mode === 'off') return;
    for (const { n } of trays) {
      const ratio = state.ratio(n);
      high[n] = shared(n) && ratio >= threshold - 1e-6 ? high[n] + dt : 0;
      if (!state.episodes[n] && high[n] >= debounce) {
        state.episodes[n] = { since: game.time };
        game.emit('episodeOpened', { tray: n });
      } else if (state.episodes[n] && (ratio <= release + 1e-6 || !shared(n))) {
        state.episodes[n] = null;
        game.emit('episodeClosed', { tray: n });
      }
    }
    const { rec } = state;
    if (rec && rec.status === 'proposed' && !state.episodes[rec.from]) {
      state.rec = null;
      game.emit('recommendationExpired', rec);
    }
    // One move at a time.
    if (state.rec) return;
    const open = trays.filter(({ n }) => state.episodes[n]);
    open.sort((a, b) => state.episodes[a.n].since - state.episodes[b.n].since);
    for (const { n } of open) {
      const pick = choose(n);
      if (!pick) continue;
      propose(pick);
      return;
    }
  }
  function propose({ m, to }) {
    const auto = state.mode === 'automatic';
    const rec = { model: m.id, instance: m, from: m.tray, to, status: 'proposed', auto };
    state.rec = rec;
    game.emit('recommended', rec);
  }

  // Follows the move that is going on, whoever carries it out.
  function follow() {
    const { rec } = state;
    if (!rec) return;
    const { has } = game.crane;
    const other = game.instances.find((m) => m.id === rec.model && m.tray === rec.to);
    if (rec.status === 'proposed' && (other || (has && has.id === rec.model))) {
      rec.status = 'applying';
    } else if (rec.status === 'applying' && !other && !rec.replacement) {
      if (!has || has.id !== rec.model) rec.status = 'proposed'; // it was put back
    }
    if (other && other.awake && !rec.replacement) {
      // The replacement serves: the model's route flips to it, and the original gets nothing new.
      rec.replacement = other;
      rec.instance.replaced = true;
      game.emit('cutOver', rec);
    }
    if (rec.replacement && rec.instance.place === 'shelf') {
      rec.status = 'applied';
      moved[rec.model] = game.time;
      state.done.push(rec);
      state.rec = null;
      game.emit('moveApplied', rec);
    }
  }

  // ---------- The mode ----------
  function setMode(next) {
    enter(next);
    game.emit('modeChanged', { mode: next });
  }
  function enter(next) {
    state.mode = next;
    game.crane.pilot = next === 'automatic' ? pilot : null;
    game.crane.servo = next === 'automatic';
    game.crane.haste = next === 'automatic' ? 1.25 : 1;
    if (next === 'off') {
      // Open proposals lapse and every episode closes. A move that is under way is finished.
      state.episodes.fill(null);
      high.fill(0);
      if (state.rec && state.rec.status === 'proposed') state.rec = null;
    }
    // A proposal that was waiting for an administrator is now carried out.
    if (next === 'automatic' && state.rec) state.rec.auto = true;
  }
  // The crane, step by step, worked out from how things stand.
  function pilot() {
    const { rec } = state;
    const { has } = game.crane;
    if (has) {
      const wanted = rec && has.id === rec.model && !rec.replacement;
      if (!wanted) return { x: has.berth, act: true };
      return { x: trayGoal(has, rec.to), act: game.hasRoom(has, rec.to) };
    }
    if (!rec) return { x: home(), act: false };
    if (rec.replacement) {
      return { x: rec.instance.mesh.position.x, act: true, over: rec.instance };
    }
    const coming = game.instances.some((m) => m.id === rec.model && m.tray === rec.to);
    if (coming) return { x: rec.instance.mesh.position.x, act: false };
    const print = blueprint(rec.model);
    return { x: print.berth, act: true, over: print };
  }
  enter(mode);
  return state;
}
