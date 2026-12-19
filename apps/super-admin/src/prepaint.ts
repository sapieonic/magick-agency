import type { Plugin } from 'vite';
import { DEFAULT_PALETTE_ID } from '@magick-agency/web-ui/theme';
import { prepaintTags } from '@magick-agency/web-ui/theme/prepaint';
import { SA_DEFAULT_THEME, SA_THEME_CHOICE_KEY } from './themeChoice';

/**
 * The palette and the stored theme in `index.html` itself (B29, docs/theming.md §6), so the first
 * frame is painted in the right colours before the bundle runs; `applyPalette` then finds the
 * inlined `<style id="palette">` and keeps it. Used by `vite.config.ts` (build and dev).
 */
export function prepaintPlugin(): Plugin {
  return {
    name: 'palette-prepaint',
    transformIndexHtml() {
      return prepaintTags({ paletteId: DEFAULT_PALETTE_ID, themeKey: SA_THEME_CHOICE_KEY, defaultTheme: SA_DEFAULT_THEME });
    },
  };
}
