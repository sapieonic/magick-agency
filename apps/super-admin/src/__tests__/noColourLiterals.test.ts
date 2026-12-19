import { readdirSync, readFileSync, statSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { colourLiterals, cssFixedRadii } from '@magick-agency/web-ui/testing/colourScan';

/**
 * No colour of its own (B29, docs/theming.md): every colour the super-admin console paints comes
 * from the palette's tokens (`@magick-agency/web-ui/theme`), so a new palette re-skins it with no
 * edit here. This guard fails on a colour literal in what ships: a hex (`#7c5cfc`), a colour
 * function (`rgb()`, `hsl()`, `oklch()`, `color()`, ...), a named or system colour in a colour
 * position (`color: white`), and so any gradient drawn with one of those. It decodes data URIs
 * first, so a colour baked into an inline SVG is caught too. And it fails on a fixed
 * `border-radius` of 4px or more: corners come from the palette's radius scale (`--radius*`);
 * pills (`999px`), circles (`50%`) and hairline caps stay.
 *
 * Scanned: every `.css` under `src/` (the CSS modules) and every `.ts`/`.tsx` under `src/` (string
 * and template literals only: inline `style` props and anything built into one), comments out,
 * tests and `__tests__/` left out. What counts as a literal is the shared scanner's
 * (`@magick-agency/web-ui/testing/colourScan`, whose own cases are in web-ui's guard,
 * `packages/web-ui/test/noColourLiterals.test.ts`, which leaves the palettes out by design). Only this app's `src/` is read, so CI's scoping by what a suite
 * reads (`tooling/ci-scope.mjs`) holds.
 *
 * A literal that is legitimately not a palette's goes in `ALLOWED` with its file and the reason.
 * The list is exact both ways: an entry that no longer matches anything fails, so it cannot go
 * stale.
 */

const srcRoot = dirname(dirname(fileURLToPath(import.meta.url)));

interface Allowed {
  /** Path under `src/`, with `/` separators. */
  file: string;
  /** The literal as found, lower-cased. */
  literal: string;
  reason: string;
}

const ALLOWED: readonly Allowed[] = [
  {
    file: 'components/auth/MfaQrCode.tsx',
    literal: '#000000',
    reason: 'a QR code is read by a phone camera: dark modules on a light ground in every palette and theme (SEC40)',
  },
  {
    file: 'components/auth/MfaQrCode.tsx',
    literal: '#ffffff',
    reason: 'a QR code is read by a phone camera: dark modules on a light ground in every palette and theme (SEC40)',
  },
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === '__tests__' ? [] : walk(path);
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

  it('scans the CSS modules and the code, and no tests', () => {
    const rels = files.map((f) => relative(srcRoot, f).split(sep).join('/'));
    expect(rels).toContain('pages/auth/SuperAdminLoginPage.module.css');
    expect(rels).toContain('pages/auth/SuperAdminLoginPage.tsx');
    expect(rels.filter((r) => r.endsWith('.module.css')).length).toBeGreaterThan(10);
    expect(rels.some((r) => r.includes('__tests__') || /\.test\.tsx?$/.test(r))).toBe(false);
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

describe('the scanner, as this guard reads it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'colour-scan-'));
  const at = (name: string, body: string) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    return path;
  };

  it('finds each kind of literal, by file and line, and passes tokens', () => {
    const files = [
      at('a.module.css', ['.a { color: #fff; }', ".b { background: url(\"data:image/svg+xml,%3Csvg fill='%236b6b84'/%3E\"); }", '.c { color: var(--accent); }'].join('\n')),
      at('b.tsx', [
        "const s = { color: 'white', border: '1px solid #ddd' };",
        'const p = <p>https://example.com</p>; const q = <path fill="black" />;',
        "const ok = { color: 'var(--text-muted)', href: '#main' };",
      ].join('\n')),
    ];
    expect(scan(dir, files).map((f) => `${f.file}:${f.line} ${f.literal}`).sort()).toEqual([
      'a.module.css:1 #fff',
      'a.module.css:2 #6b6b84',
      'b.tsx:1 #ddd',
      'b.tsx:1 white',
      'b.tsx:2 black',
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('finds a fixed corner, and passes a scale step and a pill', () => {
    const css = ['.a { border-radius: 10px; }', '.b { border-radius: var(--radius); }', '.c { border-radius: 999px; }'].join('\n');
    expect(cssFixedRadii(css).map((h) => `${h.line} ${h.literal}`)).toEqual(['1 10px']);
  });
});
