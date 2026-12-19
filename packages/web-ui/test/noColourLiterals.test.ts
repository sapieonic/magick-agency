import { readdirSync, readFileSync, statSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CSS_NAMED_COLOURS,
  codeColourLiterals,
  colourLiterals,
  cssColourLiterals,
  cssFixedRadii,
} from '../src/testing/colourScan.ts';

/**
 * No colour of its own (B29, docs/theming.md): every colour this package paints comes from the
 * palette's tokens, so a new palette re-skins both apps with no edit here. This guard fails on a
 * colour literal in what ships: a hex (`#1f3bd6`), a colour function (`rgb()`, `hsl()`, `oklch()`,
 * `color()`, ...), a named or system colour in a colour position (`color: white`,
 * `ctx.fillStyle = 'red'`), and so any gradient drawn with one of those. It also decodes data URIs
 * first, so a colour baked into an inline SVG (`fill='%236b6b84'`, which cannot follow a token) is
 * caught too. And it fails on a fixed `border-radius` of 4px or more: corners come from the
 * palette's radius scale (`--radius*`); pills (`999px`), circles (`50%`) and hairline caps stay.
 *
 * Scanned: every `.css` under `src/` (`global.css` and the components' CSS modules) and every
 * `.ts`/`.tsx` under `src/` (string and template literals only: inline `style` props and anything
 * built into one), comments out (a comment may name a colour). What counts as a literal is the
 * shared scanner's, `src/testing/colourScan.ts` (the apps' guards use it too); its own cases are
 * at the end of this file.
 *
 * Not scanned, by design: `src/theme/palettes/`. A palette file IS the colour data, plain literals
 * by definition (the contract and its own tests in `test/theme/` check it); everything else reads
 * those values through `var(--token)`.
 *
 * A literal that is legitimately not a palette's goes in `ALLOWED` with its file and the reason.
 * The list is exact both ways: an entry that no longer matches anything fails, so it cannot go
 * stale. Only this package's `src/` is read (CI scopes each package's suites by what they read,
 * `tooling/ci-scope.mjs`); the console and the super-admin console each have a guard over their
 * own `src/` that asks the same scanner.
 */

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const srcRoot = join(pkgRoot, 'src');

/** Directories under `src/` left out by design (see above). */
const EXCLUDED_DIRS = [join('theme', 'palettes')];

interface Allowed {
  /** Path under `src/`, with `/` separators. */
  file: string;
  /** The literal as found, lower-cased. */
  literal: string;
  reason: string;
}

const ALLOWED: readonly Allowed[] = [
  {
    file: 'global.css',
    literal: '#ff9933',
    reason: 'India tricolour (saffron): a flag\'s colours are not a palette\'s (docs/theming.md §1).',
  },
  {
    file: 'global.css',
    literal: '#f4f4f4',
    reason: 'India tricolour (white band on a dark ground).',
  },
  {
    file: 'global.css',
    literal: '#138808',
    reason: 'India tricolour (green).',
  },
  {
    file: 'global.css',
    literal: '#cfd1d8',
    reason: 'India tricolour (white band in light theme, a step below card white so it shows).',
  },
  {
    file: 'global.css',
    literal: '#000',
    reason:
      'The stroke of the checkbox tick and dash SVGs, used only as a CSS mask: only its alpha is read; ' +
      'the colour painted is `background-color: var(--on-accent)`.',
  },
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    const rel = relative(srcRoot, path);
    if (EXCLUDED_DIRS.includes(rel)) return [];
    if (statSync(path).isDirectory()) return walk(path);
    if (/\.test\.tsx?$/.test(entry)) return [];
    return ['.css', '.ts', '.tsx'].includes(extname(entry)) ? [path] : [];
  });
}

function scan(root: string, files: string[]): Array<{ file: string; line: number; literal: string }> {
  return files.flatMap((path) => {
    const file = relative(root, path).split(sep).join('/');
    return colourLiterals(path, readFileSync(path, 'utf8')).map((h) => ({ file, line: h.line, literal: h.literal }));
  });
}

const isAllowed = (f: { file: string; literal: string }) => ALLOWED.some((a) => a.file === f.file && a.literal === f.literal);

describe('no colour literals outside the palettes', () => {
  const files = walk(srcRoot);
  const found = scan(srcRoot, files);

  it('scans the stylesheet and the components, and leaves the palettes out', () => {
    const rels = files.map((f) => relative(srcRoot, f).split(sep).join('/'));
    expect(rels).toContain('global.css');
    expect(rels.filter((r) => r.endsWith('.module.css')).length).toBeGreaterThan(5);
    expect(rels.some((r) => r.startsWith('theme/palettes/'))).toBe(false);
  });

  it('paints every colour through a token (or an allowed literal, with its reason)', () => {
    const bad = found.filter((f) => !isAllowed(f)).map((f) => `${f.file}:${f.line} ${f.literal}`);
    expect(bad, 'use a palette token (var(--…)); a literal that is not a palette\'s goes in ALLOWED with a reason').toEqual([]);
  });

  it('allows nothing that is no longer there', () => {
    const stale = ALLOWED.filter((a) => !found.some((f) => f.file === a.file && f.literal === a.literal));
    expect(stale).toEqual([]);
  });

  it('every allowed literal carries a reason', () => {
    for (const a of ALLOWED) expect(a.reason.length, `${a.file} ${a.literal}`).toBeGreaterThan(20);
  });

  it('takes every corner of 4px or more from the radius scale', () => {
    const fixed = files
      .filter((f) => f.endsWith('.css'))
      .flatMap((path) => cssFixedRadii(readFileSync(path, 'utf8')).map((h) => `${relative(srcRoot, path).split(sep).join('/')}:${h.line} ${h.context}`));
    expect(fixed, 'use var(--radius), -lg, -xl or -2xl (999px for a pill)').toEqual([]);
  });
});

describe('the scanner itself (src/testing/colourScan.ts)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'colour-scan-'));
  const at = (name: string, body: string) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    return path;
  };
  const css = (text: string) => cssColourLiterals(text).map((h) => h.literal);
  const code = (text: string) => codeColourLiterals(text, 'x.tsx').map((h) => h.literal);

  it('finds each kind of literal, and passes tokens, comments and `white-space`', () => {
    const files = [
      at('a.module.css', [
        '/* #ffffff in a comment */',
        '.a { color: #fff; background: rgba(1, 2, 3, 0.5); white-space: nowrap; }',
        '.b { background: linear-gradient(135deg, hsl(250 90% 60%), transparent); }',
        '.c { color: white; border: 1px solid var(--border); fill: currentColor; }',
        ".d { background-image: url(\"data:image/svg+xml,%3Csvg fill='%236b6b84'/%3E\"); }",
        '.e { color: var(--accent); background: var(--accent-fill); }',
      ].join('\n')),
      at('b.tsx', [
        "// '#123456' in a comment",
        "const s = { color: '#abcdef', background: `rgb(0 0 0 / 50%)` };",
        "const ok = { color: 'var(--text-muted)', href: '#main', made: `rgba(${r}, ${g}, ${b}, 0.2)` };",
      ].join('\n')),
    ];
    const lits = scan(dir, files).map((f) => `${f.file}:${f.line} ${f.literal}`).sort();
    expect(lits).toEqual([
      'a.module.css:2 #fff',
      'a.module.css:2 rgba(1, 2, 3, 0.5)',
      'a.module.css:3 hsl(250 90% 60%)',
      'a.module.css:4 white',
      'a.module.css:5 #6b6b84',
      'b.tsx:2 #abcdef',
      'b.tsx:2 rgb(0 0 0 / 50%)',
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds a hex inside a longer string or a template, not only a whole-string one', () => {
    expect(code("const b = { border: '1px solid #ddd' };")).toEqual(['#ddd']);
    expect(code('const s = `0 0 0 ${w}px #3fcf9e`;')).toEqual(['#3fcf9e']);
    expect(code('const g = `linear-gradient(${a}, rgba(0, 0, 0, 0.4))`;')).toEqual(['rgba(0, 0, 0, 0.4)']);
  });

  it('finds a named colour in a colour key, a JSX attribute, an assignment and a CSS string', () => {
    expect(code("const s = { color: 'white' };")).toEqual(['white']);
    expect(code("const s = { borderColor: on ? 'black' : 'var(--border)' };")).toEqual(['black']);
    expect(code("const s = { border: '1px solid red' };")).toEqual(['red']);
    expect(code('const p = <path fill="black" stroke={"white"} />;')).toEqual(['black', 'white']);
    expect(code("el.style.backgroundColor = 'navy';")).toEqual(['navy']);
    expect(code('const c = `color: white; padding: 4px;`;')).toEqual(['white']);
  });

  it('decodes a data URI in a stylesheet and in code', () => {
    expect(css(".a { mask: url(data:image/svg+xml,%3Csvg%20stroke='%23ff0000'/%3E); }")).toEqual(['#ff0000']);
    expect(code("const u = 'data:image/svg+xml,%3Csvg fill=%22%23abc%22/%3E';")).toEqual(['#abc']);
  });

  it('is not thrown by `//` in JSX text or a URL, nor by quotes in a regular expression', () => {
    expect(code('const a = <p>See https://example.com/x</p>; const b = <path fill="#fff" />;')).toEqual(['#fff']);
    expect(code('const a = <p>and / or // either</p>; const c = { color: \'#123\' };')).toEqual(['#123']);
    expect(code("const q = /['\"`]/g; const c = '#123456'; const r = /\\/'/;")).toEqual(['#123456']);
  });

  it('leaves tokens, keywords, anchors, prose and names that are not colours alone', () => {
    expect(css('.a { color: var(--teal); background: color-mix(in srgb, var(--accent-fill) 14%, transparent); }')).toEqual([]);
    expect(css(".tricolor .white { white-space: nowrap; font-family: 'Black Ops'; }")).toEqual([]);
    expect(css('#fff:hover { outline: none; }')).toEqual([]);
    expect(code("const a = '#main'; this.#add(); const c = { color: 'var(--success)' };")).toEqual([]);
    expect(code("const label = 'Black Friday'; const note = 'Note: green light'; const cls = <p className=\"white\" />;")).toEqual([]);
    expect(code('// color: white and #fff in a comment\n/* rgba(0, 0, 0, 1) */')).toEqual([]);
  });

  it('finds the modern colour functions in a stylesheet and in code', () => {
    expect(
      css('.a { color: oklch(0.7 0.1 250); background: lab(50% 40 59); border-color: lch(52 72 56); outline-color: hwb(194 0% 0%); fill: color(display-p3 1 0 0); }'),
    ).toEqual(['oklch(0.7 0.1 250)', 'lab(50% 40 59)', 'lch(52 72 56)', 'hwb(194 0% 0%)', 'color(display-p3 1 0 0)']);
    expect(code("const s = { background: 'oklab(0.5 0.1 0.1)', border: `1px solid oklch(60% 0.2 30)` };")).toEqual(['oklab(0.5 0.1 0.1)', 'oklch(60% 0.2 30)']);
    // Mixing in a colour space is not a colour; a relative colour from a token is the token's.
    expect(css('.a { color: color-mix(in oklch, var(--accent) 50%, transparent); background: rgb(from var(--accent) r g b / 50%); }')).toEqual([]);
    expect(code("const label = 'Read the lab(s) first'; const note = 'pick a color (any)';")).toEqual([]);
  });

  it('knows every CSS named colour and the system colours', () => {
    expect(CSS_NAMED_COLOURS).toHaveLength(148);
    expect(css('.a { color: rebeccapurple; background: Canvas; border: 1px solid ButtonFace; outline-color: darkslategrey; }')).toEqual([
      'rebeccapurple', 'canvas', 'buttonface', 'darkslategrey',
    ]);
    expect(css(':root { --x: var(--accent, tomato); }')).toEqual(['tomato']);
  });

  it('finds a named colour in a canvas style, a setter, an element access and a var() fallback in code', () => {
    expect(code("ctx.fillStyle = 'red'; ctx.strokeStyle = 'tomato'; ctx.shadowColor = 'CanvasText';")).toEqual(['red', 'tomato', 'canvastext']);
    expect(code("el.style.setProperty('color', 'red'); el.setAttribute('fill', 'snow'); el.style.setProperty('--x', 'plum');")).toEqual(['red', 'snow', 'plum']);
    expect(code("el.style['background-color'] = 'linen';")).toEqual(['linen']);
    expect(code("const s = { color: 'var(--accent, rebeccapurple)' }; const t = 'var(--muted, gray)';")).toEqual(['rebeccapurple', 'gray']);
  });

  it('leaves colour words in prose, test names, identifiers and keywords alone', () => {
    expect(code("it('paints white text on a black band', () => {}); const label = 'Snow day'; const t = { label: 'tan', kind: 'coral' };")).toEqual([]);
    expect(code("el.setAttribute('class', 'red'); el.style.setProperty('display', 'block'); const white = 1; const s = { color: 'currentColor', fill: 'transparent', stroke: 'inherit' };")).toEqual([]);
    expect(css('.a { transition: background 0.2s, color 0.2s; width: calc(tan(45deg) * 10px); color: currentColor; fill: transparent; stroke: inherit; }')).toEqual([]);
    expect(css('.tan, .white .snow { grid-area: main; animation: pulse 2s; }')).toEqual([]);
  });

  it('reads a data URI with parameters whole, and the declarations after it', () => {
    const sheet = [
      `.a { background: url("data:image/svg+xml;charset=utf-8,%3Csvg fill='%23123456'/%3E"); color: var(--x); }`,
      `.b { mask: url("data:image/svg+xml;utf8,<svg><path stroke='red' style='fill: navy'/></svg>"); color: white; }`,
    ].join('\n');
    expect(cssColourLiterals(sheet).map((h) => `${h.line} ${h.literal}`)).toEqual(['1 #123456', '2 red', '2 navy', '2 white']);
    expect(code("const u = 'data:image/svg+xml;charset=utf-8,%3Csvg fill=%22%23abcdef%22/%3E';")).toEqual(['#abcdef']);
    // A `;` in brackets or in quotes ends nothing either.
    expect(css(".a { background: url(data:image/svg+xml;utf8,<svg fill='%23abcdef'/>); }")).toEqual(['#abcdef']);
    expect(css('.a { --pair: "on;off" #123456; }')).toEqual(['#123456']);
  });

  it('decodes a textual base64 data URI, and leaves a binary one alone', () => {
    const svg = btoa('<svg><path fill="#a1b2c3" stroke="white"/></svg>');
    expect(css(`.a { background-image: url("data:image/svg+xml;base64,${svg}"); }`)).toEqual(['#a1b2c3', 'white']);
    expect(code(`const u = 'data:image/svg+xml;base64,${svg}';`)).toEqual(['#a1b2c3', 'white']);
    expect(css(`.a { background-image: url("data:image/png;base64,${btoa('#abcdef red')}"); }`)).toEqual([]);
  });

  it('finds a colour a template or a concatenation builds round a written channel', () => {
    expect(code('const s = `rgba(0, 0, 0, ${a})`;')).toEqual(['rgba(0, 0, 0, ${})']);
    expect(code('const s = `hsl(${h} 70% 50%)`;')).toEqual(['hsl(${} 70% 50%)']);
    expect(code("const s = 'rgba(0, 0, 0, ' + a + ')';")).toEqual(['rgba(0, 0, 0, ${})']);
    expect(code("const s = 'rgb(' + 255 + ', 0, 0)';")).toEqual(['rgb(255, 0, 0)']);
    expect(code("const s = { boxShadow: '0 0 0 ' + w + 'px #abc' };")).toEqual(['#abc']);
    // Every channel computed (from a token's value) is not a colour of its own.
    expect(code('const s = `hsl(${h}, ${s}%, ${l}%)`; const t = `rgba(${r}, ${g}, ${b}, 0.2)`;')).toEqual([]);
    expect(code("const s = 'rgb(' + r + ', ' + g + ', ' + b + ')'; const t = 'Total: ' + n + ' calls';")).toEqual([]);
  });
});

describe('fixed corners (cssFixedRadii)', () => {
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
      '/* border-radius: 20px; */',
    ].join('\n');
    expect(cssFixedRadii(css).map((f) => `${f.line}:${f.literal}`)).toEqual(['1:12px', '2:8px', '2:8px', '3:6px']);
  });
});
