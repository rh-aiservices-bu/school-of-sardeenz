// Shift 2. Mistakes: P without MLServer, D before there is room, C put to sleep when that is not
// enough, D on top of a neighbour, and a sleeper patted awake without the room.

export default async function ({ demo, play, check, PORTRAIT }) {
  await demo(2, {
    after: async (t) => {
      check((await t.get('game.tally.served')) === 1, 'the order for D is served');
      check((await t.get('game.used()')) === 22.8, '22.8 GB in the tray');
      check((await t.get("game.model('B').asleep")) === true, 'B sleeps in it');
    },
  });

  const t = await play(2);
  check((await t.get('game.used()')) === 12, 'B starts awake in the tray');
  check(
    (await t.get('game.models.map((m) => game.status(m)).join()')) ===
      'AWAKE,ON SHELF,ON SHELF,ON SHELF',
    'the others are only on the shelf',
  );
  await t.shot('01-start');
  await t.walkTo('console');
  await t.act();
  await t.driveTo("game.model('B').berth");
  check((await t.get('g.prompt()')) === null, 'B is deployed: its blueprint offers no Grab');
  await t.act();
  await t.adv(0.2);
  check(!(await t.get('game.crane.busy')), 'and the button does nothing there');
  await t.grab('C');
  await t.shot('02-carry-c');
  check(await t.lower(), 'C packs beside B');
  check((await t.get('game.used()')) === 20, '20 GB in use');

  await t.adv(0.5);
  check(await t.grab('P'), 'grab the prawn');
  await t.driveTo('g.landing(game.crane.has)[0]');
  await t.act();
  await t.until('!game.crane.busy', 3);
  await t.adv(0.6);
  await t.shot('03-p-no-engine');
  check(
    (await t.get('game.fumbles')) === 1 && (await t.get('game.used()')) === 20,
    'P bounces: MLServer is not in the bay',
  );
  await t.back();
  await t.walkTo('crate:MLServer');
  await t.act();
  await t.adv(0.5);
  await t.walkTo('bay');
  await t.act();
  await t.adv(1.4);
  check(
    (await t.get("game.installed('MLServer')")) && (await t.get("game.installed('vLLM')")),
    'two engines side by side',
  );
  await t.shot('04-two-engines');
  await t.walkTo('console');
  await t.act();
  check(await t.lower(), 'now P goes in');
  check((await t.get('game.used()')) === 22, '22 GB in use');

  await t.adv(0.5);
  await t.grab('D');
  await t.driveTo(-1.4);
  await t.act();
  await t.adv(0.45);
  await t.shot('05-d-bounces');
  await t.until('!game.crane.busy', 3);
  await t.adv(2);
  check(
    (await t.get('game.fumbles')) === 2 && (await t.get('game.crane.has.id')) === 'D',
    'D does not fit: 2 GB free',
  );
  await t.driveTo("game.model('C').berth");
  await t.act();
  await t.adv(0.2);
  check((await t.get('game.crane.has.id')) === 'D', "another model's berth is refused");
  check(await t.shelve(), 'D goes back into its blueprint');
  check((await t.get("game.status(game.model('D'))")) === 'ON SHELF', 'D has still never run');

  check(await t.sleep('C'), 'pat C to sleep');
  check(
    (await t.get("game.model('C').place")) === 'tray' &&
      (await t.get("game.model('C').size")) === 3.2 &&
      (await t.get('game.free()')) === 6.8,
    'C stays in the tray, keeps 3.2 of its 8 GB, and 6.8 are free',
  );
  await t.adv(3);
  await t.shot('06-c-not-enough');
  const line = await t.page.locator('#line').textContent();
  check(line.includes('4.8 GB') && line.includes('1.2 short'), 'the foreman counts: ' + line);
  check((await t.get('game.step')) === 2, 'that is not enough for D');
  check(await t.sleep('B'), 'pat B to sleep as well');
  check((await t.get('game.free()')) === 14, 'B gives back 7.2: 14 GB free');
  await t.adv(1);
  check(
    Math.abs((await t.get("game.model('C').mesh.position.x")) - (-8 + 1.44 + 0.48)) < 0.05,
    'and C slides up against it',
  );
  check((await t.get('game.step')) === 3, 'now there is room');
  await t.shot('07-two-asleep');
  check(await t.wake('C'), 'C wakes again: there is room for that too');
  check((await t.get('game.free()')) === 9.2, '9.2 GB free');

  await t.grab('D');
  await t.driveTo('g.landing(game.crane.has)[0] - 1.2');
  await t.act();
  await t.until('!game.crane.busy', 3);
  check((await t.get('game.fumbles')) === 3, 'too far left: D lands on a neighbour');
  check(await t.lower(), 'D fits in the free stretch');
  check((await t.get('game.used()')) === 22.8, '22.8 of 24 GB');
  await t.shot('08-d-loaded');

  await t.driveTo("game.model('B').mesh.position.x");
  await t.act();
  await t.until('game.fumbles === 4', 3);
  await t.adv(0.1);
  await t.shot('09-no-room-to-wake');
  check(
    (await t.get("game.model('B').asleep && game.model('B').size")) === 4.8,
    'B needs 7.2 GB more and 1.2 are free: it bumps and stays asleep',
  );
  check((await t.get('g.G.said')).includes('6 short'), 'the foreman says how much is missing');
  await t.until("game.mode === 'cine'", 8);
  await t.adv(2);
  await t.shot('10-order-for-d');
  check(await t.until("game.mode === 'done'", 25), 'the order for D is served, end card shown');
  check((await t.get('game.tally.served')) === 1, 'one order served');
  await t.shot('11-end');
  check(await t.page.isVisible('#next'), 'the end card offers the next shift');
  await t.page.click('#all');
  await t.adv(0.2);
  check((await t.page.locator('.shift .tick').count()) === 1, 'the shift select shows the tick');
  await t.shot('12-title');
  t.noErrors();
  await t.close();

  // D put to sleep just before its order comes: the order parks, and the shift can still be finished.
  const late = await play(2);
  await late.walkTo('console');
  await late.act();
  await late.grab('C');
  await late.lower();
  await late.back();
  await late.walkTo('crate:MLServer');
  await late.act();
  await late.adv(0.5);
  await late.walkTo('bay');
  await late.act();
  await late.adv(1.4);
  await late.walkTo('console');
  await late.act();
  await late.grab('P');
  await late.lower();
  await late.sleep('C');
  await late.sleep('P');
  check((await late.get('game.free()')) === 8, 'C and P asleep free exactly 8 GB');
  await late.grab('D');
  check(await late.lower(), 'which is enough for D');
  check(await late.sleep('D'), 'D goes to sleep again');
  check(await late.until("game.parked('D').length === 1", 15), 'so its order parks');
  await late.until("game.mode === 'crane'", 3);
  check(await late.wake('D'), 'wake D');
  check(await late.until("game.mode === 'done'", 25), 'and the shift ends');
  late.noErrors();
  await late.close();

  await demo(2, { size: PORTRAIT });
}
