// Shift 2. Mistakes: P without MLServer, D before there is room, D on top of a neighbour.

export default async function ({ demo, play, check, PORTRAIT }) {
  await demo(2, {
    after: async (t) => {
      check((await t.get('game.tally.served')) === 1, 'the order for D is served');
      check((await t.get('game.used()')) === 22, '22 GB in the tray');
      check((await t.get("game.model('C').place")) === 'shelf', 'C sleeps on the shelf');
    },
  });

  const t = await play(2);
  check((await t.get('game.used()')) === 12, 'B starts awake in the tray');
  await t.shot('01-start');
  await t.walkTo('console');
  await t.act();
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
  check(await t.shelve(), 'D goes back to its berth');
  check((await t.get("game.status(game.model('D'))")) === 'NEW', 'D has still never run');

  await t.driveTo("game.model('B').mesh.position.x");
  await t.act();
  await t.until("game.model('B').place === 'crane' && !game.crane.busy", 6);
  await t.adv(1);
  await t.shot('06-lift-b');
  check(
    !(await t.get("game.model('B').awake")) && (await t.get('game.used()')) === 10,
    'lifting B out puts it to sleep and frees 12 GB',
  );
  check(
    Math.abs((await t.get("game.model('C').mesh.position.x")) - (-8 + 1.2)) < 0.05,
    'C slides up against the left edge',
  );
  await t.driveTo('game.model("C").berth');
  await t.act();
  await t.adv(0.2);
  check((await t.get('game.crane.has.id')) === 'B', "another model's berth is refused");
  check(await t.shelve(), 'B sleeps on its own berth');
  await t.shot('07-b-asleep');

  await t.adv(0.6);
  await t.grab('D');
  await t.driveTo('g.landing(game.crane.has)[0] - 1.2');
  await t.act();
  await t.until('!game.crane.busy', 3);
  check((await t.get('game.fumbles')) === 3, 'too far left: D lands on a neighbour');
  check(await t.lower(), 'D fits in the free stretch');
  await t.adv(1.5);
  await t.shot('08-order-for-d');
  check(await t.until("game.mode === 'done'", 25), 'the order for D is served, end card shown');
  check((await t.get('game.tally.served')) === 1, 'one order served');
  check((await t.get('game.used()')) === 18, 'C, P and D share the tray');
  await t.shot('09-end');
  check(!(await t.page.isVisible('#next')), 'no "Next" button: Shift 3 is not built');
  await t.page.click('#all');
  await t.adv(0.2);
  check((await t.page.locator('.shift .tick').count()) === 1, 'the shift select shows the tick');
  await t.shot('10-title');
  t.noErrors();
  await t.close();

  await demo(2, { size: PORTRAIT });
}
