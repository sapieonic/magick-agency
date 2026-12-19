import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BRAND_STYLE_ID,
  DISABLED_STYLE_ATTR,
  PALETTES,
  PALETTE_STYLE_ID,
  TOKEN_NAMES,
  applyPalette,
  glowShadows,
  paletteCss,
  themeEntries,
  withAlpha,
  type Palette,
} from '../../src/theme/index.ts';

/**
 * The palette as CSS (B29). No test here applies a stylesheet (happy-dom computes no cascade), so
 * what is asserted is the text: every token in both blocks, in the right order, and nothing left
 * behind in `global.css`.
 */

/** The declarations of the first `<selector>{…}` rule in `css`, as `name -> value`. */
function block(css: string, selector: string): Map<string, string> {
  const at = css.indexOf(`${selector}{`);
  if (at === -1) throw new Error(`no ${selector} block`);
  const body = css.slice(at + selector.length + 1, css.indexOf('}', at));
  const out = new Map<string, string>();
  for (const decl of body.split(';').filter(Boolean)) {
    const colon = decl.indexOf(':');
    out.set(decl.slice(0, colon), decl.slice(colon + 1));
  }
  return out;
}

describe.each(Object.entries(PALETTES) as Array<[string, Palette]>)('paletteCss(%s)', (_id, palette) => {
  const css = paletteCss(palette);
  const dark = block(css, ':root');
  const light = block(css, "[data-theme='light']");

  it('writes the dark block first and the light block after it (same specificity, so order wins)', () => {
    expect(css.startsWith(':root{')).toBe(true);
    expect(css.indexOf("[data-theme='light']{")).toBeGreaterThan(css.indexOf(':root{'));
    expect(css.match(/\{/g)).toHaveLength(2);
  });

  it('emits every contract token in both blocks with its palette value', () => {
    for (const name of TOKEN_NAMES) {
      expect(dark.get(`--${name}`), `dark --${name}`).toBe(palette.dark[name]);
      expect(light.get(`--${name}`), `light --${name}`).toBe(palette.light[name]);
    }
  });

  it('derives the radius scale from the shape, once, on :root', () => {
    const r = palette.shape.radius;
    expect(dark.get('--radius')).toBe(`${r}px`);
    expect(dark.get('--radius-lg')).toBe(`${Math.round(r * 1.5)}px`);
    expect(dark.get('--radius-xl')).toBe(`${Math.round(r * 2)}px`);
    expect(dark.get('--radius-2xl')).toBe(`${Math.round(r * 2.5)}px`);
    expect(light.has('--radius')).toBe(false);
  });

  it('derives the accent glow from the elevation, in both blocks', () => {
    for (const b of [dark, light]) {
      expect(b.get('--shadow-glow')).toBeDefined();
      expect(b.get('--shadow-glow-strong')).toBeDefined();
      // Never `none`: consumers list it after another shadow, and `none` in a list is invalid.
      expect(b.get('--shadow-glow')).not.toBe('none');
    }
  });

  it('declares nothing but the contract, the radius scale and the glow', () => {
    const allowed = new Set([...TOKEN_NAMES, 'radius', 'radius-lg', 'radius-xl', 'radius-2xl', 'shadow-glow', 'shadow-glow-strong'].map((n) => `--${n}`));
    expect([...dark.keys(), ...light.keys()].filter((k) => !allowed.has(k))).toEqual([]);
  });
});

describe('the glow by elevation', () => {
  it('reproduces classic’s glow from its accent fill', () => {
    const dark = new Map(themeEntries(PALETTES.classic, 'dark'));
    const light = new Map(themeEntries(PALETTES.classic, 'light'));
    expect(dark.get('shadow-glow')).toBe('0 4px 14px -6px rgba(124, 92, 252, 0.45)');
    expect(dark.get('shadow-glow-strong')).toBe('0 8px 22px -6px rgba(124, 92, 252, 0.55)');
    expect(light.get('shadow-glow')).toBe('0 2px 6px -2px rgba(106, 77, 228, 0.28), 0 12px 24px -14px rgba(106, 77, 228, 0.34)');
  });

  it('draws no glow for a flat palette (newsprint)', () => {
    const dark = new Map(themeEntries(PALETTES.newsprint, 'dark'));
    expect(dark.get('shadow-glow')).toBe('0 0 0 transparent');
    expect(dark.get('shadow-glow-strong')).toBe('0 0 0 transparent');
  });
});

describe('withAlpha', () => {
  it('turns a six-digit hex into rgba() with the alpha as given (classic’s glow, byte for byte)', () => {
    expect(withAlpha('#7c5cfc', 0.45)).toBe('rgba(124, 92, 252, 0.45)');
    expect(withAlpha('#6A4DE4', 0.28)).toBe('rgba(106, 77, 228, 0.28)');
  });

  it('reads a three-digit hex', () => {
    expect(withAlpha('#abc', 0.5)).toBe('rgba(170, 187, 204, 0.5)');
  });

  it('keeps the alpha an eight-digit hex already has, and multiplies it', () => {
    expect(withAlpha('#11223380', 0.5)).toBe('rgba(17, 34, 51, 0.251)');
    expect(withAlpha('#112233ff', 0.5)).toBe('rgba(17, 34, 51, 0.5)');
  });

  it('reads rgb() and rgba(), comma and space syntax, and multiplies an alpha they carry', () => {
    expect(withAlpha('rgb(1, 2, 3)', 0.2)).toBe('rgba(1, 2, 3, 0.2)');
    expect(withAlpha('rgba(1, 2, 3, 0.5)', 0.5)).toBe('rgba(1, 2, 3, 0.25)');
    expect(withAlpha('rgb(1 2 3 / 50%)', 0.5)).toBe('rgba(1, 2, 3, 0.25)');
  });

  it('mixes anything else with transparent, never passing it through opaque', () => {
    expect(withAlpha('var(--accent-fill)', 0.45)).toBe('color-mix(in srgb, var(--accent-fill) 45%, transparent)');
    expect(withAlpha('rebeccapurple', 0.12)).toBe('color-mix(in srgb, rebeccapurple 12%, transparent)');
    expect(withAlpha('oklch(0.6 0.2 270)', 0.5)).toBe('color-mix(in srgb, oklch(0.6 0.2 270) 50%, transparent)');
    expect(glowShadows('glow', 'var(--accent-fill)', 'dark')['shadow-glow']).toBe(
      '0 4px 14px -6px color-mix(in srgb, var(--accent-fill) 45%, transparent)',
    );
  });
});

describe('global.css', () => {
  const css = readFileSync(resolve(__dirname, '..', '..', 'src', 'global.css'), 'utf8');

  it('defines no palette token: colours come from the palette alone', () => {
    // A colour token left here would fight the palette's <style> (and win in light theme, where
    // both selectors weigh the same and global.css can load later), so one palette would leak
    // into another.
    const declared = [...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]!);
    const palette = new Set([...TOKEN_NAMES.map((n) => `--${n}`), '--radius', '--radius-lg', '--radius-xl', '--radius-2xl', '--shadow-glow', '--shadow-glow-strong']);
    expect(declared.filter((d) => palette.has(d))).toEqual([]);
  });

  it('declares colour literals in custom properties only for the tricolour', () => {
    // The India tricolour is a flag, not palette data. Anything else here with a colour in it
    // belongs in the palettes.
    const colourTokens = [...css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)]
      .filter((m) => /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(m[2]!))
      .map((m) => m[1]!);
    expect([...new Set(colourTokens)].sort()).toEqual(['--tricolor-green', '--tricolor-saffron', '--tricolor-white']);
  });

  it('reads every palette token it uses from the contract', () => {
    const shared = new Set(['radius', 'radius-lg', 'radius-xl', 'radius-2xl', 'shadow-glow', 'shadow-glow-strong', 'font-display', 'font-mono', 'transition', 'sidebar-width', 'sidebar-width-collapsed', 'topbar-height', 'tricolor-saffron', 'tricolor-white', 'tricolor-green']);
    const used = [...css.matchAll(/var\(--([a-z0-9-]+)/g)].map((m) => m[1]!);
    expect(used.filter((u) => !shared.has(u) && !(TOKEN_NAMES as readonly string[]).includes(u))).toEqual([]);
  });
});

describe('applyPalette', () => {
  beforeEach(() => {
    document.head.innerHTML = '';
  });

  it('writes the palette into one <style id="palette"> and reuses it (idempotent)', () => {
    applyPalette('newsprint');
    applyPalette('newsprint');
    const els = document.head.querySelectorAll(`#${PALETTE_STYLE_ID}`);
    expect(els).toHaveLength(1);
    expect(els[0]!.textContent).toBe(paletteCss(PALETTES.newsprint));
    expect((els[0] as HTMLElement).dataset['palette']).toBe('newsprint');
  });

  it('switches palette in place', () => {
    applyPalette('newsprint');
    applyPalette('classic');
    const els = document.head.querySelectorAll(`#${PALETTE_STYLE_ID}`);
    expect(els).toHaveLength(1);
    expect(els[0]!.textContent).toBe(paletteCss(PALETTES.classic));
  });

  it('goes before an existing brand override, so the brand still wins', () => {
    const brand = document.createElement('style');
    brand.id = BRAND_STYLE_ID;
    document.head.appendChild(brand);
    applyPalette('newsprint');
    const ids = [...document.head.querySelectorAll('style')].map((s) => s.id);
    expect(ids).toEqual([PALETTE_STYLE_ID, BRAND_STYLE_ID]);
  });

  it('refuses an unknown palette and writes nothing', () => {
    expect(() => applyPalette('neon')).toThrow(/Unknown palette/);
    expect(document.getElementById(PALETTE_STYLE_ID)).toBeNull();
  });

  it('keeps the copy index.html inlined, in its place before the brand, without rewriting it', () => {
    // As the build leaves the head (theme/prepaint.ts): the palette inlined, then the brand's.
    document.head.innerHTML = `<style id="${PALETTE_STYLE_ID}">${paletteCss(PALETTES.newsprint)}</style>`;
    const inlined = document.getElementById(PALETTE_STYLE_ID)!;
    const text = inlined.firstChild;
    const brand = document.createElement('style');
    brand.id = BRAND_STYLE_ID;
    document.head.appendChild(brand);
    applyPalette('newsprint');
    expect(document.getElementById(PALETTE_STYLE_ID)).toBe(inlined);
    expect(inlined.firstChild, 'the same text node: not rewritten').toBe(text);
    expect([...document.head.querySelectorAll('style')].map((s) => s.id)).toEqual([PALETTE_STYLE_ID, BRAND_STYLE_ID]);
  });

  it("puts the palette's disabled style on <html>", () => {
    applyPalette('newsprint');
    expect(document.documentElement.getAttribute(DISABLED_STYLE_ATTR)).toBe('quiet');
    applyPalette('classic');
    expect(document.documentElement.getAttribute(DISABLED_STYLE_ATTR)).toBe('fade');
  });
});
