// Entry point: wires the engine together, runs the frame loop and boots on the title card.

import { G, renderer, scene, cam, signs, tick, updateParticles, audio } from './engine/kit.js';
import { marker as cone, markerRing } from './engine/world.js';
import { player, stepPeople, spot } from './engine/player.js';
import { animateModels, blueprint } from './engine/models.js';
import { packTray, ripple, landing, check } from './engine/tray.js';
import { hum } from './engine/bay.js';
import { crane, loadX, stepCrane } from './engine/crane.js';
import { stepOrders } from './engine/orders.js';
import { drawBoard } from './engine/board.js';
import { aimCamera, resizeCamera, snapCamera, view } from './engine/camera.js';
import { botInput } from './engine/bot.js';
import { route } from './engine/paths.js';
import { drawHud, onStart, onLeave, showTitle, pickedLevel } from './engine/hud.js';
import { keys, press, stepBack, readInput, drawStick, freeMouse } from './engine/input.js';
import { game, begin, reset, prompt, intent, marker, stepLevel } from './engine/game.js';
import { music } from './engine/music.js';
import { LEVELS } from './levels/index.js';

function drawMarker(goal) {
  cone.visible = !!goal;
  markerRing.visible = !!goal && !!goal.ring;
  if (!goal) return;
  const [x, y, z] = goal.at;
  cone.position.set(x, y + Math.sin(G.T * 4) * 0.15, z);
  cone.rotation.y = G.T * 2;
  if (goal.ring) {
    markerRing.position.set(goal.ring[0], 0.06, goal.ring[1]);
    markerRing.scale.setScalar(1 + Math.sin(G.T * 4) * 0.08);
  }
}

function frame(dt) {
  tick(dt);
  const input = G.auto ? botInput(intent(), dt) : readInput();
  stepPeople(input, dt);
  stepCrane(input, dt);
  packTray(dt);
  stepOrders(dt);
  stepLevel(dt);
  animateModels(dt);
  hum();
  ripple();
  drawBoard();
  updateParticles(dt);
  const goal = marker();
  drawMarker(goal);
  aimCamera(dt, goal ? goal.at[0] : null);
  if (!window.__skipRender) renderer.render(scene, cam);
  drawHud(dt, game.settings, prompt());
  drawStick();
}

function resize() {
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  resizeCamera();
}
window.addEventListener('resize', resize);

onStart((level, demo) => {
  audio();
  freeMouse();
  begin(level, demo);
});

// Back to the shift select. The room is cleared, so nothing of the shift goes on behind the card.
onLeave(() => {
  freeMouse();
  G.auto = false;
  reset(pickedLevel());
  showTitle();
});

function start() {
  resize();
  reset(LEVELS[0]);
  showTitle();
  snapCamera();
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => signs.forEach((s) => s.redraw()));
  }
  if (window.__manual) {
    // Test hook (tests/): the test steps the clock itself.
    window.__game = {
      G,
      game,
      frame,
      // A shift's number, or a level object a test made up.
      begin: (which, demo) =>
        begin(typeof which === 'object' ? which : LEVELS.find((l) => l.id === which), demo),
      press,
      stepBack,
      prompt,
      keys,
      view,
      cam,
      music,
      player,
      crane,
      loadX,
      scene,
      blueprint,
      landing,
      check,
      spot,
      route,
    };
    frame(0);
    return;
  }
  let last = window.performance.now();
  const loop = (now) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    frame(dt);
    window.requestAnimationFrame(loop);
  };
  window.requestAnimationFrame(loop);
}
// claude.ai artifacts reload the page on a new version; `hot` hands state across when present.
const hot = window.claude && window.claude.hot;
if (hot && hot.snapshot) hot.snapshot(() => ({ shift: pickedLevel().id }));
if (hot && hot.ready) hot.ready(start);
else start();
