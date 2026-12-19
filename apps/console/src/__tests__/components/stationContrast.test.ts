import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PALETTES, type TokenName } from '@magick-agency/web-ui/theme';

// Read as text: the test run does not load CSS (a `?raw` import of it is empty).
const stationCss = readFileSync(resolve(__dirname, '../../components/agency/station/Station.module.css'), 'utf-8');

/**
 * Text the station draws on a fixed white must read in both themes (spec §6.7, AS14): 4.5:1 or
 * more, measured with the WCAG formula from the tokens' values in each theme of every palette
 * (B29, `@magick-agency/web-ui/theme`).
 */

function luminance(hex: string): number {
  const n = hex.replace('#', '');
  const full = n.length === 3 ? n.split('').map((c) => c + c).join('') : n;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255).map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** A token's hex value in each palette's dark and light theme, as `[palette id, dark, light]`. */
function tokenInBothThemes(name: string): Array<[string, { dark: string; light: string }]> {
  const token = name.replace(/^--/, '') as TokenName;
  return Object.values(PALETTES).map((palette) => {
    const hex = (value: string | undefined) => {
      if (value === undefined || !/^#[0-9a-fA-F]{3,6}$/.test(value)) {
        throw new Error(`${name} is not a hex colour in ${palette.id}`);
      }
      return value;
    };
    return [palette.id, { dark: hex(palette.dark[token]), light: hex(palette.light[token]) }];
  });
}

/** The colour token a rule's `color` reads. */
function colourTokenOf(selector: string): string {
  const at = stationCss.indexOf(`${selector} {`);
  expect(at).toBeGreaterThan(-1);
  const rule = stationCss.slice(at, stationCss.indexOf('}', at));
  expect(rule).toMatch(/background:\s*#fff\b/);
  const m = /[^-]color:\s*var\((--[\w-]+)\)/.exec(rule);
  if (!m) throw new Error(`no colour token on ${selector}`);
  return m[1]!;
}

describe('05d’s red ring on its white pill', () => {
  it('reads at 4.5:1 or more in the light theme and in the dark one', () => {
    const token = colourTokenOf(".ring[data-over='true']");
    for (const [id, { dark, light }] of tokenInBothThemes(token)) {
      expect(contrast(light, '#ffffff'), id).toBeGreaterThanOrEqual(4.5);
      expect(contrast(dark, '#ffffff'), id).toBeGreaterThanOrEqual(4.5);
    }
  });
});

/** The `color` and `background` tokens a rule reads (both `var(--token)`). */
function tokensOf(selector: string): { color: string; background: string } {
  const at = stationCss.indexOf(`${selector} {`);
  expect(at).toBeGreaterThan(-1);
  const rule = stationCss.slice(at, stationCss.indexOf('}', at));
  const color = /[^-]color:\s*var\((--[\w-]+)\)/.exec(rule)?.[1];
  const background = /background:\s*var\((--[\w-]+)\)/.exec(rule)?.[1];
  if (!color || !background) throw new Error(`no colour or background token on ${selector}`);
  return { color, background };
}

describe('the script’s "not given" pill (AS19 S10)', () => {
  it('reads at 4.5:1 or more on its own background in the light theme and in the dark one', () => {
    const { color, background } = tokensOf('.scriptMissing');
    const bg = new Map(tokenInBothThemes(background));
    for (const [id, fg] of tokenInBothThemes(color)) {
      expect(contrast(fg.light, bg.get(id)!.light), id).toBeGreaterThanOrEqual(4.5);
      expect(contrast(fg.dark, bg.get(id)!.dark), id).toBeGreaterThanOrEqual(4.5);
    }
  });
});
