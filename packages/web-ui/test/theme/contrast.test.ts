import { describe, it, expect } from 'vitest';
import { PALETTES, THEME_MODES, type Palette, type ThemeMode, type TokenName } from '../../src/theme/index.ts';
import { contrast } from './colour';

/**
 * WCAG contrast for the pairs that carry meaning (B29). Text is 4.5:1 (AA for body text) on every
 * ground it sits on; the accent as text (links, active nav) 4.5:1 on the surfaces; a label on its
 * fill 4.5:1; live as a dot or text 4.5:1; each status colour 4.5:1 on a card. A translucent fill
 * is measured composited over the card (`bg-secondary`).
 *
 * A palette meets every pair, except where its entry in KNOWN_SHORTFALLS lists the pair. Only
 * `classic` has entries: it is the old look kept value for value for rollback (its values are not
 * to be retuned), and it never met these. The list is exact both ways: a new shortfall fails, and
 * so does a listed one that has been fixed, so the list cannot go stale.
 */

interface Pair {
  fg: TokenName;
  bg: TokenName;
}

const GROUNDS: TokenName[] = ['bg-primary', 'bg-secondary', 'bg-tertiary', 'bg-elevated'];
const SURFACES: TokenName[] = ['bg-primary', 'bg-secondary', 'bg-tertiary'];

const PAIRS: Pair[] = [
  ...(['text-primary', 'text-secondary', 'text-muted'] as TokenName[]).flatMap((fg) => GROUNDS.map((bg) => ({ fg, bg }))),
  ...(['accent', 'accent-hover'] as TokenName[]).flatMap((fg) => SURFACES.map((bg) => ({ fg, bg }))),
  { fg: 'on-accent', bg: 'accent-fill' },
  { fg: 'on-live', bg: 'live-fill' },
  { fg: 'live', bg: 'bg-primary' },
  { fg: 'live', bg: 'bg-secondary' },
  ...(['success', 'warning', 'danger', 'info'] as TokenName[]).map((fg) => ({ fg, bg: 'bg-secondary' as TokenName })),
];

const MIN = 4.5;

/** `<palette>/<mode>: <fg> on <bg>` for every pair a palette is known to miss. */
const KNOWN_SHORTFALLS: Record<string, readonly string[]> = {
  classic: [
    // The violet as text on near-black: 4.45, 4.23 and 3.95. Links use --accent-hover, which
    // passes; --accent is still the active tab, the focus outline and accent text.
    'dark: accent on bg-primary',
    'dark: accent on bg-secondary',
    'dark: accent on bg-tertiary',
    // White on the violet fill: 4.38.
    'dark: on-accent on accent-fill',
    // Muted text on the grey tray in light theme: 4.18.
    'light: text-muted on bg-tertiary',
    // Burnt-orange live text on its own tint: 4.27.
    'light: on-live on live-fill',
    // Light success, warning and info on white: 3.49, 3.42 and 3.56.
    'light: success on bg-secondary',
    'light: warning on bg-secondary',
    'light: info on bg-secondary',
  ],
};

function failures(palette: Palette): Array<{ key: string; ratio: number }> {
  const out: Array<{ key: string; ratio: number }> = [];
  for (const mode of THEME_MODES as readonly ThemeMode[]) {
    const t = palette[mode];
    for (const { fg, bg } of PAIRS) {
      const ratio = contrast(t[fg], t[bg], t['bg-secondary']);
      if (ratio < MIN) out.push({ key: `${mode}: ${fg} on ${bg}`, ratio: Math.round(ratio * 100) / 100 });
    }
  }
  return out;
}

describe.each(Object.entries(PALETTES) as Array<[string, Palette]>)('contrast: %s', (id, palette) => {
  it(`meets ${MIN}:1 on every pair but its listed shortfalls`, () => {
    const found = failures(palette);
    expect(found.map((f) => f.key).sort(), JSON.stringify(found, null, 1)).toEqual([...(KNOWN_SHORTFALLS[id] ?? [])].sort());
  });
});

describe('newsprint', () => {
  it('has no shortfalls at all', () => {
    expect(KNOWN_SHORTFALLS['newsprint']).toBeUndefined();
    expect(failures(PALETTES.newsprint)).toEqual([]);
  });
});
