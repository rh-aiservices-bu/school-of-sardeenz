# Design System — "Calm Ops"

The dashboard's visual language: quiet blue-tinted neutrals, white/navy raised surfaces, one
confident blue accent, soft radii, tinted status pills and a vivid model palette. Light and dark
are the same system with different token values — components never branch on theme.

Reference mockups: [`docs/assets/design/overview-light.png`](../assets/design/overview-light.png)
and [`docs/assets/design/overview-dark.png`](../assets/design/overview-dark.png).

## Principles

1. **Calm surfaces, one accent.** Three planes, lightest inside: tinted page → off-white card →
   pure-white inner element (row, panel, input). Blue is reserved for actions, links, selection
   and focus — never for decoration.
2. **Tint, don't shout.** Status colour is a soft background plus a saturated text tone, not a
   filled block (except primary buttons).
3. **Data keeps its colour.** Model colours come from one palette so the same model reads the
   same in every view, in both themes.
4. **Soft geometry.** Cards 16 px, insets 12 px, controls 8 px, pills 6 px. No hard 90° corners.
5. **Tokens or nothing.** Application code uses `--sdz-*` or PatternFly semantic tokens. A raw hex
   in a component is a bug.

## Theme architecture

| Piece                                                                   | Where                                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------------------- |
| Theme state, `localStorage` key `theme`, `prefers-color-scheme` default | `dashboard/src/contexts/ThemeContext.tsx`                     |
| Dark class toggled on `<html>`                                          | `pf-v6-theme-dark`                                            |
| Token blocks and component overrides                                    | `dashboard/src/styles/theme.css`                              |
| Import order (must stay last)                                           | `dashboard/src/main.tsx` — `./styles/theme.css` after `./App` |

`theme.css` is imported after the app module so Vite emits it after every PatternFly component
stylesheet and these rules win at equal specificity. It has exactly two value blocks
(`:root` and `:root.pf-v6-theme-dark`); everything below them is theme-agnostic and reads tokens.

## Tokens

### Surfaces

| Token                        | Light     | Dark      | Used by                                |
| ---------------------------- | --------- | --------- | -------------------------------------- |
| `--sdz-surface-page`         | `#f1f5fb` | `#111727` | page, masthead, page sections          |
| `--sdz-surface-raised`       | `#fbfdff` | `#121a2c` | cards, tables, menus, modals           |
| `--sdz-surface-sidebar`      | `#f8fafd` | `#0f1626` | sidebar                                |
| `--sdz-surface-inset`        | `#eef3fa` | `#1b2538` | GPU panels, table header, worker strip |
| `--sdz-surface-inset-strong` | `#e6edf6` | `#22304a` | stronger insets                        |
| `--sdz-surface-hover`        | `#e9f0fa` | `#1a2436` | row/menu hover                         |
| `--sdz-surface-active`       | `#dcebfd` | `#1d2c47` | selected nav, segmented control        |
| `--sdz-page-glow`            | `#e3eefc` | `#182440` | radial glow behind the content         |

### Borders and text

| Token                  | Light     | Dark      | Used by                             |
| ---------------------- | --------- | --------- | ----------------------------------- |
| `--sdz-border-subtle`  | `#e6eaed` | `#243044` | card borders, dividers, table frame |
| `--sdz-border-default` | `#d8e1ec` | `#2e3c52` | inputs, hover borders               |
| `--sdz-border-strong`  | `#c6d2e0` | `#3a4a63` | emphasized borders                  |
| `--sdz-text`           | `#16202e` | `#e8eef8` | body, headings, table headers       |
| `--sdz-text-muted`     | `#5f7186` | `#9aa9bf` | labels, captions, secondary copy    |
| `--sdz-text-faint`     | `#8494a8` | `#74859c` | decorative/disabled-adjacent copy   |

### Accent, links, status

| Token                 | Light     | Dark      | Used by                                       |
| --------------------- | --------- | --------- | --------------------------------------------- |
| `--sdz-accent`        | `#2f6fdb` | `#4f8ef7` | icons, selection, active markers, sort arrows |
| `--sdz-accent-hover`  | `#2761c2` | `#6da3ff` | accent hover                                  |
| `--sdz-accent-strong` | `#1d4fa8` | `#2f6fdb` | accent pressed                                |
| `--sdz-accent-fill`   | `#2f6fdb` | `#2f6fdb` | primary button fill (white text, AA)          |
| `--sdz-accent-soft`   | `#dcebfd` | `#1d2c47` | selected control fill                         |
| `--sdz-link`          | `#1d5ecf` | `#7aa7ff` | links, "Open full view"                       |
| `--sdz-focus`         | `#2f6fdb` | `#6da3ff` | focus ring                                    |

Status tints are pairs (`*-bg` + `*-text`): green `#d3f9e3`/`#0e5c3a` light and
`#153535`/`#92cfb6` dark; blue `#dbeafe`/`#1e40af` and `#18294a`/`#a9c4ff`; orange
`#ffedd5`/`#9a3412` and `#3a2a14`/`#f7c27a`; red `#fee2e2`/`#991b1b` and `#3a1b1e`/`#f3a2a2`;
gray `#eef2f6`/`#374151` and `#1e293b`/`#c2ccda`.

### Data visualisation

| Token                                   | Light                 | Dark                  | Used by                     |
| --------------------------------------- | --------------------- | --------------------- | --------------------------- |
| `--sdz-bar-other`                       | `#94a3b8`             | `#55657c`             | "Other" VRAM segment        |
| `--sdz-bar-free`                        | `#e6e9ef`             | `#333f52`             | free VRAM segment and track |
| `--sdz-donut-track`                     | `#e6e9ef`             | `#333f52`             | donut free arc              |
| `--sdz-donut-start` / `--sdz-donut-end` | `#18bbd3` → `#2f6fdb` | `#18bbd3` → `#4f8ef7` | donut gradient              |

Model palette (`dashboard/src/utils/memorySegments.ts`, `MODEL_PALETTE_HEX`):
`#3FC070`, `#F0A012`, `#6573EC`, `#D9A406`, `#18BBD3`, `#A78BFA`, `#EF6B6B`, `#EC4899`,
`#84CC16`, `#14B8A6`, `#F97316`, `#0EA5E9`, `#8B5CF6`, `#22C55E`. Assignment is collision-free
per view (`assignModelColors`) and stable by model name.

### Elevation and shape

| Token                  | Light                                                        | Dark                           |
| ---------------------- | ------------------------------------------------------------ | ------------------------------ |
| `--sdz-shadow-card`    | `0 1px 2px rgb(16 24 40 / 4%), 0 2px 6px rgb(16 24 40 / 5%)` | `0 1px 2px rgb(0 0 0 / 35%)`   |
| `--sdz-shadow-float`   | `0 8px 24px rgb(16 24 40 / 12%)`                             | `0 10px 28px rgb(0 0 0 / 45%)` |
| `--sdz-radius-card`    | `16px`                                                       | `16px`                         |
| `--sdz-radius-inset`   | `12px`                                                       | `12px`                         |
| `--sdz-radius-control` | `8px`                                                        | `8px`                          |
| `--sdz-radius-pill`    | `6px`                                                        | `6px`                          |

## PatternFly mapping

The theme maps PatternFly's semantic tokens once, so every PF component inherits the system:

| PF token                                                          | Maps to                                     |
| ----------------------------------------------------------------- | ------------------------------------------- |
| `--pf-t--global--background--color--primary--default`             | `--sdz-surface-raised`                      |
| `--pf-t--global--background--color--secondary--default`           | `--sdz-surface-page`                        |
| `--pf-t--global--background--color--tertiary--default`            | `--sdz-surface-inset`                       |
| `--pf-t--global--background--color--action--plain--alt--hover`    | `--sdz-surface-hover`                       |
| `--pf-t--global--background--color--action--plain--alt--clicked`  | `--sdz-surface-active`                      |
| `--pf-t--global--background--color--control--default`             | `--sdz-surface-raised`                      |
| `--pf-t--global--background--color--floating--default`            | `--sdz-surface-raised`                      |
| `--pf-t--global--background--color--floating--secondary--default` | `--sdz-surface-sidebar`                     |
| `--pf-t--global--border--color--50/100/200/300/400`               | `--sdz-border-subtle/default/strong`        |
| `--pf-t--global--text--color--regular/subtle`                     | `--sdz-text` / `--sdz-text-muted`           |
| `--pf-t--global--text--color--link--default/hover`                | `--sdz-link` / `--sdz-link-hover`           |
| `--pf-t--global--color--brand--default/hover/clicked`             | `--sdz-accent-fill` / `-hover` / `-clicked` |
| `--pf-t--global--color--brand--subtle--default`                   | `--sdz-accent-soft`                         |
| `--pf-t--global--color--nonstatus--<colour>--default`             | `--sdz-label-<colour>-bg`                   |
| `--pf-t--global--text--color--nonstatus--on-<colour>--default`    | `--sdz-label-<colour>-text`                 |
| `--pf-t--global--border--radius--control--default`                | `--sdz-radius-control`                      |
| `--pf-t--global--border--radius--action--default`                 | `--sdz-radius-control`                      |

`--sdz-accent-fill` is deliberately darker than `--sdz-accent` in dark mode: primary buttons
carry white text and need 4.5:1, while icons/links sit on the dark surfaces and need the lighter
blue.

## Components

### Page shell

- Page background `--sdz-surface-page`; a radial `--sdz-page-glow` at the top-right of the main
  container.
- Masthead: page surface, 1 px `--sdz-border-subtle` bottom border. The wordmark is live text in
  the heading face — 25 px, bold, `--sdz-text`, `-0.01em` tracking — beside the original fish icon;
  do not reintroduce the red wordmark asset.
- Sidebar: `--sdz-surface-sidebar`, 1 px end border, nav items inset from the edge.

### Navigation

- Group titles: 13 px, bold, `--sdz-text`, 16 px inline padding.
- Links: `--sdz-radius-control`, 8 px inset, `--sdz-text-muted`; hover text goes to `--sdz-text`.
- Current item: `--sdz-surface-active` fill, bold text, plus a single 3 px × 26 px accent bar
  outside the rounded surface (`::before`, `--sdz-accent`). PatternFly's own item-level indicator
  (`.pf-v6-c-nav__item::before`) is hidden — never show two bars.
- Density: section gap 8 px (`--pf-v6-c-nav--RowGap`), item gap 2 px
  (`--pf-v6-c-nav__list--RowGap`), 6 px block padding per link, 8 px nav block padding, and 8 px/2 px
  group-title margins — 7 destinations over 4 groups must never fill the sidebar height.
- Items under a group are indented 16 px (`NAV_ITEM_STYLE` in `AppLayout.tsx`).

### Cards

PatternFly `Card` defaults to `--sdz-surface-raised` (off-white, `#f5f9fc` in light),
`--sdz-border-subtle`, 16 px radius; the theme adds `--sdz-shadow-card`. Inner elements
(worker strip, GPU panels, URL inputs, model-state rows) use `--sdz-surface-inset` — pure white in
light — with `--sdz-radius-inset`/`--sdz-radius-control` and `--sdz-shadow-inner`, so they stand
out from the panel instead of merging into it. A whole-card link keeps the card look (`CARD_LINK_STYLE` in
`ClusterOverview.tsx`) and only the border strengthens on hover.

- KPI tiles: `isCompact` cards, 2×2 or 1×3 depending on the rail; 2xl number, 6 px-tinted labels.
- Placement panel: raised card; worker strip and GPU panels use `--sdz-surface-inset`,
  `--sdz-radius-inset`, `--sdz-border-subtle`.

### Labels / pills

`border-radius: 6px`, bold text, background/text pairs from the status tints. Never put white
text on a soft tint.

### Tables

1 px `--sdz-border-subtle` frame, `--sdz-radius-inset`, clipped corners; header band
`--sdz-surface-inset` with `--sdz-text` bold labels. A sorted column keeps body-text colour and
only its arrow is `--sdz-accent` (the default PF brand colour fails AA on the dark header).

### Controls

- Buttons and menu toggles: `--sdz-radius-control` (8 px), primary fill `--sdz-accent-fill`,
  white label.
- Selected segmented control: `--sdz-accent-soft` fill, `--sdz-accent` icon, no heavy outline.
- Inputs: raised background, `--sdz-border-default`, 8 px radius.

### Progress bars

PatternFly paints the track from `--pf-v6-c-progress__bar--BackgroundColor` and the fill from
`--pf-v6-c-progress__indicator--BackgroundColor`; `theme.css` sets them on `.pf-v6-c-progress` to
`--sdz-bar-free` and `--sdz-accent`, so the track stays neutral and the fill follows `value`. PF's
status variants (`.pf-m-success`/`warning`/`danger`) set the indicator property at a higher
specificity and keep their own colours. The declarations must stay on the component element: a
`:root` (or `:root.pf-v6-theme-dark`) declaration of a `--pf-v6-c-progress__*` property is only
inherited into it and loses to PF's own rule, and a direct `background-color` on
`.pf-v6-c-progress__bar` repaints the whole track — the bug #444 fixed.

### Charts

- VRAM donut: `url(#sdz-vram-gradient)` for the used arc, `--sdz-donut-track` for free. The
  gradient is a hidden `<defs>` block in `ClusterOverview.tsx` using
  `--sdz-donut-start`/`--sdz-donut-end`, so it follows the theme. The center title/subtitle and
  chart axis labels read `--sdz-text`/`--sdz-text-muted` through the `--pf-v6-chart-*` fill
  overrides in `theme.css` — PF's chart tokens are fixed dark defaults and vanish on dark cards.
- Stacked bars: model colours from `MODEL_PALETTE_HEX`; Other/Free from `--sdz-bar-other` /
  `--sdz-bar-free` (CSS variables are valid fills in the inline bar and SVG charts). Each model
  segment carries a slight sheen — 16 % toward white at the leading edge, full colour at the
  trailing edge (`segmentFill` for CSS bars, generated `<linearGradient>` defs for the Victory
  bars) — echoing the donut's gradient; neutral segments stay flat. PatternFly's 1 px white
  chart-bar stroke is neutralised with `--pf-v6-chart-bar--data--stroke: transparent` so segments
  join seamlessly on dark cards.
- Sleeping segments render at 55 % opacity; the moon icon stays muted.

## Accessibility

Measured contrast (WCAG 2.1 AA needs 4.5:1 for body text):

| Pair                                      | Ratio |
| ----------------------------------------- | ----- |
| Light text `#16202e` on page `#f1f5fb`    | 14.99 |
| Light muted `#5f7186` on raised `#fbfdff` | 4.91  |
| Light link `#1d5ecf` on page              | 5.40  |
| Light green pill text on tint             | 7.06  |
| Dark text `#e8eef8` on raised `#121a2c`   | 14.89 |
| Dark muted `#9aa9bf` on raised            | 7.27  |
| Dark link `#7aa7ff` on raised             | 7.27  |
| White on primary fill `#2f6fdb`           | 4.75  |

`npm run test:e2e -w @sardeenz/dashboard -- accessibility.spec.ts` runs axe over both themes'
surfaces; it is a required gate for token changes. Rules learned the hard way:

- Table header text must be `--sdz-text`, not `--sdz-text-muted` on the inset header band.
- A sorted header's label must not use PF's brand-clicked colour.
- Affordance text (e.g. control labels) must appear in its accessible name.

## Adding a component

1. Use a PatternFly component first; it already maps the semantic tokens.
2. If PF has no equivalent, build with `--sdz-*` tokens (surface/text/border/radius/shadow) and
   keep state colours in the token blocks.
3. Add the light **and** dark value to both token blocks if a new token is unavoidable.
4. No raw hex, no `pf-v6-theme-dark` checks inside components, no `!important`.
5. Verify both themes with a Playwright screenshot (set `localStorage.theme` before `goto`) and run
   the accessibility suite.

## Files

| File                                                      | Role                                |
| --------------------------------------------------------- | ----------------------------------- |
| `dashboard/src/styles/theme.css`                          | token blocks + component rules      |
| `dashboard/src/contexts/ThemeContext.tsx`                 | theme state and `<html>` class      |
| `dashboard/src/utils/memorySegments.ts`                   | model palette and stable assignment |
| `dashboard/src/utils/gpuMemoryPanel.ts`                   | bar data incl. Other/Free tokens    |
| `dashboard/src/pages/ClusterOverview/ClusterOverview.tsx` | donut gradient defs, card links     |
| `dashboard/src/components/ModelsPlacementPanel.tsx`       | inset panels, bars, tooltips        |
| `dashboard/src/components/AppLayout.tsx`                  | masthead/sidebar/nav structure      |
| `docs/assets/design/`                                     | reference mockups                   |

## Changelog

- Introduced with the light/dark mockups: blue-tinted surfaces, soft geometry, tinted pills,
  vivid model palette, gradient donut, grouped nav restyle, framed tables.
