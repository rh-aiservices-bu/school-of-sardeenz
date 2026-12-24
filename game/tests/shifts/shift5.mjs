// Shift 5: the operator serves every order, in the demo and for a player who dawdles.

export default async function ({ open, demo, play, check, PORTRAIT }) {
  const allServed = async (t) => {
    const tally = await t.get('game.tally');
    console.log('       tally: ' + JSON.stringify(tally));
    check(tally.timedOut === 0, 'no order timed out');
    check(tally.served === 46, 'all 46 orders are served');
    check((await t.get('game.data.ticks')) === 3, 'the inspector ticked before, during and after');
  };
  await demo(5, {
    limit: 200,
    async after(t) {
      await allServed(t);
      const text = await t.page.locator('#end-text').textContent();
      check(text.includes('Shift 4 is the same rush by hand'), 'no saved tally: Shift 5 alone');
    },
  });

  const t = await play(5);
  await t.page.evaluate(() =>
    window.__game.game.save.set('tally:4', { served: 21, timedOut: 25, longestWait: 20 }),
  );
  await t.walkTo('console');
  await t.act();
  check((await t.get('game.mode')) === 'walk', 'the crane is not for the player today');
  await t.walkTo('terminal');
  await t.act();
  check(!(await t.get('game.data.asked')), 'the terminal is not open yet');
  await t.adv(10);
  check((await t.get('game.orders.length')) === 0, 'the rush waits for the switch');
  await t.walkTo('switch');
  await t.shot('01-switch');
  await t.act();
  await t.adv(1);
  await t.shot('02-pulled');
  check(await t.get('!!game.data.op && game.crane.servo'), 'the operator has the crane');

  check(await t.until("game.parked('D').length === 1", 12), 'an order for D parks');
  check(
    await t.until("game.crane.has && game.crane.has.id === 'C'", 6),
    'C, asked for longest ago, goes first',
  );
  check((await t.get('g.crane.th')) === 0, 'no swing');
  await t.shot('03-lru');
  check(await t.until("game.model('D').awake", 12), 'D wakes');
  check((await t.get('game.data.op.wakes')) === 1, 'one wake');
  check((await t.get('game.tally.parked')) >= 3, 'for several parked orders');

  // Take a long time to get to the terminal: orders for P only start once it is deployed.
  check(await t.until('game.step === 2', 30), 'the foreman asks for one more model');
  await t.adv(25);
  check((await t.get("game.status(game.model('P'))")) === 'NEW', 'P waits for the player');
  check(
    (await t.get("game.orders.some((o) => o.model === 'P')")) === false,
    'nobody asks for P yet',
  );
  await t.walkTo('terminal');
  await t.shot('04-terminal');
  await t.act();
  await t.adv(0.5);
  check(await t.get('game.data.asked'), 'the player asks for P');
  check(await t.until("game.model('P').awake", 30), 'the operator finds the room');
  await t.adv(1);
  await t.shot('05-p-awake');
  await t.walkTo([-3.4, 1.2]);
  await t.shot('06-watch');
  check(await t.until('game.step === 4', 120), 'every order is finished');
  await t.adv(4);
  await t.shot('07-inspector');
  check(await t.until("game.mode === 'done'", 15), 'the end card is shown');
  await allServed(t);
  check((await t.get('game.fumbles')) === 0, 'the operator never bounces a model');
  const tiles = await t.page.locator('#score').textContent();
  check(
    tiles.includes('21 → 46') && tiles.includes('25 → 0'),
    'beside the Shift 4 tally: ' + tiles,
  );
  await t.shot('08-end');
  t.noErrors();
  await t.close();

  await demo(5, { size: PORTRAIT, limit: 200, after: allServed });

  // However late or early the player asks for P, nobody is turned away.
  console.log('Shift 5: P asked for at different moments');
  for (const wait of [0, 4, 8, 12, 16, 35, 80]) {
    const w = await open([844, 390], 's5-late');
    await w.page.evaluate(() => window.__game.begin(5, false));
    await w.page.evaluate(() => window.__game.spot('switch').act());
    await w.until('game.step === 2', 40);
    await w.adv(wait);
    await w.page.evaluate(() => window.__game.spot('terminal').act());
    await w.until("game.mode === 'done'", 160);
    const end = await w.get('({ mode: game.mode, ...game.tally })');
    check(
      end.mode === 'done' && end.timedOut === 0 && end.served === 46,
      `${wait} s after being told to: all served, longest wait ${end.longestWait.toFixed(1)} s`,
    );
    await w.close();
  }
}
