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
