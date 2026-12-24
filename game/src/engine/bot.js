// The demo: a bot that plays by the player's rules. A level tells it what to do next with an
// intent; the bot turns that into stick movements and presses of the two buttons.
//
// Intents (docs/ENGINE.md has the full description):
//   { do: 'walk', to: 'crate:vLLM' }   walk to a spot (or [x, z]) and press the action button there
//   { do: 'grab', model: 'B' }         with the crane: lift a copy off its blueprint
//   { do: 'sleep', model: 'B' }        pat a model that is awake in the tray
//   { do: 'wake', model: 'B' }         pat one that is asleep there
//   { do: 'place', on: 'tray' }        lower what the crane holds into the tray
//   { do: 'place', on: 'shelf' }       put it back into its blueprint
//   { do: 'leaveCrane' }               step back from the console
//   { do: 'wait' }                     do nothing

import { G } from './kit.js';
import { PANTRY_L, TRAY_R } from './world.js';
import { player, spot, spotPrompt } from './player.js';
import { crane, cranePrompt, leaveCrane, steer, settledAt, under, trayGoal } from './crane.js';
import { packed } from './tray.js';
import { model, blueprint } from './models.js';
import { installed, crates } from './bay.js';
import { route } from './paths.js';

const AIMED = ['grab', 'sleep', 'wake']; // jobs of the empty claw, over one fish

const bot = { wait: 0, key: '', path: [] };
export function resetBot(pause) {
  bot.wait = pause === undefined ? 0.7 : pause;
  bot.key = '';
  bot.path = [];
}

// Crane jobs imply standing at the console, and walking implies having left it.
function concrete(intent) {
  if (!intent) return { do: 'wait' };
  const craneJob = AIMED.includes(intent.do) || intent.do === 'place';
  if (craneJob && G.mode === 'walk') return { do: 'walk', to: 'console' };
  if (intent.do === 'walk' && G.mode === 'crane') return { do: 'leaveCrane' };
  if (intent.do === 'leaveCrane' && G.mode !== 'crane') return { do: 'wait' };
  return intent;
}

// What the empty claw has to be over for an intent: a blueprint, an instance, or null.
export function aim(intent) {
  if (!AIMED.includes(intent.do)) return null;
  return intent.do === 'grab' ? blueprint(intent.model) : model(intent.model);
}
// Where the trolley should stop for a crane intent.
export function craneGoal(intent) {
  const over = aim(intent);
  if (over) return over.mesh.position.x;
  if (!crane.has) return null;
  return intent.on === 'shelf' ? crane.has.berth : trayGoal(crane.has);
}

export function botInput(intentNow, dt) {
  const out = { x: 0, y: 0 };
  if (G.mode !== 'walk' && G.mode !== 'crane') return out;
  const it = concrete(intentNow);
  bot.wait -= dt;
  if (it.do === 'wait') return out;

  if (it.do === 'leaveCrane') {
    if (!crane.busy && bot.wait < 0) {
      leaveCrane();
      bot.wait = 0.5;
    }
    return out;
  }

  if (it.do === 'walk') {
    const s = Array.isArray(it.to) ? { x: it.to[0], z: it.to[1] } : spot(it.to);
    const key = s.x + ',' + s.z;
    const p = player.position;
    if (key !== bot.key) {
      bot.key = key;
      bot.path = route([p.x, p.z], [s.x, s.z]);
    }
    const goal = bot.path[0];
    if (goal) {
      const dx = goal[0] - p.x;
      const dz = goal[1] - p.z;
      const d = Math.hypot(dx, dz);
      if (d < 0.3) bot.path.shift();
      else {
        // The stick is relative to the camera.
        const wx = dx / d;
        const wz = dz / d;
        out.x = wx * Math.cos(G.yaw) - wz * Math.sin(G.yaw);
        out.y = -wx * Math.sin(G.yaw) - wz * Math.cos(G.yaw);
      }
      return out;
    }
    const prompt = spotPrompt();
    if (prompt && bot.wait < 0 && (Array.isArray(it.to) || prompt.spot === it.to)) {
      bot.key = '';
      bot.wait = 0.7;
      prompt.act();
    }
    return out;
  }

  // Crane jobs: drive over the goal, let the load settle, press.
  bot.key = '';
  if (crane.busy) return out;
  const x = craneGoal(it);
  if (x === null) return out;
  out.x = steer(x);
  const over = aim(it);
  const ready = settledAt(x, over ? 0.25 : 0.3) && (!over || under() === over);
  if (!ready) bot.wait = Math.max(bot.wait, 0.35);
  else if (bot.wait < 0) {
    bot.wait = 0.5;
    const p = cranePrompt();
    if (p && !p.wait) p.act();
  }
  return out;
}

// ---------- Plans: the next intent of a longer job, worked out from how things stand ----------
// Each returns null when the job is done, so they chain: plan.sleep('C') || plan.deploy('D').
export const plan = {
  // Fetch an engine and fit it in the bay.
  install(name) {
    if (installed(name)) return null;
    if (G.carry === crates[name]) return { do: 'walk', to: 'bay' };
    return { do: 'walk', to: 'crate:' + name };
  },
  // Make an instance: carry a copy from the shelf to the tray, engine first. A model that sleeps in
  // the tray is woken.
  deploy(id) {
    const m = model(id);
    if (m.place === 'tray') return plan.wake(id);
    if (crane.has && crane.has.id !== id) return { do: 'place', on: 'shelf' };
    const engine = plan.install(m.engine);
    if (engine) return engine;
    return crane.has ? { do: 'place', on: 'tray' } : { do: 'grab', model: id };
  },
  // Pat a model in the tray to sleep.
  sleep(id) {
    const m = model(id);
    if (m.rising) return { do: 'wait' };
    if (!m.awake) return null;
    return crane.has ? { do: 'place', on: 'shelf' } : { do: 'sleep', model: id };
  },
  // Pat it awake.
  wake(id) {
    const m = model(id);
    if (m.awake) return null;
    if (m.rising) return { do: 'wait' };
    if (m.place !== 'tray') return plan.deploy(id);
    return crane.has ? { do: 'place', on: 'shelf' } : { do: 'wake', model: id };
  },
  // Step back from the console, if standing at it.
  walkAway: () => (G.mode === 'crane' ? { do: 'leaveCrane' } : null),
};

// ---------- Waypoints: where the marker points for an intent or a place name ----------
// Returns { at: [x, y, z], ring: [x, z] or null }.
export function waypoint(goal) {
  if (!goal) return null;
  if (typeof goal === 'object' && !Array.isArray(goal)) {
    if (!goal.do) return goal;
    const it = concrete(goal);
    if (it.do === 'walk') return Array.isArray(it.to) ? null : waypoint(it.to);
    if (AIMED.includes(it.do)) return waypoint('model:' + it.model);
    if (it.do === 'place' && crane.has) return waypoint(it.on === 'shelf' ? 'berth' : 'tray');
    return null;
  }
  if (Array.isArray(goal)) return { at: goal, ring: null };
  if (goal.startsWith('model:')) {
    const m = model(goal.slice(6));
    if (G.mode === 'walk') return waypoint('console');
    const p = m.mesh.position;
    return m.place === 'crane' ? null : { at: [p.x, p.y + 1.7, p.z], ring: null };
  }
  if (goal === 'berth') {
    return crane.has ? { at: [Math.max(crane.has.berth, PANTRY_L), 2, -3], ring: null } : null;
  }
  if (goal === 'tray') {
    const m = crane.has;
    const x = m ? trayGoal(m) : packed.length ? packed[packed.length - 1].mesh.position.x : TRAY_R;
    return { at: [x, 2.3, -3], ring: null };
  }
  const s = spot(goal);
  return s ? { at: s.mark || [s.x, 2.2, s.z], ring: [s.x, s.z] } : null;
}
