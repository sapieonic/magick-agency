import type { Palette, ThemeMode } from './tokens.ts';
import { TOKEN_NAMES } from './tokens.ts';
import { glowShadows, radiusScale } from './derive.ts';
import { getPalette } from './palettes/index.ts';

/** The `<style>` element the active palette is written into. */
export const PALETTE_STYLE_ID = 'palette';

/** The `<style>` the console's brand pack writes its overrides into; the palette goes before it. */
export const BRAND_STYLE_ID = 'brand-accent';

/** The attribute on `<html>` that carries the palette's `shape.disabled` (see `DisabledStyle`). */
export const DISABLED_STYLE_ATTR = 'data-disabled-style';

export const DARK_SELECTOR = ':root';
export const LIGHT_SELECTOR = "[data-theme='light']";

function declarations(entries: Iterable<readonly [string, string]>): string {
  let out = '';
  for (const [name, value] of entries) out += `--${name}:${value};`;
  return out;
}

/** Every custom property one theme of `palette` sets, as `[name, value]` in contract order. */
export function themeEntries(palette: Palette, mode: ThemeMode): Array<readonly [string, string]> {
  const tokens = palette[mode];
  const entries: Array<readonly [string, string]> = TOKEN_NAMES.map((name) => [name, tokens[name]] as const);
  const glow = glowShadows(palette.shape.elevation, tokens['accent-fill'], mode);
  entries.push(['shadow-glow', glow['shadow-glow']], ['shadow-glow-strong', glow['shadow-glow-strong']]);
  return entries;
}

/**
 * The palette as CSS: `:root{…}` (the dark theme, plus the radius scale, which both themes share)
 * then `[data-theme='light']{…}`. The two selectors weigh the same, so the light block must come
 * after the dark one, and it does.
 */
export function paletteCss(palette: Palette): string {
  const shape = Object.entries(radiusScale(palette.shape.radius));
  return (
    `${DARK_SELECTOR}{${declarations(shape)}${declarations(themeEntries(palette, 'dark'))}}` +
    `${LIGHT_SELECTOR}{${declarations(themeEntries(palette, 'light'))}}`
  );
}

/**
 * Writes the palette named `id` into `<style id="palette">` in `<head>`: reused if it is there
 * (idempotent; `index.html` already carries one, inlined at build time, `prepaint.ts`),
 * otherwise created just before the brand override's `<style>` if that exists (so the brand still
 * wins), else at the end of `<head>`. Puts the palette's `shape.disabled` on `<html>`
 * ({@link DISABLED_STYLE_ATTR}). Call it before the first render. Throws on an unknown id.
 */
export function applyPalette(id: string, doc: Document = document): Palette {
  const palette = getPalette(id);
  let el = doc.getElementById(PALETTE_STYLE_ID) as HTMLStyleElement | null;
  if (!el) {
    el = doc.createElement('style');
    el.id = PALETTE_STYLE_ID;
    const brand = doc.getElementById(BRAND_STYLE_ID);
    if (brand && brand.parentNode === doc.head) doc.head.insertBefore(el, brand);
    else doc.head.appendChild(el);
  }
  const css = paletteCss(palette);
  // Rewritten only when it differs, so the inlined copy is kept as it is (no restyle on start-up).
  if (el.textContent !== css) el.textContent = css;
  el.dataset['palette'] = palette.id;
  doc.documentElement.setAttribute(DISABLED_STYLE_ATTR, palette.shape.disabled);
  return palette;
}
