// The parts of the engine a level can rely on, whether or not a built shift uses them yet: parking,
// one bell per model, release together, 503, draining, the clocks, sizes that change, the crane's hooks,
// the HUD on small screens and the way out of a shift.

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
            { id: 'C', isNew: false },
            { id: 'D', isNew: false },
            { id: 'P', isNew: false },
          ],
          engines: ['vLLM', 'MLServer'],
          settings: { patience: seconds, clocks: true, counters: true, tickets: true },
          on: {
            orderParked: note,
            ordersReleased: note,
            orderServed: note,
            orderTimedOut: note,
            orderRefused: note,
            draining: note,
            slept: note,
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

  // Nothing in the HUD covers anything else, and the crowd in the waiting room stays in two rows.
  const tidy = async (t, what) => {
    const clash = await t.page.evaluate(() => {
      const ids = ['quest', 'talk', 'counters', 'tickets', 'menu', 'mute', 'stick', 'back', 'act'];
      const boxes = ids
        .map((id) => [id, document.getElementById(id).getBoundingClientRect()])
        .filter(([, r]) => r.width && r.height);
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
      return out.join();
    });
    check(!clash, `${what}: the HUD keeps clear of itself` + (clash ? ': ' + clash : ''));
  };

  for (const size of [PHONE, PORTRAIT]) {
    const t = await open(size, size === PHONE ? 'engine-phone' : 'engine-portrait');
    await t.shot('0-title');
    for (const id of [1, 2, 3, 4, 5, 6]) {
      await t.page.click(`[data-shift="${id}"]`);
      const fits = await t.page.evaluate(() => {
        const card = document.getElementById('title');
        return card.scrollHeight <= window.innerHeight;
      });
      if (!fits) check(false, `the title card fits the screen with shift ${id} picked`);
    }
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
    await t.grab('C');
    await t.shot('2-tickets');
    check(await t.lower(), 'C wakes');
    check((await count(t, 'ordersReleased:C')) === 1, 'its orders are released together');
    await t.adv(1);
    await t.shot('3-released');
    check(await t.until('game.tally.served === 4', 15), 'all three are served');
    check((await t.get("game.parked('P').length")) === 1, 'the order for P still waits');
    check(await t.until('game.tally.timedOut === 1', 45), 'until its patience runs out');
    await t.adv(0.4);
    await t.shot('4-503');
    await t.adv(2);
    check((await t.get('game.orders.length')) === 0, 'and it leaves as a 503');
    check((await t.get('Math.round(game.tally.longestWait)')) === 40, 'longest wait: 40 s');
    await t.page.tap('#act');
    await t.adv(0.1);
    check(await t.get('game.crane.busy'), 'the round button acts');
    await t.until('!game.crane.busy', 5);
    await t.page.tap('#back');
    await t.adv(0.1);
    check((await t.get('game.mode')) === 'walk', 'the small button steps back');
    await t.walkTo('console');
    await t.act();
    check(await t.lower(), 'a load left hanging is still there on return');
    t.noErrors();

    // A model lifted out while it answers drains first: the order in hand is served, one that comes
    // meanwhile gets a 503, and only then does the model leave the tray.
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
    check(await t.until("game.model('B').draining", 3), 'the claw closes on a busy model');
    await t.adv(0.3);
    check((await t.get('g.G.said')).startsWith('B finishes'), 'and the foreman says why it waits');
    check(await t.until('game.tally.timedOut === ' + (timedOut + 1), 4), 'a new order: 503');
    await t.adv(0.3);
    await t.shot('5-draining');
    check(
      await t.get("game.model('B').awake && game.model('B').working === 1 && !game.crane.has"),
      'while B, still in the tray, goes on answering',
    );
    check(await t.until("game.crane.has && game.crane.has.id === 'B'", 10), 'then it is lifted');
    check((await t.get('game.tally.served')) === served + 1, 'with its order served');
    check(
      (await t.get('window.__seen.join()')) === 'draining:B,orderRefused:B,orderServed:B,slept:B',
      'in that order: drain, refuse, serve, sleep',
    );
    check((await t.get('game.fumbles')) === 0, 'and it is no fumble');
    await t.until('!game.crane.busy', 3);
    await t.page.evaluate(() => window.__game.game.sendOrder('B'));
    check(await t.until("game.parked('B').length === 1", 5), 'asleep: the next order parks');

    // The busiest HUD there can be.
    await t.page.evaluate(() => {
      for (let i = 0; i < 30; i++) window.__game.game.sendOrder('D');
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
    // A long line comes in pages of two lines, and none of it is lost.
    const pages = await t.page.evaluate(() => {
      const long = Array.from({ length: 45 }, (_, i) => 'word' + i).join(' ');
      const line = document.getElementById('line');
      const g = window.__game;
      g.game.say(long);
      window.__skipRender = true;
      const seen = new Set();
      let high = 0;
      for (let i = 0; i < 900; i++) {
        g.frame(1 / 30);
        high = Math.max(high, line.scrollHeight - line.clientHeight);
        line.textContent.split(' ').forEach((w) => seen.add(w));
      }
      window.__skipRender = false;
      return { all: long.split(' ').every((w) => seen.has(w)), high };
    });
    check(pages.all && pages.high <= 2, 'a long line from the foreman is shown in pages');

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
    await t.grab('C');
    await t.lower();
    check(await t.grab('B'), 'a new start, B on the crane');

    // Sizes: the mesh and the ledger follow, and neighbours slide up.
    await t.shelve();
    const before = await t.get("game.model('C').mesh.position.x");
    await t.page.evaluate(() => window.__game.game.setSize('E', 2));
    await t.adv(3);
    check((await t.get('game.used()')) === 10, 'a smaller size counts in the ledger');
    check(
      Math.abs(before - 0.6 - (await t.get("game.model('C').mesh.position.x"))) < 0.02,
      'and the neighbour slides up',
    );

    // Someone else at the crane: a pilot that wakes D, with the servo on.
    await t.page.evaluate(() => {
      const g = window.__game;
      const { crane, model } = g.game;
      crane.servo = true;
      crane.pilot = () => {
        const d = model('D');
        if (d.place === 'shelf') return { x: d.mesh.position.x, act: true };
        if (crane.has === d) return { x: g.landing(d)[0], act: true };
        return null;
      };
    });
    await t.adv(0.1);
    check((await t.get('game.mode')) === 'walk', 'a pilot takes the console from the player');
    check(await t.until("game.model('D').awake", 9), 'and wakes D by itself');
    check((await t.get('g.crane.th')) === 0, 'without any swing');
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
  await begin(d, 40);
  await d.adv(8);
  await tidy(d, DESKTOP.join('x'));
  await d.page.keyboard.press('Escape');
  await d.adv(0.1);
  await d.page.keyboard.press('Escape');
  await d.adv(0.1);
  check((await d.get('game.mode')) === 'title', 'on a desktop, Esc twice leaves the shift');
  d.noErrors();
  await d.close();
}
