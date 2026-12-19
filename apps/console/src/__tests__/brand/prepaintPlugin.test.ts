import { afterEach, describe, expect, it } from 'vitest';
import { PALETTE_STYLE_ID, getPalette, paletteCss } from '@magick-agency/web-ui/theme';
import type { PrepaintTag } from '@magick-agency/web-ui/theme/prepaint';
import { prepaintPlugin } from '../../brand/prepaint';
import { brand, brandPaletteId } from '../../brand';
import { THEME_CHOICE_KEY, initialTheme } from '../../contexts/ThemeContext';

/**
 * `index.html` paints in the console's colours before the bundle runs (docs/theming.md §6): the
 * build inlines the brand's palette and a theme script. These pin the build's choices to the
 * app's own rules, so the first frame and the first render cannot disagree.
 */

function tags(): PrepaintTag[] {
  const hook = prepaintPlugin(brand).transformIndexHtml as unknown as () => PrepaintTag[];
  return hook();
}

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

describe('the console’s prepaint', () => {
  it('inlines the brand’s palette, the one main.tsx applies', () => {
    const style = tags().find((t) => t.tag === 'style')!;
    expect(style.attrs['id']).toBe(PALETTE_STYLE_ID);
    expect(style.attrs['data-palette']).toBe(brandPaletteId());
    expect(style.children).toBe(paletteCss(getPalette(brandPaletteId())));
  });

  it('opens the page in the theme ThemeContext will render, stored or not', () => {
    const script = tags().find((t) => t.tag === 'script')!.children;
    for (const stored of [null, 'dark', 'light', 'sepia']) {
      localStorage.clear();
      if (stored) localStorage.setItem(THEME_CHOICE_KEY, stored);
      document.documentElement.removeAttribute('data-theme');
      new Function(script)();
      expect(document.documentElement.getAttribute('data-theme'), `stored ${String(stored)}`).toBe(initialTheme());
    }
  });
});
