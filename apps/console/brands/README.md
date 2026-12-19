# Brand packs (whitelabeling)

Each subfolder is one whitelabel brand. The active brand is chosen at **build
time** by the `VITE_BRAND` env var (default: `magick-agency`).

## Structure

    brands/
      <brand-id>/
        brand.config.json     # name, shortName, optional tagline, logo, favicon, palette, accent colors
        public/               # optional static assets, served at the site root
        source/               # optional originals (not served), e.g. the full-size logo

## brand.config.json

    {
      "name": "Acme Voice",            // full product name (UI + browser tab title)
      "shortName": "AV",               // compact label
      "tagline": "Talk to anyone",     // optional
      "logo": "/logo.png",             // optional — brand mark image in public/
      "favicon": "/favicon.png",       // optional — browser tab icon in public/
      "palette": "newsprint",          // optional — the palette (packages/web-ui/src/theme/palettes/);
                                       //   default "newsprint"; "classic" is the previous look
      "style": {                       // optional — non-color style levers over the palette's shape
        "radius": "soft",              //   "sharp" | "default" | "soft" | <px>  (default: the palette's)
        "elevation": "flat",           //   "flat" | "soft" | "glow"  (default: the palette's)
        "gradientAngle": 120,          //   angle of the gradient built from "colors" (default 135)
        "flatButtons": true            //   solid --accent-fill primary buttons (default false)
      },
      "colors": {                      // optional — overrides the palette's accent family
        "accent": "#1d4ed8",           // #rrggbb — primary brand color (dark theme)
        "accentHover": "#2563eb",      // #rrggbb — hover/active accent (dark theme)
        "accentLight": "#1e40af",      // optional — light-theme accent (falls back to accent)
        "accentLightHover": "#1d4ed8"  // optional — light-theme hover (falls back to accentHover)
      }
    }

Required: `name`, `shortName`. A missing required field fails the build, as
does a `palette` no palette has. `colors` is optional; when set, `colors.accent`
and `colors.accentHover` are required, and `accentLight` and `accentLightHover`
are optional (omit them to reuse the dark accent in light mode). The default
`magick-agency` pack sets only `"palette": "newsprint"`.

**Logo and favicon.** `logo` and `favicon` are root paths to one image file in
the pack's `public/` (`.png`, `.svg`, `.ico` or `.webp`; no subfolders). The
build fails if the path is malformed or the file is missing.

- The brand mark (`src/components/common/Logo.tsx`, in the sidebars and on the
  login cards) is the `logo` image, drawn square, so use a square image with
  little padding; 256 px covers the largest mark (56 px) on high-density
  screens. Without `logo`, the mark is a text tile: the accent colour with
  `shortName` on it.
- `index.html`'s icon link is filled from `favicon`. Without it the link is an
  empty favicon (`data:,`), so browsers do not request `/favicon.ico`.

The default `magick-agency` pack ships `public/logo.png` (cropped from
`source/logo-1024.png` and scaled to 256 px) and `public/favicon.png` (64 px).
The super-admin app has no brand packs and carries copies of these two files in
its own `public/`; replace both copies together (`brandAssets.test.ts` there
checks they match).

`style` is optional and fail-closed — any absent or malformed field leaves the
palette's own choice in force:

- `radius` — corner radius across the app. A preset (`sharp` ≈ 2px, `default` =
  8px, `soft` ≈ 14px) or a base radius in px; the `lg`/`xl`/`2xl` steps are
  derived from it (×1.5 / ×2 / ×2.5).
- `elevation` — accent depth treatment: `glow` (the accent halo on buttons),
  `soft` (a plain neutral shadow), or `flat` (no glow).
- `gradientAngle` — angle (deg) of the gradient built from the brand's `colors`
  (avatars, login panel, gradient buttons); no effect without `colors`.
- `flatButtons` — render primary buttons as a solid `--accent-fill` instead of
  the palette's `--button-primary-bg`.

These are applied at runtime in `src/brand/index.ts`, in a `<style
id="brand-accent">` after the palette's; the default brand omits `style` and
`colors`, so the palette stands as it is.

**Scope note (B29, `docs/theming.md`):** every colour comes from the palette.
Brand `colors` override only the accent family over it — `--accent`,
`--accent-hover`, `--accent-subtle`, `--accent-glow`, `--border-focus`,
`--accent-fill`, `--accent-fill-shadow` (the accent a shade darker, the pressed
edge under a raised accent button), `--accent-gradient` and `--shadow-glow` /
`--shadow-glow-strong` (all derived from the accent pair at runtime, in both
themes; `brandCss` in `src/brand/index.ts`). The accent is then both text and
the fill under white labels, so choose one that reads at 4.5:1 both ways. Neutrals, live, status and the
station colours stay the palette's. To change those, add a palette.

## Add a new whitelabel

1. `cp -r brands/magick-agency brands/acme`
2. Edit `brands/acme/brand.config.json` (name, shortName, optionally `palette`
   to pick the palette, and `colors`), and replace or remove `logo` / `favicon`
   and the files in `brands/acme/public/`.
3. Build/deploy with `VITE_BRAND=acme` set in the environment.
4. Point the brand's domain at that deployment (handled separately, infra side).

No code changes are needed to add a brand.
