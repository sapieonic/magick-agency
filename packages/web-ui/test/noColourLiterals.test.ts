import { readdirSync, readFileSync, statSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * No colour of its own (B29, docs/theming.md): every colour this package paints comes from the
 * palette's tokens, so a new palette re-skins both apps with no edit here. This guard fails on a
 * colour literal in what ships: a hex (`#1f3bd6`), `rgb()`/`rgba()`, `hsl()`/`hsla()`, a named
 * colour in a colour property (`color: white`), and so any gradient drawn with one of those. It
 * also decodes data URIs first, so a colour baked into an inline SVG (`fill='%236b6b84'`, which
 * cannot follow a token) is caught too.
 *
 * Scanned: every `.css` under `src/` (`global.css` and the components' CSS modules) and every
 * `.ts`/`.tsx` under `src/` (string literals only: inline `style` props and anything built into
 * one), comments stripped (a comment may name a colour).
 *
 * Not scanned, by design: `src/theme/palettes/`. A palette file IS the colour data, plain literals
 * by definition (the contract and its own tests in `test/theme/` check it); everything else reads
 * those values through `var(--token)`.
 *
 * A literal that is legitimately not a palette's goes in `ALLOWED` with its file and the reason.
 * The list is exact both ways: an entry that no longer matches anything fails, so it cannot go
 * stale. Only this package's `src/` is read (CI scopes each package's suites by what they read,
 * `tooling/ci-scope.mjs`); the super-admin console carries its own copy for its own `src/`.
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
  {
    file: 'components/Modal.module.css',
    literal: 'rgba(0, 0, 0, 0.6)',
    reason: 'The scrim behind a modal: translucent black dims the page in either theme and any palette.',
  },
  {
    file: 'components/ConfirmDialog.module.css',
    literal: 'rgba(0, 0, 0, 0.6)',
    reason: 'The scrim behind a dialog: translucent black dims the page in either theme and any palette.',
  },
];

const HEX = /(?<![\w&-])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])/gi;
const FN = /\b(?:rgba?|hsla?)\([^)]*\)/gi;
const NAMED = /(?<![\w-])(?:white|black|red|green|blue|yellow|orange|purple|violet|pink|gr[ae]y|silver|gold|navy|teal|cyan|magenta|lime|olive|maroon|indigo)(?![\w-])/gi;
/** CSS properties whose value is (or carries) a colour, where a named colour is a literal. */
const COLOUR_PROP = /(?:^|-)(?:color|background|border|outline|shadow|fill|stroke|caret|decoration|column-rule)/i;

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

/** Comments out, line breaks kept; for TS also returns only string literal contents. */
function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''));
}

/** The contents of every string literal in a TS/TSX source, comments ignored. */
function tsStrings(source: string): string[] {
  const out: string[] = [];
  let i = 0;
  let cur: string | null = null;
  let quote = '';
  while (i < source.length) {
    const ch = source[i]!;
    const pair = source.slice(i, i + 2);
    if (cur === null) {
      if (pair === '//') {
        const nl = source.indexOf('\n', i);
        i = nl === -1 ? source.length : nl;
        continue;
      }
      if (pair === '/*') {
        const end = source.indexOf('*/', i + 2);
        i = end === -1 ? source.length : end + 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        cur = '';
        quote = ch;
      }
      i += 1;
      continue;
    }
    if (ch === '\\') {
      cur += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === quote || (ch === '\n' && quote !== '`')) {
      out.push(cur);
      cur = null;
    } else cur += ch;
    i += 1;
  }
  return out;
}

/** Data URIs decoded (`%23` → `#`), so a colour baked into an inline SVG is visible. */
function decodeDataUris(text: string): string {
  const decode = (uri: string) => {
    try {
      return decodeURIComponent(uri);
    } catch {
      return uri;
    }
  };
  return text
    .replace(/url\(\s*(["'])(data:[\s\S]*?)\1\s*\)/g, (_m, q: string, uri: string) => `url(${q}${decode(uri)}${q})`)
    .replace(/url\(\s*(data:[^)"']*)\)/g, (_m, uri: string) => `url(${decode(uri)})`)
    .replace(/^data:[\s\S]*$/, decode);
}

function literalsInCss(css: string): string[] {
  const text = decodeDataUris(stripCssComments(css));
  const found = [...text.matchAll(HEX), ...text.matchAll(FN)].map((m) => m[0]);
  for (const decl of text.matchAll(/([a-z-]+)\s*:\s*([^;{}]+)/gi)) {
    if (!COLOUR_PROP.test(decl[1]!) || decl[1]!.startsWith('--')) continue;
    // A named colour in a colour property, outside any url(): `color: white`, `border: 1px solid black`.
    const value = decl[2]!.replace(/url\([^)]*\)/g, '');
    found.push(...[...value.matchAll(NAMED)].map((m) => m[0]));
  }
  return found;
}

function literalsInTs(source: string): string[] {
  return tsStrings(source).flatMap((s) => {
    const text = decodeDataUris(s);
    // A colour function whose channels are interpolated (`rgba(${r}, …)`, `withAlpha` in
    // `theme/derive.ts`) is computed from palette data, not a literal.
    return [...text.matchAll(HEX), ...text.matchAll(FN)].map((m) => m[0]).filter((l) => !l.includes('${'));
  });
}

function scan(root: string, files: string[]): Array<{ file: string; literal: string }> {
  return files.flatMap((path) => {
    const source = readFileSync(path, 'utf8');
    const file = relative(root, path).split(sep).join('/');
    const literals = extname(path) === '.css' ? literalsInCss(source) : literalsInTs(source);
    return literals.map((l) => ({ file, literal: l.toLowerCase().replace(/\s+/g, ' ').replace(/\(\s*/, '(').replace(/\s*,\s*/g, ', ') }));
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
    const bad = found.filter((f) => !isAllowed(f));
    expect(bad, 'use a palette token (var(--…)); a literal that is not a palette\'s goes in ALLOWED with a reason').toEqual([]);
  });

  it('allows nothing that is no longer there', () => {
    const stale = ALLOWED.filter((a) => !found.some((f) => f.file === a.file && f.literal === a.literal));
    expect(stale).toEqual([]);
  });

  it('every allowed literal carries a reason', () => {
    for (const a of ALLOWED) expect(a.reason.length, `${a.file} ${a.literal}`).toBeGreaterThan(20);
  });
});

describe('the scanner itself', () => {
  const dir = mkdtempSync(join(tmpdir(), 'colour-scan-'));
  const at = (name: string, body: string) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    return path;
  };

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
    const lits = scan(dir, files).map((f) => `${f.file} ${f.literal}`).sort();
    expect(lits).toEqual([
      'a.module.css #6b6b84',
      'a.module.css #fff',
      'a.module.css hsl(250 90% 60%)',
      'a.module.css rgba(1, 2, 3, 0.5)',
      'a.module.css white',
      'b.tsx #abcdef',
      'b.tsx rgb(0 0 0 / 50%)',
    ]);
    rmSync(dir, { recursive: true, force: true });
  });
});
