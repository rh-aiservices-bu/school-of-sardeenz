// Shift 6. Mistakes: D before the valve is open, and putting D to sleep in the middle of the rush to
// "make room". It finishes its orders first, but the ones still at the desk then have to park, and
// one of them gives up.

const cache = (id, part) => `game.data.cache.of('${id}').${part}`;
const ROOM = 'game.data.cache.room()';
const TOTAL = 'game.models.reduce((s, m) => s + (m.place === "tray" ? m.size : 0), 0)';

export default async function ({ demo, play, check, PORTRAIT }) {
  await demo(6, {
    after: async (t) => {
      check((await t.get('game.tally.served')) === 15, 'three orders for B and twelve in the rush');
      check((await t.get('game.tally.timedOut')) === 0, 'none timed out');
      check(await t.get('game.models.every((m) => m.awake)'), 'three models awake on one tray');
      const low = await t.get('game.data.cache.lowest');
      check(low < 1.5, `the rush brings room to grow near zero (${low.toFixed(2)} GB)`);
      check((await t.get(ROOM)) > 8, 'and it comes back');
    },
  });

  const t = await play(6);
  check((await t.get('game.used()')) === 20, 'B and C at their declared sizes: 20 GB');
  await t.shot('01-start');
  await t.walkTo('console');
  await t.act();
  check(await t.grab('D'), 'grab D before the valve is open');
  await t.driveTo(-1.4);
  await t.act();
  await t.adv(0.45);
  await t.until('!game.crane.busy', 3);
  await t.adv(2);
  await t.shot('02-d-bounces');
  check(
    (await t.get('game.fumbles')) === 1 && (await t.get('game.crane.has.id')) === 'D',
    'D bounces: 4 GB free, 8 declared',
  );
  await t.back();
  await t.walkTo('valve');
  await t.shot('03-at-the-valve');
  await t.act();
  await t.adv(1.2);
  await t.shot('04-valve-open');
  check(await t.get('game.data.cache.on'), 'the valve is open');
  check(
    (await t.get(cache('B', 'fixed'))) === 6 && (await t.get('game.used()')) === 11,
    'B and C slim to their fixed part and a little preallocated cache',
  );
  const before = await t.get(ROOM);
  await t.walkTo('console');
  await t.act();
  check(await t.lower(), 'now D fits');
  const after = await t.get(ROOM);
  check(after === before - 4.5, `adding D tightens room to grow (${before} to ${after} GB)`);
  check(
    (await t.get('game.models.reduce((s, m) => s + m.gb, 0)')) === 28,
    '28 GB declared on a 24 GB tray',
  );
  await t.adv(1);
  await t.shot('05-three-in-the-tray');

  check(await t.until(`${cache('B', 'used')} > 3.5`, 25), "B's cache grows with its orders");
  check((await t.get(ROOM)) < after - 3, 'room to grow tightens with traffic');
  check((await t.get(cache('C', 'used'))) === 0, "C's cache is its own and stays empty");
  await t.shot('06-b-swollen');
  check(await t.until('game.step === 3', 25), 'the orders are done and B is slim again');
  check((await t.get(ROOM)) > 8, 'room to grow comes back');

  await t.adv(1);
  await t.back();
  await t.walkTo('desk');
  await t.until("game.orders.some((o) => o.state === 'ready')", 10);
  await t.shot('07-at-the-desk');
  // As fast as the belt brings them.
  // All but the last two, for D and C: they come after the mistake below.
  for (let i = 0; i < 10; i++) {
    await t.until("game.orders.some((o) => o.state === 'ready')", 12);
    await t.act();
    await t.adv(0.1);
  }
  check(await t.until(`${ROOM} < 0.25`, 8), 'room to grow runs out');
  check((await t.get(TOTAL)) <= 24.001, 'the tray never holds more than 24 GB');
  const stuck = await t.get(TOTAL);
  await t.adv(0.6);
  check((await t.get(TOTAL)) <= stuck + 0.26, 'at zero room no cache grows');
  await t.shot('08-rush');
  check(await t.get('game.models.every((m) => m.awake)'), 'nobody is put to sleep by the pressure');

  await t.walkTo('console');
  await t.act();
  await t.driveTo("game.model('D').mesh.position.x");
  check((await t.get("game.model('D').working")) > 0, 'D is answering when the claw comes down');
  await t.act();
  check(await t.until("game.model('D').asleep", 25), 'D goes to sleep');
  check((await t.get("game.model('D').size")) === 1.6, 'it keeps 40% of its fixed 4 GB');
  check(
    (await t.get('game.tally.parked + game.tally.timedOut')) === 0,
    'its orders in hand were all served',
  );
  await t.until('!game.crane.busy', 3);
  await t.back();
  await t.walkTo('desk');
  await t.act();
  check(await t.until("game.parked('D').length === 1", 5), 'the next order for D parks');
  await t.shot('09-d-asleep');
  await t.until("game.orders.some((o) => o.state === 'ready')", 5);
  await t.act();
  check(await t.until('game.tally.timedOut === 1', 30), 'it gives up waiting');
  await t.adv(1);
  await t.shot('10-timed-out');
  check((await t.get('game.fumbles')) === 2, 'which counts as a fumble');
  await t.until('!game.parked().length', 15);
  check((await t.get('game.step')) === 3, 'the shift goes on');
  await t.walkTo('console');
  await t.act();
  check(await t.wake('D'), 'D wakes again');
  check(await t.until("game.mode === 'done'", 60), 'the end card is shown');
  await t.shot('11-end');
  t.noErrors();

  // The belts and the board leave with the shift.
  await t.page.evaluate(() => window.__game.begin(2, false));
  await t.adv(0.5);
  check((await t.get('game.used()')) === 12, 'the next shift starts rigid: B is 12 GB again');
  const extras = await t.get(
    "game.models.some((m) => m.mesh.children.some((c) => c.name === 'elastic'))",
  );
  check(!extras, 'and without a belt');
  await t.shot('12-shift-2-after');
  await t.close();

  await demo(6, { size: PORTRAIT });
}
