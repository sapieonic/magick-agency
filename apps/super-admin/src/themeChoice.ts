/**
 * Where the super-admin console keeps the operator's theme choice and what it opens in without
 * one (AS14). Plain constants with no imports, so `vite.config.ts` reads the same two for the theme
 * script it inlines into `index.html` (`@magick-agency/web-ui/theme/prepaint`) as `theme.ts` does
 * at run time.
 */
export const SA_THEME_CHOICE_KEY = 'magick-agency-super-admin-theme-choice';

/** The theme a page opens in when the operator never chose. */
export const SA_DEFAULT_THEME = 'light' as const;
