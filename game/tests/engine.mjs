// The parts of the engine a level can rely on, whether or not a built shift uses them yet: parking,
// one bell per model, release together, 503, the clocks, sizes that change, and the crane's hooks.

export default async function ({ open, check, PHONE, PORTRAIT }) {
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
          on: { orderParked: note, ordersReleased: note, orderServed: note, orderTimedOut: note },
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

  for (const size of [PHONE, PORTRAIT]) {
    const t = await open(size, size === PHONE ? 'engine-phone' : 'engine-portrait');
    await t.shot('0-title');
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
    if (size === PORTRAIT) {
      await t.close();
      continue;
    }

    // A model lifted out while it answers: its order goes back to the waiting room.
    await t.page.evaluate(() => window.__game.game.sendOrder('B'));
    await t.driveTo("game.model('B').mesh.position.x");
    await t.until("game.model('B').working === 1", 12);
    await t.act();
    await t.until("game.parked('B').length === 1", 8);
    check((await t.get("game.parked('B').length")) === 1, 'lifting a busy model parks its order');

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
}
