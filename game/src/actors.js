// The living things: a sardine (one model) and the two people on the floor.

import { THREE, P, G, lin, add, mat, box, ball, capsule, sign, F, scene } from './kit.js';

// A model is a fish whose length is its memory. Head points to -x.
export function makeFish(length, letter) {
  const g = new THREE.Group();
  const bodyM = new THREE.MeshStandardMaterial({ color: lin(P.pale), roughness: 0.32 });
  const finM = new THREE.MeshStandardMaterial({ color: lin(P.paleD), roughness: 0.4 });

  const bodyG = new THREE.SphereGeometry(1, 32, 20);
  bodyG.scale(length * 0.42, 0.56, 0.42);
  bodyG.translate(-length * 0.06, 0, 0);
  add(bodyG, bodyM, 0, 0, 0, g);
  const bellyG = new THREE.SphereGeometry(1, 28, 16);
  bellyG.scale(length * 0.4, 0.5, 0.38);
  bellyG.translate(-length * 0.06, -0.1, 0);
  add(bellyG, mat(P.belly, 0.35), 0, 0, 0, g);

  const tailS = new THREE.Shape();
  tailS.moveTo(0, 0);
  tailS.lineTo(0.78, 0.62);
  tailS.lineTo(0.55, 0);
  tailS.lineTo(0.78, -0.62);
  tailS.closePath();
  const tailG = new THREE.ExtrudeGeometry(tailS, {
    depth: 0.08,
    bevelEnabled: true,
    bevelThickness: 0.03,
    bevelSize: 0.03,
    bevelSegments: 2,
  });
  tailG.translate(0, 0, -0.04);
  const tail = new THREE.Group();
  tail.position.set(length * 0.32, 0, 0);
  add(tailG, finM, 0, 0, 0, tail);
  g.add(tail);

  const dorsalS = new THREE.Shape();
  dorsalS.moveTo(-0.55, 0);
  dorsalS.lineTo(0.1, 0.4);
  dorsalS.lineTo(0.5, 0);
  dorsalS.closePath();
  const dorsalG = new THREE.ExtrudeGeometry(dorsalS, {
    depth: 0.06,
    bevelEnabled: true,
    bevelThickness: 0.025,
    bevelSize: 0.025,
    bevelSegments: 2,
  });
  dorsalG.translate(-length * 0.08, 0.5, -0.03);
  add(dorsalG, finM, 0, 0, 0, g);

  const fins = [];
  for (const s of [-1, 1]) {
    const finG = new THREE.SphereGeometry(1, 12, 8);
    finG.scale(0.3, 0.05, 0.17);
    const fin = add(finG, finM, -length * 0.2, -0.2, s * 0.4, g);
    fin.rotation.x = s * 0.5;
    fins.push(fin);
  }

  // Two looks per eye: open (white, pupil, glint) and shut (a lid with a little arc).
  const open = [];
  const shut = [];
  for (const s of [-1, 1]) {
    const eye = new THREE.Group();
    eye.position.set(-length * 0.36, 0.13, s * 0.31);
    g.add(eye);
    open.push(
      ball(0.16, mat(P.white, 0.2), 0, 0, 0, eye),
      ball(0.085, mat(P.dark, 0.2), -0.03, 0, s * 0.095, eye),
      ball(0.03, mat(P.white, 0.2), -0.06, 0.05, s * 0.16, eye),
    );
    shut.push(add(new THREE.SphereGeometry(0.17, 16, 12), bodyM, 0, 0, 0, eye));
    const arc = add(
      new THREE.TorusGeometry(0.09, 0.02, 6, 12, Math.PI),
      mat(P.navy),
      0,
      0.02,
      s * 0.165,
      eye,
    );
    arc.rotation.z = Math.PI;
    shut.push(arc);
  }
  const mouth = ball(0.07, mat(P.dark), -length * 0.475, -0.1, 0, g);
  mouth.scale.set(0.6, 1, 1.6);

  // Name badge on the flank.
  ball(0.2, mat(P.white, 0.3), 0, 0.05, 0.43, g).scale.set(1, 1, 0.25);
  sign(
    0.3,
    0.3,
    (c, W, H) => {
      c.fillStyle = P.navy;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.font = F(H * 0.9);
      c.fillText(letter, W / 2, H * 0.56);
    },
    0,
    0.05,
    0.485,
    0,
    g,
    true,
  );

  Object.assign(g, {
    tail,
    fins,
    mouth,
    // 0 = asleep (pale), 1 = awake (blue)
    tint(k) {
      bodyM.color.copy(lin(P.pale)).lerp(lin(P.blue), k);
      finM.color.copy(lin(P.paleD)).lerp(lin(P.blueD), k);
    },
    eyes(on) {
      open.forEach((o) => (o.visible = on));
      shut.forEach((o) => (o.visible = !on));
    },
  });
  return g;
}

// "Z" sprites that drift up from a sleeping fish.
export function makeSnores() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = P.white;
  g.font = F(58);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('Z', 32, 36);
  const tex = new THREE.CanvasTexture(c);
  const list = [];
  for (let i = 0; i < 3; i++) {
    const s = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }),
    );
    scene.add(s);
    list.push(s);
  }
  return list;
}

// A chunky worker. `hard` gives the foreman's hard hat and moustache.
export function makeGuy(cap, hard) {
  const g = new THREE.Group();
  const legs = [];
  const arms = [];
  for (const s of [-1, 1]) {
    const leg = new THREE.Group();
    leg.position.set(s * 0.18, 0.68, 0);
    g.add(leg);
    add(capsule(0.15, 0.36), P.navy, 0, -0.5, 0, leg);
    box(0.3, 0.17, 0.44, P.dark, 0, -0.62, 0.06, leg, 0.07);
    legs.push(leg);
    const arm = new THREE.Group();
    arm.position.set(s * 0.47, 1.32, 0);
    g.add(arm);
    add(capsule(0.11, 0.34), P.blue, 0, -0.45, 0, arm);
    ball(0.13, P.skin, 0, -0.56, 0, arm);
    arms.push(arm);
  }
  const body = new THREE.Group();
  g.add(body);
  box(0.74, 0.76, 0.48, P.blue, 0, 1.03, 0, body, 0.17);
  box(0.5, 0.34, 0.06, P.blueD, 0, 1.06, 0.245, body, 0.04);
  box(0.78, 0.12, 0.52, P.navy, 0, 0.72, 0, body, 0.05);
  const head = new THREE.Group();
  head.position.y = 1.7;
  body.add(head);
  ball(0.3, P.skin, 0, 0, 0, head);
  for (const s of [-1, 1]) ball(0.045, P.dark, s * 0.11, 0.03, 0.275, head);
  add(
    new THREE.SphereGeometry(0.325, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2),
    cap,
    0,
    0.04,
    0,
    head,
  );
  box(hard ? 0.78 : 0.52, 0.06, hard ? 0.78 : 0.34, cap, 0, 0.06, hard ? 0 : 0.28, head, 0.03);
  if (hard) {
    box(0.3, 0.08, 0.08, '#5a3a22', 0, -0.1, 0.28, head, 0.03);
    box(0.1, 0.3, 0.5, cap, 0, 0.3, 0, head, 0.04);
  }
  Object.assign(g, { legs, arms, body, head, phase: 0 });
  return g;
}

// Walk cycle, carry pose and idle breathing.
export function poseGuy(guy, moving, dt, carrying, working) {
  guy.phase += dt * (moving ? 11 : 0);
  const s = moving ? Math.sin(guy.phase) : 0;
  guy.legs[0].rotation.x = s * 0.8;
  guy.legs[1].rotation.x = -s * 0.8;
  const held = carrying || working;
  const base = carrying ? -1.25 : working ? -1.05 : 0;
  guy.arms[0].rotation.x = base - (held ? 0 : s * 0.7);
  guy.arms[1].rotation.x = base + (held ? 0 : s * 0.7);
  guy.body.position.y = moving ? Math.abs(Math.sin(guy.phase)) * 0.06 : Math.sin(G.T * 2.2) * 0.012;
}
