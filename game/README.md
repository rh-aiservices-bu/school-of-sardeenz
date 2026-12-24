# The Cannery

A small third-person browser game that explains Sardeenz by letting you do its job by hand: you
walk a cannery floor where a GPU is a tray of brine and models are giant sardines, and you fit
engines, drive the crane and serve orders.

It is an experiment for explaining the concept. It simulates Sardeenz and talks to no cluster.

- **Design, level plan and the translation table:** [`docs/DESIGN.md`](docs/DESIGN.md)
- **How a shift is written:** [`docs/ENGINE.md`](docs/ENGINE.md)
- **For agents and contributors:** [`AGENTS.md`](AGENTS.md)

## Run it

No build step. Serve this folder as static files and open it:

```bash
npx serve game        # or: python3 -m http.server -d game 8080
```

Opening `index.html` straight from disk does not work, because browsers refuse ES modules over
`file://`. three.js r128 and the two fonts load from public CDNs.

## Controls

|             | Phone                      | Desktop                               |
| ----------- | -------------------------- | ------------------------------------- |
| Walk        | Left thumb                 | WASD or arrows                        |
| Look        | Drag on the right          | Mouse (click to capture, Esc to free) |
| Act         | Round button               | Left click, E, Space                  |
| Drive crane | Left thumb, left and right | A and D                               |
| Leave crane | "Step back" button         | Q                                     |

"Watch the demo" plays a shift by itself, by the same rules as a player.

## Test it

```bash
node game/tests/playthrough.mjs            # add --shots <dir>, or --shift N for one shift
```

The test plays every shift headlessly, once with the demo bot and once by keyboard with the
classic mistakes included. It needs `playwright` and a local `three.min.js` (r128); see the header
of [`tests/playthrough.mjs`](tests/playthrough.mjs) for `CHROME_PATH` and `THREE_MIN_JS`.
