# packages/web-ui

Components, the toast context, hooks, the stylesheet (`src/global.css`) and helpers used by both
web UIs (B23). Both apps import from it by path. Put code here only when both SPAs use it; code
for one app stays in that app.

- Colour tokens are NOT in `global.css` (B29, `docs/theming.md`): the contract is
  `src/theme/tokens.ts` and each palette a file in `src/theme/palettes/` (plain data, `import type`
  only, `.ts` import extensions, so Node loads it). A token added to the contract must be given a
  value in every palette and both themes (lint fails otherwise); `test/theme/` checks every token,
  WCAG contrast and the emitted CSS. Name a token by purpose, never by colour. The mobile app's colours
  are generated from these palettes (`node tooling/palette-dart.mjs`, Flutter on PATH): after a
  palette or contract change, regenerate `apps/mobile/lib/app/theme/palettes.g.dart` and commit it
  with the change (mobile CI runs `--check`); a new token with a mobile use needs a row in the
  generator's mapping table (`docs/theming.md` §7).
- Its colour guard is `test/noColourLiterals.test.ts` (no colour literal outside the palettes, no
  fixed `border-radius` of 4px or more). What counts is `src/testing/colourScan.ts`, the scanner
  all three web guards share; its own cases are in that test. `src/theme/prepaint.ts` gives the
  apps' `index.html` the palette and theme before the first paint (`docs/theming.md` §6).
- It has its own branding guard (`test/noParentBrand.test.ts`), since the apps' guards scan only
  their own `src/`.
- `pnpm test` from this directory.
