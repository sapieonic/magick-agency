/**
 * Where the console keeps the user's theme choice and what it opens in without one (AS14). Plain
 * constants with no imports, so `vite.config.ts` reads the same two for the theme script it
 * inlines into `index.html` (`@magick-agency/web-ui/theme/prepaint`) as `ThemeContext` does at
 * run time.
 *
 * **Only a choice is stored, under its own key.** The key before AS14 (`magick-agency-theme`,
 * decision B17's brand-specific name) was written on every load with whatever the default then
 * was, dark, so it cannot tell a user who chose dark from one who never chose. Reading it would
 * keep almost everyone in dark; it is left alone and no longer read. This key is written only by
 * `toggleTheme`, so its absence means "never chose".
 */
export const THEME_CHOICE_KEY = 'magick-agency-theme-choice';

/** Light is the look the agent station is drawn for (a brightly lit call floor); dark stays on offer. */
export const DEFAULT_THEME = 'light' as const;
