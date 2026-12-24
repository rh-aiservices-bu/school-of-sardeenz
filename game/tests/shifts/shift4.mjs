// Shift 4 is lost on purpose: the runs check that it ends, that the tally is read and kept, and that
// neither the demo nor a player who tries can serve everybody.

const TOTAL = 'game.tally.served + game.tally.timedOut';

export default async function ({ demo, play, check, PORTRAIT }) {
  const lost = async (t) => {
    const tally = await t.get('game.tally');
    console.log('       demo tally: ' + JSON.stringify(tally));
    check(tally.served >= 1, 'at least one order was served');
    check(tally.timedOut >= 1, 'at least one order timed out');
    check((await t.get(TOTAL)) === 46, 'every order is in the tally');
    check((await t.get("game.save.get('tally:4', null)")) === null, 'a demo leaves no tally');
  };
  await demo(4, { limit: 200, after: lost });

  const t = await play(4);
  check((await t.get('game.used()')) === 24, 'B, C and E fill the tray');
  await t.adv(3);
  check((await t.get('game.orders.length')) === 0, 'the rush waits for the player');
  await t.walkTo('console');
  await t.act();
  check(await t.until('game.step === 1', 2), 'taking the crane starts it');
  check(await t.until("game.parked('D').length === 1", 12), 'an order for D parks');
  await t.shot('01-d-parked');

  // On purpose: D before there is room.
  await t.grab('D');
  await t.driveTo(-4.4);
  await t.act();
  await t.adv(0.4);
  await t.shot('02-bonk');
  check(await t.until('game.fumbles === 1 && !game.crane.busy', 4), 'D bounces: the tray is full');
  await t.shelve();
  // One proper swap.
  check((await t.get('game.oldest().id')) === 'C', 'the board marks C');
  await t.grab('C');
  await t.shelve();
  check((await t.get('game.free()')) === 8, 'C sleeps, 8 GB free');
  await t.grab('D');
  check(await t.lower(), 'D wakes');
  await t.adv(1);
  await t.shot('03-d-awake');
  // Then do nothing: whoever is asleep is not served.
  check(await t.until('game.tally.timedOut >= 3', 60), 'orders time out while nobody works');
  await t.shot('04-behind');
  check(await t.until('game.step === 2', 90), 'the whistle blows once the floor is clear');
  check((await t.get('game.mode')) === 'walk', 'the player is taken off the crane');
  await t.adv(3.5);
  await t.shot('05-tally');
  const line = await t.page.locator('#line').textContent();
  const tally = await t.get('({ ...game.tally })');
  check(
    line.includes(`${tally.served} served`) && line.includes(`${tally.timedOut} timed out`),
    'the foreman reads the tally: ' + line,
  );
  check(line.includes('nobody can do this by hand'), 'and says the point plainly');
  check(await t.until("game.mode === 'done'", 15), 'the end card is shown');
  check(tally.served + tally.timedOut === 46, 'every order is in the tally');
  const kept = await t.get("game.save.get('tally:4', null)");
  check(
    !!kept && kept.served === tally.served && kept.timedOut === tally.timedOut,
    `the tally is kept for Shift 5: ${JSON.stringify(kept)}`,
  );
  const score = await t.page.locator('#score').textContent();
  check(/1fumble(?!s)/.test(score), 'one fumble is written as one: ' + score);
  await t.shot('06-end');
  t.noErrors();
  await t.close();

  await demo(4, { size: PORTRAIT, limit: 200, after: lost });
}
