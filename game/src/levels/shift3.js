// Shift 3, "The parked order": a request for a sleeping model is held, not refused, while the least
// recently used model makes room. The proxy parks; the control plane (here: the player) wakes.

import { P, box, sign, roundRect, burst, plural, F } from '../engine/kit.js';
import { GB, TZ, TRAY_X, TRAY_L, TRAY_GB, RN } from '../engine/world.js';

const PATIENCE = 60; // seconds; the real default is 120
const AMBIENT = { B: 5, P: 14 }; // seconds between orders for the models that stay busy
const FIRST = { B: 3, P: 9 };
const RETRY = 6; // seconds before a caller that got a 503 tries again
const D_ORDERS = 3;
// A marker below the floor: never seen, but the crane view keeps the tray and its clocks in frame.
const CLOCKS_IN_VIEW = [TRAY_L + 1, -6, TZ];

const live = (game, id) => game.orders.some((o) => o.model === id && o.state !== 'gone');
const gb = (game) => Math.round(game.free());

function lunchRush(game) {
  for (let i = 0; i < D_ORDERS; i++) game.data.sent = game.sendOrder('D');
  game.watch(game.data.sent); // the last of them: the camera stays until all three are parked
}

// Where the marker points while the player has to choose who sleeps: at no fish.
function chooseWhoSleeps(game) {
  if (game.crane.has) return { do: 'place', on: 'shelf' };
  return game.mode === 'walk' ? 'console' : { at: CLOCKS_IN_VIEW, ring: null };
}

// Whoever put B to sleep has to bring it back, and D is the one to make room for it.
function bringBackB(game) {
  const b = game.model('B');
  if (b.awake) return game.plan.sleep('D');
  const room = b.place !== 'shelf' || game.hasRoom(b);
  return room ? game.plan.deploy('B') : game.plan.sleep('D');
}

// ---------- Painted things of this shift ----------
const age = (game, m) => {
  if (!m.awake) return 'waking';
  if (m.lastAsked === null) return 'never';
  const s = Math.max(0, Math.floor(game.data.now - m.lastAsked));
  return s < 2 ? 'now' : s < 60 ? s + ' s' : Math.floor(s / 60) + ' min';
};

// The control plane's clocks, painted on the front of the tray, one under each model in it.
function drawClocks(game) {
  return (g, W, H) => {
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const scale = W / (TRAY_GB * GB);
    const oldest = game.oldest();
    for (const m of game.packed) {
      const len = m.size * GB * scale;
      const x = (m.mesh.position.x - TRAY_L) * scale - len / 2;
      g.fillStyle = m === oldest ? P.sun : P.navy;
      roundRect(g, x + 2, 2, len - 4, H - 4, 9);
      g.fill();
      g.fillStyle = m === oldest ? P.navy : P.cream;
      g.font = F(H * 0.72);
      const t = age(game, m);
      const long = m.gb > 2 && m.awake && t !== 'never';
      const text = long ? m.id + ' · asked ' + (t === 'now' ? t : t + ' ago') : t;
      g.fillText(text, x + len / 2, H * 0.56, len - 10);
    }
  };
}

// Above the waiting room: how many times the bell rang, and how many orders one ring covers.
function drawBell(game) {
  return (g, W, H) => {
    const b = game.data.bell;
    g.fillStyle = P.navy;
    roundRect(g, 0, 0, W, H, 14);
    g.fill();
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = P.sun;
    g.font = F(H * 0.3);
    g.fillText(b ? 'BELL RANG ONCE: WAKE ' + b.model : 'WAKE BELL', W / 2, H * 0.28, W - 20);
    g.fillStyle = b && b.released ? P.mint : P.cream;
    g.font = F(H * 0.36);
    const orders = (n) => n + (n === 1 ? ' ORDER ' : ' ORDERS ');
    let text = 'ONE RING PER MODEL';
    if (b) text = orders(b.released || b.waiting) + (b.released ? 'RELEASED' : 'WAITING');
    g.fillText(text, W / 2, H * 0.7, W - 20);
  };
}

function paint(game) {
  const d = game.data;
  d.now += game.time - d.seen; // `lastAsked` is on the engine's clock: follow it
  d.seen = game.time;
  const clocks = game.packed
    .map((m) => [m.id, m.mesh.position.x.toFixed(1), m.size, age(game, m), m === game.oldest()])
    .join();
  if (clocks !== d.clockKey) {
    d.clockKey = clocks;
    d.clocks.redraw();
  }
  if (d.bell && !d.bell.released) d.bell.waiting = game.parked(d.bell.model).length;
  if (d.bell && !d.bell.released && !d.bell.waiting) d.bell = null; // everyone gave up
  const bell = JSON.stringify(d.bell);
  if (bell !== d.bellKey) {
    d.bellKey = bell;
    d.bellSign.redraw();
  }
  let note = '';
  for (const id of ['B', 'C', 'D']) {
    if (game.parked(id).length && !game.hasRoom(game.model(id))) {
      note = `${id} needs ${game.model(id).gb} GB · ${gb(game)} free`;
      break;
    }
  }
  game.gauge.text = note;
}

export default {
  id: 3,
  title: 'The parked order',
  blurb:
    'Someone calls a sleeping model. The order waits at the barrier while you make room. Wake the model before the caller gives up.',
  cast: [
    { id: 'B', at: 'tray', askedAgo: 1 },
    { id: 'C', isNew: false },
    { id: 'D', at: 'tray', askedAgo: 45 },
    { id: 'P', at: 'tray', askedAgo: 12 },
  ],
  engines: ['vLLM', 'MLServer'],
  settings: { patience: PATIENCE, clocks: true, counters: true, tickets: true },

  setup(game) {
    const d = game.data;
    Object.assign(d, {
      now: 0,
      seen: 0,
      next: { ...FIRST },
      retryAt: null,
      served: { C: 0, D: 0 },
      rings: [], // the model of every ring of the bell
      releases: [], // [model, how many left together]
      bell: null,
      fell: {},
    });
    // The engine stamps `lastAsked` with its own running clock. Read it off a model asked 1 s ago.
    d.now = game.model('B').lastAsked + 1;
    // Under the tray's ruler, on a board of their own.
    box(TRAY_GB * GB + 0.16, 0.56, 0.1, P.navy, TRAY_X, 0.52, TZ + 1.33, game.stage, 0.04);
    d.clocks = sign(TRAY_GB * GB, 0.48, drawClocks(game), TRAY_X, 0.52, TZ + 1.39, 0, game.stage);
    d.bellSign = sign(3.2, 1, drawBell(game), -7.75, 4.85, RN + 0.04, 0, game.stage);
  },

  tick(dt, game) {
    const d = game.data;
    // Orders for the models that are awake flow on their own.
    for (const id of Object.keys(AMBIENT)) {
      if (game.time < d.next[id]) continue;
      d.next[id] = game.time + AMBIENT[id];
      if (game.model(id).awake && !game.parked(id).length) game.sendOrder(id);
    }
    // A caller that gave up tries again, so the job in hand can always be finished.
    let want = null;
    if (game.step <= 2 && !d.served.C) want = 'C';
    else if (game.step === 3 && !game.model('B').awake) want = 'B';
    else if (game.step === 4 && !d.served.D) want = 'D';
    if (!want || live(game, want)) d.retryAt = null;
    else if (d.retryAt === null) d.retryAt = game.time + RETRY;
    else if (game.time >= d.retryAt) {
      d.retryAt = null;
      if (want === 'D') lunchRush(game);
      else game.sendOrder(want);
    }
    paint(game);
  },

  on: {
    slept(e, game) {
      game.data.fell[e.model] = false;
      // B is popular: whoever puts it to sleep hears from a caller almost at once.
      if (e.model !== 'B') return;
      game.later(5, () => {
        if (game.model('B').place !== 'tray' && !live(game, 'B')) game.sendOrder('B');
      });
    },
    orderParked(e, game) {
      const d = game.data;
      if (e.first) {
        d.rings.push(e.model);
        d.bell = { model: e.model, waiting: 1, released: 0 };
      }
      if (e.model === 'B' && !d.fell.B) {
        d.fell.B = true;
        game.fumble(
          'B was asked for seconds ago, and it is wanted again already: its order has to wait. That is why the least recently used model sleeps.',
        );
      }
    },
    ordersReleased(e, game) {
      const d = game.data;
      d.releases.push([e.model, e.count]);
      d.bell = { model: e.model, waiting: 0, released: e.count };
      burst(24, -4.9, 2.2, -6.9, P.mint, 3, 4, 1);
      game.sfx.ding();
      // Follow them from the barrier to the tray.
      const going = game.orders.filter((o) => o.model === e.model && o.state === 'released');
      if (going.length) game.watch(going[going.length - 1]);
    },
    orderServed(e, game) {
      // Also one that never parked: a retry can find its model already awake.
      if (e.model in game.data.served) game.data.served[e.model]++;
    },
    orderTimedOut(e, game) {
      game.fumble(
        `503. That order for ${e.model} waited ${PATIENCE} seconds and gave up. The caller can try again, and ${e.model} is still asleep.`,
      );
    },
  },

  steps: [
    {
      quest: 'Watch the order for C',
      say: 'Quiet morning. Here comes an order for Model C, and C is asleep. Watch the waiting room.',
      enter: (game) => game.watch(game.sendOrder('C')),
      on: {
        orderParked(e, game) {
          if (e.model !== 'C') return;
          game.say(
            'Not refused: held. The proxy rang the bell once, to wake C. The ring on the order is its patience.',
          );
        },
      },
      done: (game) => game.parked('C').length > 0 || game.data.served.C > 0,
      target: null,
      demo: () => ({ do: 'wait' }),
      pause: 4.5,
    },
    {
      quest: 'Make room for Model C',
      say: (game) =>
        `C needs 8 GB and ${gb(game)} are free. My job, yours today: sleep whoever was asked for longest ago.`,
      on: {
        bonk(e, game) {
          if (e.model === 'C' && e.reason === 'full') {
            game.say(
              `Only ${gb(game)} GB free. Put C back, then sleep the one asked for longest ago.`,
            );
          }
        },
        placedOnShelf(e, game) {
          if (e.model !== 'C' && game.free() < 8) {
            game.say(`${gb(game)} GB free, and C needs 8. Who has waited longest since a call?`);
          }
        },
      },
      done: (game) => (game.free() >= 8 && !game.crane.has) || game.model('C').place === 'tray',
      target: chooseWhoSleeps,
      demo: (game) => game.plan.sleep('D'),
    },
    {
      quest: 'Wake Model C',
      say: (game) =>
        game.model('B').awake
          ? `${gb(game)} GB free. Lower C in. The barrier lifts by itself as soon as C is awake.`
          : 'Room for C. But B was asked for seconds ago, so its orders now wait: hence, least recently used. C first.',
      done: (game) => game.data.served.C > 0,
      demo: (game) => game.plan.deploy('C'),
      exit: (game) =>
        game.say('No error and no retry. To that caller, the first token just took longer.'),
      pause: 4,
    },
    {
      // Only for whoever put B to sleep: it has to be awake again, and D is the one to make room.
      enter(game) {
        if (!game.model('B').awake) {
          game.say(
            `Now B has to wake, and it needs 12 GB. ${gb(game)} are free. Who was asked for longest ago?`,
          );
        } else if (game.model('D').place !== 'shelf') {
          game.say('Nobody has asked for D all morning. Put D to sleep before lunch.');
        }
      },
      done: (game) => game.model('B').awake && game.model('D').place === 'shelf' && !game.crane.has,
      target: (game) => {
        const b = game.model('B');
        if (!b.awake && b.place === 'shelf' && !game.hasRoom(b)) return chooseWhoSleeps(game);
        return bringBackB(game);
      },
      demo: bringBackB,
    },
    {
      quest: 'Serve three orders for D',
      say: 'Lunch rush: three orders for Model D at once, and D is asleep.',
      enter(game) {
        // B and P were just asked for, so the model nobody wants is the one to move.
        for (const id of ['P', 'B']) if (game.model(id).awake) game.sendOrder(id);
        game.later(0.8, () => lunchRush(game));
      },
      on: {
        orderParked(e, game) {
          if (e.model !== 'D' || game.parked('D').length < D_ORDERS) return;
          game.say(
            game.hasRoom(game.model('D'))
              ? 'Three orders waiting, one bell. There is room: wake D.'
              : `Three orders waiting, one bell. D needs 8 GB, ${gb(game)} are free. Board first, then crane.`,
          );
        },
        placedOnShelf(e, game) {
          if (e.model !== 'D' && !game.hasRoom(game.model('D'))) {
            game.say(`${gb(game)} GB free, and D needs 8. Check the board again.`);
          }
        },
      },
      done: (game) => game.data.served.D > 0 && !live(game, 'D') && !game.parked().length,
      target: (game) => {
        const d = game.model('D');
        if (d.awake && !game.model('B').awake) return bringBackB(game);
        return d.place === 'shelf' && !game.hasRoom(d) && game.crane.has !== d
          ? chooseWhoSleeps(game)
          : game.plan.deploy('D');
      },
      demo: (game) => {
        const d = game.model('D');
        const room = d.place !== 'shelf' || game.free() >= d.gb;
        return room ? game.plan.deploy('D') : game.plan.sleep('C');
      },
      exit: (game) =>
        game.say('One bell, one wake, and they all left together. Nobody got an error from you.'),
      pause: 3,
    },
  ],

  end: (game) => {
    const lost = game.tally.timedOut;
    return {
      text: lost
        ? `Callers of a sleeping model were held, not refused. ${plural(lost, 'Order')} that got a 503: ${lost}.`
        : 'Callers of a sleeping model were held, not refused. They saw a slow first token, not an error.',
      tiles: [
        [game.tally.served, plural(game.tally.served, 'order') + ' served'],
        [Math.round(game.tally.longestWait) + ' s', 'longest wait'],
        [game.clock(), 'on the clock'],
        [game.fumbles, plural(game.fumbles, 'fumble')],
      ],
      rows: [
        [
          'An order for a sleeping model stopped at the barrier',
          'The proxy parks the request and keeps the connection open: the caller simply waits',
        ],
        [
          'The bell rang once, however many orders waited',
          'One wake is asked of the control plane, not one per request',
        ],
        [
          'Put away the model asked for longest ago',
          'To make room, the control plane sleeps the least recently used model',
        ],
        [
          'The barrier lifted and every waiting order left',
          'Once the model is awake, the proxy releases all the requests parked for it',
        ],
        [
          'An order that waits too long leaves as a 503',
          'Parking has limits: two minutes by default, then a 503, and the caller can retry',
        ],
      ],
      note: 'Here an order waits 60 seconds; the Sardeenz default is 120.',
    };
  },
};
