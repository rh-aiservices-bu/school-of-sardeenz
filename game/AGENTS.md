# game/ — The Cannery

A third-person browser game that explains Sardeenz. Read [`docs/DESIGN.md`](docs/DESIGN.md) before
changing anything: it holds the metaphor's translation table, the look rules and the plan for every
shift. This folder is independent of the platform components and shares no code with them.

## Stack and layout

- Plain browser ES modules, **no build step and no dependencies to install**. three.js r128 is a
  global loaded by a `<script>` tag from cdnjs; the modules read it as `window.THREE`.
- `index.html`, `style.css`: the page, the HUD and the cards. `src/`: the game. `tests/`: the
  headless playthrough. `docs/`: design and engine guide.

```
game/
├── index.html, style.css
├── src/
│   ├── main.js      # entry point and frame loop
│   ├── engine/      # room, crane, tray, orders, bot, camera, HUD: nothing about any one shift
│   └── levels/      # index.js (registry) and one file per shift
├── tests/
│   ├── playthrough.mjs  # the runner
│   ├── harness.mjs      # browser, demo run, keyboard player
│   ├── engine.mjs       # parking, 503s, sizes, crane hooks: checked apart from any shift
│   └── shifts/          # one test per built shift
└── docs/DESIGN.md, docs/ENGINE.md
```

To write or change a shift, work from [`docs/ENGINE.md`](docs/ENGINE.md): the level's shape, every
event and action, the demo and the test. The engine must stay free of shift-specific code.

## Rules

- **Accuracy first.** A level may only show behaviour the repo's docs describe
  (`docs/how-it-works/`, `docs/usage/`). If you simplify, say so in the level's "Simplified" list in
  `docs/DESIGN.md`. Never invent a Sardeenz feature for the sake of gameplay.
- **Vocabulary** comes from `docs/how-it-works/glossary.md`: tray, pantry shelf, crane, dispatch
  desk, departures board, waiting room, foreman, inspector. Engines are "runners".
- **No floating labels.** Text in the scene is painted on a surface with `sign()`. The HUD is the
  quest list, the foreman's line, counters, tickets for parked orders, one action button and the
  small "Step back" button at the crane.
- **Colours come from `P` in `src/engine/kit.js`.** Coral is inference traffic, yellow is control,
  mint is "ok". Do not add a colour without a meaning.
- **No dead ends.** A mistake costs time, makes noise and is counted as a fumble. It never blocks
  progress or loses state.
- **The demo is a player.** `botInput()` may only do what a player can: move the stick and press
  the action button when the prompt allows. It must finish every shift.
- **One page works everywhere:** phone landscape and portrait, desktop keyboard and mouse. Check
  both sizes in the test's screenshots.
- **The page is also published as a claude.ai artifact**, whose sandbox blocks: any host other than
  cdnjs, jsDelivr, unpkg and Google Fonts; `alert`/`confirm`/`prompt`; downloads; `window.open`.
  `localStorage` may throw: wrap it in `try`/`catch` and work without it. Pointer lock and audio
  must start from a click and tolerate refusal.

## Verify before you say it works

```bash
node game/tests/playthrough.mjs --shots /tmp/shots             # everything
node game/tests/playthrough.mjs --shift 2 --shots /tmp/shots   # one shift
```

- Every shift needs both runs in the test: the demo bot, and a keyboard run that makes the shift's
  mistakes on purpose and still finishes.
- Look at the screenshots. A passing test with an unreadable sign or a fish through a wall is not
  done.
- Rendering is slow in a headless software renderer. The test steps the game clock with
  `window.__skipRender` set and draws only the frames it captures; keep it that way.
- Format with the repo's Prettier settings and keep `eslint` clean (`eslint.config.js` at the root
  has a block for this folder). Update the root `CHANGELOG.md` under `[Unreleased]`.
