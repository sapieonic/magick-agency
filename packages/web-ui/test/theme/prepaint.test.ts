import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DISABLED_STYLE_ATTR,
  PALETTES,
  PALETTE_STYLE_ID,
  applyPalette,
  paletteCss,
} from '../../src/theme/index.ts';
import { THEME_SCRIPT_ID, prepaintTags, themeScript, type PrepaintOptions } from '../../src/theme/prepaint.ts';

/**
 * The colours `index.html` carries before any module runs (docs/theming.md §6): the palette's CSS
 * inlined as `<style id="palette">`, and a script that puts the stored theme on `<html>`.
 */

const OPTS: PrepaintOptions = { paletteId: 'newsprint', themeKey: 'test-theme-choice', defaultTheme: 'light' };

/** Runs the inline script as the browser would, on this document. */
function runScript(opts: PrepaintOptions = OPTS): void {
  new Function(themeScript(opts))();
}

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute(DISABLED_STYLE_ATTR);
  document.head.innerHTML = '';
  vi.restoreAllMocks();
});

describe('prepaintTags', () => {
  it('inlines the palette as the <style id="palette"> applyPalette writes, and the theme script', () => {
    const tags = prepaintTags(OPTS);
    expect(tags.map((t) => [t.tag, t.attrs['id']])).toEqual([
      ['script', THEME_SCRIPT_ID],
      ['style', PALETTE_STYLE_ID],
    ]);
    const style = tags[1]!;
    expect(style.children).toBe(paletteCss(PALETTES.newsprint));
    expect(style.attrs['data-palette']).toBe('newsprint');
    // At the end of <head>: after <meta charset>, before what the app adds at run time.
    expect(tags.every((t) => t.injectTo === 'head')).toBe(true);
  });

  it('inlines the palette it is given', () => {
    expect(prepaintTags({ ...OPTS, paletteId: 'classic' })[1]!.children).toBe(paletteCss(PALETTES.classic));
  });

  it('fails the build on an unknown palette', () => {
    expect(() => prepaintTags({ ...OPTS, paletteId: 'neon' })).toThrow(/Unknown palette "neon"/);
  });

  it('writes nothing that would end its own element early', () => {
    for (const t of prepaintTags(OPTS)) expect(t.children).not.toMatch(/<\//);
  });

  it('is kept, not duplicated, by applyPalette at start-up', () => {
    const style = prepaintTags(OPTS)[1]!;
    document.head.innerHTML = `<style id="${style.attrs['id']}">${style.children}</style>`;
    applyPalette(OPTS.paletteId);
    expect(document.head.querySelectorAll(`#${PALETTE_STYLE_ID}`)).toHaveLength(1);
  });
});

describe('the inline theme script', () => {
  it('opens in the default when nothing is stored', () => {
    runScript();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    runScript({ ...OPTS, defaultTheme: 'dark' });
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  it('opens in the stored choice, read from the key it is given', () => {
    localStorage.setItem('test-theme-choice', 'dark');
    runScript();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    localStorage.setItem('test-theme-choice', 'light');
    runScript({ ...OPTS, defaultTheme: 'dark' });
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('ignores a stored value that is not a theme, and another key', () => {
    localStorage.setItem('test-theme-choice', 'sepia');
    localStorage.setItem('magick-agency-theme', 'dark');
    runScript();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('reads storage that throws as no choice', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    runScript();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it("puts the palette's disabled style on <html>, as applyPalette does", () => {
    runScript();
    expect(document.documentElement.getAttribute(DISABLED_STYLE_ATTR)).toBe('quiet');
    runScript({ ...OPTS, paletteId: 'classic' });
    expect(document.documentElement.getAttribute(DISABLED_STYLE_ATTR)).toBe('fade');
  });
});
