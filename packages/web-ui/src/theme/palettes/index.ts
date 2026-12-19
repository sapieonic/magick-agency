import type { Palette } from '../tokens.ts';
import { classic } from './classic.ts';
import { newsprint } from './newsprint.ts';

/**
 * Every palette, by id (B29, docs/theming.md). To add one: a file beside these exporting a
 * `Palette`, and a line here. A brand pack picks one with `"palette": "<id>"`; the super-admin
 * console uses {@link DEFAULT_PALETTE_ID}.
 *
 * Imports carry their `.ts` extension so Node (type stripping, no bundler) can load this registry
 * as it is: the mobile app's colours are generated from it (`tooling/palette-dart.mjs`).
 */
export const PALETTES = {
  classic,
  newsprint,
} as const satisfies Record<string, Palette>;

export type PaletteId = keyof typeof PALETTES;

export const DEFAULT_PALETTE_ID: PaletteId = 'newsprint';

export const PALETTE_IDS = Object.keys(PALETTES) as PaletteId[];

export function isPaletteId(value: unknown): value is PaletteId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PALETTES, value);
}

/** The palette named `id`; throws on an id no palette has, so a typo cannot ship a blank theme. */
export function getPalette(id: string): Palette {
  if (!isPaletteId(id)) {
    throw new Error(`Unknown palette "${id}"; known: ${PALETTE_IDS.join(', ')}`);
  }
  return PALETTES[id];
}
