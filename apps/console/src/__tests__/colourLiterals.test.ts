import { readFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { colourLiterals as scanFile, codeColourLiterals, cssColourLiterals, cssDeclarations, stripCssComments } from '@magick-agency/web-ui/testing/colourScan';
import { shippedFiles } from './branding/sourceScan';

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
 * What counts as a colour literal is the shared scanner's (`@magick-agency/web-ui/testing/colourScan`,
 * with its own cases in web-ui's guard): a hex or colour function anywhere in a CSS value or in a
 * string or template in code, decoded data URIs included; a named colour in a CSS value, or in
 * code as a colour key's value (`color: 'white'`, `fill="black"`) or inside a CSS string.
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

const ALLOWED: readonly Allowed[] = [
  ...['#4285F4', '#34A853', '#FBBC05', '#EA4335'].map((literal) => ({
    file: 'components/agency/GoogleMark.tsx',
    literal,
    reason: 'Google’s own four-colour mark on “Continue with Google”: another company’s logo, never themed.',
  })),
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

interface Finding {
  file: string;
  line: number;
  literal: string;
  text: string;
}

/**
 * Every colour literal in the console's shipped source (the shared scanner's rules). Scanned once
 * per run and shared by the tests that read it: the TypeScript parser over every file is the slow
 * part, and two scans under a loaded machine ran past Vitest's default timeout.
 */
let scanned: Finding[] | undefined;
function colourLiterals(): Finding[] {
  scanned ??= shippedFiles(srcRoot, new Set(['.css', '.ts', '.tsx'])).flatMap((path) => {
    const file = relative(srcRoot, path);
    return scanFile(path, readFileSync(path, 'utf8')).map((h) => ({ file, line: h.line, literal: h.literal, text: h.context }));
  });
  return scanned;
}

/** A whole-source scan parses every shipped file: give it room on a loaded machine. */
const SCAN_TIMEOUT_MS = 120_000;

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

const isAllowed = (f: Finding, a: Allowed) => a.file === f.file && a.literal.toLowerCase() === f.literal;

/** Fixed-size `border-radius` values of 4px or more: corners belong to the palette's scale. */
function cssRadii(file: string, css: string): Finding[] {
  return cssDeclarations(css)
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
    cssRadii(relative(srcRoot, path), stripCssComments(readFileSync(path, 'utf8'))),
  );
}

describe('the console paints no colour of its own (B29)', () => {
  it('has no colour literal outside the allow-list', () => {
    const unexpected = colourLiterals()
      .filter((f) => !ALLOWED.some((a) => isAllowed(f, a)))
      .map((f) => `${f.file}:${f.line}: ${f.literal}   in   ${f.text}`);
    expect(unexpected).toEqual([]);
  }, SCAN_TIMEOUT_MS);

  it('lists only literals that are still there', () => {
    const found = colourLiterals();
    const stale = ALLOWED.filter((a) => !found.some((f) => isAllowed(f, a))).map((a) => `${a.file}: ${a.literal}`);
    expect(stale).toEqual([]);
  }, SCAN_TIMEOUT_MS);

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
      ".f { background-image: url(\"data:image/svg+xml,%3Csvg fill='%236b6b84'/%3E\"); }",
    ].join('\n');
    expect(cssColourLiterals(css).map((f) => f.literal)).toEqual([
      '#3fcf9e', 'rgba(124, 92, 252, 0.18)', 'hsl(250 90% 60%)', '#d64545', 'white', 'rgba(124, 92, 252, 0.14)', '#6b6b84',
    ]);
    const code = [
      "const MAP = { completed: '#3fcf9e' };",
      '<path fill="#fff" />',
      "const box = <div style={{ color: 'white', background: 'rgba(0, 0, 0, 0.5)' }} />;",
      "const edge = { border: '1px solid #ddd', boxShadow: `0 0 0 ${w}px #abc` };",
      '<p>Read https://example.com first</p>; <rect stroke="black" />',
    ].join('\n');
    expect(codeColourLiterals(code, 'x.tsx').map((f) => `${f.line}:${f.literal}`)).toEqual([
      '1:#3fcf9e', '2:#fff', '3:white', '3:rgba(0, 0, 0, 0.5)', '4:#ddd', '4:#abc', '5:black',
    ]);
  });

  it('leaves tokens, keywords and names that are not colours alone', () => {
    const css = [
      '.a { color: var(--teal); background: color-mix(in srgb, var(--accent-fill) 14%, transparent); }',
      '.tricolor .white { white-space: nowrap; border-color: currentColor; }',
      '#root:hover { outline: none; }',
    ].join('\n');
    expect(cssColourLiterals(css)).toEqual([]);
    const code = "const a = '#main'; this.#add(); const c = { color: 'var(--success)' }; const t = 'Black Friday';";
    expect(codeColourLiterals(code, 'x.tsx')).toEqual([]);
  });
});

describe('corners come from the palette’s radius scale (B29)', () => {
  it('has no fixed radius of 4px or more', () => {
    expect(fixedRadii().map((f) => `${f.file}:${f.line}: ${f.text}`)).toEqual([]);
  }, SCAN_TIMEOUT_MS);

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
