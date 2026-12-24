# The engine: a level author's guide

A shift is one file in `src/levels/` that exports a plain object, plus one test file in
`tests/shifts/`. The engine owns everything else: the room, the crane, the ledger, the orders, the
camera, the HUD and the demo bot. If a level needs something the engine cannot do, add a small
general hook to it, never a special case for one shift.

Read [`DESIGN.md`](DESIGN.md) for what each shift must teach, and [`../AGENTS.md`](../AGENTS.md)
for the rules.

## Adding or changing a shift

All eight shifts are built. To change one, edit `src/levels/shiftN.js` and `tests/shifts/shiftN.mjs`.
Shifts 4 and 5 share `src/levels/rush.js`, so a change there changes both, and both tests count its
46 orders. Shifts 7 and 8 share `src/levels/pressure.js`, and Shifts 5 and 8 the inspector in
`src/levels/inspector.js`.

To add a ninth:

1. Write `src/levels/shift9.js`. A level without `steps` is shown as "Not built yet".
2. In `src/levels/index.js`, import it and add it to `LEVELS`.
3. Write `tests/shifts/shift9.mjs`. The runner finds it by its name.
4. In `tests/engine.mjs`, add 9 to the shifts whose title card must fit the screen.
5. Add its section, with its "Simplified" list, to [`DESIGN.md`](DESIGN.md).

## The shape of a level

```js
export default {
  id: 3, // the shift's number
  title: 'The parked order',
  blurb: 'One or two lines on the title card.',

  cast: [{ id: 'B', at: 'tray', askedAgo: 5 }, { id: 'C', at: 'tray', asleep: true }, { id: 'D' }],
  trays: 1, // 2 adds GPU 1 and makes the room 10 units wider
  engines: ['vLLM'], // in the bay at the start: 'vLLM', 'MLServer'
  settings: { patience: 40, clocks: true, counters: true, tickets: true },
  orders: [{ t: 4, model: 'B' }], // seconds from the start of the shift

  rejectEngine: (name, game) => null, // a line makes the bay refuse that engine (a fumble)
  setup(game) {}, // build props, add spots, set hooks; runs at the start of every play
  tick(dt, game) {}, // every frame, until the shift is over
  on: { orderParked(e, game) {} }, // event handlers for the whole shift

  steps: [/* see below */],
  end: (game) => ({ text, tiles, rows, title, note }), // see "The end card"
};
```

Only `id`, `title`, `blurb`, `cast`, `steps` and `end` are required.

**`cast`.** The models in this shift, always shown in the order B, C, D, E, P. Kind, engine and
declared size come from `CAST` in `src/engine/models.js` (B 12, C 8, D 8, E 4, P 2). Fields:

| Field      | Default           | Meaning                                                                                                                      |
| ---------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `at`       | `'shelf'`         | `'shelf'`: only its blueprint is there, it is not deployed. `'tray'`: deployed and awake, packed in cast order B, C, D, E, P |
| `asleep`   | `false`           | With `at: 'tray'`: it starts asleep, at 40% of its size                                                                      |
| `tray`     | `0`               | With `at: 'tray'` and two trays: which GPU it is on                                                                          |
| `askedAgo` | never             | Seconds since it was last asked for                                                                                          |
| `size`     | the declared size | What it needs awake                                                                                                          |

### Blueprints, instances and their states

Every model of the cast has a **blueprint** on its berth, see-through, for the whole shift: its
weights on disk. "Grab" lifts a copy off it. Lowered into the tray, the copy loads and is an
**instance**. "Set down" on its own berth dissolves a copy back into the blueprint. A blueprint whose
model is deployed is drawn fainter and offers no "Grab".

| State       | `status()` | Fields                                                 | Look                             |
| ----------- | ---------- | ------------------------------------------------------ | -------------------------------- |
| No instance | `ON SHELF` | `place: 'shelf'`, `deployed: false`                    | Nothing but the blueprint        |
| Carried     | `ON SHELF` | `place: 'crane'`, `deployed: false`                    | A second see-through fish        |
| Loading     | `LOADING`  | `place: 'tray'`, `deployed`, `rising`                  | Fills in, about 2 seconds        |
| Awake       | `AWAKE`    | `awake`; `working` orders in hand; `draining`          | The colours of its kind          |
| Asleep      | `ASLEEP`   | `asleep`; `size` is `kept`, 40% of `full`              | Small, grey, solid, eyes shut, Z |
| Waking      | `ASLEEP`   | `rising`; `size` is `full` again from the first moment | Grows back, about 1.2 seconds    |

With the servo on, loading takes half as long and waking 60%.

An instance has its own identity: `key` (`'B'`, a second one `'B#2'`) and `tray` (the number of the
GPU it is on, `null` when it is on none). `id` only names the model it runs. `game.instances` lists
them all; `game.model(id)` gives the one that stands for the model: the one that can serve, else the
one closest to it, else an idle record with `place: 'shelf'`. Orders remember the instance they went
to (`order.to`). An instance
whose model's orders go to another one has `replaced` set; the board then reads DRAINING.

**`settings`.** All optional. `game.settings` holds them during play and may be changed at any time.

| Setting       | Default | Meaning                                                                                                                                                                                                                                                                                                        |
| ------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handRouting` | `false` | The player pulls the desk lever for every order; no desk hand                                                                                                                                                                                                                                                  |
| `followLever` | `true`  | With `handRouting`: the camera follows each order the player sends                                                                                                                                                                                                                                             |
| `patience`    | `0`     | Seconds a parked order waits before it leaves as a `503`. 0 means for ever                                                                                                                                                                                                                                     |
| `serveTime`   | `2.1`   | Seconds a model works on one order, or `(model) => seconds`                                                                                                                                                                                                                                                    |
| `clocks`      | `false` | The board marks the awake model that was asked for longest ago                                                                                                                                                                                                                                                 |
| `counters`    | `false` | HUD: served, timed out, longest wait                                                                                                                                                                                                                                                                           |
| `tickets`     | `false` | HUD: one ticket per parked order, with its patience                                                                                                                                                                                                                                                            |
| `wideCrane`   | `false` | `true`: the crane view always shows the whole crane line. `'tray'`: the whole tray. Use it when there is no one place to go next                                                                                                                                                                               |
| `lift`        | `false` | Whether the crane may lift a deployed model out of the tray: a boolean or `(model) => bool`. Where it may, the button says "Lift" instead of "Sleep" or "Wake". It drains first, cannot serve on the crane, goes on as it was when lowered again, and is unloaded when set down on its berth. No shift uses it |
| `copies`      | `1`     | How many instances one model may have, or `(id) => number`. With more, "Grab" stays available for a deployed model                                                                                                                                                                                             |
| `remove`      | `null`  | `(instance) => bool`: over which instances the button reads "Remove" even though they are not `replaced`. There it is refused (`bonk` with `'traffic'`). A `replaced` one always offers "Remove"                                                                                                               |
| `hangUp`      | `0`     | Seconds a caller waits for the answer of a model that works on its order. After that the order leaves as "late" (`orderTimedOut`). 0 means for ever                                                                                                                                                            |

`patience` is read when an order arrives, so changing it affects later orders only. Changing
`handRouting` during a shift does not hide or show the desk hand: set `deskHand.visible` (from
`src/engine/player.js`) as Shift 6 does.

## Steps

A level is a list of steps, played in order. Each step waits for one thing.

| Field    | Type                                  | Meaning                                                                      |
| -------- | ------------------------------------- | ---------------------------------------------------------------------------- |
| `quest`  | text                                  | Opens a line in the quest list. A step without one belongs to the line above |
| `say`    | text or `(game) => text`              | The foreman's line when the step starts                                      |
| `enter`  | `(game) => void`                      | Runs when the step starts, after `say`                                       |
| `on`     | `{ eventName(e, game) {} }`           | Handlers while this step is current; they run after the level's own `on`     |
| `done`   | `(game) => bool`                      | Checked every frame                                                          |
| `doneOn` | `'event'` or `{ type, field: value }` | Done when a matching event happens                                           |
| `pause`  | seconds                               | Time between being done and the next step's line. Default 0                  |
| `exit`   | `(game) => void`                      | Runs when the step is done                                                   |
| `demo`   | `(game) => intent`                    | What the demo bot does next; asked again every frame                         |
| `target` | place, intent, `(game) => …`, `null`  | Where the marker points. Default: wherever `demo` is going                   |

When the last step is done the shift ends: confetti, 2.6 seconds, end card. `game.finish()` ends it
early from anywhere. After that, no handler of the level runs any more.

**Prefer `done` over `doneOn`.** A test on how things stand (`game.model('C').awake`) cannot be
missed, whatever order the player did things in. Use `doneOn` for things that leave no trace, such
as an order being served. A step whose `done` already holds is skipped at once, which is right.

## The `game` object

Read:

| Name                                                 | Gives                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model(id)`                                          | A model: `id`, `key`, `kind`, `engine`, `gb` (declared), `full` and `kept` (GB awake and asleep), `size` (now), `place` (`shelf`, `crane`, `tray`), `tray`, `deployed`, `awake`, `asleep`, `rising`, `lastAsked`, `working` (orders in hand), `draining`, `berth` (x), `mesh` |
| `models`                                             | One instance record per model of the cast, B to P                                                                                                                                                                                                                             |
| `instances`                                          | Every instance record, told apart by `key`                                                                                                                                                                                                                                    |
| `status(model)`                                      | `'ON SHELF'`, `'LOADING'`, `'AWAKE'`, `'ASLEEP'` or, for a replaced instance, `'DRAINING'`: the board's words                                                                                                                                                                 |
| `oldest()`                                           | The awake model asked for longest ago (never asked counts as oldest), or `null`                                                                                                                                                                                               |
| `trays`, `packedOn(n)`                               | The place of each tray, `{ n, X, L, R }`; the models on it, left to right                                                                                                                                                                                                     |
| `packed`, `used(n)`, `free(n)`                       | GPU 0, left to right; the ledger of tray `n` in GB (0 by default)                                                                                                                                                                                                             |
| `need(model)`, `hasRoom(model, n)`                   | GB the ledger must find for it to be awake in the tray (the missing 60% for a sleeper), and whether it has them                                                                                                                                                               |
| `installed(name)`                                    | Whether an engine is in the bay                                                                                                                                                                                                                                               |
| `carrying()`                                         | Name of the crate in the player's arms, or `null`                                                                                                                                                                                                                             |
| `crane.has`, `crane.busy`, `crane.x`                 | The model on the crane or `null`; whether it is hoisting or waiting for a drain; the trolley                                                                                                                                                                                  |
| `tally`                                              | `{ served, timedOut, parked, longestWait }`; `timedOut` counts every order that left with an error: each `503`, refused orders too, and each `404`                                                                                                                            |
| `parked(id?)`, `orders`, `ordersLeft()`              | Orders in the waiting room; all live orders, including one leaving as a `503`; live plus still to come                                                                                                                                                                        |
| `time`, `clock()`, `fumbles`, `step`, `mode`, `auto` | Seconds since the start, the same as `m:ss`, the count, the step's index, `walk`/`crane`/`cine`/`done`, whether the demo is playing                                                                                                                                           |
| `settings`                                           | The shift's settings, as above                                                                                                                                                                                                                                                |
| `framing`                                            | `[x0, x1]` or `null`. Set it, and while the player is on foot the camera stands back to show that stretch of the crane line                                                                                                                                                   |
| `stage`, `THREE`, `P`, `V3`                          | The group for the level's own props; three.js; the palette; a `Vector3` maker                                                                                                                                                                                                 |

`tally.longestWait` is the longest time an order spent parked, including those that gave up.

Do:

| Name                                          | Does                                                                                                                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `say(text)`                                   | The foreman speaks. The last line wins, so a handler replaces the engine's own line                                                                                        |
| `sendOrder(id)`                               | An order comes in on the belt now. Returns the order                                                                                                                       |
| `schedule([{ t, model }])`                    | Orders to come, `t` seconds from now                                                                                                                                       |
| `watch(order)`                                | The camera follows an order until it is served, parked, refused or timed out; the player waits                                                                             |
| `show(object, seconds, from)`                 | The camera looks at a scene object for that long; the player waits. `from` is optional: `[x, y, z]` from the object to the camera                                          |
| `leaveCrane()`                                | Takes the player off the console                                                                                                                                           |
| `setSize(m, gb, kept)`                        | Changes what a model (by letter) or one instance needs: the ledger at once, the fish smoothly. `kept` is what it keeps asleep, 40% of `gb` by default. Declared `gb` stays |
| `setFits((model, free, tray) => bool)`        | Replaces the fitting rule (default: what it needs is at most free)                                                                                                         |
| `gauge.text = '…'`                            | Replaces the "N GB free" note on the gauge board; `''` restores it                                                                                                         |
| `fumble(text)`                                | Counts a fumble with a buzz and a line. For a level's own mistakes; the engine counts its own                                                                              |
| `later(seconds, fn)`                          | A timer on the game clock, dropped if the shift restarts. Never use `setTimeout`                                                                                           |
| `emit(type, data)`                            | Your own event: it reaches `on` handlers and `doneOn` like the engine's                                                                                                    |
| `finish()`                                    | Ends the shift                                                                                                                                                             |
| `sfx.ok()`, `.bad()`, `.ding()`, `.whistle()` | Sounds; the full list is in `src/engine/kit.js`                                                                                                                            |
| `data`                                        | An empty object for the level's own state. Reset on every start: keep nothing in module variables                                                                          |
| `save.get(key, fallback)`, `.set(key, value)` | Survives between shifts, and between visits when the browser allows storage                                                                                                |
| `addSolid(…)`, `addSpot(…)`                   | An obstacle; a place with a button. See "Props, spots and obstacles"                                                                                                       |

The engine saves two things when a **player** finishes (not the demo): `done:<id>` = `true` and
`tally:<id>` = `{ served, timedOut, parked, longestWait, time, fumbles }`. Shift 5 reads
`game.save.get('tally:4', null)` and must cope with `null`.

`src/engine/kit.js` also exports `plural(n, word)`, which returns `word`, or `word` with an `s` when
`n` is not 1: `plural(game.fumbles, 'fumble')`.

### Small screens

On phones the foreman's panel shows three lines at a time (four standing up) and pages longer text; on a
desktop it holds six. Only the current quest line shows on a phone. Keep both short.

### Props, spots and obstacles

Build in `setup`. Everything here is removed before the next start.

```js
import { box, sign, plate, P } from '../engine/kit.js';

setup(game) {
  box(1.2, 1.4, 0.6, P.navy, 6, 0.7, 5, game.stage); // any mesh, with game.stage as its parent
  game.addSolid(5.4, 6.6, 4.7, 5.3); // x0, x1, z0, z1: people and the bot walk around it
  game.addSpot({
    name: 'switch', // usable as a place in intents and targets
    x: 6, z: 6.2, // where to stand; r: 1.5 is how close
    label: () => 'Pull',
    can: () => !game.data.on, // whether the button shows
    act: () => { game.data.on = true; game.emit('switched'); },
    mark: [6, 2.4, 5], // where the marker floats
  });
}
```

- Kit helpers take the parent **last** (`box(w, h, d, colour, x, y, z, parent, radius)`,
  `sign(w, h, draw, x, y, z, turn, parent)`), or default to the scene: always pass `game.stage`,
  or your prop will still be there in the next shift.
- `makeGuy(cap, hardHat)` and `poseGuy` in `src/engine/actors.js` make people.
- Animate props in `tick(dt, game)`.
- Leave walkways 1.6 units wide.

The room (`src/engine/world.js` has the constants; x grows east, z grows south to the camera):

| Station        | Where                                                                             |
| -------------- | --------------------------------------------------------------------------------- |
| Room           | x from -16 to 16, z from -9 to 8                                                  |
| Crane line     | z = -3: engine bay (-11.8 to -8.5), tray (-8 to -0.8), pantry (1.2 to 13.65)      |
| Runner catalog | West wall, z from -4.7 to 0.3                                                     |
| Dispatch desk  | North-west, (-10.4, -7.6); belt to its west, waiting room to its east             |
| Crane console  | (1.65, 0.6); the player stands at (1.65, 2.05)                                    |
| Foreman        | (3.3, 2.6)                                                                        |
| North wall     | Board at x = 3.9; windows at x = 9.6 and 13.2 (`WINDOWS`), free for the inspector |
| Mode switch    | With `rebalancing.js`: beside the foreman                                         |
| Free floor     | South half, x from -12 to 12, z from 4 to 7.5. The player starts at (-3, 4.2)     |

With `trays: 2` the room is wider. GPU 1 stands at 2 to 9.2 on the crane line, everything from the pantry
eastwards is 10 units further east (`room.shift`, so the pantry starts at 11.2 and the east wall is at 26),
the console is between the trays at (0.6, 0.6), the foreman at (11.9, 1.9) and the player starts at
(0.6, 4.6). Shifts with one tray keep the room of the table. In code use `pantryL()`, `eastX()`,
`craneMax()`, `TRAYS[n]`, `trayAt(x)` and `berth` instead of fixed numbers. Add furniture that moves to
the group `east`, and what only the wide room has to `wing`; `onLayout(fn)` runs `fn` at every change.

## Events

Every event is `{ type, …fields }`. Events about a model also carry `instance`, its record.

| Event             | Fields                     | When                                                                                                                                                                  |
| ----------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cratePicked`     | `engine`                   | The player takes a crate                                                                                                                                              |
| `engineInstalled` | `engine`                   | A crate has landed in a slot                                                                                                                                          |
| `engineRejected`  | `engine`                   | `rejectEngine` refused it (a fumble)                                                                                                                                  |
| `craneEntered`    |                            | At the console                                                                                                                                                        |
| `craneLeft`       |                            | Stepped back                                                                                                                                                          |
| `grabbed`         | `model`, `from`            | Lifted: `'shelf'` for a copy of a blueprint, `'tray'` for an instance (`lift` only)                                                                                   |
| `draining`        | `model`                    | The claw rests on a model that is still answering; the sleep waits                                                                                                    |
| `slept`           | `model`                    | Patted to sleep: 60% of its memory is free from this moment                                                                                                           |
| `woke`            | `model`                    | Patted awake, and it can serve, about 1.2 seconds after the pat                                                                                                       |
| `removed`         | `model`                    | A replaced instance has been drained, lifted out and unloaded                                                                                                         |
| `placedInTray`    | `model`                    | Landed in the brine. It counts in the ledger; it is not awake yet                                                                                                     |
| `deployed`        | `model`                    | Loaded, and it can serve, about 2 seconds after landing                                                                                                               |
| `placedOnShelf`   | `model`                    | Set down on its berth: the copy goes back into the blueprint                                                                                                          |
| `bonk`            | `model`, `reason`          | A fumble at the crane. Bounced when lowered: `'engine'`, `'full'`, `'neighbour'`, `'rim'`. No room to wake: `'wake'`. Not replaced, so not to be removed: `'traffic'` |
| `orderArrived`    | `order`, `model`           | Came through the wall                                                                                                                                                 |
| `orderReady`      | `order`, `model`           | At the desk, waiting for the player's lever (`handRouting` only)                                                                                                      |
| `leverPulled`     | `order`, `model`           | The player routed it (`handRouting` only); the camera follows it                                                                                                      |
| `orderSent`       | `order`, `model`           | Entered the pipe                                                                                                                                                      |
| `orderParked`     | `order`, `model`, `first`  | Its model is asleep, loading or waking; `first` is true when the bell rings                                                                                           |
| `ordersReleased`  | `model`, `count`           | The model woke and all its parked orders go through                                                                                                                   |
| `orderServed`     | `order`, `model`, `waited` | Answered; `waited` is the time it was parked                                                                                                                          |
| `orderTimedOut`   | `order`, `model`           | Patience ran out: left as a `503`. Or its caller hung up (`hangUp`)                                                                                                   |
| `orderRefused`    | `order`, `model`           | Its model is draining: left as a `503` at once                                                                                                                        |
| `orderNotFound`   | `order`, `model`           | Its model is not deployed: left as a `404` at once                                                                                                                    |

`model` in an event is the letter, not the model object. `tally.timedOut` counts both
kinds of `503` and the `404`.

What the engine does by itself: an order for a model that is deployed but not awake parks; the bell
rings once per model until it is awake or nobody waits for it any more; an order for a model that is
not deployed leaves with a `404` and never parks, so do not schedule one; a model whose engine is
missing, or that does not fit, bounces, and one without the room to wake bumps, with a line from the
foreman that says why.

Patting a model that is answering drains it first. The claw rests on it until the orders it has in
hand are answered; an order that reaches the desk for it meanwhile leaves as a `503`. While it
drains, the model has `draining` set and still reads AWAKE, and `slept` comes only after the drain.

## The demo

`demo` returns the next **intent**. The bot works out the rest with the stick and the two buttons.

| Intent                         | The bot                                                                            |
| ------------------------------ | ---------------------------------------------------------------------------------- |
| `{ do: 'walk', to: 'bay' }`    | Walks to a spot and presses the button there. Also takes `[x, z]`                  |
| `{ do: 'grab', model: 'B' }`   | Drives the empty claw over the blueprint and lifts a copy                          |
| `{ do: 'sleep', model: 'B' }`  | Drives it over the model in the tray and pats it to sleep                          |
| `{ do: 'wake', model: 'B' }`   | The same, awake                                                                    |
| `{ do: 'remove', model: 'B' }` | Takes out the instance of B that another one has replaced                          |
| `{ do: 'place', on: 'tray' }`  | Lowers what the crane holds in the middle of the free stretch; `tray: 1` for GPU 1 |
| `{ do: 'place', on: 'shelf' }` | Sets it down on its own berth, back into the blueprint                             |
| `{ do: 'leaveCrane' }`         | Steps back                                                                         |
| `{ do: 'wait' }` or `null`     | Nothing                                                                            |

Crane intents walk to the console first when needed, and `walk` steps back from it first.
Spots: `'crate:vLLM'`, `'crate:MLServer'`, `'bay'`, `'console'`, `'desk'`, and your own.

`game.plan` builds intents for longer jobs from how things stand. Each returns `null` once its job
is done, so they chain:

- `plan.install(engine)`: fetch the crate and fit it.
- `plan.deploy(id)`: engine if missing, then grab, then lower. Waits while the model loads. A model
  that sleeps in the tray is woken.
- `plan.sleep(id)`: pat it to sleep, after setting down what the crane holds.
- `plan.wake(id)`: pat it awake, likewise. A model with no instance is deployed.
- `plan.move(id, tray)`: a second instance on that tray, then the replaced one out.
- `plan.walkAway()`: step back from the console, if at it.

`plan` does not make room by itself: `game.plan.sleep('C') || game.plan.deploy('D')` does. The bot
lowers or wakes a model even when there is no room and that is a fumble, so make room first, or use
`nextMove` from `autopilot.js`, which does both.

`target` takes an intent, or a place: a spot's name, `'model:C'` (points at the console while the
player is on foot), `'tray'`, `'berth'` (of the model on the crane), `{ at: [x, y, z], ring: [x, z] }`,
or `null` for no marker. In crane mode the camera also keeps the target in the picture, so give one,
or set `wideCrane`.

## Driving the crane from a level

Three hooks for a control plane that takes over (Shift 5). All reset at every start.

- `game.crane.servo = true`: no swing, and a faster trolley, hoist and wake.
- `game.crane.haste = 1.8`: how many times faster the whole crane runs. Default 1.
- `game.crane.pilot = (dt) => ({ x, act, over }) | null`: replaces the player at the crane, who is put
  back on foot and can no longer use the console. It is called every frame while the crane is not
  hoisting. The trolley goes to `x`; when `act` is true, the button is pressed once the load hangs
  still over `x` (grab, sleep, wake, lower or set down, whichever applies there). `over` is optional:
  with an empty claw, press only over this blueprint or instance. `null` means stay put.

Useful positions: `game.model(id).mesh.position.x` to pat, `.berth` to grab and set down, and
`trayGoal(model)` from `src/engine/crane.js` to lower. Check `game.hasRoom(model)` first: a pilot
that lowers where there is no room bounces, and that counts as a fumble.

## Systems a shift can bring

These files in `src/engine/` do nothing until a level uses them.

**`autopilot.js`**, the automatic operator. Shift 5 hands it the crane; Shift 4's demo uses its
`nextMove` through `rush.js`.

- `leastRecentlyUsed(game, keep)`: the awake model asked for longest ago, other than `keep`, or
  `null`. One that is answering is passed over while another is not.
- `nextMove(game, id)`: the next demo intent on the way to having model `id` awake, or `null`. It
  puts models to sleep until there is room, then wakes `id`, or deploys it when it has no instance.
- `startOperator(game)`: sets `crane.servo`, `crane.haste` and `crane.pilot`, queues the models of
  parked orders, and returns `{ queue, wakes, ask(id) }`. When every model it could put to sleep is
  in the middle of an answer, it holds back for up to 8 seconds. The level calls `ask` for later wants,
  for example from `orderParked`.

**`elastic.js`**, the elastic cache of Shift 6.

- `elastic(game, { fixed, perOrder, serve, slow, queue })`: call it in `setup`. `fixed` is GB per model id
  (weights and runtime); a model without one stays rigid; `perOrder` is GB of cache per order;
  `serve` and `slow` are seconds per order, with and without room to grow. With `queue: true` a full tray
  gets slower the more cache its orders lack.
- It returns `{ on, lowest, caches, of(m), room(n), total(part, n), calm(), serveTime(m), open(), step(dt) }`.
  Call `step(dt)` from `tick`, `open()` to switch co-location on, and set
  `game.settings.serveTime = cache.serveTime`.
- A sleeping model keeps 40% of its fixed part and no cache.
- Every instance has a cache of its own, and every tray its own room to grow and its own board.
- Its boards and the models' cache shapes go away when the stage is emptied.

**`rebalancer.js`**, automatic rebalancing after ADR-045 (Shifts 7 and 8). Needs `trays: 2`.

- `rebalancer(game, { mode, threshold, release, debounce, minActive, cooldown })`: call it in `setup`, and
  `step(dt)` from `tick`. Defaults: `'off'`, 0.8, 0.7, and 4, 8 and 60 seconds.
- It returns `{ mode, rec, done, episodes, ratio(n), choose(n), setMode(mode), step(dt) }`. `rec` is the
  open recommendation or `null`: `{ model, instance, from, to, status, replacement, auto }`, with `status`
  `'proposed'`, `'applying'` from the moment a copy is on the crane, and `'applied'` in `done`.
  `choose(n)` tells which model would leave tray `n` now, and for where.
- In `'advisory'` it waits for the player. In `'automatic'` it takes the crane's `pilot` and `servo`.
  In both it marks the old instance `replaced` once the new one serves, whoever lowered it.
- Allow the second instance: `settings.copies = (id) => (rec && rec.model === id ? 2 : 1)`.
- It never sleeps or stops anything, and does nothing when no tray can take a model.
- Its events: `episodeOpened`, `episodeClosed` (`tray`); `recommended`, `recommendationExpired`,
  `cutOver`, `moveApplied` (the recommendation's fields); `modeChanged` (`mode`).

**`rebalancing.js`** builds its places in the room: `rebalancingBoard(game, reb)` returns
`{ mesh, step() }`, and `modeSwitch(game, reb, can)` a lever with the spot `'mode'` (event `modeAsked`
when automatic wants its second pull). Without `can` the player cannot use it.

**`src/levels/pressure.js`** is the shared scene of Shifts 7 and 8: `CAST`, `ENGINES`, `SETTINGS`,
`build(game, options)`, `step(dt, game)`, a stream of orders by rate (`game.data.orders.set({ B: 0.6 })`)
and `frame(…)` for the camera.

**`src/levels/rush.js`** is the shared scenario of Shifts 4 and 5: `CAST`, `ENGINES`, `SETTINGS`,
the order list `RUSH`, `byHand(game)` (how Shift 4's demo plays) and `aside(game, key, text)` (a
foreman's remark, said once).

## The end card

```js
end: (game) => ({
  title: 'Optional; default "Shift N complete"',
  text: 'One or two sentences.',
  tiles: [[game.clock(), 'on the clock'], [game.fumbles, 'fumbles']], // three or four
  rows: [['What the player did', 'What it is in Sardeenz']],
  note: 'Optional small print under the table.',
}),
```

All plain text, no HTML. Rows must be true to `docs/how-it-works/`.

## A worked example

An order for a sleeping model, in full. It is a cut-down version; the real Shift 3 is
`src/levels/shift3.js`.

```js
export default {
  id: 3,
  title: 'The parked order',
  blurb: 'A request for a sleeping model waits while you make room for it.',
  cast: [
    { id: 'B', at: 'tray', askedAgo: 4 },
    { id: 'D', at: 'tray', askedAgo: 90 },
    { id: 'C', at: 'tray', asleep: true },
  ],
  engines: ['vLLM'],
  settings: { patience: 60, clocks: true, tickets: true },
  steps: [
    {
      say: 'Quiet morning. Wait, here comes an order for C, and C is asleep.',
      enter: (game) => game.watch(game.sendOrder('C')),
      doneOn: { type: 'orderParked', model: 'C' },
      target: null,
    },
    {
      quest: 'Put the model nobody asked for to sleep',
      say: 'It waits at the barrier. C needs 4.8 GB more. Check the board: who was asked for longest ago?',
      on: {
        slept(e, game) {
          if (e.model === 'B')
            game.say('It works, but B is popular. Its next order will wait too.');
        },
      },
      done: (game) => game.hasRoom(game.model('C')),
      demo: (game) => game.plan.sleep('D'),
    },
    {
      quest: 'Wake Model C',
      say: 'Room enough. Pat C awake and watch the barrier.',
      done: (game) => game.tally.served > 0,
      demo: (game) => game.plan.wake('C'),
    },
  ],
  end: (game) => ({
    text: 'The caller saw a slow first token, not an error.',
    tiles: [
      [Math.round(game.tally.longestWait) + ' s', 'longest wait'],
      [game.fumbles, 'fumbles'],
    ],
    rows: [['The order waited at the barrier', 'The proxy parks the request and keeps it open']],
  }),
};
```

## Writing the test

`tests/shifts/shiftN.mjs` exports one function. The shortest useful one:

```js
export default async function ({ demo, play, check, PORTRAIT }) {
  // 1. The demo, at phone size, with a screenshot at every change of step, mode or load.
  await demo(3, {
    limit: 180, // game seconds
    after: async (t) => check((await t.get('game.tally.served')) === 1, 'the order is served'),
  });

  // 2. By keyboard at desktop size, making the shift's mistakes on purpose.
  const t = await play(3); // starts from the title card
  await t.until("game.mode === 'walk' && game.step === 1", 20);
  await t.walkTo('console');
  await t.act();
  check(await t.sleep('B'), 'put the wrong model to sleep');
  await t.shot('01-wrong-model');
  // …
  check(await t.until("game.mode === 'done'", 60), 'the end card is shown');
  t.noErrors();
  await t.close();

  // 3. Once more in portrait, for the pictures.
  await demo(3, { size: PORTRAIT });
}
```

`demo` checks by itself that the end card is reached, every quest is ticked, there are no fumbles
and no page errors, and that the end card scrolls to its last line above the buttons. A test's tools
(`t`):

| Tool                              | Does                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------------------- |
| `get(expr)`                       | Evaluates an expression with `game` (this API) and `g` (`window.__game`) in scope        |
| `adv(seconds)`                    | Steps the clock without drawing                                                          |
| `until(expr, limit)`              | Steps until the expression holds; `false` if it takes longer than `limit` game seconds   |
| `walkTo(place)`                   | Walks with WASD to a spot's name or `[x, z]`, around the furniture                       |
| `driveTo(x)`                      | Drives the crane with A and D until the load hangs still over `x` (number or expression) |
| `act()`, `back()`                 | Space, and Q                                                                             |
| `grab(id)`, `lower()`, `shelve()` | Whole crane jobs with a copy of a blueprint; each resolves to whether it worked          |
| `lower(1)`, `remove(id, tray)`    | Lowers into GPU 1; takes an instance out of a tray                                       |
| `sleep(id)`, `wake(id)`           | Pats a model in the tray; `sleep` waits while it drains                                  |
| `shot(name)`                      | Draws one frame and saves it when `--shots` is given                                     |
| `check(ok, what)`, `noErrors()`   | Assertions                                                                               |
| `page`, `close()`                 | The Playwright page; closes it                                                           |

`get('g.check(game.crane.has, g.loadX())')` tells what lowering now would do (`ok`, `full`,
`neighbour`, `rim`), and `g.landing(model)` the span of x where it fits.

```bash
node game/tests/playthrough.mjs --shift 3 --shots /tmp/shots   # one shift
node game/tests/playthrough.mjs --engine                       # only the engine's own checks
node game/tests/playthrough.mjs                                # everything
```

Then look at the pictures.

## Inside the engine

`src/main.js` runs one frame: clock, input (player or bot), people, crane, tray, orders, level
step, models, board, camera, draw, HUD. In `src/engine/`:

| File             | Owns                                                                               |
| ---------------- | ---------------------------------------------------------------------------------- |
| `kit.js`         | Palette, renderer, shapes, signs, particles, sound, clock, `G`, `emit`             |
| `world.js`       | Layout constants, room, floor, pantry shelf, props, `solids`                       |
| `actors.js`      | Meshes of the models and people                                                    |
| `autopilot.js`   | The automatic operator                                                             |
| `models.js`      | Blueprints and instances, their states; loading, falling asleep, waking, idle life |
| `tray.js`        | The trays, their ledgers, the fitting rule, the landing outline, the gauge         |
| `bay.js`         | Crates, the catalog rack, the two engine slots                                     |
| `crane.js`       | Gantry, console, trolley physics, grab, lower, set down, pat, the hooks            |
| `orders.js`      | Belt, desk, waiting room, pipe, orders, tally                                      |
| `elastic.js`     | Elastic caches, their boards and the fish that swell                               |
| `rebalancer.js`  | Pressure on the trays, recommendations, and the move by itself                     |
| `rebalancing.js` | The rebalancing board and the mode switch                                          |
| `board.js`       | Departures board                                                                   |
| `player.js`      | Walking, collisions, spots, foreman and desk hand                                  |
| `paths.js`       | Walking routes                                                                     |
| `bot.js`         | Demo bot, `plan`, waypoints                                                        |
| `camera.js`      | The four camera behaviours, and following the worker                               |
| `input.js`       | Touch, keyboard, mouse, the switches at the top right                              |
| `legend.js`      | The key caps, beside the game and on the title card                                |
| `music.js`       | The tune and its player                                                            |
| `hud.js`         | HUD and cards                                                                      |
| `save.js`        | Progress                                                                           |
| `game.js`        | Loads a level, runs its steps, the `game` object                                   |

An animation that may be overtaken (a model patted while it wakes) checks that it still applies:
`model.epoch` for models, the order's `tok` for orders. Follow that when you add one.
