// Shift 1. Mistakes: the MLServer crate, lowering B with no engine, lowering it on the rim.

export default async function ({ demo, play, check, PORTRAIT }) {
  await demo(1, {
    after: async (t) => {
      check((await t.get('game.tally.served')) === 1, 'one order served');
      check((await t.get('game.used()')) === 12, '12 GB in the tray');
    },
  });

  const t = await play(1);
  check(await t.walkTo('console'), 'walk to the crane console');
  await t.act();
  await t.adv(1);
  check(await t.grab('B'), 'the crane lifts a copy before the engine is in');
  check(
    await t.get("game.model('B').place === 'crane' && !game.model('B').deployed"),
    'which is not deployed: the board still says ON SHELF',
  );
  await t.driveTo(-4.4);
  await t.act();
  await t.until('!game.crane.busy', 3);
  check(
    (await t.get('game.fumbles')) === 1 && (await t.get('game.used()')) === 0,
    'but B bounces: no engine for it',
  );
  await t.adv(1);
  await t.shot('01-no-engine');
  await t.back();
  await t.adv(0.2);
  check((await t.get('game.mode')) === 'walk', 'Q steps back from the crane');

  check(await t.walkTo('crate:MLServer'), 'walk to the MLServer crate');
  await t.act();
  await t.adv(0.6);
  check((await t.get('game.carrying()')) === 'MLServer', 'pick up the wrong crate');
  await t.shot('02-wrong-crate');
  await t.walkTo('bay');
  await t.act();
  await t.adv(1.2);
  check(
    (await t.get('game.fumbles')) === 2 && !(await t.get("game.installed('MLServer')")),
    'the engine bay rejects it',
  );
  await t.walkTo('crate:vLLM');
  await t.act();
  await t.adv(0.5);
  await t.walkTo('bay');
  await t.act();
  await t.adv(1.5);
  check((await t.get("game.installed('vLLM')")) && (await t.get('game.step')) > 0, 'vLLM installs');
  await t.shot('03-installed');

  await t.walkTo('console');
  await t.act();
  await t.driveTo(-0.3);
  check(
    (await t.get('g.check(game.crane.has, g.loadX())')) === 'rim',
    'short of the tray: the rim',
  );
  await t.act();
  await t.adv(0.45);
  await t.shot('04-bonk');
  await t.adv(1.2);
  check(
    (await t.get('game.fumbles')) === 3 && (await t.get('game.crane.has.id')) === 'B',
    'lowering there bounces off the rim',
  );
  await t.driveTo('g.landing(game.crane.has)[1]');
  await t.shot('05-over-tray');
  await t.act();
  await t.adv(1.5);
  check((await t.get("game.status(game.model('B'))")) === 'LOADING', 'in the tray it loads');
  await t.shot('06-loading');
  check(await t.until("game.model('B').awake", 6), 'and is awake once it has loaded');
  await t.adv(3.2);
  await t.back();
  check(await t.walkTo('desk'), 'walk to the dispatch desk');
  await t.adv(0.3);
  await t.shot('07-desk');
  await t.act();
  await t.adv(1.9);
  check((await t.get('game.mode')) === 'cine', 'the camera follows the order');
  await t.shot('08-pipe');
  await t.adv(1.6);
  await t.shot('09-working');
  check(await t.until("game.mode === 'done'", 12), 'order served, end card shown');
  await t.shot('10-end');
  await t.page.click('#next');
  await t.adv(0.5);
  check((await t.get('game.models.length')) === 4, '"Next shift" starts Shift 2');
  t.noErrors();
  await t.close();

  await demo(1, { size: PORTRAIT });
}
