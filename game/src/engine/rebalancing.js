// Where the player sees and steers the rebalancer: the "Rebalancing" board on the wall between the two
// trays, and the mode switch in front of the foreman.

import { THREE, P, clamp, box, cyl, ball, sign, plate, roundRect, F } from './kit.js';
import { RN, FOREMAN, TRAYS } from './world.js';
import { MODES } from './rebalancer.js';

const X = (TRAYS[0].R + TRAYS[1].L) / 2 + 1.5; // seen between the gauge boards of the trays
const Y = 3.6; // under the crane's rail, over the glass pipe

// Returns { mesh, step() }. `mesh` is something to point the camera at.
export function rebalancingBoard(game, reb) {
  const { stage } = game;
  const W0 = 4.5;
  box(W0 + 0.3, 3, 0.16, P.navy, X, Y, RN + 0.06, stage, 0.08);
  const face = sign(
    W0,
    2.75,
    (g, W, H) => {
      const { rec, mode, threshold, release, episodes } = reb;
      g.fillStyle = P.white;
      g.fillRect(0, 0, W, H);
      g.textBaseline = 'middle';
      g.textAlign = 'left';
      g.fillStyle = P.navy;
      g.font = F(H * 0.14);
      g.fillText('REBALANCING', 14, H * 0.1, W * 0.55);
      g.fillStyle = mode === 'off' ? P.pale : P.sun;
      roundRect(g, W * 0.6, H * 0.025, W * 0.4 - 14, H * 0.15, 9);
      g.fill();
      g.fillStyle = P.navy;
      g.textAlign = 'center';
      g.font = F(H * 0.11);
      g.fillText(mode.toUpperCase(), W * 0.8 - 7, H * 0.105, W * 0.36);

      // Each tray's memory in use, against the two marks.
      const x0 = W * 0.2;
      const len = W * 0.57;
      const mark = (v, y0, y1) => {
        g.fillStyle = P.navy;
        g.fillRect(x0 + len * v - 2, y0, 4, y1 - y0);
      };
      g.font = F(H * 0.075, 800);
      [release, threshold].forEach((v, i) => {
        g.textAlign = i ? 'left' : 'right';
        g.fillText(String(Math.round(v * 100)), x0 + len * v + (i ? -4 : 4), H * 0.235);
      });
      episodes.forEach((episode, n) => {
        const y = H * (0.29 + n * 0.17);
        const h = H * 0.13;
        const ratio = reb.ratio(n);
        g.textAlign = 'left';
        g.fillStyle = P.navy;
        g.font = F(H * 0.105);
        g.fillText('GPU ' + n, 14, y + h / 2, W * 0.16);
        g.fillStyle = P.tin;
        g.fillRect(x0, y, len, h);
        g.fillStyle = episode ? P.sun : P.blue;
        g.fillRect(x0, y, len * clamp(ratio, 0, 1), h);
        mark(release, y - 5, y + h + 5);
        mark(threshold, y - 5, y + h + 5);
        g.textAlign = 'right';
        g.font = F(H * 0.115);
        g.fillText(Math.round(ratio * 100) + '%', W - 14, y + h / 2);
      });

      // The recommendation, in words.
      const y = H * 0.64;
      const last = reb.done[reb.done.length - 1];
      const shown = rec || (last && !episodes.some(Boolean) && last);
      g.fillStyle = rec ? P.sun : P.tin;
      roundRect(g, 14, y, W - 28, H * 0.33, 12);
      g.fill();
      g.fillStyle = P.navy;
      g.textAlign = 'center';
      if (shown) {
        const applying = rec && rec.status === 'applying';
        const words = applying ? 'Moving' : rec ? 'Recommended' : 'Done';
        g.font = F(H * 0.085, 800);
        g.fillText(words.toUpperCase(), W / 2, y + H * 0.07);
        g.font = F(H * 0.17);
        const { model, from, to } = shown;
        g.fillText(`MOVE ${model}: GPU ${from} TO GPU ${to}`, W / 2, y + H * 0.21, W - 48);
        return;
      }
      const hot = episodes.findIndex(Boolean);
      g.font = F(H * 0.13);
      const calm = mode === 'off' ? 'NOBODY IS WATCHING' : 'NOTHING TO MOVE';
      g.fillText(hot < 0 ? calm : `GPU ${hot} UNDER PRESSURE`, W / 2, y + H * 0.17, W - 48);
    },
    X,
    Y,
    RN + 0.15,
    0,
    stage,
  );
  let drawn = '';
  return {
    mesh: face,
    step() {
      const { rec, mode, episodes, done } = reb;
      const key = [
        mode,
        ...episodes.map((e, n) => !!e + ':' + Math.round(reb.ratio(n) * 100)),
        rec && rec.model + rec.status + rec.to,
        done.length,
      ].join();
      if (key === drawn) return;
      drawn = key;
      face.redraw();
    },
  };
}

// A lever with three positions on a low stand beside the foreman. `can` says whether the player may use
// it. Automatic takes a second pull, as Sardeenz asks for confirmation there.
export function modeSwitch(game, reb, can = () => false) {
  const { stage } = game;
  const x = FOREMAN.x - 1.7;
  const z = FOREMAN.z - 0.2;
  const state = { asking: false, step };
  box(2.1, 0.32, 0.8, P.navy, x, 0.16, z, stage, 0.1);
  box(2.1, 1.25, 0.3, P.navy, x, 0.95, z - 0.1, stage, 0.1);
  const face = sign(
    1.9,
    1.05,
    (g, W, H) => {
      g.fillStyle = P.white;
      roundRect(g, 0, 0, W, H, 10);
      g.fill();
      MODES.forEach((mode, i) => {
        const y = H * (0.18 + i * 0.32);
        const on = reb.mode === mode;
        const sure = state.asking && mode === 'automatic';
        g.fillStyle = on ? P.sun : sure ? P.pale : P.tin;
        roundRect(g, W * 0.3, y - H * 0.135, W * 0.66, H * 0.27, 8);
        g.fill();
        g.fillStyle = P.navy;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.font = F(H * 0.23);
        g.fillText(sure ? 'SURE?' : mode.toUpperCase(), W * 0.63, y + 2, W * 0.6);
      });
    },
    x,
    0.95,
    z + 0.06,
    0,
    stage,
  );
  const lever = new THREE.Group();
  lever.position.set(x - 0.66, 0.95, z + 0.1);
  stage.add(lever);
  cyl(0.05, 0.36, P.steel, 0, 0, 0.18, lever).rotation.x = Math.PI / 2;
  ball(0.13, P.sun, 0, 0, 0.4, lever);
  sign(2.1, 0.42, plate('Mode switch'), x, 1.78, z - 0.1, 0, stage);
  const tiltFor = () => 0.65 * (MODES.indexOf(reb.mode) - 1);
  lever.rotation.x = tiltFor();
  function step(dt) {
    lever.rotation.x += (tiltFor() - lever.rotation.x) * (1 - Math.exp(-dt * 9));
  }
  const next = () => MODES[MODES.indexOf(reb.mode) + 1] || MODES[0];
  game.addSolid(x - 1.05, x + 1.05, z - 0.4, z + 0.4);
  game.addSpot({
    name: 'mode',
    x: x - 1.15, // to the side, so that he does not stand in front of the words
    z: z + 1.1,
    label: () => (state.asking ? 'Pull again' : 'Pull'),
    can,
    act() {
      const to = next();
      game.sfx.pick();
      if (to === 'automatic' && !state.asking) {
        state.asking = true;
        face.redraw();
        game.emit('modeAsked', { mode: to });
        return;
      }
      state.asking = false;
      reb.setMode(to);
      face.redraw();
      game.sfx.clang();
    },
    mark: [x, 2.9, z],
  });
  return state;
}
