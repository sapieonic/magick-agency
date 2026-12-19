import { describe, it, expect } from 'vitest';
import { PALETTES, applyPalette, paletteCss } from '@magick-agency/web-ui/theme';
import { applyBrandColors, brand, brandCss, brandPaletteId } from './index';
import type { Brand } from './types';

const base = { id: 'x', name: 'X', shortName: 'X' } as const;
const cssNow = () => document.getElementById('brand-accent')?.textContent ?? '';

describe('brand module', () => {
  it('exposes the active brand from the build-time define, on the newsprint palette', () => {
    expect(typeof brand.name).toBe('string');
    expect(brand.name.length).toBeGreaterThan(0);
    expect(brandPaletteId()).toBe('newsprint');
  });

  // B29: the default brand states no colours and no style, so it overrides nothing and the
  // palette's own values stand. A non-empty override here would silently repaint the palette.
  it('overrides nothing for the default brand', () => {
    expect(brandCss()).toBe('');
    applyBrandColors();
    expect(cssNow()).toBe('');
  });

  it('falls back to the default palette when the brand names none', () => {
    expect(brandPaletteId({ ...base })).toBe('newsprint');
    expect(brandPaletteId({ ...base, palette: 'classic' })).toBe('classic');
  });

  it('injects a <style> with :root (dark) and light-theme accent rules', () => {
    applyBrandColors({
      ...base,
      colors: {
        accent: '#112233',
        accentHover: '#445566',
        accentLight: '#aabbcc',
        accentLightHover: '#ddeeff',
      },
    });
    const css = cssNow();

    // Dark (:root) block uses the dark accent + dark alphas, and the fill follows the accent.
    expect(css).toContain(':root{');
    expect(css).toContain('--accent:#112233;');
    expect(css).toContain('--accent-hover:#445566;');
    expect(css).toContain('--accent-subtle:rgba(17, 34, 51, 0.12);');
    expect(css).toContain('--border-focus:rgba(17, 34, 51, 0.5);');
    expect(css).toContain('--accent-fill:#112233;');
    expect(css).toContain('--accent-fill-shadow:#0c1825;');

    // Light block uses the light accent + light alphas (proves the cascade fix).
    expect(css).toContain("[data-theme='light']{");
    expect(css).toContain('--accent:#aabbcc;');
    expect(css).toContain('--accent-subtle:rgba(170, 187, 204, 0.1);');
    expect(css).toContain('--border-focus:rgba(170, 187, 204, 0.36);');
    expect(css).toContain('--accent-fill:#aabbcc;');
  });

  it('falls back to the dark accent for light mode when light accents are omitted', () => {
    applyBrandColors({ ...base, colors: { accent: '#102030', accentHover: '#405060' } });
    expect(cssNow()).toContain("[data-theme='light']{--accent:#102030;");
  });

  it('reuses a single <style> element on repeated calls (idempotent)', () => {
    applyBrandColors();
    applyBrandColors();
    expect(document.querySelectorAll('#brand-accent').length).toBe(1);
  });

  it('writes its <style> after the palette, so the brand wins the cascade', () => {
    applyPalette('newsprint');
    applyBrandColors();
    const styles = [...document.head.querySelectorAll('style')].map((s) => s.id);
    expect(styles.indexOf('palette')).toBeGreaterThanOrEqual(0);
    expect(styles.indexOf('palette')).toBeLessThan(styles.indexOf('brand-accent'));
  });

  it('derives the tints of a non-hex accent with color-mix(), never the opaque accent', () => {
    applyBrandColors({ ...base, colors: { accent: 'rebeccapurple', accentHover: 'purple' } });
    const css = cssNow();
    expect(css).toContain('--accent:rebeccapurple;');
    expect(css).toContain('--accent-subtle:color-mix(in srgb, rebeccapurple 12%, transparent);');
    expect(css).toContain('--border-focus:color-mix(in srgb, rebeccapurple 50%, transparent);');
  });

  // Regression guard: the classic accent pair laid over the classic palette must reproduce the
  // classic palette's own accent family exactly, in BOTH themes, so a whitelabel's derivation and
  // the palette agree. If classic's accent values change, this fails.
  it('derives the classic accent family exactly from the classic accent pair', () => {
    const classicBrand: Brand = {
      ...base,
      palette: 'classic',
      colors: { accent: '#7c5cfc', accentHover: '#9b82ff', accentLight: '#6a4de4', accentLightHover: '#5a40ce' },
    };
    const css = brandCss(classicBrand);
    const { dark, light } = PALETTES.classic;
    for (const [mode, tokens] of [['dark', dark], ['light', light]] as const) {
      for (const name of ['accent', 'accent-hover', 'accent-subtle', 'accent-glow', 'border-focus', 'accent-fill', 'accent-fill-shadow', 'accent-gradient'] as const) {
        expect(css, `${mode} --${name}`).toContain(`--${name}:${tokens[name]};`);
      }
      // The primary button and the wordmark paint the accent gradient, so they follow it.
      expect(tokens['button-primary-bg'], `${mode} --button-primary-bg`).toBe('var(--accent-gradient)');
      expect(tokens['wordmark-gradient'], `${mode} --wordmark-gradient`).toBe('var(--accent-gradient)');
    }
    // What the console rendered before B29 (its brand pack's accent pair over global.css).
    expect(PALETTES.classic.dark['accent-gradient']).toBe('linear-gradient(135deg, #7c5cfc, #9b82ff)');
    expect(PALETTES.classic.light['accent-gradient']).toBe('linear-gradient(135deg, #6a4de4, #5a40ce)');
    // The glow it derives is the classic palette's own glow, both themes.
    const palette = paletteCss(PALETTES.classic);
    for (const glow of css.match(/--shadow-glow(-strong)?:[^;]+;/g) ?? []) {
      expect(palette).toContain(glow);
    }
    expect(css.match(/--shadow-glow(-strong)?:/g)).toHaveLength(4);
  });
});

describe('brand style levers', () => {
  const baseColors = { accent: '#112233', accentHover: '#445566' };
  const withStyle = (style: object) => applyBrandColors({ ...base, style, colors: baseColors } as never);

  it('derives the radius scale from a preset', () => {
    withStyle({ radius: 'sharp' });
    expect(cssNow()).toContain('--radius:2px;--radius-lg:3px;--radius-xl:4px;--radius-2xl:5px;');
  });

  it('derives the radius scale from a numeric base', () => {
    withStyle({ radius: 14 });
    expect(cssNow()).toContain('--radius:14px;--radius-lg:21px;--radius-xl:28px;--radius-2xl:35px;');
  });

  it('leaves the palette radius alone when the brand sets none', () => {
    withStyle({});
    expect(cssNow()).not.toContain('--radius');
  });

  it('rotates the accent gradient by gradientAngle', () => {
    withStyle({ gradientAngle: 90 });
    expect(cssNow()).toContain('--accent-gradient:linear-gradient(90deg, #112233, #445566);');
  });

  it('flat elevation draws no glow (a valid shadow, not `none`, so lists stay valid)', () => {
    withStyle({ elevation: 'flat' });
    expect(cssNow()).toContain('--shadow-glow:0 0 0 transparent;--shadow-glow-strong:0 0 0 transparent;');
  });

  it('soft elevation uses neutral shadows instead of the accent halo', () => {
    withStyle({ elevation: 'soft' });
    expect(cssNow()).toContain('--shadow-glow:var(--shadow-sm);--shadow-glow-strong:var(--shadow-md);');
  });

  it("a brand accent follows the palette's elevation when the brand sets none", () => {
    withStyle({}); // newsprint is flat
    expect(cssNow()).toContain('--shadow-glow:0 0 0 transparent;');
    applyBrandColors({ ...base, palette: 'classic', colors: baseColors });
    expect(cssNow()).toContain('--shadow-glow:0 4px 14px -6px rgba(17, 34, 51, 0.45);');
  });

  it("glow without brand colours is tinted from the palette's fill", () => {
    applyBrandColors({ ...base, style: { elevation: 'glow' } });
    expect(cssNow()).toContain(`--shadow-glow:0 4px 14px -6px rgba(51, 82, 255, 0.45);`);
    expect(cssNow()).not.toContain('--accent:');
  });

  it('flatButtons sets the primary-button fill to the solid accent fill', () => {
    withStyle({ flatButtons: true });
    expect(cssNow()).toContain('--button-primary-bg:var(--accent-fill);');
  });

  it('omits the flat-button override by default', () => {
    applyBrandColors(); // default brand has no style
    expect(cssNow()).not.toContain('--button-primary-bg');
  });
});
