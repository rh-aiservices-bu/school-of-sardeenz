# The Cannery

A small third-person browser game that explains Sardeenz by letting you do its job by hand: you
walk a cannery floor where a GPU is a tray of brine and models are giant sardines, and you fit
engines, drive the crane and serve orders.

It is an experiment for explaining the concept. It simulates Sardeenz and talks to no cluster.

- **Design, level plan and the translation table:** [`docs/DESIGN.md`](docs/DESIGN.md)
- **How a shift is written:** [`docs/ENGINE.md`](docs/ENGINE.md)
- **For agents and contributors:** [`AGENTS.md`](AGENTS.md)

## The eight shifts

1. **First fish:** import a runner, add weights, deploy a model and send a request.
2. **The full tray:** GPU memory is the limit, two engines share it, and sleep gives back most of a model's memory, not all.
3. **The parked order:** a request for a sleeping model is held while the least recently used model
   makes room.
4. **Rush hour:** nobody can do this by hand, and the shift is designed to be lost.
5. **Hand over the keys:** the same rush, with Sardeenz doing the moving.
6. **Room to breathe:** elastic caches place models beyond the sum of their declared sizes.
7. **Next tray over:** a GPU runs short, and you move a model to another one without dropping a request.
8. **It moves itself:** the same move, made by automatic rebalancing.

## Run it

No build step. Serve this folder as static files and open it:

```bash
npx serve game        # or: python3 -m http.server -d game 8080
```

Opening `index.html` straight from disk does not work, because browsers refuse ES modules over
`file://`. three.js r128 and the two fonts load from public CDNs.

## Controls

|                           | Phone                      | Desktop                               |
| ------------------------- | -------------------------- | ------------------------------------- |
| Walk                      | Left thumb                 | WASD or arrows                        |
| Look                      | Drag on the right          | Mouse (click to capture, Esc to free) |
| Act                       | Round button               | Left click, E, Space, Enter           |
| Drive crane               | Left thumb, left and right | A and D                               |
| Leave crane               | "Step back" button         | Q                                     |
| Camera follows the worker | Camera button, top right   | The same                              |
| Music, effects            | Quavers and "FX" buttons   | The same                              |
| Leave shift               | Menu button twice          | Menu button twice, or Esc twice       |

The follow camera is off until you turn it on. Your choices for the camera, the music and the effects are remembered. Esc leaves the shift only while the mouse is free. "Watch the demo" plays a shift by itself, by the same rules as a player.

## Test it

```bash
node game/tests/playthrough.mjs              # everything
node game/tests/playthrough.mjs --shift N    # one shift
node game/tests/playthrough.mjs --engine     # only the engine's checks
node game/tests/playthrough.mjs --shots <dir>  # also save screenshots; works with the others
```

The test checks the engine, then plays every shift headlessly, with the demo bot and by keyboard,
classic mistakes included. It needs `playwright` and a local `three.min.js` (r128); see the header
of [`tests/playthrough.mjs`](tests/playthrough.mjs) for `CHROME_PATH` and `THREE_MIN_JS`.
