# The Cannery: game design

A third-person browser game that teaches Sardeenz by letting you do its job with your hands. It
descends from the cannery film ("Every Gigabyte", `docs/assets/films/cannery/`) and uses the same
metaphor, vocabulary and colours.

**Status:** all six shifts are playable. It is an experiment, built for fun and for explaining the
concept. It simulates Sardeenz; it is not connected to a cluster. Where the game simplifies real
behaviour, it says so under "Simplified in every shift" or in the level's own "Simplified" list.

## Why a game

Reading that "idle models sleep and wake on request" is not the same as trying to keep five models
on one GPU by hand while requests pile up. The game makes the player feel the problem first, then
hands the job to Sardeenz. Two ways to consume it:

- **Play it.** About twenty minutes for all shifts, at home, in a browser, on a phone or a desktop.
- **Watch it.** Every shift has a demo mode in which a bot plays by the same rules as a player. A
  screen recording of the demo is the "guided gameplay video".

The first audience is someone curious at home, not a visitor at a conference booth.

## The cannery and the real thing

The translation table of `docs/how-it-works/glossary.md` holds, with the additions marked "game".

| In the cannery        | Real component           | In the game                                                         |
| --------------------- | ------------------------ | ------------------------------------------------------------------- |
| Tray with a ruler     | One GPU's memory         | A 24 GB tray of brine; fish float in it, packed from the left       |
| Fish                  | A model                  | Length is its memory. Pale and snoring when asleep, blue when awake |
| Pantry shelf          | Host RAM                 | A long rack beside the tray, one berth per model                    |
| Crane                 | Sleep and wake commands  | You drive it: lift a fish out to sleep it, lower one in to wake it  |
| Runner catalog (game) | The runner catalog       | A rack of engine crates: vLLM, MLServer                             |
| Engine bay (game)     | An imported runner image | Crates plug in here; a model needs its engine before it can run     |
| Dispatch desk         | Routing proxy            | Orders arrive on a belt and leave through the glass tube            |
| Departures board      | Routing map              | One row per model: model, engine, status, last asked                |
| Waiting room barrier  | Connection parking       | Orders for a sleeping model wait here; a bell rings once            |
| Foreman               | Control plane            | Gives the orders in early shifts, takes the crane in Shift 5        |
| Gauge board           | Measured GPU memory      | Used / total, one cell per gigabyte                                 |
| Inspector             | Kubernetes               | Looks in through a window and sees one busy GPU, whatever happens   |

The film's slicing press (fixed GPU slices) and second GPU are not in the game yet.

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
- **Everything reacts:** fish snore, thrash, yawn and blink; the crane has momentum and its load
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

One action button, whose label says what it will do ("Pick up", "Grab", "Lower"). The crane is the
only skill control: it accelerates, coasts, brakes and swings.

## Scale and cast

1 GB is 0.3 world units. The tray is 24 GB. The cast follows the film:

| Model | Kind       | Engine   | Size  | Look               |
| ----- | ---------- | -------- | ----- | ------------------ |
| B     | Generative | vLLM     | 12 GB | Blue sardine       |
| C     | Generative | vLLM     | 8 GB  | Blue sardine       |
| D     | Generative | vLLM     | 8 GB  | Blue sardine       |
| E     | Embedding  | vLLM     | 4 GB  | Green striped fish |
| P     | Predictive | MLServer | 2 GB  | Orange prawn       |

Together they need 34 GB. The tray has 24. That gap is the whole game.

**The tray is a ledger, not a jigsaw.** Fish in the tray always sit packed from the left edge with
no gaps: when one leaves, the rest slide up. Free memory is therefore one stretch at the right end,
and a fish fits exactly when its size is no more than the free gigabytes. This matches the control
plane's ledger, which adds sizes and has no notion of position.

## Simplified in every shift

- There is one GPU and one worker.
- The player, or a crane you can see, stands in for commands that in Sardeenz nobody sees being
  carried out.
- Waiting times are shortened. Where a parked order can give up, it does so sooner than the default
  two minutes. In Shifts 1 and 2 it never gives up.
- A model that is being put to sleep first finishes the requests it has in hand and refuses new ones
  with a `503`, as the docs say, but the game shows no time limit on that wait.
- Sizes are declared sizes, and the gauge shows them as if they were measured.
- A model that never ran starts from the pantry shelf and is up in seconds. In Sardeenz a first start
  loads it from disk.
- Every model can sleep. In Sardeenz, a model whose engine has no sleep support is stopped and
  started again instead.

## The shifts

Each shift teaches one idea. Later shifts start from a set scene, not from the previous shift's
end state.

### Shift 1: First fish

- **Idea:** the deploy flow. Import a runner, add weights, deploy, send a request.
- **Scene:** empty tray; Model B asleep on the pantry shelf; both engine crates in the catalog.
- **Jobs:** carry the vLLM crate to the engine bay; take the crane; grab B; lower it into the tray;
  pull the lever at the dispatch desk to send the first order.
- **Ways to fumble:** bring the MLServer crate (the bay spits it out); lower the fish on the rim.
- **Card:** runner import, weights, deploy with 12 GB on GPU 0, one request to `/openai/v1`.

### Shift 2: The full tray

- **Idea:** GPU memory is the limit, different engines share a GPU, and asleep is not gone.
- **Scene:** B awake in the tray (12 / 24); vLLM installed; C, P and D asleep on the shelf, new.
- **Jobs:**
  1. Deploy C (8 GB). 20 / 24.
  2. Deploy P (2 GB), the prawn. It is a predictive model, so first fetch the MLServer crate into
     the bay's second slot. 22 / 24, two engines on one GPU.
  3. Deploy D (8 GB). It does not fit: 2 GB free. The foreman: someone has to sleep. Lift B or C out
     with the crane and set it on its pantry berth, then lower D in.
  4. An order for D is served (the desk hand routes it; the player watches).
- **Ways to fumble:** lower D before making room (it bounces: no room); try P without
  MLServer.
- **Card:** required memory and the ledger; runners side by side; sleep moves a model to host RAM,
  and waking is a copy back, quicker than loading from disk.

### Shift 3: The parked order

- **Idea:** a request for a sleeping model is held, not refused, while the least recently used
  model makes room.
- **Scene:** B, D and P awake (22 / 24); C asleep. Orders for awake models flow on their own. The
  board shows when each model was last asked for.
- **Jobs:**
  1. An order for C arrives and stops at the waiting-room barrier. The bell rings once. A ring on
     the order shows its patience.
  2. Make room: C needs 8 GB and 2 are free. The board shows D was asked for longest ago. Sleep D.
  3. Wake C. The barrier lifts by itself and the order goes through: the caller just saw a slow
     first token.
  4. Three orders for D arrive together. They all park and the bell rings once. Make room again (C
     is now the one asked for longest ago), and all three are released together when D is back.
- **Ways to fumble:** sleep B instead of D. It works, but B is popular, so an order for B parks
  within seconds: that is why the rule is least recently used. B then has to be brought back before
  lunch. An order that waits too long leaves as a `503`.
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
- **Scene:** all five models, 34 GB of demand on a 24 GB tray. B, C and E awake; D and P asleep.
- **Jobs:** ninety seconds of orders for every model, with popularity that shifts. The player
  works the crane to wake what is asked for and sleep what is not. The rush starts when the player
  takes the crane.
- **Outcome:** there is no fail screen. The whistle blows when the last order has been served or has
  given up, and the foreman reads the tally: served, timed out, longest wait. Of 46 orders, doing
  nothing serves 19. The demo, which plays tidy least-recently-used by hand, serves some and loses
  some by design. A player's tally is kept for Shift 5.
- **Ways to fumble:** wake a model before making room for it.
- **Card:** what the control plane does continuously, and why it has to be software.
- **Simplified:** a parked order waits 20 seconds instead of up to two minutes. Real orders do not
  come from a fixed list; this one is fixed so that Shift 5 can repeat it.

### Shift 5: Hand over the keys

- **Idea:** declare what you want; Sardeenz does the moving.
- **Scene:** the same rush, with the same order schedule as Shift 4 (`src/levels/rush.js`). One
  difference: P has not been deployed yet, because it is the model the player deploys.
- **Jobs:**
  1. Pull the master switch in the foreman's booth; that also starts the rush. The control plane
     takes the crane: it wakes on a parked order and sleeps the least recently used model, with no
     swing and no hesitation.
  2. Mid-rush, deploy one more model from the pantry terminal. The player only asks; the foreman
     finds the room. Orders for P come in only after that, at their usual times or, for a player who
     takes long, one after the other.
  3. Watch the tally: every order served. The end card sets it beside the Shift 4 tally.
  4. The inspector (Kubernetes) looks in and ticks his clipboard: one GPU, in use, same as before.
- **Card:** wake on request, automatic eviction and packing, and that Kubernetes saw no Pod change.
- **Simplified:** there is one GPU only; the real control plane also places by engine, hardware and
  free memory across workers. Parking time is shortened, as in Shift 4. The operator's speed is
  theatrical. The real control plane limits how often it evicts (a model stays awake for a minimum
  time, and evictions per minute are capped), so it would not swap this fast. The operator passes
  over a model that is in the middle of an answer when another one can sleep instead. A new model
  goes straight from the shelf to the tray; a first start really loads it from disk.

### Shift 6: Room to breathe

- **Idea:** with elastic caches, language models can be placed beyond the sum of their declared
  sizes, because their caches grow and shrink with traffic.
- **Scene:** B and C awake, sized the rigid way (20 / 24). D asleep and wanted: it does not fit.
- **Jobs:**
  1. Open the co-location valve at the tray. B and C slim down to their fixed part (weights and
     runtime) plus a small preallocated cache; the rest of the tray becomes room to grow.
  2. Lower D in. Three language models that declare 28 GB on one 24 GB tray, which the ledger alone
     would refuse.
  3. Watch three orders for B. A busy fish swells as its cache grows and slims again afterwards.
     "Room to grow", on the board above the tray, tightens when a model is added and when traffic
     rises.
  4. A rush of twelve orders, four for each model: pull the desk lever for every one. Room to grow drops to
     about zero and comes back when the orders are done. Nobody is put to sleep.
- **Ways to fumble:** lower D before opening the valve (it bounces); lift a model out in the rush to
  "make room". It finishes its orders in hand; later orders for it park and can time out.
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
  - Lifting a model out frees its place in the tray, as in every shift.

### Later, not built

Free play (a sandbox with every tool unlocked), a second tray with rebalancing between GPUs, the
slicing press as a "before" level, and more Lego-games extras: studs to collect and props that build
themselves.

## Scores

Time on the clock, fumbles, orders served and timed out, longest wait. No stars and no fail states.
Shift 4's tally is kept (in memory, and in `localStorage` when available) so Shift 5 can show the
comparison.

## Decisions so far

| Date       | Decision                                                                                                                                                 |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-23 | Cannery theme from the existing film, not a new metaphor                                                                                                 |
| 2026-12-23 | First audience is a player at home; the game is a pitch for a concept, not product training                                                              |
| 2026-12-23 | Third-person character over a top-down "hand"; Lego-games feel                                                                                           |
| 2026-12-23 | One 24 GB tray for all six shifts; second GPU deferred                                                                                                   |
| 2026-12-23 | Lives in `game/` of this repo; plain ES modules, no build step                                                                                           |
| 2026-12-24 | One engine and level API, one file per shift                                                                                                             |
| 2026-12-24 | A model drains before it sleeps, as the docs describe                                                                                                    |
| 2026-12-24 | Shift 5's operator is faster than the real control plane (a simplification): the real one keeps a model awake a minimum time and has an eviction breaker |
| 2026-12-24 | After play-testing: foreman's panel at the bottom right, key legend and Controls block, optional follow camera, music with its own switch                |
