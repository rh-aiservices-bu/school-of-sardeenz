// The inspector (Kubernetes) at the window with his clipboard, in Shifts 5 and 8. Whatever goes on inside
// the cannery, he ticks the same box.

import { P, THREE, box, sign, plate, F } from '../engine/kit.js';
import { RN, WINDOWS } from '../engine/world.js';
import { makeGuy, poseGuy } from '../engine/actors.js';

const WHEN = ['Before', 'During', 'After'];
// Puts him at the window. `gpus`: how many he sees. `data.view` is what to point the camera at.
export function buildInspector(game, gpus) {
  const { stage, data } = game;
  const { x, y } = WINDOWS[0];
  const guy = makeGuy(P.steel, false);
  guy.scale.set(1.05, 1.05, 0.5);
  guy.position.set(x, y - 1.32, RN + 0.42);
  guy.legs.forEach((leg) => (leg.visible = false));
  stage.add(guy);
  data.inspector = guy;
  data.ticks = 1;
  sign(2.5, 0.72, plate('Inspector', 'Kubernetes'), x, y + 1.36, RN + 0.12, 0, stage);
  data.board = new THREE.Group();
  data.board.position.set(x, y - 1.35, RN + 0.75);
  stage.add(data.board);
  box(2.5, 1.3, 0.1, P.steel, 0, 0, 0, data.board, 0.05);
  box(0.7, 0.16, 0.14, P.tinD, 0, 0.66, 0.02, data.board, 0.04);
  data.view = new THREE.Group(); // what the camera looks at: the man and his clipboard
  data.view.position.set(x, y - 0.1, RN + 0.6);
  stage.add(data.view);
  data.clipboard = sign(
    2.3,
    1.1,
    (g, W, H) => {
      g.fillStyle = P.white;
      g.fillRect(0, 0, W, H);
      g.fillStyle = P.navy;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.font = F(H * 0.38);
      g.fillText(`GPU × ${gpus}, IN USE`, W / 2, H * 0.28, W - 16);
      WHEN.forEach((word, i) => {
        const at = (W * (i + 0.5)) / 3;
        g.fillStyle = P.navy;
        g.font = F(H * 0.15, 700);
        g.fillText(word.toUpperCase(), at, H * 0.88);
        const s = H * 0.2;
        g.lineWidth = 4;
        g.strokeStyle = P.navy;
        g.strokeRect(at - s / 2, H * 0.55, s, s);
        if (i >= data.ticks) return;
        g.lineWidth = 8;
        g.strokeStyle = P.mintD;
        g.beginPath();
        g.moveTo(at - s * 0.4, H * 0.55 + s * 0.4);
        g.lineTo(at - s * 0.05, H * 0.55 + s * 0.8);
        g.lineTo(at + s * 0.7, H * 0.55 - s * 0.25);
        g.stroke();
      });
    },
    0,
    -0.02,
    0.06,
    0,
    data.board,
  );
}
export function tickClipboard(game) {
  game.data.ticks++;
  game.data.scribble = 1;
  game.data.clipboard.redraw();
}
export function stepInspector(dt, game) {
  const { data } = game;
  poseGuy(data.inspector, false, dt, false, true);
  data.scribble = Math.max(0, (data.scribble || 0) - dt * 0.6);
  data.inspector.arms[1].rotation.z = Math.sin(game.time * 22) * 0.3 * data.scribble;
}
