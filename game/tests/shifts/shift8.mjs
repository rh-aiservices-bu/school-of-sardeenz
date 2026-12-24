// Shift 8: the rebalancer makes two moves by itself, whatever the player does meanwhile.

const REB = 'game.data.reb';
const ON = (id, tray) => `game.instances.find((m) => m.id === '${id}' && m.tray === ${tray})`;

export default async function ({ open, demo, play, check, PORTRAIT }) {
  const served = async (t) => {
    const tally = await t.get('({ ...game.tally })');
    check(tally.timedOut === 0, `every order is served: ${tally.served}`);
    check(tally.parked === 0, 'none had to wait: nobody was put to sleep');
    check(await t.get('game.models.every((m) => m.awake)'), 'all five models are awake at the end');
    const moves = await t.get(`${REB}.done.map((r) => r.model + r.from + r.to).join()`);
    check(moves === 'D01,E10', 'D went to GPU 1, then E to GPU 0');
    check((await t.get('game.data.ticks')) === 3, 'the inspector ticked before, during and after');
  };
  await demo(8, { limit: 200, after: served });

  const t = await play(8);
  check((await t.get(`${REB}.mode`)) === 'off', 'the mode starts as off, the default');
  // Mistakes: the crane is not for the player, and nothing happens before the switch is turned.
  await t.walkTo('console');
  await t.act();
  check((await t.get('game.mode')) === 'walk', 'the crane is not for the player today');
  await t.adv(12);
  check((await t.get('game.step')) === 0, 'the shift waits for the switch');
  await t.walkTo('mode');
  await t.shot('01-switch');
  await t.act();
  await t.adv(0.6);
  check((await t.get(`${REB}.mode`)) === 'advisory', 'first pull: advisory');
  await t.shot('02-advisory');
  await t.act();
  await t.adv(1.5);
  check((await t.get(`${REB}.mode`)) === 'advisory', 'second pull: it asks');
  check((await t.get('g.prompt().label')) === 'Pull again', 'for a confirmation');
  await t.shot('03-sure');
  await t.act();
  await t.adv(0.6);
  check((await t.get(`${REB}.mode`)) === 'automatic', 'third pull: automatic');
  await t.shot('04-automatic');
  check((await t.get('g.prompt()')) === null, 'and there the switch stays');

  await t.walkTo([0.6, 4.4]);
  check(await t.until(`!!${REB}.episodes[0]`, 30), 'an episode opens on GPU 0');
  check(
    await t.until("game.crane.has && game.crane.has.id === 'D'", 12),
    'the crane fetches a second D',
  );
  check(await t.get(`${ON('D', 0)}.awake`), 'while the first one serves');
  await t.shot('05-replacement');
  check(await t.until(`${ON('D', 1)} && ${ON('D', 1)}.rising`, 12), 'it loads on GPU 1');
  check(
    !(await t.get(`${ON('D', 0)}.replaced`)),
    'and until it serves, the first keeps the traffic',
  );
  check(await t.until(`${ON('D', 0)}.replaced`, 6), 'then the traffic cuts over');
  await t.adv(1);
  await t.shot('06-cut-over');
  check(await t.until(`${REB}.done.length === 1`, 25), 'the old one drains and is removed');
  await t.shot('07-removed');
  check(await t.until('game.step === 2', 40), 'the pressure falls');
  check(await t.until(`!!${REB}.episodes[1]`, 40), 'a second episode opens, on GPU 1');
  await t.shot('08-second-episode');
  // Walk about: the moves do not need him.
  await t.walkTo([-9, 4.5]);
  await t.walkTo([14, 4.5]);
  check(await t.until(`${REB}.done.length === 2`, 40), 'E moves the other way');
  await t.shot('09-second-move');
  check(await t.until('game.step === 3', 60), 'all orders are done');
  await t.adv(4);
  await t.shot('10-inspector');
  check(await t.until("game.mode === 'done'", 15), 'the end card is shown');
  await t.shot('11-end');
  await served(t);
  check((await t.get('game.fumbles')) === 0, 'the servo crane never bounces a model');
  t.noErrors();
  await t.close();

  await demo(8, { size: PORTRAIT, limit: 200, after: served });

  // However long the player takes over each pull of the switch, the two moves are the same.
  console.log('Shift 8: the switch turned at different moments');
  for (const wait of [0, 1.7, 5, 9.3, 14, 40]) {
    const w = await open([844, 390], 's8-late');
    await w.page.evaluate(() => window.__game.begin(8, false));
    for (let i = 0; i < 3; i++) {
      await w.adv(wait);
      await w.page.evaluate(() => window.__game.spot('mode').act());
    }
    await w.until("game.mode === 'done'", 200);
    const end = await w.get(
      `({ mode: game.mode, ...game.tally, moves: ${REB}.done.map((r) => r.model + r.from + r.to).join() })`,
    );
    check(
      end.mode === 'done' && !end.timedOut && !end.parked && end.moves === 'D01,E10',
      `${wait} s before each pull: ${end.served} served, moves ${end.moves}`,
    );
    await w.close();
  }
}
