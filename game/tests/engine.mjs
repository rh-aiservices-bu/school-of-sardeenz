// The parts of the engine a level can rely on, whether or not a built shift uses them yet: parking,
// one bell per model, release together, 503, draining, the clocks, sizes that change, the crane's hooks,
// the HUD, the key legend, the follow camera, the music and the way out of a shift.

export default async function ({ open, check, PHONE, PORTRAIT, DESKTOP }) {
  console.log('Engine: parking, clocks, sizes and the crane hooks');
  // A made-up level: two awake, three asleep, short patience.
  const begin = (t, patience) =>
    t.page.evaluate((seconds) => {
      const seen = (window.__seen = []);
      const note = (e) => seen.push(e.type + ':' + (e.model || ''));
      window.__game.begin(
        {
          id: 99,
          title: 'Engine test',
          blurb: '',
          cast: [
            { id: 'B', at: 'tray', askedAgo: 30 },
            { id: 'E', at: 'tray', askedAgo: 75 },
            { id: 'C', at: 'tray', asleep: true },
            { id: 'D' },
            { id: 'P', at: 'tray', asleep: true },
          ],
          engines: ['vLLM', 'MLServer'],
          settings: { patience: seconds, clocks: true, counters: true, tickets: true },
          on: {
            orderParked: note,
            ordersReleased: note,
            orderServed: note,
            orderTimedOut: note,
            orderRefused: note,
            orderNotFound: note,
            draining: note,
            slept: note,
            woke: note,
            deployed: note,
          },
          steps: [{ quest: 'Test', say: 'Testing the waiting room.', done: () => false }],
          end: () => ({ text: '', tiles: [], rows: [] }),
        },
        false,
      );
      window.__game.game.schedule([
        { t: 0, model: 'C' },
        { t: 0.4, model: 'B' },
        { t: 0.8, model: 'C' },
        { t: 1.2, model: 'C' },
        { t: 1.6, model: 'P' },
      ]);
    }, patience);
  const count = (t, what) =>
    t.page.evaluate((w) => window.__seen.filter((x) => x === w).length, what);

  // Nothing in the HUD covers anything else, and the foreman has the largest type and its own corner.
  const tidy = async (t, what) => {
    const { clash, line, others, low } = await t.page.evaluate(() => {
      const byId = (id) => document.getElementById(id);
      const ids = 'quest talk counters tickets menu follow music fx stick keys back act'.split(' ');
      const boxes = ids
        .filter((id) => window.getComputedStyle(byId(id)).opacity > 0)
        .map((id) => {
          const all = [byId(id), ...byId(id).children].map((e) => e.getBoundingClientRect());
          const rects = all.filter((r) => r.width && r.height);
          return [
            id,
            {
              left: Math.min(...rects.map((r) => r.left)),
              top: Math.min(...rects.map((r) => r.top)),
              right: Math.max(...rects.map((r) => r.right)),
              bottom: Math.max(...rects.map((r) => r.bottom)),
            },
          ];
        })
        .filter(([, r]) => r.right > r.left);
      const out = [];
      boxes.forEach(([a, r], i) => {
        if (r.left < 0 || r.top < 0 || r.right > window.innerWidth || r.bottom > window.innerHeight)
          out.push(a);
        for (const [b, q] of boxes.slice(i + 1)) {
          if (r.left < q.right && q.left < r.right && r.top < q.bottom && q.top < r.bottom) {
            out.push(a + '/' + b);
          }
        }
      });
      const size = (e) => parseFloat(window.getComputedStyle(e).fontSize);
      const shown = [...document.querySelectorAll('#hud *, #tools *')].filter(
        (e) =>
          e.id !== 'line' &&
          e.getClientRects().length &&
          [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()),
      );
      return {
        clash: out.join(),
        line: size(byId('line')),
        others: Math.max(...shown.filter((e) => e.tagName !== 'BUTTON').map(size)),
        low: byId('talk').getBoundingClientRect().top > window.innerHeight / 2,
      };
    });
    check(!clash, `${what}: the HUD keeps clear of itself` + (clash ? ': ' + clash : ''));
    check(line >= others, `${what}: no panel has larger type than the foreman (${line} px)`);
    check(low, `${what}: and he speaks from the lower half`);
  };
  // A long line comes in pages, and none of it is lost.
  const pages = async (t, words) => {
    const read = await t.page.evaluate((n) => {
      const long = Array.from({ length: n }, (_, i) => 'word' + i).join(' ');
      const line = document.getElementById('line');
      const g = window.__game;
      g.game.say(long);
      window.__skipRender = true;
      const seen = new Set();
      let high = 0;
      let fullest = 0;
      for (let i = 0; i < 40 * n; i++) {
        g.frame(1 / 30);
        high = Math.max(high, line.scrollHeight - line.clientHeight);
        const now = line.textContent.split(' ');
        fullest = Math.max(fullest, now.length);
        now.forEach((w) => seen.add(w));
      }
      window.__skipRender = false;
      return { all: long.split(' ').every((w) => seen.has(w)), high, fullest };
    }, words);
    check(
      read.all && read.high <= 2 && read.fullest < words,
      'a long line from the foreman is shown in pages',
    );
  };
  // The title card: the controls are on it, all of it fits, and the buttons can be pressed.
  const titleCard = async (t, size, touch) => {
    const card = await t.page.evaluate((wide) => {
      const rect = (q) => document.querySelector(q).getBoundingClientRect();
      const inside = (r) =>
        r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight && r.right <= wide;
      const onTop = (q) => {
        const r = rect(q);
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return document.querySelector(q).contains(at);
      };
      return {
        fits:
          document.getElementById('title').scrollHeight <= window.innerHeight &&
          inside(rect('#title .sheet')),
        controls: inside(rect('#controls h2')) && inside(rect('#caps')),
        heading: parseFloat(
          window.getComputedStyle(document.querySelector('#controls h2')).fontSize,
        ),
        rows: document.querySelectorAll('#caps .key-row').length,
        keys: [...document.querySelectorAll('#caps kbd')].map((k) => k.textContent).join(''),
        pressable: ['#play', '#demo', '#music', '#fx'].every((q) => inside(rect(q)) && onTop(q)),
        clear:
          rect('#fx').bottom <= rect('#caps').top || rect('#music').left >= rect('#caps').right,
      };
    }, size[0]);
    const at = size.join('x');
    check(card.fits && card.pressable, `${at}: the title card fits, its buttons in reach`);
    check(card.controls && card.heading >= 24, `${at}: with a large "Controls" block on it`);
    check(card.clear, `${at}: clear of the sound buttons`);
    if (touch) check(card.rows === 3 && !card.keys, 'three lines for a touch screen');
    else check(card.keys === 'WASDEADEQ', 'key caps for a keyboard');
  };

  for (const size of [PHONE, PORTRAIT]) {
    const t = await open(size, size === PHONE ? 'engine-phone' : 'engine-portrait');
    await t.shot('0-title');
    for (const id of [1, 2, 3, 4, 5, 6, 7, 8]) {
      await t.page.click(`[data-shift="${id}"]`);
      const fits = await t.page.evaluate(() => {
        const card = document.getElementById('title');
        return card.scrollHeight <= window.innerHeight;
      });
      if (!fits) check(false, `the title card fits the screen with shift ${id} picked`);
    }
    await titleCard(t, size, true);
    await begin(t, 40);
    check((await t.get('game.oldest().id')) === 'E', 'E was asked for longest ago');
    await t.walkTo([-7, -5.6]);
    await t.until('game.parked().length === 4', 12);
    await t.adv(1);
    await t.shot('1-waiting-room');
    check((await t.get("game.parked('C').length")) === 3, 'three orders for C are parked');
    check(await t.until('game.tally.served === 1', 12), 'an order for B flows past them');
    await t.walkTo('console');
    await t.act();
    await t.shot('2-tickets');
    // Sleep gives back 60%, waking needs it again, and the tray closes up.
    const x = (id) => `game.model('${id}').mesh.position.x`;
    check((await t.get('game.used()')) === 20, 'B 12, E 4, C asleep 3.2, P asleep 0.8: 20 GB');
    await t.driveTo(x('C'));
    await t.act();
    check(await t.until('game.fumbles === 1', 4), 'C needs 4.8 GB more and 4 are free: a fumble');
    check(
      await t.get("game.model('C').asleep && game.used() === 20 && game.parked('C').length === 3"),
      'it stays asleep, and so does its queue',
    );
    check((await t.get('g.G.said')).includes('0.8 short'), 'the foreman says what is missing');
    await t.until('!game.crane.busy', 3);
    check(await t.sleep('E'), 'pat E to sleep');
    check(
      await t.get(
        "game.model('E').size === 1.6 && game.used() === 17.6 && game.model('E').place === 'tray'",
      ),
      'it stays in the tray and gives back 2.4 of its 4 GB',
    );
    await t.adv(2);
    const gaps = () =>
      t.get(`(() => {
        let edge = -8;
        return game.packed.every((m) => {
          const ok = Math.abs(m.mesh.position.x - edge - m.size * 0.15) < 0.03;
          edge += m.size * 0.3;
          return ok;
        });
      })()`);
    check(await gaps(), 'the others slide up: no gaps');
    check((await t.get("game.status(game.model('E'))")) === 'ASLEEP', 'the board says ASLEEP');
    check(await t.wake('C'), 'C wakes');
    check((await t.get('game.used()')) === 22.4, 'and counts in full again');
    check((await count(t, 'ordersReleased:C')) === 1, 'its orders are released together');
    await t.adv(1);
    await t.shot('3-released');
    check(await t.until('game.tally.served === 4', 15), 'all three are served');
    check((await t.get("game.parked('P').length")) === 1, 'the order for P still waits');
    check(await gaps(), 'still no gaps');

    // An order for a model nobody deployed has nothing to wait for.
    await t.page.evaluate(() => window.__game.game.sendOrder('D'));
    check(await t.until('game.tally.timedOut === 1', 6), 'an order for D is turned away at once');
    await t.adv(0.2);
    await t.shot('3-404');
    check(
      (await count(t, 'orderNotFound:D')) === 1 && (await count(t, 'orderParked:D')) === 0,
      'with a 404: it never parks',
    );
    check(await t.until('game.tally.timedOut === 2', 45), 'P waits until its patience runs out');
    await t.adv(0.4);
    await t.shot('4-503');
    await t.adv(2);
    check((await t.get('game.orders.length')) === 0, 'and it leaves as a 503');
    check((await t.get('Math.round(game.tally.longestWait)')) === 40, 'longest wait: 40 s');
    // The blueprint on the shelf against the instances in the tray.
    const looks = `(() => {
      const see = (mesh) => {
        const m = mesh.children.find((c) => c.isMesh).material;
        return [m.transparent, m.opacity];
      };
      const print = (id) =>
        g.scene.children.filter((o) => o.setLength && o.visible && Math.abs(o.position.x - game.model(id).berth) < 0.01)[0];
      return { D: see(print('D')), B: see(print('B')), asleep: see(game.model('E').mesh) };
    })()`;
    await t.adv(1);
    const look = await t.get(looks);
    check(look.D[0] && look.D[1] < 0.6, 'a blueprint is see-through');
    check(look.B[0] && look.B[1] < look.D[1] - 0.2, 'one in use is fainter');
    check(!look.asleep[0] && look.asleep[1] === 1, 'a sleeper in the tray is solid');
    await t.driveTo("game.model('D').berth");
    await t.page.tap('#act');
    await t.adv(0.1);
    check(await t.get('game.crane.busy'), 'the round button acts');
    await t.until('!game.crane.busy', 5);
    check(
      await t.get("game.crane.has.id === 'D' && game.status(game.model('D')) === 'ON SHELF'"),
      'a copy of D is on the crane, and D is still not deployed',
    );
    check(
      await t.get(
        "g.blueprint('D').mesh.visible && g.blueprint('D').mesh !== game.model('D').mesh",
      ),
      'its blueprint has not left the shelf',
    );
    await t.page.tap('#back');
    await t.adv(0.1);
    check((await t.get('game.mode')) === 'walk', 'the small button steps back');
    await t.walkTo('console');
    await t.act();
    check((await t.get('game.crane.has.id')) === 'D', 'a load left hanging is still there');
    check(await t.shelve(), 'set down on its berth, it goes back into the blueprint');
    await t.adv(1);
    check(await t.get("!game.model('D').mesh.visible"), 'and there is no copy left');
    // Loading from disk against waking.
    await t.sleep('B');
    await t.grab('D');
    await t.driveTo('g.landing(game.crane.has)[0]');
    await t.act();
    await t.until("game.model('D').place === 'tray'", 5);
    const landed = await t.get('game.time');
    check((await t.get("game.status(game.model('D'))")) === 'LOADING', 'D loads');
    await t.until("game.model('D').awake", 8);
    const loading = (await t.get('game.time')) - landed;
    check(loading > 1.8, `loading takes ${loading.toFixed(1)} s`);
    await t.until('!game.crane.busy', 3);
    await t.sleep('D');
    await t.sleep('C');
    await t.driveTo("game.model('B').mesh.position.x");
    await t.act();
    await t.until("game.model('B').rising", 3);
    const patted = await t.get('game.time');
    await t.until("game.model('B').awake", 5);
    const waking = (await t.get('game.time')) - patted;
    check(waking < loading * 0.7, `waking takes ${waking.toFixed(1)} s`);
    await t.until('!game.crane.busy', 3);
    t.noErrors();

    // A model patted to sleep while it answers drains first: the order in hand is served, one that comes
    // meanwhile gets a 503, and only then does the model fall asleep.
    await t.page.evaluate(() => {
      window.__seen.length = 0;
      window.__game.game.settings.serveTime = 6;
      window.__game.game.sendOrder('B');
    });
    await t.driveTo("game.model('B').mesh.position.x");
    await t.until("game.model('B').working === 1", 12);
    const { served, timedOut } = await t.get('({ ...game.tally })');
    await t.page.evaluate(() => window.__game.game.sendOrder('B'));
    await t.act();
    check(await t.until("game.model('B').draining", 3), 'the claw rests on a busy model');
    await t.adv(0.3);
    check((await t.get('g.G.said')).startsWith('B finishes'), 'and the foreman says why it waits');
    check(await t.until('game.tally.timedOut === ' + (timedOut + 1), 4), 'a new order: 503');
    await t.adv(0.3);
    await t.shot('5-draining');
    check(
      await t.get("game.model('B').awake && game.model('B').working === 1"),
      'while B goes on answering',
    );
    check(await t.until("game.model('B').asleep", 10), 'then it falls asleep');
    check((await t.get('game.tally.served')) === served + 1, 'with its order served');
    check(
      (await t.get('window.__seen.join()')) === 'draining:B,orderRefused:B,orderServed:B,slept:B',
      'in that order: drain, refuse, serve, sleep',
    );
    check((await t.get('game.fumbles')) === 1, 'and it is no fumble');
    await t.until('!game.crane.busy', 3);
    await t.page.evaluate(() => window.__game.game.sendOrder('B'));
    check(await t.until("game.parked('B').length === 1", 5), 'asleep: the next order parks');

    // The busiest HUD there can be.
    await t.page.evaluate(() => {
      for (let i = 0; i < 30; i++) window.__game.game.sendOrder('P');
    });
    await t.until('game.parked().length === 31', 30);
    await t.shot('6-crowd');
    await tidy(t, size.join('x'));
    const [tickets, more] = await t.page.evaluate(() => {
      const all = [...document.querySelectorAll('.ticket')];
      return [all.length, Number(all[all.length - 1].textContent)];
    });
    check(tickets - 1 + more === 31, `tickets: ${tickets - 1} shown and +${more}`);
    check((await t.page.locator('#quest li:visible').count()) === 1, 'one quest on a small screen');
    check((await t.page.locator('#qn').textContent()) === '1 / 1', 'with its number');
    check((await t.page.locator('#keys').isVisible()) === false, 'no key legend on a touch screen');
    await pages(t, 45);
    await t.shot('6-long-line');

    // The way out: two taps.
    await t.page.tap('#menu');
    await t.adv(0.1);
    check((await t.get('game.mode')) !== 'title', 'one tap on the menu button only asks');
    await t.shot('7-leave');
    await t.adv(3.2);
    await t.page.tap('#menu');
    await t.adv(0.1);
    check((await t.get('game.mode')) !== 'title', 'and the question lapses');
    await t.page.tap('#menu');
    await t.adv(0.1);
    check(
      (await t.page.isVisible('#title')) && !(await t.page.isVisible('#hud')),
      'two taps go back to the shift select',
    );
    await t.adv(3);
    check(
      (await t.get('game.mode')) === 'title' && (await t.get('game.orders.length')) === 0,
      'and the shift is over for good',
    );
    t.noErrors();
    if (size === PORTRAIT) {
      await t.close();
      continue;
    }
    await begin(t, 40);
    await t.page.evaluate(() => window.__game.game.schedule([]));
    await t.walkTo('console');
    await t.act();
    await t.sleep('B');
    await t.wake('C');

    // Sizes: the mesh and the ledger follow, and neighbours slide up.
    await t.adv(2);
    const before = await t.get("game.model('P').mesh.position.x");
    await t.page.evaluate(() => window.__game.game.setSize('E', 2));
    await t.adv(3);
    check((await t.get('game.used()')) === 15.6, 'a smaller size counts in the ledger');
    check(
      Math.abs(before - 0.6 - (await t.get("game.model('P').mesh.position.x"))) < 0.02,
      'and the neighbour slides up',
    );

    // Someone else at the crane: a pilot that deploys D, with the servo on.
    await t.page.evaluate(() => {
      const g = window.__game;
      const { crane, model } = g.game;
      crane.servo = true;
      crane.pilot = () => {
        const d = model('D');
        if (d.place === 'shelf') return { x: d.berth, act: true, over: g.blueprint('D') };
        if (crane.has === d) return { x: g.landing(d)[0], act: true };
        return null;
      };
    });
    await t.adv(0.1);
    check((await t.get('game.mode')) === 'walk', 'a pilot takes the console from the player');
    check(await t.until("game.model('D').awake", 9), 'and deploys D by itself');
    check((await t.get('g.crane.th')) === 0, 'without any swing');

    // What only a level that asks for it gets: a second instance, and lifting one out of the tray.
    await t.page.evaluate(() => {
      const { game, crane } = window.__game;
      crane.pilot = null;
      game.sfx.ok();
    });
    await t.adv(0.1);
    await t.walkTo('console');
    await t.act();
    await t.sleep('D');
    await t.driveTo("game.model('P').berth");
    check((await t.get('g.prompt()')) === null, 'one instance per model by default');
    await t.page.evaluate(() => {
      Object.assign(window.__game.game.settings, { copies: 2, lift: (m) => m.id === 'P' });
    });
    await t.adv(0.1);
    check(await t.get("g.prompt().label === 'Grab'"), 'copies: 2 allows another');
    await t.act();
    await t.until('game.crane.has && !game.crane.busy', 5);
    await t.driveTo('g.landing(game.crane.has)[0] + 0.1');
    await t.act();
    check(
      await t.until("game.instances.filter((m) => m.id === 'P' && m.deployed).length === 2", 5),
      'two instances of P in the tray',
    );
    check(
      (await t.get("game.instances.filter((m) => m.id === 'P').map((m) => m.key).join()")) ===
        'P,P#2',
      'each with its own key',
    );
    check(await t.until("game.model('P').key === 'P#2'", 8), 'the one that is awake answers');
    await t.until('!game.crane.busy', 3);
    await t.driveTo("game.instances.find((m) => m.key === 'P').mesh.position.x");
    check((await t.get('g.prompt().label')) === 'Lift', 'lift: the sleeper may leave the tray');
    await t.act();
    await t.until('game.crane.has && !game.crane.busy', 5);
    check(
      await t.get(
        "game.crane.has.key === 'P' && game.crane.has.deployed && game.packed.length === 5",
      ),
      'it is on the crane, still an instance',
    );
    await t.shot('8-lifted');
    await t.driveTo("game.model('P').berth");
    await t.act();
    await t.until('!game.crane.has && !game.crane.busy', 5);
    check(
      (await t.get("game.instances.filter((m) => m.id === 'P' && m.deployed).length")) === 1,
      'set down on its berth it is unloaded, and the other stays',
    );
    t.noErrors();
    await t.close();
  }

  // Shifts abandoned half-way leave nothing behind for the next one.
  const n = await open(DESKTOP, 'engine-next');
  const first = () =>
    n.get(`(() => {
      g.begin(1, false);
      const { pilot, servo, haste, has, busy, x } = game.crane;
      return JSON.stringify([
        { pilot, servo, haste, has, busy, x },
        game.settings, game.framing, game.gauge.text, game.data, game.tally, game.stage.children.length,
        game.models.map((m) => [m.id, m.size, m.shown, m.place, m.draining, m.mesh.children.length]),
        game.hasRoom({ size: 25 }), ['valve', 'switch', 'terminal'].map((s) => !!g.spot(s)),
        g.route([0.4, 6], [11, 1]), game.ordersLeft(), game.carrying(),
      ]);
    })()`);
  const clean = await first();
  for (const [id, seconds] of [
    [7, 30],
    [8, 25],
    [6, 45],
    [5, 30],
    [3, 25],
    [1, 6],
  ]) {
    await n.page.evaluate((i) => window.__game.begin(i, true), id);
    await n.adv(seconds);
    check((await first()) === clean, `nothing of Shift ${id} is left in the next one`);
  }
  n.noErrors();
  await n.close();

  const d = await open(DESKTOP, 'engine-desktop');
  await titleCard(d, DESKTOP, false);
  await d.shot('0-title');
  await begin(d, 40);
  await d.adv(8);
  await d.shot('1-on-foot');
  await tidy(d, DESKTOP.join('x') + ', on foot');
  const legend = () =>
    d.page
      .locator('#keys')
      .innerText()
      .then((s) => s.replace(/\s+/g, ' '));
  check(
    (await legend()) === 'W A S D Move Look E or Act',
    'the legend shows the keys to walk with',
  );
  await d.walkTo('console');
  await d.act();
  await d.until('!game.crane.busy', 5);
  await d.page.evaluate(() => {
    for (let i = 0; i < 30; i++) window.__game.game.sendOrder('D');
  });
  await d.until('game.parked().length > 30', 30);
  await d.page.evaluate(() =>
    window.__game.game.fumble(
      'This one is as long as the lines of a shift get, which is some hundred and sixty letters, so that the panel is seen as tall as it will ever be while anyone plays.',
    ),
  );
  await d.adv(5);
  await d.shot('2-at-the-crane');
  await tidy(d, DESKTOP.join('x') + ', at the crane');
  check((await legend()) === 'A D Drive E Act Q Step back', 'and at the crane those of the crane');
  await pages(d, 60);
  await d.back();
  await d.adv(0.1);
  check((await legend()).startsWith('W A S D'), 'and back');
  await d.page.keyboard.press('Escape');
  await d.adv(0.1);
  await d.page.keyboard.press('Escape');
  await d.adv(0.1);
  check((await d.get('game.mode')) === 'title', 'on a desktop, Esc twice leaves the shift');
  check(!(await d.page.isVisible('#keys')), 'and takes the legend with it');
  d.noErrors();
  await d.close();

  await secondTray();
  await otherSizes();
  await followCamera();
  await sounds();

  // Two trays, a second instance, the way out of a tray, and the rules of the rebalancer (ADR-045).
  async function secondTray() {
    console.log('Engine: a second tray and the rebalancer');
    const t = await open(DESKTOP, 'engine-trays');
    // Puts models of given sizes on the trays, with a rebalancer over them that is asked, not run.
    const scene = (cast, options = {}) =>
      t.page.evaluate(
        async ([list, opts]) => {
          const { rebalancer } = await import('/src/engine/rebalancer.js');
          const seen = (window.__seen = []);
          const note = (e) => seen.push(e.type);
          const names = 'episodeOpened episodeClosed recommended recommendationExpired cutOver';
          const more = ' moveApplied modeChanged slept removed bonk';
          window.__game.begin(
            {
              id: 99,
              title: 'Two trays',
              blurb: '',
              trays: 2,
              cast: list,
              engines: ['vLLM', 'MLServer'],
              settings: { copies: 2 },
              setup: (game) => {
                game.data.reb = rebalancer(game, {
                  mode: 'advisory',
                  debounce: 1,
                  minActive: 0,
                  ...opts,
                });
              },
              tick: (dt, game) => game.data.reb.step(dt),
              on: Object.fromEntries((names + more).split(' ').map((n) => [n, note])),
              steps: [{ quest: 'Test', say: 'Two trays.', done: () => false }],
              end: () => ({ text: '', tiles: [], rows: [] }),
            },
            false,
          );
        },
        [cast, options],
      );
    const at = (id, size, tray, askedAgo) => ({ id, at: 'tray', size, tray, askedAgo });
    const pick = (n) =>
      t.get(`(() => {
        const p = game.data.reb.choose(${n});
        return p && p.m.id + p.to;
      })()`);

    // Which model moves. 24 GB, release mark 16.8.
    await scene([at('B', 12, 0), at('C', 6, 0), at('D', 5, 0)]);
    check((await pick(0)) === 'B1', 'excess 6.2: only B (12) is enough');
    await scene([at('B', 9, 0), at('C', 5, 0), at('D', 6, 0)]);
    check((await pick(0)) === 'C1', 'excess 3.2: the smallest that is enough goes, C (5)');
    await scene([at('B', 9, 0), at('C', 5.2, 0, 3), at('D', 5.5, 0, 60)]);
    check((await pick(0)) === 'D1', 'within 10% of each other: the one asked for longest ago');
    await scene([at('B', 12, 0), at('C', 6, 0), at('D', 5, 0), at('E', 8, 1)]);
    check((await pick(0)) === 'C1', 'B would lift GPU 1 over 70%: the largest that can be placed');
    await scene([at('B', 12, 0), at('C', 6, 0), at('D', 4, 0), at('E', 17, 1)]);
    check((await pick(0)) === null, 'no tray can take the full declared size: nothing is chosen');
    await t.adv(5);
    check(
      (await t.get('window.__seen.join()')) === 'episodeOpened' &&
        (await t.get('game.models.every((m) => m.awake)')),
      'the episode opens, and nobody is moved, stopped or put to sleep for want of a target',
    );
    await scene([at('B', 22, 0), at('E', 2, 1)]);
    await t.adv(5);
    check((await t.get('window.__seen.length')) === 0, 'a tray with one tenant is left alone');

    // The modes.
    const full = [at('B', 10, 0), at('D', 5, 0), at('C', 6, 0), at('P', 2, 1)];
    await scene(full, { mode: 'off' });
    await t.adv(5);
    check((await t.get('window.__seen.length')) === 0, 'off: nothing is tracked');
    await t.page.evaluate(() => window.__game.game.data.reb.setMode('advisory'));
    await t.adv(0.6);
    check((await t.get('game.data.reb.episodes[0]')) === null, 'advisory: not before the debounce');
    await t.adv(3);
    check(
      (await t.get('window.__seen.join()')) === 'modeChanged,episodeOpened,recommended',
      'then one episode and one recommendation',
    );
    await t.adv(5);
    check((await t.get('window.__seen.length')) === 3, 'which waits for someone to apply it');
    await t.page.evaluate(() => window.__game.game.setSize('B', 5));
    await t.adv(1);
    check(
      (await t.get('window.__seen.slice(3).join()')) === 'episodeClosed,recommendationExpired',
      'it lapses when the pressure goes away',
    );
    await t.page.evaluate(() => window.__game.game.setSize('B', 10));
    await t.adv(3);
    check((await t.get('game.data.reb.rec.model')) === 'D', 'and comes back with it');

    // The same proposal, carried out by itself.
    await t.page.evaluate(() => {
      window.__seen.length = 0;
      window.__game.game.data.reb.setMode('automatic');
    });
    check(await t.until('game.data.reb.done.length === 1', 40), 'automatic: it is carried out');
    await t.adv(1);
    check(
      (await t.get('window.__seen.join()')) ===
        'modeChanged,cutOver,episodeClosed,removed,moveApplied',
      'replacement, cut-over, removal: nobody sleeps and nothing bumps',
    );
    check(
      (await t.get(
        'game.packedOn(0).map((m) => m.id).join() + game.packedOn(1).map((m) => m.id).join()',
      )) === 'B,CP,D',
      'and D has changed trays',
    );
    await t.page.evaluate(() => window.__game.game.setSize('B', 15));
    await t.until('!!game.data.reb.rec', 5);
    check((await t.get('game.data.reb.rec.model')) === 'C', 'a new episode: another model');
    await t.page.evaluate(() => {
      window.__game.game.data.reb.setMode('advisory');
      window.__game.game.data.reb.setMode('off');
    });
    check((await t.get('game.data.reb.rec')) === null, 'off again: the open proposal lapses');

    // Orders find the instance that serves, across both trays; per-tray room; walking round it all.
    await scene([
      at('B', 12, 0),
      { id: 'D' },
      at('E', 4, 1),
      { id: 'C', at: 'tray', tray: 1, asleep: true },
    ]);
    check(
      (await t.get('[game.used(0), game.used(1), game.free(1)].join()')) === '12,7.2,16.8',
      'each tray has its own ledger',
    );
    await t.page.evaluate(() => window.__game.game.sendOrder('E'));
    check(await t.until('game.tally.served === 1', 15), 'an order reaches GPU 1');
    check(await t.walkTo([-9, 5]), 'walk past both trays');
    check(await t.walkTo([24, 1]), 'to the far end of the wide room');
    check(await t.walkTo([0.6, -6]), 'and between the trays to the back');
    await t.shot('wide-room');
    await t.walkTo('console');
    await t.act();
    check(await t.wake('C'), 'the crane wakes a model on GPU 1');
    check((await t.get('g.prompt().label')) === 'Sleep', 'and offers no Remove for it');
    check((await t.grab('D')) && (await t.lower(1)), 'and lowers one there');
    check((await t.get("game.model('D').tray")) === 1, 'which is then on GPU 1');
    t.noErrors();

    // Back to one tray: the small room.
    await t.page.evaluate(() => window.__game.begin(1, false));
    check(!(await t.walkTo([20, 3])), 'the next shift has the small room again');
    await t.close();
  }

  // Between a phone and a desktop: a tablet both ways up, a small window with a keyboard.
  async function otherSizes() {
    for (const [size, name] of [
      [[1024, 768], 'tablet'],
      [[768, 1024], 'tablet-tall'],
    ]) {
      const t = await open(size, 'engine-' + name);
      await titleCard(t, size, true);
      await begin(t, 40);
      await t.until('game.parked().length === 4', 12);
      await t.walkTo('console');
      await t.act();
      await t.adv(1);
      await t.shot('at-the-crane');
      await tidy(t, size.join('x'));
      await t.close();
    }
    const w = await open(DESKTOP, 'engine-window');
    for (const size of [[820, 600], PHONE, PORTRAIT]) {
      await w.page.setViewportSize({ width: size[0], height: size[1] });
      await begin(w, 40);
      await w.adv(6);
      await w.shot(size.join('x'));
      await tidy(w, `a ${size.join('x')} window, on foot`);
      await w.walkTo('console');
      await w.act();
      await w.adv(1);
      await tidy(w, `a ${size.join('x')} window, at the crane`);
    }
    await w.close();
  }

  async function followCamera() {
    console.log('Engine: the follow camera');
    const f = await open(DESKTOP, 'engine-follow');
    const quiet = () =>
      f.page.evaluate(() => {
        window.__game.begin(
          {
            id: 99,
            title: 'Engine test',
            blurb: '',
            cast: [{ id: 'B' }],
            steps: [{ quest: 'Test', say: 'Follow me.', done: () => false }],
            end: () => ({ text: '', tiles: [], rows: [] }),
          },
          false,
        );
      });
    // Hold keys for a time. Gives the heading of the camera and how far it is from being behind the
    // worker, in degrees, and the largest step between two frames, in degrees.
    const hold = (codes, seconds) =>
      f.page.evaluate(
        ([held, n]) => {
          const g = window.__game;
          const deg = (a) => (Math.atan2(Math.sin(a), Math.cos(a)) * 180) / Math.PI;
          held.forEach((k) => (g.keys[k] = true));
          window.__skipRender = true;
          let jerk = 0;
          let last = g.G.yaw;
          for (let i = 0; i < Math.round(n * 30); i++) {
            g.frame(1 / 30);
            jerk = Math.max(jerk, Math.abs(deg(g.G.yaw - last)));
            last = g.G.yaw;
          }
          window.__skipRender = false;
          held.forEach((k) => (g.keys[k] = false));
          const p = g.player.position;
          const seen = Math.atan2(g.cam.position.x - p.x, g.cam.position.z - p.z);
          return {
            yaw: deg(g.G.yaw),
            off: Math.abs(deg(seen - g.player.rotation.y - Math.PI)),
            jerk,
            x: p.x,
            z: p.z,
          };
        },
        [codes, seconds],
      );
    // Set the worker down somewhere, at rest, the camera looking north.
    const put = async (x, z) => {
      await f.page.evaluate(([a, b]) => window.__game.player.position.set(a, 0, b), [x, z]);
      await f.adv(0.5);
      await f.page.evaluate(() => (window.__game.G.yaw = 0));
    };

    await quiet();
    check((await f.page.getAttribute('#follow', 'aria-pressed')) === 'false', 'it is off at first');
    const still = await hold(['KeyD'], 1);
    check(still.yaw === 0, 'and the camera keeps its heading');
    await quiet();
    await f.page.click('#follow');
    check(
      (await f.page.getAttribute('#follow', 'aria-pressed')) === 'true',
      'the button turns it on',
    );

    // Round a square, clockwise: along each side with W, round each corner with D.
    await put(-9, 2.8);
    let square = await hold(['KeyW'], 0.3);
    for (const [side, yaw, seconds] of [
      ['east', -90, 0.6],
      ['south', -180, 0.3],
      ['west', 90, 0.6],
      ['north', 0, 0.3],
    ]) {
      const left = () => ((((yaw - square.yaw) % 360) + 540) % 360) - 180; // degrees still to turn
      for (let i = 0; i < 90 && Math.abs(left()) > 24; i++) square = await hold(['KeyD'], 1 / 30);
      square = await hold(['KeyW'], seconds);
      await f.shot('heading-' + side);
      square = await hold(['KeyW'], 0.03);
      check(
        Math.abs(left()) < 12 && square.off < 12,
        `heading ${side}, the camera is behind him (${square.off.toFixed(0)}° off)`,
      );
    }

    check(Math.hypot(square.x + 9, square.z - 2.8) < 2.5, 'and he is back where he started');

    // Towards the camera, straight and at a slant.
    await quiet();
    await put(4, 4);
    const back = await hold(['KeyS'], 0.6);
    const slant = await hold(['KeyS', 'KeyA'], 0.6);
    const turned = Math.max(Math.abs(back.yaw), Math.abs(slant.yaw));
    check(turned < 0.5, 'walking towards the camera does not spin it');
    await put(4, 4);
    await hold(['KeyS'], 0.4);
    const about = await hold(['KeyW'], 0.5);
    check(Math.abs(about.yaw) < 0.5, 'nor does turning about');

    // Into the south wall sideways on, then letting go.
    await quiet();
    await put(0, 7);
    const run = await hold(['KeyW'], 0.3);
    await put(15.2, 2);
    await hold(['KeyD'], 0.6);
    const wall = await hold(['KeyD'], 1.5);
    check(wall.jerk < 0.1, 'pushing against a wall does not turn it');
    const rest = await hold([], 1);
    check(rest.jerk < 0.1 && run.jerk < 0.1, 'nor does standing still or walking straight on');
    await quiet();
    const curve = await hold(['KeyD'], 0.7);
    check(curve.yaw < -30 && curve.jerk < 5, 'it turns smoothly');
    const stop = await hold([], 1);
    check(
      curve.yaw - stop.yaw < 30 && stop.yaw <= curve.yaw,
      `and settles when he stops (${(curve.yaw - stop.yaw).toFixed(0)}° on)`,
    );

    // A look around with the mouse holds for a moment, then the camera comes back.
    await quiet();
    await hold(['KeyW'], 0.2);
    await f.page.mouse.move(600, 300);
    await f.page.mouse.down();
    await f.page.mouse.move(760, 300, { steps: 4 });
    await f.page.mouse.up();
    await f.page.evaluate(() => document.exitPointerLock());
    const looked = await hold([], 0.1);
    check(Math.abs(looked.yaw) > 15, 'the mouse still turns it');
    const kept = await hold(['KeyD'], 1);
    check(Math.abs(kept.yaw - looked.yaw) < 0.01, 'and is obeyed for a moment');
    const eased = await hold(['KeyD'], 1.5);
    check(Math.abs(eased.yaw - kept.yaw) > 30, 'before the camera follows again');

    // At the crane it does nothing.
    await quiet();
    await f.walkTo('console');
    await f.act();
    await f.until("game.mode === 'crane'", 2);
    const console0 = await f.get('g.G.yaw');
    await hold(['KeyD'], 1.5);
    await hold(['KeyA'], 1.5);
    check((await f.get('g.G.yaw')) === console0, 'at the crane it is off');
    await f.adv(3);
    const view = await f.get('[g.cam.position.x, g.cam.position.y, g.cam.position.z]');
    await f.page.click('#follow');
    await f.adv(1);
    const plain = await f.get('[g.cam.position.x, g.cam.position.y, g.cam.position.z]');
    check(Math.hypot(...view.map((v, i) => v - plain[i])) < 0.1, 'and the crane view is the same');
    await f.page.click('#follow');

    // The demo walks by the stick, which is relative to the camera.
    await f.page.evaluate(() => window.__game.begin(1, true));
    check(await f.until("game.mode === 'done'", 120), 'the demo finishes a shift with it on');
    check((await f.get('game.fumbles')) === 0, 'without a fumble');
    await f.page.reload();
    await f.page.waitForFunction(() => window.__game);
    check(await f.get('g.view.follow'), 'the choice outlives a reload');
    f.noErrors();
    await f.close();
  }

  // Nobody can hear anything here. A stand-in for the browser's audio, with a clock the test sets,
  // writes down what is booked and when.
  async function sounds() {
    console.log('Engine: music and effects (booked notes only: nothing is heard)');
    const m = await open(DESKTOP, 'engine-sound');
    const fake = () =>
      m.page.evaluate(() => {
        const log = (window.__audio = { now: 0, made: 0, sources: [] });
        const param = () => {
          const p = { value: 0 };
          for (const f of [
            'setValueAtTime',
            'linearRampToValueAtTime',
            'exponentialRampToValueAtTime',
          ])
            p[f] = (v) => (p.value = v);
          return p;
        };
        const node = (more) => ({
          connect() {},
          gain: param(),
          frequency: param(),
          detune: param(),
          Q: param(),
          ...more,
        });
        const source = () => {
          const s = node({
            start: (at = log.now) => (s.from = at),
            stop: (at = log.now) => (s.to = at),
          });
          log.sources.push(s);
          return s;
        };
        window.AudioContext = function () {
          log.made++;
          return {
            state: 'running',
            sampleRate: 8000,
            destination: {},
            get currentTime() {
              return log.now;
            },
            createGain: node,
            createBiquadFilter: node,
            createOscillator: source,
            createBufferSource: source,
            createBuffer: (c, n) => ({ getChannelData: () => new Array(n).fill(0) }),
          };
        };
      });
    await fake();
    const state = () =>
      m.page.evaluate(() => {
        const { now, made, sources } = window.__audio;
        const { on, playing, notes } = window.__game.music;
        return {
          made,
          on,
          playing,
          notes,
          count: sources.length,
          late: sources.filter((s) => s.from < now).length,
          sounding: sources.filter((s) => s.to === undefined || s.to > now + 0.06).length,
        };
      });
    // The real timer books the notes; the audio clock is ours.
    const clock = async (to) => {
      await m.page.evaluate((t) => (window.__audio.now = t), to);
      await m.page.waitForTimeout(260);
    };

    const tune = await m.get('g.music.bars.map((b) => [b.eighths, b.notes.length, !!b.chord])');
    check(
      tune.length === 32 && tune.every(([e, , chord]) => e === 6 && chord),
      'the tune has 32 bars of six eighths, each with its chord',
    );
    check((await state()).made === 0, 'no sound before the first click');
    check(
      (await m.page.getAttribute('#music', 'aria-pressed')) === 'true',
      'the music is on by default',
    );
    check((await m.page.getAttribute('#fx', 'aria-pressed')) === 'true', 'and so are the effects');
    await m.page.click('[data-shift="2"]');
    let s = await state();
    check(
      s.made === 1 && s.playing && s.notes > 0 && !s.late,
      'the first click books notes, all ahead',
    );
    const first = s.notes;

    // The clock runs, once with a hold-up longer than the lead.
    for (const to of [0.5, 1, 1.5, 2, 2.5, 3]) await clock(to);
    s = await state();
    check(s.notes > first, 'and more as the clock runs');
    const beats = await m.page.evaluate(() => {
      const claps = window.__audio.sources.filter((x) => x.buffer).map((x) => x.from);
      return claps.slice(1).map((x, i) => x - claps[i]);
    });
    check(
      beats.length > 1 && beats.every((b) => Math.abs(b - beats[0]) < 1e-9),
      `one clap every ${beats[0].toFixed(3)} s, without drift`,
    );
    const before = s.count;
    await clock(30);
    const fresh = await m.page.evaluate(
      (n) => window.__audio.sources.slice(n).map((x) => x.from),
      before,
    );
    check(
      fresh.length > 0 && fresh.length < 120 && fresh.every((x) => x >= 30),
      'after a hold-up it goes on from there, without a burst of late notes',
    );

    // Off: what is booked is withdrawn, and nothing more is. The effects still play.
    await m.page.click('#music');
    s = await state();
    check(!s.playing && s.sounding === 0, 'music off: silent at once');
    await clock(31);
    await clock(32);
    check((await state()).notes === s.notes, 'and no notes are booked');
    const effect = async () => {
      const n = (await state()).count;
      await m.page.evaluate(() => window.__game.game.sfx.ding());
      return (await state()).count - n;
    };
    check((await effect()) === 2, 'the effects still play');
    await m.page.click('#fx');
    check((await effect()) === 0, 'FX off: they do not');
    await m.page.click('#music');
    check((await state()).notes > s.notes, 'music on again: notes are booked');
    await m.page.evaluate(() => {
      window.__audio.now += 0.8; // the effect above is over
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new window.Event('visibilitychange'));
    });
    s = await state();
    check(!s.playing && s.sounding === 0, 'a hidden page is silent');
    await m.page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: false, configurable: true });
      document.dispatchEvent(new window.Event('visibilitychange'));
    });
    check((await state()).playing, 'and plays on when it is shown again');

    await m.page.click('#music');
    await m.page.reload();
    await m.page.waitForFunction(() => window.__game);
    await fake();
    await m.page.click('[data-shift="1"]');
    s = await state();
    check(!s.on && s.notes === 0, 'after a reload the music is still off, and nothing is booked');
    check((await effect()) === 0, 'and so are the effects');
    await m.page.click('#fx');
    check((await effect()) === 2, 'until they are switched on');
    m.noErrors();
    await m.close();
  }
}
