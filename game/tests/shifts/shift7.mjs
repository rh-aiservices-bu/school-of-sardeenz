// Shift 7. Mistakes: removing the old instance before there is a new one, lowering the replacement into
// the tray that is full, and leaving the recommendation until callers hang up.

const REB = 'game.data.reb';
const ON = (id, tray) => `game.instances.find((m) => m.id === '${id}' && m.tray === ${tray})`;

export default async function ({ open, demo, play, check, PORTRAIT }) {
  const smooth = async (t) => {
    const tally = await t.get('({ ...game.tally })');
    check(
      tally.timedOut === 0,
      `no order fails: ${tally.served} served, no 503, no 404, no hang-up`,
    );
    check(tally.parked === 0, 'and none had to wait: nobody was put to sleep');
    check(await t.get('game.models.every((m) => m.awake)'), 'all five models are awake at the end');
    check((await t.get(ON('D', 0))) === undefined, 'D is gone from GPU 0');
    check(await t.get(`${ON('D', 1)}.awake`), 'and serves on GPU 1');
    check((await t.get(`${REB}.ratio(0)`)) <= 0.7, 'GPU 0 is below the release mark');
    check((await t.get(`${REB}.done.length`)) === 1, 'one move');
  };
  await demo(7, { after: smooth });

  const t = await play(7);
  check(
    (await t.get('[game.used(0), game.used(1)].join()')) === '15.5,6',
    'GPU 0: 14 GB fixed and 1.5 preallocated. GPU 1: 6 GB',
  );
  check((await t.get(`${REB}.mode`)) === 'advisory', 'the mode is advisory');
  await t.adv(4);
  await t.shot('01-start');
  check(await t.until(`${REB}.ratio(0) >= 0.8`, 20), 'GPU 0 reaches 80%');
  check((await t.get(`${REB}.rec`)) === null, 'and nothing is recommended at once');
  check(await t.until(`!!${REB}.rec`, 12), 'after a while there is a recommendation');
  const rec = await t.get(
    `(({ model, from, to, status }) => [model, from, to, status].join())(${REB}.rec)`,
  );
  check(rec === 'D,0,1,proposed', 'move D from GPU 0 to GPU 1');
  const rule = await t.get(`(() => {
    const excess = game.used(0) - 0.7 * 24;
    const size = (id) => game.model(id).size;
    return size('C') < excess && size('D') >= excess && size('B') > size('D');
  })()`);
  check(rule, 'C is too small to be enough, D is, and B is larger');
  await t.adv(1.5);
  await t.shot('02-recommended');
  check(await t.until("game.mode === 'walk'", 8), 'the player has the floor again');

  // Mistake 1: the old one first.
  await t.walkTo('console');
  await t.act();
  await t.driveTo(`${ON('D', 0)}.mesh.position.x`);
  check(
    (await t.get('g.prompt().label')) === 'Remove',
    'over the D of GPU 0 the button says Remove',
  );
  await t.act();
  check(await t.until('game.fumbles === 1', 4), 'but the claw will not take it');
  await t.adv(0.5);
  await t.shot('03-not-yet');
  check((await t.get('g.G.said')).includes('no request may be dropped'), 'the foreman says why');
  await t.until('!game.crane.busy', 3);
  check(await t.get(`${ON('D', 0)}.awake`), 'D serves on');
  await t.driveTo("game.model('C').mesh.position.x");
  check((await t.get('g.prompt().label')) === 'Sleep', 'over C it does not say Remove');

  // Mistake 2: the replacement into the full tray.
  check(await t.grab('D'), 'grab a second D');
  check((await t.get(`${REB}.rec.status`)) === 'applying', 'the recommendation is being applied');
  await t.driveTo(-1.6);
  await t.act();
  check(await t.until('game.fumbles === 2', 4), 'GPU 0 does not take it');
  await t.adv(0.5);
  await t.shot('04-full-tray');
  check((await t.get('g.G.said')).startsWith('Not into GPU 0'), 'the foreman says where it goes');

  // Mistake 3: leave it hanging.
  check(await t.until('game.tally.timedOut > 0', 120), 'left alone, a caller hangs up');
  await t.adv(0.3);
  await t.shot('05-late');
  check((await t.get('game.fumbles')) === 3, 'which is a fumble');
  await t.adv(10);
  check((await t.get('game.fumbles')) === 3, 'one, however many hang up');
  check(await t.get('game.models.every((m) => m.awake)'), 'and Sardeenz stops nobody for it');

  // The right way.
  check(await t.lower(1), 'the second D goes into GPU 1');
  check(
    await t.get(`${ON('D', 0)}.replaced && game.model('D').tray === 1`),
    'the route flips to it',
  );
  check(
    (await t.get(`game.status(${ON('D', 0)})`)) === 'DRAINING',
    'the board says the old one drains',
  );
  check(
    await t.until("game.orders.some((o) => o.model === 'D' && o.to && o.to.tray === 1)", 10),
    'the next order for D goes to GPU 1',
  );
  await t.shot('06-cut-over');
  await t.driveTo(`${ON('D', 0)}.mesh.position.x`);
  const inHand = await t.get(
    "game.orders.filter((o) => o.to && o.to.tray === 0 && o.model === 'D').length",
  );
  check(inHand > 0, `the old one still has ${inHand} orders in hand`);
  const late = await t.get('game.tally.timedOut');
  await t.act();
  check(await t.until(`${ON('D', 0)}.draining`, 4), 'the claw waits for them');
  await t.shot('07-draining');
  check(await t.until(`${REB}.done.length === 1`, 25), 'then it lifts the old one out');
  check(
    (await t.get('game.orders.filter((o) => o.to && !o.to.deployed).length')) === 0,
    'no order is left with it',
  );
  console.log(`       hung up during the drain: ${(await t.get('game.tally.timedOut')) - late}`);
  await t.shot('08-removed');
  check(await t.until(`!${REB}.episodes[0]`, 40), 'the episode closes');
  await t.shot('09-relief');
  check(await t.until("game.mode === 'done'", 60), 'the end card is shown');
  await t.shot('10-end');
  t.noErrors();
  await t.close();

  await demo(7, { size: PORTRAIT, after: smooth });

  // Someone who puts the busy ones to sleep instead still gets to the end.
  console.log('Shift 7: the wrong idea, sleep');
  for (const id of ['B', 'D']) {
    const w = await open([844, 390], 's7-sleep-' + id);
    await w.page.evaluate(() => window.__game.begin(7, false));
    await w.walkTo('console');
    await w.act();
    check(await w.sleep(id), `${id} is put to sleep before there is a recommendation`);
    check(await w.until('game.tally.timedOut > 0', 40), 'its orders give up');
    await w.shot('1-asleep');
    check(await w.wake(id), 'it wakes again');
    check(
      await w.until(`!!${REB}.rec`, 60),
      'the pressure comes back, and the recommendation with it',
    );
    const [model, to] = await w.get(`[${REB}.rec.model, ${REB}.rec.to]`);
    check(await w.grab(model), 'grab ' + model);
    check(await w.lower(to), 'lower it into GPU ' + to);
    check(await w.remove(model, 0), 'remove the old one');
    check(await w.until("game.mode === 'done'", 90), 'the end card is shown');
    w.noErrors();
    await w.close();
  }
}
