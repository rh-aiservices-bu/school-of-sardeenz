// Shift 3. Mistakes: an order left to time out, and B put to sleep instead of D.

export default async function ({ demo, play, check, PORTRAIT }) {
  const rings = 'game.data.rings.join()';
  await demo(3, {
    limit: 200,
    after: async (t) => {
      check((await t.get(rings)) === 'C,D', 'one bell for C and one for all of D');
      check(
        (await t.get('JSON.stringify(game.data.releases)')) === '[["C",1],["D",3]]',
        'the three orders for D are released together',
      );
      check((await t.get('game.tally.timedOut')) === 0, 'nobody times out');
      check((await t.get("game.model('D').awake")) === true, 'D ends up awake');
      check((await t.get("game.model('C').place")) === 'shelf', 'C, then the idlest, sleeps');
      check((await t.get('game.used()')) === 22, 'B, D and P: 22 GB');
    },
  });

  const t = await play(3);
  const idle = () => t.until("game.mode !== 'cine'", 20);
  check((await t.get('game.used()')) === 22, 'B, D and P start awake: 22 GB');
  await t.shot('01-start');
  check(await t.until("game.parked('C').length === 1", 15), 'the order for C is parked');
  check((await t.get(rings)) === 'C', 'the bell rings');
  check((await t.get('game.oldest().id')) === 'D', 'D was asked for longest ago');
  await t.adv(1);
  await t.shot('02-parked');

  // Mistake 1: leave it waiting.
  check(await t.until('game.tally.timedOut === 1', 75), 'it gives up');
  await t.adv(0.3);
  await t.shot('03-503');
  check((await t.get('game.fumbles')) === 1, 'the 503 is a fumble');
  check(await t.until("game.parked('C').length === 1", 20), 'the caller tries again');
  check((await t.get(rings)) === 'C,C', 'and the bell rings for it');

  // Mistake 2: B, the busy one, goes to sleep.
  await idle();
  await t.walkTo('console');
  await t.act();
  check(await t.grab('B'), 'lift B');
  check(await t.shelve(), 'B to its berth');
  check(await t.until("game.parked('B').length >= 1", 20), 'an order for B parks at once');
  await t.adv(0.2);
  await t.shot('04-b-parked');
  check((await t.get('game.fumbles')) === 2, 'and that is a fumble');
  check((await t.get(rings)) === 'C,C,B', 'B gets its own bell');

  check(await t.grab('C'), 'grab C: there is room');
  check(await t.lower(), 'C wakes');
  await t.adv(0.5);
  await t.shot('05-c-released');
  check(await t.until('game.data.served.C === 1', 20), 'the order for C is served');
  await idle();
  check(await t.until('game.step === 3', 15), 'now B has to come back');
  await t.shot('06-recover');
  check(await t.grab('D'), 'lift D, the least recently used');
  check(await t.shelve(), 'D sleeps');
  check(await t.grab('B'), 'grab B');
  check(await t.lower(), 'B wakes');
  await idle();

  check(await t.until("game.step === 4 && game.parked('D').length === 3", 30), 'three D orders');
  check((await t.get(rings)) === 'C,C,B,D', 'one bell for all three');
  check((await t.get('game.oldest().id')) === 'C', 'now C is the least recently used');
  await idle();
  await t.adv(0.5);
  await t.shot('07-three-parked');
  if ((await t.get('game.mode')) === 'walk') {
    await t.walkTo('console');
    await t.act();
  }
  check(await t.grab('C'), 'lift C');
  check(await t.shelve(), 'C sleeps');
  check(await t.grab('D'), 'grab D');
  await t.shot('08-lower-d');
  check(await t.lower(), 'D wakes');
  await t.adv(0.6);
  await t.shot('09-released');
  await t.adv(1.4);
  await t.shot('10-in-the-pipe');
  check(
    (await t.get('JSON.stringify(game.data.releases.at(-1))')) === '["D",3]',
    'all three released together',
  );
  check(await t.until("game.mode === 'done'", 40), 'the end card is shown');
  check((await t.get('game.tally.timedOut')) === 1, 'one 503 in all');
  check((await t.get('game.fumbles')) === 2, 'two fumbles');
  await t.shot('11-end');
  t.noErrors();
  await t.close();

  // The order gives up while its model is already on the way in: the retry finds C awake.
  const late = await play(3);
  await late.until("game.parked('C').length === 1", 15);
  await late.until("game.mode === 'walk' && game.step === 1", 20);
  await late.walkTo('console');
  await late.act();
  await late.grab('D');
  await late.shelve();
  await late.grab('C');
  await late.driveTo('(g.landing(game.crane.has)[0] + g.landing(game.crane.has)[1]) / 2');
  await late.act();
  await late.until("game.model('C').place === 'tray'", 5);
  // Cut the order's patience short, so it expires during the wake.
  await late.get("(game.parked('C')[0].left = 0.1)");
  check(await late.until('game.tally.timedOut === 1', 3), 'an order expires while C wakes');
  check(await late.until('game.data.served.C === 1', 25), 'the retry is served by an awake C');
  check(await late.until('game.step === 4', 20), 'and the shift moves on');
  late.noErrors();
  await late.close();

  await demo(3, { size: PORTRAIT });
}
