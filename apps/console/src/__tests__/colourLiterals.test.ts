import { readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { shippedFiles, stripComments } from './branding/sourceScan';

/**
 * The console carries no colour of its own (B29, docs/theming.md): every colour it paints is a
 * palette token, so switching the palette re-skins every screen with no edit here. This scan is
 * the guard. It reads every shipped stylesheet and every shipped `.ts`/`.tsx` file (style objects,
 * SVG fills, colour maps handed to a badge or a chart), comments out, and fails on:
 *
 * - a hex colour, `rgb()`/`rgba()`, `hsl()`/`hsla()` or a named colour (`white`, `black`, ...),
 *   which also catches a gradient or a glow built from one (`radial-gradient(… rgba(…))`,
 *   `box-shadow: 0 0 20px #…`) and a token's literal fallback (`var(--danger, #d64545)`);
 * - a `border-radius` that is a fixed size of 4px or more: corners come from the palette's
 *   radius scale (`--radius`, `-lg`, `-xl`, `-2xl`, or `calc()` of them). Pills (`999px`), circles
 *   (`50%`) and hairline caps (up to 3px) are shapes, not a palette's character, and stay.
 *
 * A literal that is not a palette matter may stay, but only in `ALLOWED`, with its reason. The
 * list is exact both ways: an entry nothing matches fails too, so a fixed literal leaves it.
 * Prefer `color-mix()` of tokens (`color-mix(in srgb, var(--on-accent) 85%, transparent)`) to a
 * new entry, and where several places need a colour no token holds, propose a token instead.
 */

const srcRoot = dirname(dirname(fileURLToPath(import.meta.url)));

interface Allowed {
  /** Path under `src/`. */
  file: string;
  /** The literal exactly as it is written (whitespace inside collapsed to single spaces). */
  literal: string;
  reason: string;
}

const SCRIM = 'A modal scrim: black at 60% darkens the page under a dialog in either theme. No `--scrim` token yet.';

const ALLOWED: readonly Allowed[] = [
  ...['#4285F4', '#34A853', '#FBBC05', '#EA4335'].map((literal) => ({
    file: 'components/agency/GoogleMark.tsx',
    literal,
    reason: 'Google’s own four-colour mark on “Continue with Google”: another company’s logo, never themed.',
  })),
  ...['#3987e5', '#d95926', '#199e70', '#2a78d6', '#eb6834', '#1baf7a'].map((literal) => ({
    file: 'components/agency/compare/Compare.module.css',
    literal,
    reason:
      'The three agent slots of Compare agents, checked as a set for colour blindness (CP1) in each theme. '
      + 'The contract has no blue or aqua chart series to hold them (proposed: chart tokens).',
  })),
  {
    file: 'components/agency/station/Station.module.css',
    literal: '#ff8f8f',
    reason: 'The recording dot on the on-call band, which is one colour in both themes; no token is a light red for a band (proposed: `st-recording`).',
  },
  {
    file: 'components/agency/station/Station.module.css',
    literal: 'black',
    reason: 'Shades `--accent-fill` for the brand button’s pressed edge (`color-mix(… black)`), as `st-go-shadow` is st-go’s; a shade is not a hue (proposed: `accent-fill-shadow`).',
  },
  {
    file: 'pages/campaigns/agency/CampaignBuilderPage.module.css',
    literal: 'black',
    reason: 'Deepens `--success` into a fill white reads on (CS15, `color-mix(… black)`); a shade is not a hue (proposed: `success-fill`).',
  },
  ...[
    'components/common/GlobalSearch.module.css',
    'components/layout/ConsoleLayout.module.css',
    'components/agency/AgencyRetryDialog.module.css',
    'components/agency/MyContactsPanel.module.css',
    'components/agency/station/Station.module.css',
    'pages/settings/AnalysisProfilesPage.module.css',
  ].map((file) => ({ file, literal: 'rgba(0, 0, 0, 0.6)', reason: SCRIM })),
  {
    file: 'pages/auth/LoginPage.module.css',
    literal: 'rgba(0, 0, 0, 0.18)',
    reason: 'A hairline round the India tricolour mark, so its white band reads on any panel; a flag is not a palette matter.',
  },
  {
    file: 'pages/agency/live-floor/LiveFloor.module.css',
    literal: '#000',
    reason: 'A `mask-image` stop: only its alpha is read (the fade under a scroll box), never its colour.',
  },
];

const NAMED = [
  'white', 'black', 'red', 'green', 'blue', 'gray', 'grey', 'orange', 'purple', 'yellow', 'pink',
  'silver', 'navy', 'maroon', 'olive', 'lime', 'aqua', 'teal', 'fuchsia', 'violet', 'gold', 'brown',
];

const HEX = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])/g;
const FUNCTION = /\b(?:rgba?|hsla?)\([^)]*\)/g;
/* A name as a value word: not part of an identifier, a custom property (`--teal`), a class
   (`.white`) or a property name (`white-space`). */
const NAMED_IN_CSS = new RegExp(`(?<![\\w.#-])(?:${NAMED.join('|')})(?![\\w-])`, 'gi');
/* In code, only a quoted hex (`'#3fcf9e'`, `fill="#fff"`) is a colour: a bare `#` is a private
   field, an anchor or a selector. */
const HEX_IN_CODE = /(?<=['"`])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?=['"`])/g;
const NAMED_IN_CODE = new RegExp(
  `(?<=\\b(?:color|colour|background|backgroundColor|borderColor|fill|stroke|stopColor|outlineColor)\\s*[:=]\\s*\\{?\\s*['"\`])(?:${NAMED.join('|')})(?=['"\`])`,
  'gi',
);

interface Finding {
  file: string;
  line: number;
  literal: string;
  text: string;
}

/** Each CSS declaration with the line its value starts on (selectors and at-rule preludes out). */
function cssValues(css: string): Array<{ line: number; prop: string; value: string }> {
  const out: Array<{ line: number; prop: string; value: string }> = [];
  const decl = /([a-zA-Z0-9_-]+)\s*:\s*([^;{}]+)/g;
  for (const m of css.matchAll(decl)) {
    // A selector such as `a:hover {` matches too; it is followed by `{`, so skip it.
    const after = css.slice(m.index! + m[0].length).trimStart();
    if (after.startsWith('{')) continue;
    const line = css.slice(0, m.index! + m[0].indexOf(m[2]!)).split('\n').length;
    out.push({ line, prop: m[1]!.toLowerCase(), value: m[2]! });
  }
  return out;
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

function cssLiterals(file: string, css: string): Finding[] {
  return cssValues(css).flatMap(({ line, value }) =>
    [...value.matchAll(HEX), ...value.matchAll(FUNCTION), ...value.matchAll(NAMED_IN_CSS)].map((m) => ({
      file,
      line,
      literal: collapse(m[0]),
      text: collapse(value),
    })),
  );
}

function codeLiterals(file: string, code: string): Finding[] {
  return code.split('\n').flatMap((text, i) =>
    [...text.matchAll(HEX_IN_CODE), ...text.matchAll(FUNCTION), ...text.matchAll(NAMED_IN_CODE)].map((m) => ({
      file,
      line: i + 1,
      literal: collapse(m[0]),
      text: text.trim(),
    })),
  );
}

/** Every colour literal in the console's shipped source, comments out. */
function colourLiterals(): Finding[] {
  return shippedFiles(srcRoot, new Set(['.css', '.ts', '.tsx'])).flatMap((path) => {
    const file = relative(srcRoot, path);
    const source = stripComments(readFileSync(path, 'utf8'));
    return file.endsWith('.css') ? cssLiterals(file, source) : codeLiterals(file, source);
  });
}

const isAllowed = (f: Finding, a: Allowed) => a.file === f.file && a.literal.toLowerCase() === f.literal.toLowerCase();

/** Fixed-size `border-radius` values of 4px or more: corners belong to the palette's scale. */
function cssRadii(file: string, css: string): Finding[] {
  return cssValues(css)
    .filter(({ prop }) => /^border(-[a-z]+)*-radius$/.test(prop))
    .flatMap(({ line, value }) => {
      const text = collapse(value);
      return [...text.matchAll(/(?<![\w.-])(\d+(?:\.\d+)?)px\b/g)]
        .filter((m) => {
          const px = Number(m[1]);
          return px >= 4 && px !== 999 && px !== 9999;
        })
        .map((m) => ({ file, line, literal: m[0], text }));
    });
}

function fixedRadii(): Finding[] {
  return shippedFiles(srcRoot, new Set(['.css'])).flatMap((path) =>
    cssRadii(relative(srcRoot, path), stripComments(readFileSync(path, 'utf8'))),
  );
}

describe('the console paints no colour of its own (B29)', () => {
  it('has no colour literal outside the allow-list', () => {
    const unexpected = colourLiterals()
      .filter((f) => !ALLOWED.some((a) => isAllowed(f, a)))
      .map((f) => `${f.file}:${f.line}: ${f.literal}   in   ${f.text}`);
    expect(unexpected).toEqual([]);
  });

  it('lists only literals that are still there', () => {
    const found = colourLiterals();
    const stale = ALLOWED.filter((a) => !found.some((f) => isAllowed(f, a))).map((a) => `${a.file}: ${a.literal}`);
    expect(stale).toEqual([]);
  });

  it('gives every allowed literal a reason', () => {
    for (const a of ALLOWED) expect(a.reason.length, `${a.file}: ${a.literal}`).toBeGreaterThan(20);
  });

  it('catches the shapes a colour literal takes', () => {
    const css = [
      '.a { color: #3fcf9e; }',
      '.b { background: radial-gradient(ellipse at 20% 30%, rgba(124, 92, 252, 0.18), transparent 50%); }',
      '.c { box-shadow: 0 0 20px hsl(250 90% 60%); }',
      '.d { border: 1px solid var(--danger, #d64545); }',
      '.e { color: white; }',
      ':root { --bh-step-0-bg: rgba(124, 92, 252, 0.14); }',
    ].join('\n');
    expect(cssLiterals('x.css', css).map((f) => f.literal)).toEqual([
      '#3fcf9e', 'rgba(124, 92, 252, 0.18)', 'hsl(250 90% 60%)', '#d64545', 'white', 'rgba(124, 92, 252, 0.14)',
    ]);
    const code = [
      "const MAP = { completed: '#3fcf9e' };",
      '<path fill="#fff" />',
      "style={{ color: 'white', background: 'rgba(0, 0, 0, 0.5)' }}",
    ].join('\n');
    expect(codeLiterals('x.tsx', code).map((f) => f.literal)).toEqual(['#3fcf9e', '#fff', 'rgba(0, 0, 0, 0.5)', 'white']);
  });

  it('leaves tokens, keywords and names that are not colours alone', () => {
    const css = [
      '.a { color: var(--teal); background: color-mix(in srgb, var(--accent-fill) 14%, transparent); }',
      '.tricolor .white { white-space: nowrap; border-color: currentColor; }',
      '#root:hover { outline: none; }',
    ].join('\n');
    expect(cssLiterals('x.css', css)).toEqual([]);
    const code = "const a = '#main'; this.#add(); const c = { color: 'var(--success)' };";
    expect(codeLiterals('x.tsx', code)).toEqual([]);
  });
});

describe('corners come from the palette’s radius scale (B29)', () => {
  it('has no fixed radius of 4px or more', () => {
    expect(fixedRadii().map((f) => `${f.file}:${f.line}: ${f.text}`)).toEqual([]);
  });

  it('tells a fixed corner from a scale step, a pill, a circle and a hairline cap', () => {
    const css = [
      '.a { border-radius: 12px; }',
      '.b { border-radius: 0 8px 8px 0; }',
      '.c { border-top-left-radius: 6px; }',
      '.d { border-radius: var(--radius-lg); }',
      '.e { border-radius: calc(var(--radius) / 2); }',
      '.f { border-radius: 999px; }',
      '.g { border-radius: 50%; }',
      '.h { border-radius: 3px var(--radius) var(--radius) 3px; }',
      '.i { padding: 12px; }',
    ].join('\n');
    expect(cssRadii('x.css', css).map((f) => `${f.line}:${f.literal}`)).toEqual(['1:12px', '2:8px', '2:8px', '3:6px']);
  });
});
