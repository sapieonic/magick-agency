import type { ThemeMode } from './tokens.ts';
import { DISABLED_STYLE_ATTR, PALETTE_STYLE_ID, paletteCss } from './css.ts';
import { getPalette } from './palettes/index.ts';

/**
 * The page's colours before any JavaScript module runs (B29, docs/theming.md §6).
 *
 * Each app's `vite.config.ts` puts these tags in its `index.html` at build time (and in dev): the
 * palette's CSS, inlined as the `<style id="palette">` that `applyPalette` later finds and keeps,
 * and a few lines of script that put the user's theme on `<html data-theme>` from the same
 * `localStorage` key the app reads. So the first frame is already the right ground in the right
 * theme: no white page for a dark-theme user while the bundle loads, no flash of the wrong theme.
 *
 * Plain data and strings, no Vite import: a tag is the shape of Vite's `HtmlTagDescriptor`.
 * Not exported from `theme/index.ts` (the browser bundle has no use for it); import it as
 * `@magick-agency/web-ui/theme/prepaint`.
 *
 * The Content-Security-Policy nginx sends (docs/security.md SEC61) allows the theme script by
 * the hash of its text in the BUILT `index.html`, computed at image build by
 * `docker/web-headers.mjs`, so changing the script or its options needs nothing else. Styles are
 * allowed inline, so the palette `<style>` needs no hash.
 */

export interface PrepaintOptions {
  /** The palette the app paints with (the console: its brand's; super-admin: the default). */
  readonly paletteId: string;
  /** The `localStorage` key the app keeps the user's theme choice under. */
  readonly themeKey: string;
  /** The theme when no choice is stored, or storage cannot be read. */
  readonly defaultTheme: ThemeMode;
}

/** One tag for `index.html`'s `<head>`, in the shape of Vite's `HtmlTagDescriptor`. */
export interface PrepaintTag {
  readonly tag: 'script' | 'style';
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: string;
  readonly injectTo: 'head';
}

/** The id of the inline theme script. */
export const THEME_SCRIPT_ID = 'theme-prepaint';

/**
 * The inline script: the stored choice if it is `light` or `dark`, else `defaultTheme`, on
 * `<html data-theme>`; and the palette's disabled style on `<html>`, as `applyPalette` puts it.
 * Storage that throws (blocked site data) reads as no choice, as the apps' own readers do.
 */
export function themeScript(opts: PrepaintOptions): string {
  const palette = getPalette(opts.paletteId);
  const key = JSON.stringify(opts.themeKey);
  const fallback = JSON.stringify(opts.defaultTheme);
  return (
    '(function(){var t=null;' +
    `try{t=localStorage.getItem(${key});}catch(e){}` +
    'var d=document.documentElement;' +
    `d.setAttribute('data-theme',t==='light'||t==='dark'?t:${fallback});` +
    `d.setAttribute(${JSON.stringify(DISABLED_STYLE_ATTR)},${JSON.stringify(palette.shape.disabled)});` +
    '})();'
  );
}

/**
 * The two tags, theme script first: the theme script, then the palette `<style>` (id `palette`,
 * as `applyPalette` writes it, so it is reused rather than duplicated). Both go at the end of
 * `<head>`: after `<meta charset>`, and before anything the app adds at run time (the console's
 * brand `<style>`, which must come after the palette's). Throws on an unknown palette id, so a
 * typo fails the build.
 */
export function prepaintTags(opts: PrepaintOptions): PrepaintTag[] {
  const palette = getPalette(opts.paletteId);
  return [
    { tag: 'script', attrs: { id: THEME_SCRIPT_ID }, children: themeScript(opts), injectTo: 'head' },
    {
      tag: 'style',
      attrs: { id: PALETTE_STYLE_ID, 'data-palette': palette.id },
      children: paletteCss(palette),
      injectTo: 'head',
    },
  ];
}
