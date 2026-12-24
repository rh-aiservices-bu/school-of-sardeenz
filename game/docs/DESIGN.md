# The Cannery: game design

A third-person browser game that teaches Sardeenz by letting you do its job with your hands. It
descends from the cannery film ("Every Gigabyte", `docs/assets/films/cannery/`) and uses the same
metaphor, vocabulary and colours.

**Status:** all eight shifts are playable. It is an experiment, built for fun and for explaining the
concept. It simulates Sardeenz; it is not connected to a cluster. Where the game simplifies real
behaviour, it says so under "Simplified in every shift" or in the level's own "Simplified" list.

## Why a game

Reading that "idle models sleep and wake on request" is not the same as trying to keep five models
on one GPU by hand while requests pile up. The game makes the player feel the problem first, then
hands the job to Sardeenz. Two ways to consume it:

- **Play it.** About twenty-five minutes for all shifts, at home, in a browser, on a phone or a desktop.
- **Watch it.** Every shift has a demo mode in which a bot plays by the same rules as a player. A
  screen recording of the demo is the "guided gameplay video".

The first audience is someone curious at home, not a visitor at a conference booth.

## The cannery and the real thing

The translation table of `docs/how-it-works/glossary.md` holds, with the additions marked "game" and
two corrections by the product owner (see [Decisions so far](#decisions-so-far)): what the pantry
shelf is, and what a sleeping model keeps.

| In the cannery                             | Real component                 | In the game                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tray with a ruler                          | One GPU's memory               | A 24 GB tray of brine; fish lie in it, packed from the left                                                                                                                                        |
| Pantry shelf                               | Model weights on disk          | A catalogue of blueprints: see-through fish, one berth per model. Sardeenz has no such shelf; it is the game's picture of the shared volume the weights are stored on. A blueprint never leaves it |
| Second tray (GPU 1)                        | Another GPU of the same worker | Only in Shifts 7 and 8. Its own 24 GB, ruler, gauge and ledger; the order tube goes on to it                                                                                                       |
| Fish in the tray                           | An instance of a model         | Made from a copy of a blueprint. Length is its memory. In the colours of its kind when awake; grey, small and snoring when asleep                                                                  |
| Crane, from shelf to tray                  | Deploy                         | The haul is the load from disk: it takes a trip. The copy fills in once it is in the tray                                                                                                          |
| Crane, a pat in the tray                   | Sleep and wake commands        | A wake is just a pat, because the model never left its GPU                                                                                                                                         |
| A small grey fish                          | A sleeping model               | It stays on its GPU. Part of it is moved to the worker's ordinary memory; the rest, 40% of its size here, stays in GPU memory                                                                      |
| Runner catalog (game)                      | The runner catalog             | A rack of engine crates: vLLM, MLServer                                                                                                                                                            |
| Engine bay (game)                          | An imported runner image       | Crates plug in here; a model needs its engine before it can run                                                                                                                                    |
| Dispatch desk                              | Routing proxy                  | Orders arrive on a belt and leave through the glass tube                                                                                                                                           |
| Departures board                           | Routing map                    | One row per model: model, engine, status (ON SHELF, LOADING, AWAKE, ASLEEP), last asked                                                                                                            |
| Waiting room barrier                       | Connection parking             | Orders for a sleeping model wait here; a bell rings once                                                                                                                                           |
| Foreman                                    | Control plane                  | Gives the orders in early shifts, takes the crane in Shift 5                                                                                                                                       |
| Rebalancing board (game)                   | The Rebalancing page           | On the wall between the trays: the mode, each tray's memory in use against the 80 and 70 marks, and the current recommendation in words                                                            |
| Mode switch (game)                         | The rebalancing mode           | A lever beside the foreman: off, advisory, automatic. Automatic takes a second pull                                                                                                                |
| A second fish, then the old one lifted out | A move                         | A replacement instance starts on the other GPU, traffic cuts over to it, then the source is drained and removed                                                                                    |
| Gauge board                                | Measured GPU memory            | Used / total, one cell per gigabyte: blue for awake, grey for asleep                                                                                                                               |
| Inspector                                  | Kubernetes                     | Looks in through a window and sees one busy GPU, whatever happens                                                                                                                                  |

Shutting an instance down unloads it: it is gone from the GPU, and nothing goes back to the shelf,
because the blueprint never left it. Only a move does this (Shifts 7 and 8), and only for the length
of a move does a model have two instances. In Shifts 1 to 6 it has one at most: the crane offers no "Grab" over the blueprint of a model that is in the tray, and that
blueprint is drawn fainter.

The film's slicing press (fixed GPU slices) is not in the game yet.

## Look and feel

- **Brand anchor:** the film's palette (`src/engine/kit.js`, `P`): navy `#113f6f`, cream `#fffeda`, sardine
  blue `#4394e5`, coral `#ff5a6e` for inference traffic, yellow `#ffcf40` for control, mint for "ok".
  Fonts: Big Shoulders Display and Archivo.
- **A toy diorama, not a diagram:** rounded chunky shapes, real light and shadow, signs painted on
  walls and floor. No floating labels over the scene. The HUD is a quest list, the foreman's panel,
  counters, tickets, the action and step-back buttons, a key legend, and four buttons at the top right:
  menu, follow camera, music and FX.
- **The foreman drives the shift**, so his panel is the most visible thing on the screen: a portrait, a
  name tag and the largest type, at the bottom right near where he stands. On a phone lying down it sits
  between the stick and the buttons; standing up, above them.
- **Sound:** short synthesised effects, and quietly under them a tune written for the game in the manner
  of a sea shanty (D Dorian, 6/8, 32 bars): concertina, bass, stomp and clap. Each has its own switch.
- **Compact on small screens:** only the current quest line shows, with its number, and the
  foreman's panel holds three or four lines and pages longer text.
- **Everything reacts:** fish snore, yawn and blink; the crane has momentum and its load
  swings; water splashes; mistakes clang and spark.
- **Slapstick, never punishment** (the Lego-games rule): a mistake costs time and is funny. Nothing
  is lost and no level can be failed into a dead end. Fumbles are counted and shown at the end.
- **Every gesture maps to a real action.** Each shift ends with a card that lists what the player
  did and what it stands for in Sardeenz.

## Controls

| Action      | Phone                       | Desktop                                         |
| ----------- | --------------------------- | ----------------------------------------------- |
| Walk        | Left thumb (floating stick) | WASD or arrow keys                              |
| Look        | Drag on the right           | Mouse, after a click captures it (Esc frees it) |
| Act         | Round button, bottom right  | Left click, E, Space or Enter                   |
| Zoom        | —                           | Mouse wheel                                     |
| Drive crane | Left thumb, left and right  | A and D                                         |
| Leave crane | Small "Step back" button    | Q                                               |
| Follow      | Camera button, top right    | Camera button, top right                        |
| Leave shift | Menu button, pressed twice  | Menu button twice, or Esc twice with mouse free |

On a desktop a legend at the bottom left shows the keys that work at that moment, on foot or at the
crane. The title card has a "Controls" block with the same key caps, or three lines for a touch screen.

The follow camera, off by default, turns to stay behind the worker as he walks. It holds still while he
walks towards it, stands or pushes against something, and for a moment after the player looks around. It
does nothing at the crane or in a camera shot.

One action button, whose label says what it will do ("Pick up", "Grab", "Lower", "Sleep",
"Wake", "Remove"). The crane is the
only skill control: it accelerates, coasts, brakes and swings.

## Scale and cast

1 GB is 0.3 world units. The tray is 24 GB. The cast follows the film:

| Model | Kind       | Engine   | Awake | Asleep | Look               |
| ----- | ---------- | -------- | ----- | ------ | ------------------ |
| B     | Generative | vLLM     | 12 GB | 4.8 GB | Blue sardine       |
| C     | Generative | vLLM     | 8 GB  | 3.2 GB | Blue sardine       |
| D     | Generative | vLLM     | 8 GB  | 3.2 GB | Blue sardine       |
| E     | Embedding  | vLLM     | 4 GB  | 1.6 GB | Green striped fish |
| P     | Predictive | MLServer | 2 GB  | 0.8 GB | Orange prawn       |

Awake together they need 34 GB. The tray has 24. That gap is the whole game.

**The tray is a ledger, not a jigsaw.** Fish in the tray always lie packed from the left edge with
no gaps: when one shrinks or grows, the rest slide. Free memory is therefore one stretch at the
right end, and a fish fits exactly when what it needs is no more than the free gigabytes. This
matches the control plane's ledger, which adds sizes and has no notion of position.

**Sleep happens in place.** A model that falls asleep keeps 40% of its size, which still counts on
the ruler, the ledger and the gauge. To wake it needs the other 60%. Without that room it swells,
bumps into its neighbours and shrinks back: a fumble, and the foreman says how much is missing.

## Simplified in every shift

- There is one worker, with one GPU in Shifts 1 to 6 and two in Shifts 7 and 8.
- The player, or a crane you can see, stands in for commands that in Sardeenz nobody sees being
  carried out.
- Waiting times are shortened. Where a parked order can give up, it does so sooner than the default
  two minutes. In Shifts 1 and 2 it never gives up.
- A model that is being put to sleep first finishes the requests it has in hand and refuses new ones
  with a `503`, as the docs say, but the game shows no time limit on that wait.
- Sizes are declared sizes, and the gauge shows them as if they were measured.
- Loading takes seconds here: the crane's trip from the shelf, and a short moment to fill in. A real
  load from disk takes much longer.
- Every sleeping model keeps exactly 40% of its size on the GPU, whatever its kind and engine.
- One copy of a model's weights is on the shelf, ready. Getting them onto the shared volume is not
  shown.
- Every model can sleep. In Sardeenz, a model whose engine has no sleep support is stopped and
  started again instead.

## The shifts

Each shift teaches one idea. Later shifts start from a set scene, not from the previous shift's
end state.

### Shift 1: First fish

- **Idea:** the deploy flow. Import a runner, load a model from its weights, send a request.
- **Scene:** empty tray; Model B's blueprint on the pantry shelf; both engine crates in the catalog.
- **Jobs:** carry the vLLM crate to the engine bay; take the crane; grab a copy of B; lower it into
  the tray, where it fills in; pull the lever at the dispatch desk to send the first order.
- **Ways to fumble:** bring the MLServer crate (the bay spits it out); lower the fish on the rim.
- **Card:** runner import, weights on disk, deploy with 12 GB on GPU 0, one request to `/openai/v1`.

### Shift 2: The full tray

- **Idea:** GPU memory is the limit, different engines share a GPU, and sleep gives back most of a
  model's memory, not all of it.
- **Scene:** B awake in the tray (12 / 24); vLLM installed; C, P and D only on the shelf.
- **Jobs:**
  1. Deploy C (8 GB). 20 / 24. While the first copy is on the crane the foreman says it once: the
     haul is the load; a wake is just a pat, because a sleeping model never left its GPU.
  2. Deploy P (2 GB), the prawn. It is a predictive model, so first fetch the MLServer crate into
     the bay's second slot. 22 / 24, two engines on one GPU.
  3. Make room for D (8 GB). 2 GB are free. Sleeping B gives back 7.2 GB, which is enough (9.2
     free). Sleeping C gives back 4.8, which is not (6.8 free): the foreman counts, and B or P has
     to sleep as well.
  4. Deploy D.
  5. An order for D is served (the desk hand routes it; the player watches).
- **Ways to fumble:** lower D before making room; try P without MLServer; pat a sleeper awake when
  there is no room for it.
- **Card:** required memory and the ledger; runners side by side; deploy, sleep and wake, and why a
  deploy is a trip and a wake is a pat.

### Shift 3: The parked order

- **Idea:** a request for a sleeping model is held, not refused, while the least recently used
  model makes room.
- **Scene:** B and D awake, C and P asleep: 12 + 8 + 3.2 + 0.8, exactly 24 of 24. Orders for B flow
  on their own. The board shows when each model was last asked for.
- **Jobs:**
  1. An order for C arrives and stops at the waiting-room barrier. The bell rings once. A ring on
     the order shows its patience.
  2. Make room: C needs 4.8 GB more and nothing is free. The board shows D was asked for longest
     ago. Sleeping D gives back exactly 4.8.
  3. Wake C. The barrier lifts by itself and the order goes through: the caller just saw a slow
     first token.
  4. Three orders for D arrive together. They all park and the bell rings once. Make room again (C
     is now the one asked for longest ago), and all three are released together when D is awake.
- **Ways to fumble:** pat C before there is room; sleep B instead of D. That works, but B is popular,
  so an order for B parks within seconds: that is why the rule is least recently used. B then has to
  be woken before lunch (it needs 7.2 GB, exactly what is left once D sleeps). An order that waits
  too long leaves as a `503`.
- **Card:** parking, wake on request, LRU eviction, one wake for many parked requests.
- **Simplified:**
  - Real parking waits up to two minutes by default; the game shortens it to 60 seconds.
  - Real eviction frees as many models as needed; here the player frees one for each wake.
  - The player does the control plane's job: choosing who sleeps and sending the wake.
  - A caller that got a `503` tries again after 6 seconds. Sardeenz does not retry for it.
  - Only the orders written into the shift ask for a sleeping model. The steady traffic stops for a
    model that is not awake.
  - The caller is a non-streaming one. A streaming request is answered `200` at once, and a failed
    wake arrives as an error event in the stream instead of a `503`.
  - The departures board's "last asked" is also painted under each model on the tray, as the control
    plane's clocks.

### Shift 4: Rush hour

- **Idea:** nobody can do this by hand. The shift is designed to be lost.
- **Scene:** all five models are deployed. C and D awake, B, E and P asleep: 23.2 of 24 GB. Awake
  they would need 34. B awake excludes both C and D, so every change of favourite costs one or two
  sleeps and a wake.
- **Jobs:** ninety seconds of orders for every model, with popularity that shifts. The player
  works the crane to wake what is asked for and sleep what is not. The rush starts when the player
  takes the crane.
- **Outcome:** there is no fail screen. The whistle blows when the last order has been served or has
  given up, and the foreman reads the tally: served, timed out, longest wait. Of 46 orders, doing
  nothing serves 14. The demo, which plays tidy least-recently-used by hand without a fumble, loses
  eight or nine, by design. A player's tally is kept for Shift 5.
- **Ways to fumble:** pat a model awake before making room for it.
- **Card:** what the control plane does continuously, and why it has to be software.
- **Simplified:** a parked order waits 20 seconds instead of up to two minutes. Real orders do not
  come from a fixed list; this one is fixed so that Shift 5 can repeat it.

### Shift 5: Hand over the keys

- **Idea:** declare what you want; Sardeenz does the moving.
- **Scene:** the same rush, with the same order schedule as Shift 4 (`src/levels/rush.js`). One
  difference: P has not been deployed yet, because it is the model the player deploys. So the tray
  starts at 22.4 GB.
- **Jobs:**
  1. Pull the master switch in the foreman's booth; that also starts the rush. The control plane
     takes the crane: it wakes on a parked order and sleeps the least recently used models, with no
     swing and no hesitation.
  2. Mid-rush, deploy one more model from the pantry terminal. The player only asks; the foreman
     finds the room and carries it over. Orders for P come in only once it is in the tray, at their usual times or, for a player who
     takes long, one after the other.
  3. Watch the tally: every order served. The end card sets it beside the Shift 4 tally.
  4. The inspector (Kubernetes) looks in and ticks his clipboard: one GPU, in use, same as before.
- **Card:** wake on request, automatic eviction and packing, and that Kubernetes saw no Pod change.
- **Simplified:** there is one GPU only; the real control plane also places by engine, hardware and
  free memory across workers. Parking time is shortened, as in Shift 4. The operator's speed is
  theatrical. The real control plane limits how often it evicts (a model stays awake for a minimum
  time, and evictions per minute are capped), so it would not swap this fast. The operator passes
  over a model that is in the middle of an answer when another one can sleep instead, and when all of
  them are busy it holds back for up to 8 seconds before it sleeps one all the same.

### Shift 6: Room to breathe

- **Idea:** with elastic caches, language models can be placed beyond the sum of their declared
  sizes, because their caches grow and shrink with traffic.
- **Scene:** B and C awake, sized the rigid way (20 / 24). D is on the shelf and wanted: it does not fit.
- **Jobs:**
  1. Open the co-location valve at the tray. B and C slim down to their fixed part (weights and
     runtime) plus a small preallocated cache; the rest of the tray becomes room to grow.
  2. Deploy D. Three language models that declare 28 GB on one 24 GB tray, which the ledger alone
     would refuse.
  3. Watch three orders for B. A busy fish swells as its cache grows and slims again afterwards.
     "Room to grow", on the board above the tray, tightens when a model is added and when traffic
     rises.
  4. A rush of twelve orders, four for each model: pull the desk lever for every one. Room to grow drops to
     about zero and comes back when the orders are done. Nobody is put to sleep.
- **Ways to fumble:** lower D before opening the valve (it bounces); put a model to sleep in the rush
  to "make room". It finishes its orders in hand; later orders for it park and can time out.
- **Card:** co-location is opt-in; placed beyond the sum of declared sizes; kvcached; used,
  preallocated, room to grow.
- **Each model has its own cache.** The models share the GPU's free memory, not one common pool
  ([ADR-047](../../docs/architecture/adrs/adr-047-per-runner-kvcached-pools-physical-device-figures.md)).
- **Simplified:**
  - The fixed sizes (6, 4 and 4 GB), cache per order (1.4 GB), idle preallocation (0.5 GB) and all
    speeds are invented for play.
  - A parked order waits 20 seconds instead of up to two minutes.
  - At zero room, growth stalls and newly started orders take 8 seconds instead of 5. ADR-047 says
    kvcached refuses the page and the engine waits or preempts, from reading its source and not from
    a GPU run; the game does not show preemption.
  - One valve switches co-location for the whole tray and slims the models at once. In Sardeenz it
    is an option of each model, and an elastic cache is elastic from the start.
  - Not shown: the cap on how far placement may go beyond the measured free memory, the 5% of the
    GPU that kvcached keeps free, and the pool-pressure evaluator (off by default, and it stops
    models).
  - A co-located model that sleeps keeps 40% of its fixed part (2.4 GB for B, 1.6 for C and D) and no
    cache.

### Shift 7: Next tray over

- **Idea:** when a shared GPU runs short, the answer can be to move a model to a GPU that has room, and
  a move starts the replacement before it removes the original.
- **Scene:** co-location is on. GPU 0 holds B, C and D, GPU 1 holds E and P. The mode is advisory.
- **The numbers** (caches as in Shift 6: fixed 6, 4 and 4 GB, 0.5 preallocated each, 1.4 GB for an
  order in hand, 5 seconds for an order):
  - At rest GPU 0 holds 15.5 of 24 GB (65%), GPU 1 holds 6 (25%).
  - Then come 0.6 orders a second for B and 0.48 for D: about three and two and a half in hand, and 94 to
    100% on GPU 0. C stays idle at 4.5 GB.
  - GPU 0 is then 6 to 7 GB over the release mark of 16.8. C is too small to be enough. D, at 7.4 to
    8.7 GB, is the smallest that is, and GPU 1 with D stays under 16.8. So the rule of ADR-045 names D.
  - Without D, GPU 0 falls to about 60% with the orders for B still coming.
- **Jobs:**
  1. Watch GPU 0 pass 80% and stay there. The board posts "Move D: GPU 0 to GPU 1".
  2. Lift a second copy of D off its blueprint and lower it into GPU 1. When it serves, its traffic cuts
     over: on the departures board the coral dot changes column and the old D reads DRAINING.
  3. Remove the old D from GPU 0. The claw waits until it has finished its orders.
  4. See GPU 0 fall to 70% or less: the episode is closed. Only then do the orders ease off.
- **Ways to fumble:** remove the old D first (the claw refuses: it still carries the model's traffic);
  lower the second D into GPU 0 (it bounces); leave the recommendation standing. After 30 seconds more
  orders come, GPU 0 is full, answers take longer and longer, and callers hang up. That counts as one
  fumble, however many do. Putting B or D to sleep only makes their orders wait.
- **Card:** advisory mode, the choice of model and target, make-before-break, drain. Peak and final
  pressure of GPU 0.
- **Simplified:**
  - Pressure has to last 6 seconds before the recommendation. In Sardeenz it is three checks in a row of
    30 seconds each, about 90 seconds.
  - A model may be moved 8 seconds after it woke, instead of 300, and a moved one again after 60, instead
    of 900. The longer cooldown after a failed move (1800 seconds) and the breaker are not in the game,
    because no move fails.
  - The administrator applies a recommendation with one click, and Sardeenz carries out all three steps.
    Here the player does. Dismissing one is not in the game.
  - Only the device-memory signal is shown, not the cache pool's own ratio, and what the ledger counts
    stands for what NVML would measure.
  - The target is the other GPU or none. Real target selection also weighs worker health, engine and
    hardware across all workers.
  - When GPU 0 is full, orders in it take 8 seconds and up to twice that the more cache they lack
    together. The figures are invented; ADR-047 only says that the engine waits or preempts.
  - A caller hangs up after 16 seconds. How long a real one waits is its own choice, not Sardeenz's.

### Shift 8: It moves itself

- **Idea:** in automatic mode Sardeenz makes the same move by itself when pressure stays high, and nothing
  is stopped or put to sleep for it.
- **Scene:** the trays of Shift 7. The mode is off, the default. The crane is the foreman's.
- **Jobs:**
  1. Turn the mode switch: off, advisory, automatic, and once more to confirm. That starts the crowd.
  2. Keep watch. 0.66 orders a second for B and 0.54 for D fill GPU 0, and the crane moves D to GPU 1.
  3. Keep watching. Once that is settled the crowd turns to D: 1.32 orders a second, six to seven in hand,
     and D grows to 13 or 14 GB. GPU 1 stands at 80 to 85%. D has only just moved, so it is left alone;
     P (2 GB) would not be enough; E (4 GB) goes to GPU 0, and GPU 1 is at 65 to 68%.
  4. The inspector (Kubernetes) looks in again: two GPUs, in use, the same Pods.
- **Ways to fumble:** none. The crane does not answer to the player, and without the switch nothing
  starts.
- **Card:** the three modes; the same move as in Shift 7, by itself; no model stopped, put to sleep or
  evicted, and no caller saw an error; the cooldown; no Pod change.
- **Simplified:** as in Shift 7, with a debounce of 4 seconds. Turning the switch to automatic takes a
  second pull where the dashboard asks for confirmation. The crowd asks for one model after the other so
  that the episodes come one at a time. Not shown: what happens when no GPU can take a model (Sardeenz
  tells the administrator and stops nothing), and moves between workers.

### Later, not built

Free play (a sandbox with every tool unlocked), the slicing press as a "before" level, and more Lego-games extras: studs to collect and props that build
themselves.

## Scores

Time on the clock, fumbles, orders served and timed out, longest wait. No stars and no fail states.
Shift 4's tally is kept (in memory, and in `localStorage` when available) so Shift 5 can show the
comparison.

## Decisions so far

| Date       | Decision                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-23 | Cannery theme from the existing film, not a new metaphor                                                                                                                                                  |
| 2026-12-23 | First audience is a player at home; the game is a pitch for a concept, not product training                                                                                                               |
| 2026-12-23 | Third-person character over a top-down "hand"; Lego-games feel                                                                                                                                            |
| 2026-12-23 | One 24 GB tray for all six shifts; second GPU deferred                                                                                                                                                    |
| 2026-12-23 | Lives in `game/` of this repo; plain ES modules, no build step                                                                                                                                            |
| 2026-12-24 | One engine and level API, one file per shift                                                                                                                                                              |
| 2026-12-24 | The pantry shelf means model weights on disk, not loaded. This departs from the film and from `docs/how-it-works/`, where it means host RAM. The product owner says those are wrong and will be corrected |
| 2026-12-24 | A sleeping model stays on its GPU and keeps 40% of its size there, the product owner's figure. This departs from the current docs, which say that sleep frees device memory. Same ruling                  |
| 2026-12-24 | A blueprint is not used up: the crane lifts a copy, and the tray holds instances. One instance per model in Shifts 1 to 6                                                                                 |
| 2026-12-24 | The crane sleeps and wakes a model with a pat. The trip from the shelf stands for the time a load from disk takes                                                                                         |
| 2026-12-24 | A model drains before it sleeps, as the docs describe                                                                                                                                                     |
| 2026-12-24 | Shift 5's operator is faster than the real control plane (a simplification): the real one keeps a model awake a minimum time and has an eviction breaker                                                  |
| 2026-12-24 | The second GPU is built after all: Shift 7 (advisory) and Shift 8 (automatic). The one-tray room of Shifts 1 to 6 stays as it was                                                                         |
| 2026-12-24 | The rebalancing board hangs between the two trays and not at the foreman's side: there it can be read from the crane, and it lies the way the move goes                                                   |
| 2026-12-24 | After play-testing: foreman's panel at the bottom right, key legend and Controls block, optional follow camera, music with its own switch                                                                 |
