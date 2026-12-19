import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_PALETTE_ID,
  PALETTES,
  PALETTE_IDS,
  THEME_MODES,
  TOKEN_GROUPS,
  TOKEN_NAMES,
  getPalette,
  isPaletteId,
  type Palette,
  type TokenName,
} from '../../src/theme/index.ts';
import { contrast } from './colour';

/**
 * The palettes as data (B29, docs/theming.md). `Tokens` being a closed record already fails
 * `pnpm lint` on a palette that leaves a token out or adds one; these check the same at runtime
 * (an `as` cast or a spread could get past the compiler) and the rules types cannot express.
 */

const THEME_DIR = resolve(__dirname, '..', '..', 'src', 'theme');
const PALETTE_DIR = join(THEME_DIR, 'palettes');

/** Tokens a consumer uses as an image (`background-image`, or clipped to text). */
const IMAGE_TOKENS = ['page-wash', 'accent-gradient', 'wordmark-gradient', 'gradient-surface', 'live-gradient'] as const;

const palettes = Object.entries(PALETTES) as Array<[string, Palette]>;

/** Band lightness (CIE L*) from WCAG luminance, read back from the contrast against black. */
const lightness = (hex: string) => 116 * Math.cbrt(0.05 * contrast(hex, '#000000') - 0.05) - 16;

/** The station's states that follow one another (AS1): each pair must differ by 10 L* or more. */
const STATION_FLOW = [
  ['start', 'ready'], ['ready', 'coming'], ['coming', 'oncall'], ['oncall', 'happened'],
  ['happened', 'ready'], ['happened', 'break'], ['happened', 'over'], ['ready', 'break'],
  ['break', 'over'], ['over', 'ready'], ['ready', 'quiet'], ['quiet', 'coming'], ['ready', 'problem'],
  ['oncall', 'problem'], ['over', 'problem'],
] as const;

/** The gap in L* between two states' bands (one value in both themes, so read from light). */
const lightnessGap = (palette: Palette, a: string, b: string) =>
  Math.abs(lightness(palette.light[`st-${a}` as TokenName]) - lightness(palette.light[`st-${b}` as TokenName]));

/**
 * Neighbours in the flow a palette is known to keep closer than 10 L*, as `<a> → <b>`. Only
 * classic: the old look's bands, kept value for value for rollback (not to be retuned), told its
 * states apart by hue alone. A new palette gets no entry; the list is exact both ways.
 */
const FLOW_SHORTFALLS: Record<string, readonly string[]> = {
  classic: [
    'ready → coming', // 1.6 L* apart: teal green and sea blue
    'coming → oncall', // 8.3
    'oncall → happened', // 7.6: blue and violet
    'happened → ready', // 0.8
    'happened → over', // 1.8
    'over → ready', // 2.7
    'ready → quiet', // 8.8
    'ready → problem', // 0.5
    'oncall → problem', // 7.3
    'over → problem', // 2.1
  ],
};

describe('the token contract', () => {
  it('names each token once, across every group', () => {
    expect(new Set(TOKEN_NAMES).size).toBe(TOKEN_NAMES.length);
    expect(TOKEN_NAMES.length).toBe(Object.values(TOKEN_GROUPS).reduce((n, g) => n + g.length, 0));
  });

  it('has no colour names in token names, but for the chart series', () => {
    // The rename this contract exists for: a palette changes the colour, so the name must not.
    // The chart series are the one exception (see `TOKEN_GROUPS.chart`).
    const colourWords = /(purple|violet|ember|orange|teal|blue|lime|green|red|yellow|pink)/;
    const chart = TOKEN_GROUPS.chart as readonly string[];
    expect(TOKEN_NAMES.filter((n) => colourWords.test(n) && !chart.includes(n))).toEqual([]);
  });
});

describe.each(palettes)('palette %s', (key, palette) => {
  it('is registered under its own id', () => {
    expect(palette.id).toBe(key);
    expect(getPalette(key)).toBe(palette);
  });

  it.each(THEME_MODES)('defines every contract token in %s, and nothing else', (mode) => {
    const tokens = palette[mode];
    expect(Object.keys(tokens).sort()).toEqual([...TOKEN_NAMES].sort());
    for (const name of TOKEN_NAMES) {
      expect(typeof tokens[name], `${mode} --${name}`).toBe('string');
      expect(tokens[name].trim(), `${mode} --${name}`).not.toBe('');
      expect(tokens[name], `${mode} --${name} must not carry its own ';' or braces`).not.toMatch(/[;{}]/);
    }
  });

  it.each(THEME_MODES)('keeps the image tokens valid images in %s', (mode) => {
    for (const name of IMAGE_TOKENS) {
      expect(palette[mode][name], `${mode} --${name}`).toMatch(/^(none|(linear|radial)-gradient\(.*\)|var\(--[a-z0-9-]+\))$/);
    }
  });

  it.each(THEME_MODES)('refers only to contract tokens with var() in %s', (mode) => {
    for (const name of TOKEN_NAMES) {
      for (const [, ref] of palette[mode][name].matchAll(/var\(--([a-z0-9-]+)\)/g)) {
        expect(TOKEN_NAMES as readonly string[], `${mode} --${name} reads --${ref}`).toContain(ref);
        expect(ref, `--${name} reads itself`).not.toBe(name);
      }
    }
  });

  it.each(THEME_MODES)('keeps live apart from the orange chart series in %s', (mode) => {
    // Different jobs that can share a hue family: `orange` is a series used beside `teal`,
    // `live` the signal that something is moving. They land inches apart in a chart card.
    expect(palette[mode]['live']).not.toBe(palette[mode]['orange']);
  });

  it('keeps each station band, its ink and the buttons one colour in both themes (AS1)', () => {
    // A band is read from across the floor; only `-soft` and `-deep` follow the theme.
    for (const name of TOKEN_GROUPS.station) {
      if (name.endsWith('-soft') || name.endsWith('-deep')) continue;
      expect(palette.light[name], `--${name}`).toBe(palette.dark[name]);
    }
  });

  it('keeps each station state apart from the next in the flow by lightness, not hue alone (AS1)', () => {
    const short = STATION_FLOW.map(([a, b]) => ({ pair: `${a} → ${b}`, gap: Math.round(lightnessGap(palette, a, b) * 10) / 10 }))
      .filter(({ gap }) => gap < 10);
    expect(short.map((s) => s.pair).sort(), JSON.stringify(short)).toEqual([...(FLOW_SHORTFALLS[key] ?? [])].sort());
  });

  it('has a sane shape', () => {
    expect(palette.shape.radius).toBeGreaterThanOrEqual(0);
    expect(palette.shape.radius).toBeLessThanOrEqual(24);
    expect(['flat', 'soft', 'glow']).toContain(palette.shape.elevation);
    expect(['fade', 'quiet']).toContain(palette.shape.disabled);
  });
});

describe('the registry', () => {
  it('defaults to newsprint, and the default exists', () => {
    expect(DEFAULT_PALETTE_ID).toBe('newsprint');
    expect(isPaletteId(DEFAULT_PALETTE_ID)).toBe(true);
  });

  it('keeps classic for rollback', () => {
    expect(PALETTE_IDS).toContain('classic');
  });

  it('refuses an unknown id rather than returning nothing', () => {
    expect(isPaletteId('neon')).toBe(false);
    expect(isPaletteId('toString')).toBe(false);
    expect(() => getPalette('neon')).toThrow(/Unknown palette "neon"/);
  });

  it('registers every palette file in the folder', () => {
    const files = readdirSync(PALETTE_DIR).filter((f) => f.endsWith('.ts') && f !== 'index.ts');
    expect(files.map((f) => f.replace(/\.ts$/, '')).sort()).toEqual([...PALETTE_IDS].sort());
  });
});

describe('newsprint', () => {
  const { newsprint } = PALETTES;

  it('is flat: no glow, and every image token a solid or none', () => {
    expect(newsprint.shape).toEqual({ radius: 4, elevation: 'flat', disabled: 'quiet' });
    for (const mode of THEME_MODES) {
      for (const name of IMAGE_TOKENS) {
        const value = newsprint[mode][name];
        const solid = /^linear-gradient\((#[0-9a-f]{6}), \1\)$/i.test(value);
        expect(value === 'none' || solid, `${mode} --${name}: ${value}`).toBe(true);
      }
      expect(newsprint[mode]['button-primary-bg']).toBe('var(--accent-fill)');
    }
  });

  it('keeps the CP1-validated chart series exactly as classic has them (a set, never retuned alone)', () => {
    for (const mode of THEME_MODES) {
      for (const name of ['series-1', 'series-2', 'series-3'] as const) {
        expect(newsprint[mode][name], `${mode} --${name}`).toBe(PALETTES.classic[mode][name]);
      }
    }
  });

  it('paints On call and What happened? as Live floor paints them (one state, one colour)', () => {
    // Live floor's "On a call" chip is info, its "Choosing outcome" chip the accent.
    expect(newsprint.dark['st-oncall']).toBe(newsprint.dark.info);
    expect(newsprint.light['st-happened']).toBe(newsprint.light['accent-fill']);
  });

  it('meets the station flow rule with no exception (a new palette gets none)', () => {
    expect(FLOW_SHORTFALLS['newsprint']).toBeUndefined();
  });
});

describe('palettes are plain data', () => {
  /** A run-time import allowed in the palette folder: a sibling palette file (`./high-contrast.ts`). */
  const isPlainImport = (line: string) => line.startsWith('import type ') || /from '\.\/[a-z0-9]+(?:-[a-z0-9]+)*\.ts';$/.test(line);

  it('import nothing at run time but each other (only `import type`)', () => {
    const files = [join(THEME_DIR, 'tokens.ts'), ...readdirSync(PALETTE_DIR).map((f) => join(PALETTE_DIR, f))];
    for (const file of files) {
      const imports = readFileSync(file, 'utf8').match(/^import [^;]+;/gm) ?? [];
      for (const line of imports) expect(isPlainImport(line), `${file}: ${line}`).toBe(true);
    }
  });

  it('allow a palette file named with hyphens and digits, and nothing from outside the folder', () => {
    expect(isPlainImport("import { highContrast } from './high-contrast.ts';")).toBe(true);
    expect(isPlainImport("import { print2 } from './print-2.ts';")).toBe(true);
    expect(isPlainImport("import { x } from '../css.ts';")).toBe(false);
    expect(isPlainImport("import { x } from './x';")).toBe(false);
  });

  it('load in plain Node, without a bundler, to the same values', () => {
    // The mobile app's colours are generated from this registry by a Node script
    // (`tooling/palette-dart.mjs`), so it must load as it is: type stripping, no bundler, no path
    // aliases.
    const script =
      `const m = await import(${JSON.stringify(join(PALETTE_DIR, 'index.ts'))});` +
      `process.stdout.write(JSON.stringify({ d: m.DEFAULT_PALETTE_ID, p: m.PALETTES }));`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    const loaded = JSON.parse(out) as { d: string; p: unknown };
    expect(loaded.d).toBe(DEFAULT_PALETTE_ID);
    expect(loaded.p).toEqual(JSON.parse(JSON.stringify(PALETTES)));
  });
});
