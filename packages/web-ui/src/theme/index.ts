/**
 * The palette system (B29, docs/theming.md): the token contract, the palettes, and the CSS they
 * become. `main.tsx` in each app calls {@link applyPalette} before the first render.
 */
export * from './tokens.ts';
export * from './derive.ts';
export * from './css.ts';
export * from './palettes/index.ts';
