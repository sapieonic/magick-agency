import type { Plugin } from 'vite';
import { DEFAULT_PALETTE_ID } from '@magick-agency/web-ui/theme';
import { prepaintTags } from '@magick-agency/web-ui/theme/prepaint';
import { DEFAULT_THEME, THEME_CHOICE_KEY } from '../contexts/themeChoice';
import type { Brand } from './types';

/**
 * The brand's palette and the stored theme in `index.html` itself (B29, docs/theming.md §6), so
 * the first frame is painted in the right colours before the bundle runs. `applyPalette` then
 * finds the inlined `<style id="palette">` and keeps it; the brand's `<style>` goes after it.
 * Used by `vite.config.ts` (build and dev). The palette id is `brandPaletteId()`'s rule
 * (`./index.ts`, which needs the build's `__BRAND__` and so cannot be imported by the config);
 * `prepaintPlugin.test.ts` pins the two together.
 */
export function prepaintPlugin(b: Brand): Plugin {
  return {
    name: 'palette-prepaint',
    transformIndexHtml() {
      return prepaintTags({
        paletteId: b.palette ?? DEFAULT_PALETTE_ID,
        themeKey: THEME_CHOICE_KEY,
        defaultTheme: DEFAULT_THEME,
      });
    },
  };
}
