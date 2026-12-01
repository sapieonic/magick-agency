import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// B17 as amended 2026-11-28: the one statement of the allowed MagickVoice forms, shared with
// the server's and the console's guards.
import {
  ALLOWED_INTEGRATION_NAME_SAMPLES,
  REFUSED_INTEGRATION_NAME_SAMPLES,
  maskAllowedIntegrationNames,
} from '../../../tooling/brand-allowance.mjs';
import { gitIgnoredFilter } from '../../../tooling/git-ignored.mjs';

/**
 * Magick Agency ships no link to, and no visible mention of, its parent product
 * (decision B17, Manas 2026-10-09: "this shouldn't have any linking present").
 *
 * The third twin of the apps' `src/__tests__/branding/noParentBrand.test.ts`.
 * Those scan only their own app's `src/`, and everything in this package ships
 * inside both apps' bundles, so it needs its own scan: a link or a name renders
 * perfectly, so only a source scan can tell it is wrong.
 *
 * What is scanned is everything that ships: every file under `src/` (code, CSS,
 * JSON) and `package.json`. Comments are stripped first — provenance notes are
 * documentation, not product, and a guard that fires on its own documentation
 * gets deleted. Tests are not scanned: their fixtures may name the parent
 * product's hosts.
 *
 * Amended 2026-11-28 (Manas): the integration's own name is allowed in exactly the forms
 * `tooling/brand-allowance.mjs` lists.
 */

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const srcRoot = join(pkgRoot, 'src');

/** The parent product's name in any spacing or case, and its domains. */
const PARENT_BRAND = /magick[\s_-]?voice|magic[\s_-]?voice/i;

const SCANNED_EXT = new Set(['.ts', '.tsx', '.css', '.json', '.html']);

type Mode = 'code' | 'line' | 'block' | 'single' | 'double' | 'template';

/**
 * Remove `//` and slash-star comments (and HTML comments), keep string literals
 * and line numbers. The same state machine as the apps' guards (copied: the
 * apps and this package share no test helpers).
 */
function stripComments(source: string): string {
  const noHtml = source.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ''));
  let out = '';
  let mode: Mode = 'code';
  let i = 0;
  while (i < noHtml.length) {
    const ch = noHtml[i]!;
    const pair = noHtml.slice(i, i + 2);
    if (mode === 'code') {
      // `://` is a URL scheme, not a comment — unquoted URLs live in JSX prose,
      // CSS `url(...)` and unquoted attributes, and must stay visible.
      if (pair === '//' && (i === 0 || noHtml[i - 1] !== ':')) { mode = 'line'; i += 2; continue; }
      if (pair === '/*') { mode = 'block'; i += 2; continue; }
      if (ch === "'") mode = 'single';
      else if (ch === '"') mode = 'double';
      else if (ch === '`') mode = 'template';
      out += ch;
      i += 1;
      continue;
    }
    if (mode === 'line') {
      if (ch === '\n') { mode = 'code'; out += ch; }
      i += 1;
      continue;
    }
    if (mode === 'block') {
      if (pair === '*/') { mode = 'code'; i += 2; continue; }
      if (ch === '\n') out += ch;
      i += 1;
      continue;
    }
    if (ch === '\\') { out += noHtml.slice(i, i + 2); i += 2; continue; }
    const closer = mode === 'single' ? "'" : mode === 'double' ? '"' : '`';
    // A newline ends a quote that JSX prose opened ("don't"), so one apostrophe
    // cannot swallow the rest of the file; template literals may span lines.
    if (ch === closer || (ch === '\n' && mode !== 'template')) mode = 'code';
    out += ch;
    i += 1;
  }
  return out;
}

/** Every shipped file under `dir`, skipping test files and what git ignores (`tooling/git-ignored.mjs`). */
function walk(dir: string, ignored: (path: string) => boolean = gitIgnoredFilter(dir)): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (ignored(path)) return [];
    if (statSync(path).isDirectory()) return walk(path, ignored);
    if (/\.test\.tsx?$/.test(entry)) return [];
    return SCANNED_EXT.has(extname(entry)) ? [path] : [];
  });
}

function shippedFiles(): string[] {
  return [...walk(srcRoot), join(pkgRoot, 'package.json')];
}

/** Whether a line names the parent product in a form the B17 amendment does not allow. */
function mentionsParentBrand(line: string): boolean {
  return PARENT_BRAND.test(maskAllowedIntegrationNames(line));
}

/** `path:line` for every mention of the parent brand left after comments are stripped. */
function parentBrandMentions(): string[] {
  return shippedFiles().flatMap((path) => {
    const rel = relative(pkgRoot, path);
    return stripComments(readFileSync(path, 'utf8'))
      .split('\n')
      .flatMap((line, index) => (mentionsParentBrand(line) ? [`${rel}:${index + 1}: ${line.trim()}`] : []));
  });
}

/**
 * A throwaway git work tree under the OS temp dir: `files` written (path → text), `tracked` added
 * to the index, `.gitignore` as given. Answers its root.
 */
function tempRepo(files: Record<string, string>, gitignore: string, tracked: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'brand-guard-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  writeFileSync(join(dir, '.gitignore'), gitignore);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  if (tracked.length > 0) git('add', '-f', '--', ...tracked);
  return dir;
}

describe('no parent-brand branding or links (B17)', () => {
  it('scans the shared components, contexts and global.css', () => {
    const rels = shippedFiles().map((p) => relative(pkgRoot, p));
    expect(rels).toContain('src/components/Modal.tsx');
    expect(rels).toContain('src/components/Toast.module.css');
    expect(rels).toContain('src/contexts/ToastContext.tsx');
    expect(rels).toContain('src/global.css');
  });

  it('names the parent brand nowhere in shipped source, outside comments', () => {
    expect(parentBrandMentions()).toEqual([]);
  });

  it('skips what git ignores, and still scans a tracked file and an untracked one no rule covers', () => {
    const SENT = "export const s = 'Back to Magick Voice';\n";
    const dir = tempRepo({
      'src/scratch/notes.ts': SENT,
      'src/report.local.ts': SENT,
      'src/tracked-ignored.ts': SENT,
      'src/new-file.ts': SENT,
      'src/clean.ts': 'export const x = 1;\n',
    }, 'scratch/\n*.local.ts\ntracked-ignored.ts\n', ['src/tracked-ignored.ts', 'src/clean.ts']);
    try {
      const hits = walk(join(dir, 'src'))
        .filter((path) => PARENT_BRAND.test(stripComments(readFileSync(path, 'utf8'))))
        .map((path) => relative(dir, path))
        .sort();
      expect(hits).toEqual([join('src', 'new-file.ts'), join('src', 'tracked-ignored.ts')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets through only the forms the 2026-11-28 amendment allows (self-test)', () => {
    for (const line of ALLOWED_INTEGRATION_NAME_SAMPLES) expect(mentionsParentBrand(line), line).toBe(false);
    for (const line of REFUSED_INTEGRATION_NAME_SAMPLES) expect(mentionsParentBrand(line), line).toBe(true);
  });

  it('strips comments but still sees strings', () => {
    expect(PARENT_BRAND.test(stripComments('// ported from MagickVoice\nconst x = 1;'))).toBe(false);
    expect(PARENT_BRAND.test(stripComments('/** Magick Voice */\n{/* magick-voice */}<div />'))).toBe(false);
    expect(PARENT_BRAND.test(stripComments("const s = 'Back to MagickVoice';"))).toBe(true);
    expect(PARENT_BRAND.test(stripComments('<a href="https://docs.magickvoice.com">'))).toBe(true);
    expect(PARENT_BRAND.test(stripComments("<p>don't</p>\nconst u = 'magickvoice.com';"))).toBe(true);
  });

  it('sees unquoted URLs, where `//` follows a scheme rather than opening a comment', () => {
    expect(PARENT_BRAND.test(stripComments('.x { background: url(https://cdn.magickvoice.com/a.png) }'))).toBe(true);
    expect(PARENT_BRAND.test(stripComments('const x = 1; // see https://magickvoice.com'))).toBe(false);
  });
});
