// The living things: the three kinds of model and the people on the floor.

import { THREE, P, G, lin, clamp, add, mat, box, ball, capsule, sign, F, scene } from './kit.js';

// How each kind of model looks: awake colours, fin colours.
const LOOKS = {
  generative: [P.blue, P.blueD],
  embedding: [P.mint, P.mintD],
  predictive: [P.orange, P.orangeD],
};
// How fat a creature of this length is: 1 is a 12 GB sardine. Everything but the length scales by it.
export const girth = (length) => clamp(0.42 + 0.16 * length, 0.5, 1);

function fin(points, depth) {
  const s = new THREE.Shape();
  points.forEach((p, i) => (i ? s.lineTo(p[0], p[1]) : s.moveTo(p[0], p[1])));
  s.closePath();
  const g = new THREE.ExtrudeGeometry(s, {
    depth,
    bevelEnabled: true,
    bevelThickness: 0.03,
    bevelSize: 0.03,
    bevelSegments: 2,
  });
  g.translate(0, 0, -depth / 2);
  return g;
}

// Bands across the body, multiplied into its colour. The sphere's poles point along x, so a row of
// this texture is a ring around the fish.
function bands(light, dark, n) {
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 128;
  const g = c.getContext('2d');
  for (let i = 0; i < n * 2; i++) {
    g.fillStyle = i % 2 ? dark : light;
    g.fillRect(0, (i * 128) / (n * 2), 4, 128 / (n * 2) + 1);
  }
  return new THREE.CanvasTexture(c);
}

function makeEyes(parent, lidM, own) {
  // Two looks per eye: open (white, pupil, glint) and shut (a lid with a little arc).
  const eyes = [];
  const open = [];
  const shut = [];
  const white = own(P.white, 0.2);
  const dark = own(P.dark, 0.2);
  for (const s of [-1, 1]) {
    const eye = new THREE.Group();
    parent.add(eye);
    eyes.push(eye);
    open.push(
      ball(0.16, white, 0, 0, 0, eye),
      ball(0.085, dark, -0.03, 0, s * 0.095, eye),
      ball(0.03, white, -0.06, 0.05, s * 0.16, eye),
    );
    shut.push(add(new THREE.SphereGeometry(0.17, 16, 12), lidM, 0, 0, 0, eye));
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
  return { eyes, open, shut };
}

function makeBadge(letter, parent) {
  const g = new THREE.Group();
  parent.add(g);
  ball(0.2, mat(P.white, 0.3), 0, 0, 0, g).scale.set(1, 1, 0.25);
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
    0,
    0.055,
    0,
    g,
    true,
  );
  return g;
}

// A model: its length is its memory, its shape and colour are its kind. The head points to -x and
// the whole creature stays within length/2 of its centre, so neighbours never overlap.
// It has three looks: a see-through blueprint, awake in the colours of its kind, and grey when asleep.
export const GHOST = 0.52; // opacity of a blueprint
export function makeCreature(kind, letter, length) {
  const g = new THREE.Group();
  const look = LOOKS[kind];
  const bodyM = new THREE.MeshStandardMaterial({ color: lin(P.blueL), roughness: 0.32 });
  const finM = new THREE.MeshStandardMaterial({ color: lin(P.blueL), roughness: 0.4 });
  // Its own copy of every other material, so that one fish can fade without the others.
  const rest = [];
  const own = (hex, rough) => {
    const m = mat(hex, rough).clone();
    rest.push(m);
    return m;
  };
  if (kind === 'embedding') bodyM.map = bands('#ffffff', '#8fa8a0', 5);
  const parts = kind === 'predictive' ? prawn(g, bodyM, finM) : sardine(g, bodyM, finM, own);
  const { eyes, open, shut } = makeEyes(parts.eyeHost, bodyM, own);
  const mouth = ball(0.07, own(P.dark), 0, 0, 0, parts.eyeHost);
  const badge = makeBadge(letter, g);
  Object.assign(g, {
    tail: parts.tail,
    fins: parts.fins,
    mouth,
    girth: 1,
    setLength(L) {
      const s = girth(L);
      g.girth = s;
      parts.fit(L, s, eyes, mouth, badge);
    },
    // Opens the mouth by k (0 shut, 1 a full yawn).
    gape: (k) => mouth.scale.set(0.6 + k * 1.6, 1 + k * 2.2, 1.6 + k * 1.2).multiplyScalar(g.girth),
    // solid: 0 is a blueprint (`ghost` is its opacity), 1 is there in full.
    // life: 0 is asleep (grey), 1 is awake.
    paint(solid, life, ghost = GHOST) {
      bodyM.color.copy(lin(P.grey)).lerp(lin(look[0]), life);
      finM.color.copy(lin(P.greyD)).lerp(lin(look[1]), life);
      for (const m of [bodyM, finM]) {
        m.color.lerp(lin(P.tin), 1 - solid);
        m.emissive.copy(lin(P.tin));
        m.emissiveIntensity = 0.45 * (1 - solid);
      }
      for (const m of [bodyM, finM, ...rest]) {
        m.opacity = ghost + (1 - ghost) * solid;
        m.transparent = solid < 1;
      }
      if (parts.belly) parts.belly.visible = solid > 0; // a blueprint is an empty shell
      g.traverse((o) => o.isMesh && (o.castShadow = solid > 0.5));
    },
    eyes(on) {
      open.forEach((o) => (o.visible = on));
      shut.forEach((o) => (o.visible = !on));
    },
  });
  g.setLength(length);
  g.gape(0);
  return g;
}

function sardine(g, bodyM, finM, own) {
  const round = new THREE.SphereGeometry(1, 32, 20);
  round.rotateZ(Math.PI / 2);
  const body = add(round, bodyM, 0, 0, 0, g);
  const belly = add(round, own(P.belly, 0.35), 0, 0, 0, g);
  const tail = new THREE.Group();
  g.add(tail);
  add(
    fin(
      [
        [0, 0],
        [0.72, 0.62],
        [0.5, 0],
        [0.72, -0.62],
      ],
      0.08,
    ),
    finM,
    0,
    0,
    0,
    tail,
  );
  const dorsal = add(
    fin(
      [
        [-0.55, 0],
        [0.1, 0.4],
        [0.5, 0],
      ],
      0.06,
    ),
    finM,
    0,
    0,
    0,
    g,
  );
  const fins = [];
  for (const s of [-1, 1]) {
    const finG = new THREE.SphereGeometry(1, 12, 8);
    finG.scale(0.3, 0.05, 0.17);
    const f = add(finG, finM, 0, 0, 0, g);
    f.rotation.x = s * 0.5;
    fins.push(f);
  }
  return {
    tail,
    fins,
    belly,
    eyeHost: g,
    fit(L, s, eyes, mouth, badge) {
      const tailLen = clamp(0.21 * L, 0.24, 0.75);
      const nose = -0.485 * L;
      const end = L / 2 - tailLen * 0.8;
      const half = (end - nose) / 2;
      const mid = (end + nose) / 2;
      body.position.set(mid, 0, 0);
      body.scale.set(half, 0.56 * s, 0.42 * s);
      belly.position.set(mid, -0.1 * s, 0);
      belly.scale.set(half * 0.95, 0.5 * s, 0.38 * s);
      tail.position.set(L / 2 - tailLen, 0, 0);
      tail.scale.set(tailLen / 0.75, s, s);
      dorsal.position.set(mid, 0.5 * s, 0);
      dorsal.scale.set(Math.min(s, half * 0.8), s, s);
      fins.forEach((f, i) => {
        f.position.set(mid - half * 0.34, -0.2 * s, (i ? 0.4 : -0.4) * s);
        f.scale.setScalar(s);
      });
      eyes.forEach((e, i) => {
        e.position.set(mid - half * 0.71, 0.13 * s, (i ? 0.31 : -0.31) * s);
        e.scale.setScalar(s);
      });
      mouth.position.set(mid - half * 0.985, -0.1 * s, 0);
      badge.position.set(mid + half * 0.14, 0.05 * s, 0.43 * s);
      badge.scale.setScalar(Math.max(s, 0.72));
    },
  };
}

// A prawn: five rings curling down to a fan tail, long feelers. Built for a length of 0.6 and
// stretched from there.
function prawn(g, bodyM, finM) {
  const inner = new THREE.Group();
  g.add(inner);
  const SEG = [
    [-0.13, 0.05, 0.2],
    [0.0, 0.12, 0.19],
    [0.11, 0.06, 0.165],
    [0.17, -0.06, 0.135],
    [0.15, -0.18, 0.105],
  ];
  SEG.forEach(([x, y, r], i) => {
    const m = ball(r, i % 2 ? finM : bodyM, x, y, 0, inner);
    m.scale.set(0.82, 1, 1.05);
  });
  const tail = new THREE.Group();
  tail.position.set(0.1, -0.26, 0);
  inner.add(tail);
  for (const s of [-1, 0, 1]) {
    const fan = ball(0.1, finM, -0.05, -0.03, s * 0.08, tail);
    fan.scale.set(1.1, 0.3, 0.55);
    fan.rotation.y = s * 0.5;
  }
  const fins = [];
  for (const s of [-1, 1]) {
    const feeler = new THREE.Group();
    feeler.position.set(-0.22, 0.16, s * 0.07);
    inner.add(feeler);
    const rod = add(capsule(0.014, 0.42), finM, 0, 0, 0, feeler);
    rod.rotation.z = -0.5;
    fins.push(feeler);
    for (const x of [-0.08, 0.02, 0.1]) {
      add(capsule(0.02, 0.12), finM, x, -0.24, s * 0.1, inner).rotation.x = -s * 0.3;
    }
  }
  return {
    tail,
    fins,
    eyeHost: inner,
    fit(L, s, eyes, mouth, badge) {
      const k = clamp(L / 0.6, 0.62, 1); // asleep it shrinks in height as well
      inner.scale.set(L / 0.6, k, k);
      eyes.forEach((e, i) => {
        e.position.set(-0.2, 0.13, (i ? 1 : -1) * 0.13);
        e.scale.setScalar(0.5);
      });
      mouth.position.set(-0.29, -0.02, 0);
      badge.position.set(0.02 * k, 0.06 * k, 0.2 * k + 0.02);
      badge.scale.setScalar(0.72 * k);
    },
  };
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
