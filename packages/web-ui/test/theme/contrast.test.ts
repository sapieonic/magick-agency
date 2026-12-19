import { describe, it, expect } from 'vitest';
import { PALETTES, THEME_MODES, type Palette, type ThemeMode, type TokenName } from '../../src/theme/index.ts';
import { contrast } from './colour';

/**
 * WCAG contrast for the pairs that carry meaning (B29). Text is 4.5:1 (AA for body text) on every
 * ground it sits on; the accent as text (links, active nav) 4.5:1 on the surfaces and on its own
 * tint; a label on its fill 4.5:1; live as a dot or text 4.5:1; each status colour 4.5:1 on a card
 * and on its tint; a mark that is not text 3:1. A translucent fill is measured composited over the
 * card (`bg-secondary`) unless the pair names its ground; a `var(--token)` value is read through.
 *
 * A palette meets every pair, except where its entry in KNOWN_SHORTFALLS lists the pair. Only
 * `classic` has entries: it is the old look kept value for value for rollback (its values are not
 * to be retuned), and it never met these. The list is exact both ways: a new shortfall fails, and
 * so does a listed one that has been fixed, so the list cannot go stale.
 */

interface Pair {
  fg: TokenName;
  bg: TokenName;
  /** The opaque ground a translucent `bg` is laid over (default `bg-secondary`). */
  over?: TokenName;
  /** A mark that is not text (a dot, a rule, an outline): 3:1 (WCAG 1.4.11) rather than 4.5:1. */
  mark?: true;
}

const GROUNDS: TokenName[] = ['bg-primary', 'bg-secondary', 'bg-tertiary', 'bg-elevated'];
const SURFACES: TokenName[] = ['bg-primary', 'bg-secondary', 'bg-tertiary'];

const STATION_STATES = ['start', 'ready', 'coming', 'oncall', 'happened', 'break', 'over', 'problem', 'quiet'] as const;

const PAIRS: Pair[] = [
  ...(['text-primary', 'text-secondary', 'text-muted'] as TokenName[]).flatMap((fg) => GROUNDS.map((bg) => ({ fg, bg }))),
  ...(['accent', 'accent-hover'] as TokenName[]).flatMap((fg) => SURFACES.map((bg) => ({ fg, bg }))),
  { fg: 'accent', bg: 'bg-elevated' },
  // The accent on its own tint (the active nav item, a selected row or chip, the accent pills),
  // the tint laid over each ground it sits on.
  ...(['accent', 'accent-hover'] as TokenName[]).flatMap((fg) => GROUNDS.map((over) => ({ fg, bg: 'accent-subtle' as TokenName, over }))),
  { fg: 'button-secondary-text', bg: 'button-secondary-bg' },
  { fg: 'on-accent', bg: 'accent-fill' },
  { fg: 'on-live', bg: 'live-fill' },
  { fg: 'live', bg: 'bg-primary' },
  { fg: 'live', bg: 'bg-secondary' },
  { fg: 'live', bg: 'live-subtle', over: 'bg-primary' },
  { fg: 'live', bg: 'live-subtle', over: 'bg-secondary' },
  ...(['success', 'warning', 'danger', 'info'] as TokenName[]).map((fg) => ({ fg, bg: 'bg-secondary' as TokenName })),
  // Each status as text on its own tint (a badge, a banner, the app's call bands), the tint laid
  // over the page and over a card.
  ...(['success', 'warning', 'danger', 'info'] as TokenName[]).flatMap((fg) =>
    (['bg-primary', 'bg-secondary'] as TokenName[]).map((over) => ({ fg, bg: `${fg}-subtle` as TokenName, over })),
  ),
  // Danger's tint also sits in popovers and trays (an error row in a menu, a failed chip).
  { fg: 'danger', bg: 'danger-subtle', over: 'bg-elevated' },
  { fg: 'danger', bg: 'danger-subtle', over: 'bg-tertiary' },
  // Labels on the filled status controls and the station's buttons.
  { fg: 'on-danger', bg: 'danger-fill' },
  { fg: 'on-danger', bg: 'danger-fill-hover' },
  { fg: 'on-success', bg: 'success-fill' },
  { fg: 'st-go-ink', bg: 'st-go' },
  { fg: 'st-stop-ink', bg: 'st-stop' },
  { fg: 'st-break-ink', bg: 'st-break' },
  // The station's states (AS1): the band's ink on the band, and the state's deep colour as text
  // on a card and on its own tint (the app's station_contrast_test checks the same).
  ...STATION_STATES.flatMap((st) => [
    { fg: `st-${st}-ink` as TokenName, bg: `st-${st}` as TokenName },
    { fg: `st-${st}-deep` as TokenName, bg: 'bg-secondary' as TokenName },
    { fg: `st-${st}-deep` as TokenName, bg: `st-${st}-soft` as TokenName },
  ]),
  // Live floor and the campaign's lists mark a ringing call as the station's Call coming (LF42):
  // its tag is `-deep` text on `-soft` laid on the page, and its dot or edge `-deep` on the page
  // and on a card.
  { fg: 'st-coming-deep', bg: 'st-coming-soft', over: 'bg-primary' },
  { fg: 'st-coming-deep', bg: 'bg-primary', mark: true },
  { fg: 'st-coming-deep', bg: 'bg-secondary', mark: true },
];

const pairKey = ({ fg, bg, over, mark }: Pair) => `${fg} on ${bg}${over ? ` over ${over}` : ''}${mark ? ' (mark)' : ''}`;

/** Text. */
const MIN = 4.5;
/** A mark that is not text. */
const MIN_MARK = 3;

/** A token's value with every `var(--token)` read from the same theme (`button-secondary-bg`). */
function resolved(tokens: Palette[ThemeMode], name: TokenName): string {
  let value: string = tokens[name];
  for (let i = 0; i < 8 && value.includes('var(--'); i++) {
    value = value.replace(/var\(--([a-z0-9-]+)\)/g, (_m, ref: string) => tokens[ref as TokenName]);
  }
  return value;
}

/** `<palette>/<mode>: <fg> on <bg>` for every pair a palette is known to miss. */
const KNOWN_SHORTFALLS: Record<string, readonly string[]> = {
  classic: [
    // The violet as text on near-black: 4.45, 4.23 and 3.95. Links use --accent-hover, which
    // passes; --accent is still the active tab, the focus outline and accent text.
    'dark: accent on bg-primary',
    'dark: accent on bg-secondary',
    'dark: accent on bg-tertiary',
    'dark: accent on bg-elevated', // 3.65
    // The same violet on its own tint (the active nav item, a selected row): 4.02 over the page,
    // 3.77 over a card, 3.49 over the tray, 3.22 in a popover. --accent-hover passes on all four.
    'dark: accent on accent-subtle over bg-primary',
    'dark: accent on accent-subtle over bg-secondary',
    'dark: accent on accent-subtle over bg-tertiary',
    'dark: accent on accent-subtle over bg-elevated',
    // Light violet on its tint over the page and the tray: 4.47 and 4.11.
    'light: accent on accent-subtle over bg-primary',
    'light: accent on accent-subtle over bg-tertiary',
    // White on the violet fill: 4.38.
    'dark: on-accent on accent-fill',
    // Muted text on the grey tray in light theme: 4.18.
    'light: text-muted on bg-tertiary',
    // Burnt-orange live text on its own tint: 4.27.
    'light: on-live on live-fill',
    // The same burnt orange on its tint over the page and over a card: 3.97 and 4.27.
    'light: live on live-subtle over bg-primary',
    'light: live on live-subtle over bg-secondary',
    // Light success, warning and info on white: 3.49, 3.42 and 3.56.
    'light: success on bg-secondary',
    'light: warning on bg-secondary',
    'light: info on bg-secondary',
    // The same three, and danger, on their own tints: 2.86 to 4.12. (The app's classic keeps
    // deeper values of its own for these, `OVERRIDES` in tooling/palette-dart.mjs.)
    'light: success on success-subtle over bg-primary',
    'light: success on success-subtle over bg-secondary',
    'light: warning on warning-subtle over bg-primary',
    'light: warning on warning-subtle over bg-secondary',
    'light: danger on danger-subtle over bg-primary',
    'light: danger on danger-subtle over bg-secondary',
    'light: danger on danger-subtle over bg-elevated', // 3.96
    'light: danger on danger-subtle over bg-tertiary', // 3.52
    'light: info on info-subtle over bg-primary',
    'light: info on info-subtle over bg-secondary',
  ],
};

function failures(palette: Palette): Array<{ key: string; ratio: number }> {
  const out: Array<{ key: string; ratio: number }> = [];
  for (const mode of THEME_MODES as readonly ThemeMode[]) {
    const t = palette[mode];
    for (const pair of PAIRS) {
      const ratio = contrast(resolved(t, pair.fg), resolved(t, pair.bg), resolved(t, pair.over ?? 'bg-secondary'));
      if (ratio < (pair.mark ? MIN_MARK : MIN)) out.push({ key: `${mode}: ${pairKey(pair)}`, ratio: Math.round(ratio * 100) / 100 });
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
