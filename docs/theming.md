# Theming: palettes and the colour token contract

Decision B29 (`docs/decisions.md`). Every colour the console, the super-admin console and the agent
app (§7, generated) paint comes from one **palette**: plain data in
`packages/web-ui/src/theme/palettes/`, checked against one **token contract**
(`packages/web-ui/src/theme/tokens.ts`). Changing the look of the product is adding a palette file
and naming it in config, not editing stylesheets.

Deliberately outside the palettes:

- **Report PDFs** keep their own print palette (`apps/report-renderer/src/pdf/styles.ts`).
- **Mail** has one accent, kept by hand: `DEFAULT_BRAND_ACCENT`
  (`apps/server/src/notifications/templates/invite-email.layout.ts`) is the default palette's light
  `accent-fill` (`#1f3bd6`); `PLATFORM_BRAND_ACCENT` overrides it. A mail cannot read CSS
  variables, and no test ties it to the palette.
- **The app's native screens**, drawn before Flutter runs, carry hand-kept copies of the default
  palette's light colours, checked by `tooling/palette-dart.test.mjs`: Android's two
  `launch_background.xml` and iOS's `LaunchScreen.storyboard` are `bg-primary`; Android's
  lock-screen ring (`RingCopy.kt`) is the `st-coming` band with `st-coming-ink` for its title,
  Answer on `st-go` and Decline on `st-stop`, both labelled `st-go-ink`.

The default palette is **Newsprint**: black ink on white paper, one Klein blue for every action
and link, acid lime only for what is live, and only ever on black. Flat (no gradients, no coloured
glows), sharper corners, heavier rules. **Classic** is the look before it (violet with a glow,
orange for live), its tokens kept value for value, but for what the old look rendered rather than
what `global.css` said (the accent gradient, §2), so rolling the console back is one word (§4).

## 1. How it fits together

```
packages/web-ui/src/theme/
  tokens.ts            the contract: TOKEN_GROUPS (every token name, grouped, each group documented),
                       the Tokens, Palette and PaletteShape types. No imports.
  palettes/classic.ts  one palette per file: { id, name, description, shape, dark, light }.
  palettes/newsprint.ts    Only `import type`, so Node loads them without a bundler.
  palettes/index.ts    the registry: PALETTES, DEFAULT_PALETTE_ID ('newsprint'), getPalette().
  derive.ts            what is derived, not stored: the radius scale, the accent glow, withAlpha,
                       shade (a brand accent's pressed edge).
  css.ts               paletteCss(palette) → CSS text; applyPalette(id) → <style id="palette">.
  prepaint.ts          prepaintTags(): the palette and a theme script for index.html (§6);
                       `@magick-agency/web-ui/theme/prepaint`, used by the apps' vite configs.
  index.ts             the public entry, `@magick-agency/web-ui/theme`.
```

At start-up each app's `main.tsx` calls `applyPalette(id)` before the first render:

- the console with its brand pack's palette (`brandPaletteId()`, from `"palette"` in
  `brands/<id>/brand.config.json`, default `DEFAULT_PALETTE_ID`), then `applyBrandColors()`;
- the super-admin console with `DEFAULT_PALETTE_ID` (it has no brand packs).

`applyPalette` writes `paletteCss(palette)` into `<style id="palette">` in `<head>`, reusing it on
a second call (so a later palette switch is one more call), and puts the palette's
`shape.disabled` on `<html data-disabled-style>`. The build has already inlined the same
`<style>` into `index.html` (§6), which `applyPalette` keeps as it is. The CSS is:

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
| accent | `accent`, `accent-hover`, `accent-subtle`, `accent-glow`, `accent-fill`, `on-accent`, `accent-fill-shadow`, `accent-gradient`, `button-primary-bg`, `wordmark-gradient`, `gradient-surface` | what the product is CALLED. `accent` is the accent as text or a line (links, active nav, focus; 4.5:1 on surfaces); `accent-fill` the colour of a filled control with `on-accent` its label; `accent-fill-shadow` the pressed edge under a raised accent button (the fill a shade darker, as `st-go-shadow` is `st-go`'s); `accent-gradient` the accent as an image behind `on-accent`; `wordmark-gradient` the product name clipped to text. Classic's `accent-gradient` is the pair the console rendered before B29 (its brand pack laid it over `global.css`'s own): dark `#7c5cfc` → `#9b82ff`, light `#6a4de4` → `#5a40ce`; the super-admin console, which showed `global.css`'s, shifts slightly in classic |
| live | `live`, `live-subtle`, `live-faint`, `live-glow`, `live-gradient`, `live-fill`, `on-live` | what the platform is DOING: live dots, progress while dialling, live rows, the listen meter. `live` as a dot or text on the page; `live-fill` with `on-live` a live chip |
| status | `success`, `warning`, `danger`, `info` and their `-subtle`; `danger-border`; `danger-fill`, `danger-fill-hover`, `on-danger`; `success-fill`, `on-success` | status, validation, errors; luminance-matched. Each status colour is TEXT: 4.5:1 on a card, and on its own `-subtle` tint over the page and over a card (badges, banners, the app's call bands). A filled status control never takes the text colour: `danger-fill` (and its hover) with `on-danger` for a filled destructive control or count, `success-fill` with `on-success` for a filled go-ahead (Start campaign). Text, tint and fill are separate values: Newsprint's `danger` text is dark `#ff6b7a`, light `#bd0e2b` (each a step off the red it was, so it reads 4.5:1 on its tint in a popover and on the tray), its fills `#d7193a` and `#c8102e`, and the station's dark `st-problem-deep` stays `#ff5a6a` |
| border | `border`, `border-light`, `border-strong`, `border-focus` | rules, row lines, strong edges, focus |
| control | `button-secondary-bg`, `button-secondary-text`, `button-secondary-border`, `button-secondary-hover-bg` | the secondary button (`.btn-secondary`, and the module buttons drawn as one: the campaign header's actions, History), so every secondary action has one look: classic a grey tray with a hairline, Newsprint paper with an ink rule, grey under the pointer |
| chart | `series-1`, `series-2`, `series-3`; `teal`, `orange` | `series-1..3` an ordered set for up to three things side by side (Compare agents' agent slots: blue, orange, aqua), checked together for colour blindness (CP1, `compare-agents.md`): a palette copies the set whole or validates a new set of three, never retunes one; `teal` and `orange` named categories and series. A chart's bars and their legend swatches are `accent-fill`, never `accent` (in Newsprint dark the two are different blues) |
| elevation | `shadow-sm`, `shadow-md`, `shadow-lg`, `scrim` | neutral shadows for what floats; `scrim` the wash over the page behind a dialog, a drawer or the phone menu (a lighter one is `color-mix(in srgb, var(--scrim) 75%, transparent)`) |
| station | `st-<state>`, `-ink`, `-soft`, `-deep` for nine states; `st-go`, `st-stop` with their `-ink` (the label) and `-shadow` (the pressed edge); `st-break-shadow`; `st-recording` | the agent station's states (AS1); `st-recording` the "Recorded" dot on the on-call band, one colour in both themes as the band is. Each palette sets its own (Newsprint's since 2026-12-19, AS1's amendment, approved by Manas as built that day): bands and inks one value in both themes, `-soft` and `-deep` per theme. Live floor and the campaign's lists mark a ringing call with `st-coming-deep` and `st-coming-soft` (LF42), so it reads as the station's Call coming |

Derived by the emitter, not stored: `--radius`, `--radius-lg`, `--radius-xl`, `--radius-2xl` (from
`shape.radius`, ×1, ×1.5, ×2, ×2.5) and `--shadow-glow`, `--shadow-glow-strong` (from
`shape.elevation` and `accent-fill`: an accent-tinted shadow for `glow`, the neutral shadows for
`soft`, nothing for `flat`).

`shape.disabled` says how a disabled control looks: `fade` (classic) leaves the control as it is
at 40% opacity (`button:disabled` in `global.css`); `quiet` (Newsprint) takes the fill away
instead, so the label stays legible: the tertiary ground, `text-muted` (4.5:1 on it) and a plain
rule, at full opacity. `applyPalette` (and the inline script, §6) put it on
`<html data-disabled-style>`; `global.css` restyles `.btn-primary`, `.btn-secondary` and
`.btn-danger` under `[data-disabled-style='quiet']`, weighted to beat a module's own fill (Start
campaign), and the station's buttons (`Station.module.css`) do the same for theirs. A plain
`button:disabled` with no button class still fades in every palette.

Rules a value must keep:

- A token a consumer uses as an image (`*-gradient`, `page-wash`, `gradient-surface`) stays a valid
  image: a solid is `linear-gradient(c, c)`, nothing is `none`.
- A value may read another contract token, `var(--accent-fill)`; tooling resolves it.
- No `;` or braces in a value.
- `on-accent` need not be white: the checkbox tick and dash are SVG masks painted in
  `on-accent`, so any colour that reads 4.5:1 on `accent-fill` works.

Consumers: a filled control uses a fill token with its own label, never a text colour with a
literal white, nor the ground knocked out as the label:

- `accent-fill` with `on-accent` (the two accent tokens are one colour in classic and two in
  Newsprint, where the text blue is lighter than the fill blue). Accent text and outlines use
  `accent` / `accent-hover`.
- `danger-fill` with `on-danger`, `danger-fill-hover` on hover: `.btn-danger` on hover, the confirm
  dialog's danger button, the error alert's Retry on hover, hold-to-end, the soft phone's hang-up,
  the live floor's help counts and badges. `danger` is coral text in dark themes, too light a ground
  for white; classic keeps it as its fill with the card colour as the label, Newsprint fills a
  pigment red under white.
- `success-fill` with `on-success`: Start campaign (CS15).
- `st-go` with `st-go-ink`, `st-stop` with `st-stop-ink`: the station's buttons (console and app).

One state, one colour (AS1, LF42). Live floor's chip dots set the agents' state colours: on a call
`info`, Call coming `st-coming-deep`, ready `success`, wrap-up `accent-fill`, break `warning`,
offline `text-muted` (`pages/agency/live-floor/LiveFloor.module.css`). The campaign's Agents tab
(band, swatch, row dot), an agent's occupancy bar, Insights' Now column and the handled-call cost's
talk and wrap-up split take the same token per state, guarded by
`apps/console/src/__tests__/components/stateColoursCss.test.ts` (which also holds the charts' bars
and swatches to `accent-fill`). Compare agents' activity colours are the stated exception: a set of
their own, so a colour never means both a person and an activity (CP1).

A darker edge or a lighter scrim is a token or a `color-mix()` of one with `transparent`, never a
`color-mix()` with `black`: a mix with a named colour is a literal the guards refuse.

## 3. The guards

No app paints a colour of its own. Each guard below fails a change that does:

- **Colour literals, one guard per web package**, each over its own `src/` (CI scopes a suite by
  what it reads): `packages/web-ui/test/noColourLiterals.test.ts` (the palettes themselves left
  out), `apps/super-admin/src/__tests__/noColourLiterals.test.ts` and
  `apps/console/src/__tests__/colourLiterals.test.ts` (which scans once per run). All three ask one
  scanner, `@magick-agency/web-ui/testing/colourScan` (its own cases are in web-ui's guard), what a
  literal is, and all three refuse a fixed `border-radius` of 4px or more with its shared
  `cssFixedRadii` (a corner is a step of the radius scale; pills, circles and caps of 3px or less
  pass). A literal is:
  - a hex or a colour function (`rgb()`, `hsl()`, `hwb()`, `lab()`, `lch()`, `oklab()`,
    `oklch()`, `color()`) anywhere in a CSS value or in a string or template in code
    (`'1px solid #ddd'`), a gradient, a glow or a `color-mix()` built with one, and a `var()`'s
    literal fallback. A template, or a `+` concatenation, is read whole; a colour function is
    computed only when all three of its channels are (`` `rgba(${r}, ${g}, ${b}, 0.2)` ``), and one
    written channel makes it a literal;
  - a named colour (all 148, and the CSS system colours but `Background`, which is also a
    property name) in a CSS value, or in code where a string is a colour: a colour key's value
    (`color: 'white'`, `fill="black"`, `el.style.color = …`, `el.style['color']`), a canvas
    `fillStyle`, `strokeStyle` or `shadowColor`, `setProperty` / `setAttribute`'s value, a colour
    property inside a CSS string, a `var()` fallback in any string;
  - any of these inside a data URI, decoded first (percent-encoding, parameters such as
    `;charset=utf-8`, a textual `;base64,` payload), a named colour there when it is an SVG paint
    attribute or a colour property.

  Code is read with the TypeScript parser, so comments, JSX text, URLs and regular expressions
  never hide or fake a string. Each guard has an `ALLOWED` list, exact both ways, with a reason per
  entry; what is left is not a palette's: the India tricolour and its hairline, the black of an
  SVG or `mask-image` used only for its alpha, and Google's own logo. The super-admin console's
  list is empty.
- **The app's colour literals**: `apps/mobile/test/app/colour_literals_test.dart` refuses a
  `Color(…)`, `Color.from…`, a Material swatch or `Colors.<name>` (but `Colors.transparent`) and
  Cupertino's colours anywhere in `lib/` outside `lib/app/theme/`; its allow-list, exact both ways,
  holds only the Google "G".
- **The app's generated colours**: `node tooling/palette-dart.mjs --check` (the Mobile workflow)
  fails when `palettes.g.dart` is stale, and the generator refuses a palette whose pairs the app
  draws text with fall under 4.5:1 (§7).
- `pnpm lint`: `Tokens` is a closed record, so a palette missing a token, or with one the contract
  does not have, does not compile.
- `packages/web-ui/test/theme/palettes.test.ts`: every palette × theme has every token and nothing
  else (at run time too); image tokens stay images; `var()` reads only contract tokens; live is not
  the orange series; every file in `palettes/` (a name may carry hyphens and digits) is registered
  under its own id. AS1's band rules hold for every palette: each station band, its ink and the
  buttons one value in both themes, and each state at least 10 L\* from its neighbours in the flow,
  but for classic's ten listed pairs (`FLOW_SHORTFALLS`, exact both ways; Newsprint has none).
  Newsprint is flat, keeps classic's CP1 chart series, and its On call band is dark `info` and its
  What happened? band light `accent-fill`, the colours of Live floor's "On a call" and "Choosing
  outcome" chips. The palette files import only types, and plain `node` loads the registry to the
  same values.
- `test/theme/contrast.test.ts`: WCAG contrast for the pairs that carry meaning, at 4.5:1: text on
  every ground; `accent` and `accent-hover` on the surfaces (`accent` on `bg-elevated` too) and on
  `accent-subtle` over every ground; `button-secondary-text` on `button-secondary-bg` (a `var()`
  read through); `on-accent` on `accent-fill`, `on-live` on `live-fill`; live on the page and a
  card and on `live-subtle` over both; each status on a card and on its own tint over the page and
  over a card, and `danger` on `danger-subtle` over `bg-elevated` and `bg-tertiary` too;
  `on-danger` on `danger-fill` and `danger-fill-hover`, `on-success` on `success-fill`;
  `st-go-ink` on `st-go`, `st-stop-ink` on `st-stop`, `st-break-ink` on `st-break`; for each station
  state its ink on its band and its `-deep` on a card and on its `-soft`; and Call coming as Live
  floor draws it (LF42): `st-coming-deep` on `st-coming-soft` over the page, and as a 3:1 mark on
  `bg-primary` and `bg-secondary`. A palette meets them all unless the test's `KNOWN_SHORTFALLS`
  lists the pair, and that list is exact both ways. Only classic has entries; Newsprint has none.
- `test/theme/css.test.ts`: the emitted CSS (both blocks, every token, order, radius, glow),
  `withAlpha`, `applyPalette` (idempotent, before the brand's `<style>`, refuses an unknown id,
  keeps the inlined copy, sets `data-disabled-style`), and that `global.css` declares no palette
  token and no colour literal but the tricolour. `test/theme/prepaint.test.ts`: the tags §6
  inlines.
- The console's `src/__tests__/components/stationContrast.test.ts` checks the station's two fixed
  pairs (05d's ring over time, `st-problem` on `st-problem-ink`; the script's "not given" pill,
  `text-secondary` on `bg-tertiary`) in both themes of every palette, and needs those four tokens
  to be plain hex in each. The app's `station_contrast_test.dart` and `theme_errors_test.dart` are
  in §7.

## 4. Add a palette

1. Copy `palettes/newsprint.ts` to `palettes/<id>.ts`; set `id`, `name`, `description`, `shape`,
   and every value in `dark` and `light`. Import only `type Palette`.
   Keep `series-1..3` as they are unless you validate a new set of three for colour blindness
   (CP1), and give the station's `st-*` as AS1 rules them: one colour per state, band and ink the same in
   both themes, neighbours in the flow apart by lightness (Newsprint's comment says how its set was chosen).
2. Add it to `PALETTES` in `palettes/index.ts`.
3. Run `pnpm test` in `packages/web-ui`: the contrast test names any pair under 4.5:1, the
   palettes test any neighbours in the flow under 10 L\*. Run the console's
   `src/__tests__/components/stationContrast.test.ts` too (`pnpm exec vitest run` on it, in
   `apps/console`): it reads every palette, and its four tokens must be plain hex. Fix the values;
   a new palette gets no `KNOWN_SHORTFALLS` or `FLOW_SHORTFALLS` entry.
4. Regenerate the app's colours from the repository root, Flutter's `bin` on `PATH` and Node 22.18
   or later: `node tooling/palette-dart.mjs`, then `node --test tooling/palette-dart.test.mjs` and,
   in `apps/mobile`, `flutter test test/features/station/station_contrast_test.dart
   test/app/theme_errors_test.dart`. Commit `palettes.g.dart` with the palette: the Mobile
   workflow runs `--check` (§7).
5. Pick it: `"palette": "<id>"` in the console's brand pack; for the super-admin console and the
   app's default, change `DEFAULT_PALETTE_ID` (below); one app build alone,
   `--dart-define=PALETTE=<id>`.
6. Check both web apps in both themes (`pnpm --filter @magick-agency/console dev`), the station in
   particular.

**Changing the default** (`DEFAULT_PALETTE_ID`) moves the super-admin console and, once
regenerated, the app; it does not move the console, whose shipped pack pins `"palette":
"newsprint"` (`apps/console/brands/magick-agency/brand.config.json`), and it fails
`palettes.test.ts`'s pin of the default until that is changed with it. It also means, by hand:
`DEFAULT_BRAND_ACCENT` (the mail accent) to the new default's light `accent-fill`, with the tests
that pin its value (`apps/server/test/unit/config/config.test.ts`,
`notifications/agent-invite.template.test.ts`), and the native screens' copies, which
`palette-dart.test.mjs` then names until they match.

**Rolling Newsprint back.** The console alone: `"palette": "classic"` in its brand pack. Everything:
that; `DEFAULT_PALETTE_ID = 'classic'` and its pin in `palettes.test.ts`; `node
tooling/palette-dart.mjs` and commit `palettes.g.dart`; then the mail accent and the native copies
to classic's light colours, as for any change of the default.

## 5. Brand packs over a palette

A brand pack (`apps/console/brands/<id>/brand.config.json`, B17) picks the palette and may override
a little of it. The console writes its overrides into `<style id="brand-accent">` after the
palette's `<style>`, so the brand wins where it says something and the palette stands everywhere
else (`apps/console/src/brand/index.ts`, `brandCss`).

- `palette`: the palette id (optional; default `DEFAULT_PALETTE_ID`). A name no palette has fails
  the build.
- `colors` (optional): `accent`, `accentHover`, and optional light-theme pair (`accentLight`,
  `accentLightHover`, each falling back to the dark one). When set they replace the accent family
  in both themes, and nothing else: `accent`, `accent-hover`, `accent-subtle`, `accent-glow`,
  `border-focus` (the accent at an alpha per theme, `withAlpha`), `accent-fill` (the accent),
  `accent-fill-shadow` (the accent 72% mixed with black, `shade()` in `derive.ts`, as the
  palettes' own were made), `accent-gradient` (accent to hover, at `style.gradientAngle`), and
  `--shadow-glow` / `--shadow-glow-strong`, tinted from the accent. `on-accent`,
  `button-primary-bg` and every other token stay the palette's. A hex or `rgb()` accent gives
  `rgba()` tints; any other colour (a named colour, `oklch()`) gives `color-mix(… transparent)`
  tints, and `shade()` passes it through, so its pressed edge is the accent itself. The accent is
  then used as both text and fill, so it must read at 4.5:1 both ways.
- `style` (optional): `radius` replaces the palette's radius scale; `elevation` its glow;
  `flatButtons` sets `button-primary-bg` to `var(--accent-fill)`; `gradientAngle` applies only to
  a brand accent's gradient.

A brand that states none of these overrides nothing (the shipped `magick-agency` pack:
`"palette": "newsprint"` and no colours).

## 6. Before the first paint

The page is painted in the palette's colours, in the stored theme, before any module runs; a
brand pack's own overrides (§5) are not inlined, and arrive when `main.tsx` calls
`applyBrandColors()`. Each app's `vite.config.ts` adds
a small plugin (`apps/console/src/brand/prepaint.ts`, `apps/super-admin/src/prepaint.ts`) whose
`transformIndexHtml` returns `prepaintTags()` (`packages/web-ui/src/theme/prepaint.ts`), so the
built `index.html` (and the dev server's) carries, at the end of `<head>`:

- `<script id="theme-prepaint">`: a few lines that put the stored theme on `<html data-theme>`,
  read from the same `localStorage` key the app reads (console `magick-agency-theme-choice`,
  super-admin `magick-agency-super-admin-theme-choice`; nothing stored, a value that is not a
  theme, or storage that throws, gives the app's default, light), and the palette's
  `data-disabled-style`. The keys and defaults live in `themeChoice.ts` beside each app's theme
  code, so the script and the app read one source; each app's `prepaint` test runs the script
  against `initialTheme()` for every stored state.
- `<style id="palette">`: `paletteCss()` of the app's palette (the console's brand pack's,
  super-admin's `DEFAULT_PALETTE_ID`). `applyPalette` at start-up finds it and keeps it (no
  rewrite when the text is the same), so the console's brand `<style>` still comes after it.

`main.tsx` still calls `applyPalette` and `applyTheme` before the first render (the same answers),
so a page served without the inlined tags (a test, an old cached `index.html`) is unchanged.

**Content-Security-Policy.** nginx sends one on both UIs (docs/security.md SEC60–SEC65). It allows
the inline theme script by its hash, which `docker/web-headers.mjs` takes from the BUILT
`index.html` at image build, so a change to the script or its options ships with its own hash and
needs nothing else. Styles are allowed `'unsafe-inline'` (the palette `<style>`, the brand `<style>`
added at run time), so the palette tag needs no hash. A new inline script in `index.html` is
hashed the same way; an inline event handler or a `javascript:` URL there fails the image build.

## 7. The mobile app

The agent app (`apps/mobile`, Flutter) paints from the same registry. Its colours are generated,
not mirrored: `tooling/palette-dart.mjs` imports `palettes/index.ts` as it is (Node strips the
types) and writes `apps/mobile/lib/app/theme/palettes.g.dart`, formatted by the pinned SDK's
`dart format`. The file opens with `GENERATED — do not edit`.

```
apps/mobile/lib/app/theme/
  palette.dart       AppPalette (id, name, radius, elevation, dark/light AppTokens, dark/light
                     StateTokens), PaletteElevation, and paletteId: which palette this build uses.
  palettes.g.dart    generated: one const AppPalette per palette, `palettes` (the registry),
                     `defaultPaletteId`, `activePalette` and `activeRadius`.
  tokens.dart        AppTokens, StateColors, StateTokens (fields only), Space, Radii, Fonts.
  app_theme.dart     buildTheme(palette, brightness): Material's ThemeData from a palette.
```

**Regenerate** after any change to a palette, from the repository root, with Flutter's `bin` on
`PATH` and Node 22.18 or later (it imports the palettes' TypeScript as it is; an older Node is
refused with a message saying so):

```bash
node tooling/palette-dart.mjs           # writes palettes.g.dart
node tooling/palette-dart.mjs --check   # exit 1 when it is stale (the Mobile workflow runs this)
node --test tooling/palette-dart.test.mjs
```

A palette change therefore lands with its regenerated Dart file in the same commit. The Mobile
workflow's path filter and `MOBILE_PREFIXES` (`tooling/ci-scope.mjs`) include
`packages/web-ui/src/theme/` and the generator, so a palette change runs the app's suite.

**The mapping** is one table in the script: `APP_TOKEN_FIELDS` (each `AppTokens` field and the
token it is); `STATE_TONES` × `STATE_PARTS` (each `StateTokens` tone, `onCall` for `st-oncall` and
`onBreak` for `st-break`, as a `StateColors` of `band`, `ink`, `soft` and `deep` from `st-<state>`,
`-ink`, `-soft` and `-deep`); and `STATE_FIELDS` (`st-go`, `st-go-shadow`, `st-stop`,
`st-stop-shadow`, `st-go-ink`, `st-stop-ink` and `st-recording` into `go`, `goEdge`, `stop`,
`stopEdge`, `onGo`, `onStop`, `recording`). Every
Dart field has a token of its own: the script derives nothing and writes no colour of its own.
The fills the app labels are the web's: `dangerDeep` is `danger-fill` with `onDanger` (`on-danger`)
on it, Material's `error` / `onError`. Error words are text, so they take `danger`, never
`colorScheme.error`: the theme's `errorStyle` for a field's error and counter, and
`errorTextAsDanger` (`app_theme.dart`) as the time picker's `builder` for its "Enter a valid time"
(`test/app/theme_errors_test.dart`, every palette and theme). Tokens no Dart field names are not
emitted: the images (`*-gradient`, `page-wash`, `gradient-surface`, `button-primary-bg`,
`wordmark-gradient`), the glows, `live-faint`, `danger-border`, `danger-fill-hover`,
`success-fill`, `on-success`, `accent-fill-shadow`, `border-light`, the secondary button's four
`button-secondary-*`, the chart series and `teal` / `orange`, the shadows and `st-break-shadow`. `scrim` is mapped (`AppTokens.scrim`, Material's `scrim`); Material's `shadow` stays
black. A mapped value must be one colour (hex, `rgb()`/`rgba()`, a solid
`linear-gradient(c, c)`, or `var(--token)`), or the run fails naming the token. Every generated
line says where its value came from (the token, or `override`).

The app keeps the contract's text/fill split: `accent` (text, lines, focus) and `accentFill` with
`onAccent` (filled controls; Material's `primary`), `live` (dots, text) and `liveFill` with
`onLive` (the soft phone's Call button). A filled surface never takes the text colour.

**AA on a phone.** The app draws each status colour, and live, as text on its own `-subtle` tint
(the call bands, banners, pills), and each label on its fill. The palette source meets every such
pair (the web's contrast test checks the same status-on-tint pairs), so the script moves no value:
it checks every pair the app fills (`onAccent` on `accentFill`, `onDanger` on `dangerDeep`,
`onLive` on `liveFill` over the page and a card, `onGo` on go and `onStop` on stop; success,
warning, danger, info and live on their tints over the page and over a card, `TINT_TEXT_PAIRS`;
each station state's ink on its band and its deep colour on a card and on its `soft` over the card)
and refuses a palette that fails, naming the pair; fix the palette. `KNOWN_SHORTFALLS` excuses one
pair only: classic's light `info` on its tint (2.94:1, the soft phone's "Ready to dial" rail, as
the app had it before B29). A ratio ignores alpha, so every label and solid ground must be opaque
(`OPAQUE_APP_FIELDS`, and each state's band, ink and deep, go, stop and their labels); the tints,
a state's `soft`, the scrim, the borders and `liveFill` may be translucent, and a tint or
`liveFill` is measured blended over its ground. The app's
`test/features/station/station_contrast_test.dart` checks the same pairs, the opacity rule and the
same one shortfall (which must still fall short) for every palette in the registry, in both themes.

**Overrides.** `OVERRIDES` in the script holds exact values per palette and theme, applied last.
Only classic has any: the app's colours before B29 (dark `accent` and `accentFill`; `liveFill`
under a white `onLive` in both themes; light `success`, `warning`, `danger` and `live`, some deeper
than the web's; the danger fill under white; the "Recorded" dot; the scrim), so classic generates
the old app value for value, pinned field by field in `palette-dart.test.mjs`. A new palette gets
none; fix its source instead.

**Shape.** `Radii` is the palette's radius scale, as on the web: `sm`, `md`, `lg`, `xl` are ×1,
×1.5, ×2, ×2.5 of `shape.radius` (classic 8 / 12 / 16 / 20, Newsprint 4 / 6 / 8 / 10); `pill`
stays round. `buildTheme` reads the elevation: a `glow` palette keeps Material's accent-tinted
raised surfaces; `soft` and `flat` paint surfaces their own colour (`surfaceTint` transparent); a
`flat` palette, which has no shadow to lift anything, rules its text fields and dialogs in
`borderStrong`. Buttons are flat (no elevation) in every palette. Material's `secondary` is the palette's ink (`textPrimary`, `bgPrimary` on it) and
`secondaryContainer` the grey tray (`bgTertiary`, `textPrimary` on it): opaque in every palette (it
was live's fill, a translucent lime in dark Newsprint). Where Material would draw
`primary` as text (a focused field's label and cursor, a selected list tile, today in the date
picker), the theme names `accent`.

**Choosing the palette.** `paletteId` in `palette.dart` is the one place: a build-time constant,
`String.fromEnvironment('PALETTE', defaultValue: defaultPaletteId)`, where `defaultPaletteId` is
the web's `DEFAULT_PALETTE_ID`. So changing `DEFAULT_PALETTE_ID` and regenerating moves the app
too; one build can pick another with `--dart-define=PALETTE=classic` (or `"PALETTE": "classic"` in
an `env/*.json`). It is a constant so `Radii` stay const; an id no palette has fails the build.
The app has no brand packs: a brand's `colors` and `style` overrides (§5) are the console's alone.

**Adding a palette** is §4, its step 4 the regeneration: the new palette appears in `palettes`,
the contrast test checks it, and `--dart-define=PALETTE=<id>` paints with it.

**Colour literals** in `lib/` outside `lib/app/theme/` fail `test/app/colour_literals_test.dart`
(§3). The native screens drawn before Flutter (the launch screens, the lock-screen ring) cannot
read the generated file; their copies of the default palette are listed at the top of this file.

## 8. Open

Left for Manas (2026-12-19), none of them a palette value:

- The Campaigns page card's "On a call" figure still counts `reserved` (Call coming) as busy;
  whether to give Call coming a figure of its own (LF42 left it).
- Wrap-up's words: "Choosing outcome" on Live floor, "Wrapping up" on the Agents tab; one colour,
  two names.
- A soft-phone call that is still ringing shows "On soft phone" on Live floor (the floor has no
  call until it connects), while the agent's soft phone on the station draws it in Call coming's
  colours.
- Classic light's live chip, `on-live` on `live-fill`, and live on its tint read 3.97–4.27:1:
  listed classic shortfalls, kept as the old look had them.
- Not colour: the campaign-completion mail writes "Sapionic" in its subject and footer where the
  other mails use the configured brand name (`config.brand.name`).
