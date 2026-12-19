import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PALETTE_ID, PALETTE_STYLE_ID, getPalette, paletteCss } from '@magick-agency/web-ui/theme';
import type { PrepaintTag } from '@magick-agency/web-ui/theme/prepaint';
import { prepaintPlugin } from '../prepaint';
import { SA_THEME_CHOICE_KEY, initialTheme } from '../theme';

/**
 * `index.html` paints in the super-admin console's colours before the bundle runs
 * (docs/theming.md §6). These pin the build's choices to the app's own rules (`main.tsx`'s
 * palette, `theme.ts`'s theme), so the first frame and the first render cannot disagree.
 */

function tags(): PrepaintTag[] {
  const hook = prepaintPlugin().transformIndexHtml as unknown as () => PrepaintTag[];
  return hook();
}

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

describe('the super-admin prepaint', () => {
  it('inlines the default palette, the one main.tsx applies', () => {
    const style = tags().find((t) => t.tag === 'style')!;
    expect(style.attrs['id']).toBe(PALETTE_STYLE_ID);
    expect(style.children).toBe(paletteCss(getPalette(DEFAULT_PALETTE_ID)));
  });

  it('opens the page in the theme the app will render, stored or not', () => {
    const script = tags().find((t) => t.tag === 'script')!.children;
    for (const stored of [null, 'dark', 'light', 'sepia']) {
      localStorage.clear();
      if (stored) localStorage.setItem(SA_THEME_CHOICE_KEY, stored);
      document.documentElement.removeAttribute('data-theme');
      new Function(script)();
      expect(document.documentElement.getAttribute('data-theme'), `stored ${String(stored)}`).toBe(initialTheme());
    }
  });
});
