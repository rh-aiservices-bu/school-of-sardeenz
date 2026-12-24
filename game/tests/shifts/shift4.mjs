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
  check((await t.get('game.used()')) === 23.2, 'C and D awake, B, E and P asleep: 23.2 GB');
  await t.adv(3);
  check((await t.get('game.orders.length')) === 0, 'the rush waits for the player');
  await t.walkTo('console');
  await t.act();
  check(await t.until('game.step === 1', 2), 'taking the crane starts it');
  check(await t.until("game.parked('E').length === 1", 12), 'an order for E parks');
  await t.shot('01-e-parked');

  // On purpose: E before there is room.
  await t.driveTo("game.model('E').mesh.position.x");
  await t.act();
  check(await t.until('game.fumbles === 1', 4), 'E bumps: it needs 2.4 GB and 0.8 are free');
  await t.shot('02-bump');
  await t.until('!game.crane.busy', 3);
  // One proper swap.
  const old = await t.get('game.oldest().id');
  check(await t.sleep(old), `${old}, marked on the board, goes to sleep`);
  check((await t.get('game.free()')) === 5.6, '5.6 GB free');
  check(await t.wake('E'), 'E wakes');
  await t.adv(1);
  await t.shot('03-e-awake');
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
