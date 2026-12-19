# Theming: palettes and the colour token contract

Decision B29 (`docs/decisions.md`). Every colour the console and the super-admin console paint
comes from one **palette**: plain data in `packages/web-ui/src/theme/palettes/`, checked against one
**token contract** (`packages/web-ui/src/theme/tokens.ts`). Changing the look of the product is
adding a palette file and naming it in config, not editing stylesheets.

The default palette is **Newsprint**: black ink on white paper, one Klein blue for every action
and link, acid lime only for what is live, and only ever on black. Flat (no gradients, no coloured
glows), sharper corners, heavier rules. **Classic** is the look before it (violet with a glow,
orange for live), kept value for value so rolling back is one word.

## 1. How it fits together

```
packages/web-ui/src/theme/
  tokens.ts            the contract: TOKEN_GROUPS (every token name, grouped, each group documented),
                       the Tokens, Palette and PaletteShape types. No imports.
  palettes/classic.ts  one palette per file: { id, name, description, shape, dark, light }.
  palettes/newsprint.ts    Only `import type`, so Node loads them without a bundler.
  palettes/index.ts    the registry: PALETTES, DEFAULT_PALETTE_ID ('newsprint'), getPalette().
  derive.ts            what is derived, not stored: the radius scale, the accent glow, withAlpha.
  css.ts               paletteCss(palette) → CSS text; applyPalette(id) → <style id="palette">.
  index.ts             the public entry, `@magick-agency/web-ui/theme`.
```

At start-up each app's `main.tsx` calls `applyPalette(id)` before the first render:

- the console with its brand pack's palette (`brandPaletteId()`, from `"palette"` in
  `brands/<id>/brand.config.json`, default `DEFAULT_PALETTE_ID`), then `applyBrandColors()`;
- the super-admin console with `DEFAULT_PALETTE_ID` (it has no brand packs).

`applyPalette` writes `paletteCss(palette)` into `<style id="palette">` in `<head>`, reusing it on
a second call (so a later palette switch is one more call). The CSS is:

```css
:root{--radius:4px;--radius-lg:6px;…;--bg-primary:#0d0d0d;…;--shadow-glow:…}   /* dark */
[data-theme='light']{--bg-primary:#f3f3f0;…}                                      /* light */
```

The theme (light or dark) stays what it was (AS14): the `data-theme` attribute on `<html>`, set
by `applyTheme`. The two selectors weigh the same, so the light block comes after the dark one.

`packages/web-ui/src/global.css` holds no colour token any more: only the fonts, layout sizes, the
transition curve, `color-scheme`, the India tricolour (a flag's colours are not a palette's), and
the base element styles, which read the tokens.

## 2. The token contract

`tokens.ts` is the source; this is its shape. Names say what a colour is **for**, never what
colour it is (the chart series are the one exception, named by hue as a legend names a series).

| Group | Tokens | For |
|---|---|---|
| ground | `bg-primary`, `bg-secondary`, `bg-tertiary`, `bg-elevated`, `page-wash` | the page, cards, trays, hover rows and popovers; `page-wash` an image over the page (`none` for plain) |
| text | `text-primary`, `text-secondary`, `text-muted` | body, labels, hints; each 4.5:1 on every ground |
| accent | `accent`, `accent-hover`, `accent-subtle`, `accent-glow`, `accent-fill`, `on-accent`, `accent-gradient`, `button-primary-bg`, `wordmark-gradient`, `gradient-surface` | what the product is CALLED. `accent` is the accent as text or a line (links, active nav, focus; 4.5:1 on surfaces); `accent-fill` the colour of a filled control with `on-accent` its label; `accent-gradient` the accent as an image behind `on-accent`; `wordmark-gradient` the product name clipped to text |
| live | `live`, `live-subtle`, `live-faint`, `live-glow`, `live-gradient`, `live-fill`, `on-live` | what the platform is DOING: live dots, progress while dialling, live rows, the listen meter. `live` as a dot or text on the page; `live-fill` with `on-live` a live chip |
| status | `success`, `warning`, `danger`, `info` and their `-subtle`; `danger-hover`, `danger-border` | status, validation, errors; luminance-matched, each 4.5:1 on a card |
| border | `border`, `border-light`, `border-strong`, `border-focus` | rules, row lines, strong edges, focus |
| chart | `teal`, `orange` | categorical series and categories |
| elevation | `shadow-sm`, `shadow-md`, `shadow-lg` | neutral shadows for what floats |
| station | `st-<state>`, `-ink`, `-soft`, `-deep` for nine states; `st-go`, `st-stop` and their `-shadow`s; `st-break-shadow` | the agent station's states (AS1); today the same in every palette |

Derived by the emitter, not stored: `--radius`, `--radius-lg`, `--radius-xl`, `--radius-2xl` (from
`shape.radius`, ×1, ×1.5, ×2, ×2.5) and `--shadow-glow`, `--shadow-glow-strong` (from
`shape.elevation` and `accent-fill`: an accent-tinted shadow for `glow`, the neutral shadows for
`soft`, nothing for `flat`).

Rules a value must keep:

- A token a consumer uses as an image (`*-gradient`, `page-wash`, `gradient-surface`) stays a valid
  image: a solid is `linear-gradient(c, c)`, nothing is `none`.
- A value may read another contract token, `var(--accent-fill)`; tooling resolves it.
- No `;` or braces in a value.
- `on-accent` should be white or near it: the checkbox tick is a white SVG.

Consumers: a filled control uses `accent-fill` with `on-accent`, never `accent` with a literal
white (the two are one colour in classic and two in Newsprint, where the text blue is lighter than
the fill blue). Accent text and outlines use `accent` / `accent-hover`.

## 3. The guards

- `pnpm lint`: `Tokens` is a closed record, so a palette missing a token, or with one the contract
  does not have, does not compile.
- `packages/web-ui/test/theme/palettes.test.ts`: every palette × theme has every token and nothing
  else (at run time too); image tokens stay images; `var()` reads only contract tokens; live is not
  the orange series; every file in `palettes/` is registered under its own id; Newsprint is flat and
  keeps AS1's station colours; the palette files import only types, and plain `node` loads the
  registry to the same values.
- `test/theme/contrast.test.ts`: WCAG contrast for the pairs that carry meaning (text on every
  ground, accent text on the surfaces, `on-accent` on `accent-fill`, `on-live` on `live-fill`,
  live on the page, each status on a card) at 4.5:1. A palette meets them all unless the test's
  `KNOWN_SHORTFALLS` lists the pair, and that list is exact both ways. Only classic has entries.
- `test/theme/css.test.ts`: the emitted CSS (both blocks, every token, order, radius, glow),
  `applyPalette` (idempotent, before the brand's `<style>`, refuses an unknown id), and that
  `global.css` declares no palette token and no colour literal but the tricolour.
- The console's `src/__tests__/components/stationContrast.test.ts` checks the station's two fixed
  pairs in every palette.

## 4. Add a palette

1. Copy `palettes/newsprint.ts` to `palettes/<id>.ts`; set `id`, `name`, `description`, `shape`,
   and every value in `dark` and `light`. Import only `type Palette`.
2. Add it to `PALETTES` in `palettes/index.ts`.
3. Run `pnpm test` in `packages/web-ui`: the contrast test names any pair under 4.5:1. Fix the
   values; a new palette gets no `KNOWN_SHORTFALLS` entry.
4. Pick it: `"palette": "<id>"` in the console's brand pack; for the super-admin console, or for
   every app, change `DEFAULT_PALETTE_ID`.
5. Check both apps in both themes (`pnpm --filter @magick-agency/console dev`), the station in
   particular.

Rolling Newsprint back is step 4 alone: `"palette": "classic"`.

## 5. Brand packs over a palette

A brand pack (`apps/console/brands/<id>/brand.config.json`, B17) picks the palette and may override
a little of it. The console writes its overrides into `<style id="brand-accent">` after the
palette's `<style>`, so the brand wins where it says something and the palette stands everywhere
else (`apps/console/src/brand/index.ts`, `brandCss`).

- `palette`: the palette id (optional; default `DEFAULT_PALETTE_ID`). A name no palette has fails
  the build.
- `colors` (optional): `accent`, `accentHover`, and optional light-theme pair. When set they
  replace the accent family in both themes: `accent`, `accent-hover`, `accent-subtle`,
  `accent-glow`, `border-focus` (alpha-derived), `accent-fill` (the accent), `accent-gradient`
  (accent to hover, at `style.gradientAngle`), and the glow, tinted from the accent. The accent is
  then used as both text and fill, so it must read at 4.5:1 both ways.
- `style` (optional): `radius` replaces the palette's radius scale; `elevation` its glow;
  `flatButtons` sets `button-primary-bg` to `var(--accent-fill)`; `gradientAngle` applies only to
  a brand accent's gradient.

A brand that states none of these overrides nothing (the shipped `magick-agency` pack:
`"palette": "newsprint"` and no colours).

## 6. Before the first paint

`applyPalette` runs from `main.tsx`, the same moment `applyTheme` already ran, before React renders.
Until the module script runs the page has no colours of its own: the browser paints its own canvas
in the `color-scheme` of `global.css` (dark), as before this change. Neither `index.html` carries a
`theme-color` meta, an inline style or a pre-render theme script. A pre-render script that sets
`data-theme` and the palette from `index.html` would remove that first frame; it is not built.

## 7. The mobile app

Planned: the agent app's colours (`apps/mobile/lib/app/theme/`, today mirrored by hand) are to be
generated by tooling from this registry. A Node script can `import` `palettes/index.ts` as it is
(the test above proves it) and read `PALETTES[id].dark` / `.light` and `shape`. This section is
for that tooling to describe: the script, its output, and how the app picks a palette.
