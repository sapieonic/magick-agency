import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ORIGINATOR } from '../../config';
import { brand } from '../../brand';
import { shippedFiles, stripComments } from './sourceScan';

/**
 * Magick Agency ships no link to, and no visible mention of, its parent product
 * (decision B17, Manas 2026-10-09: "this shouldn't have any linking present").
 *
 * The super-admin twin of
 * `apps/console/src/__tests__/branding/noParentBrand.test.ts`: a link or a name
 * renders perfectly, so only a source scan can tell it is wrong.
 *
 * What is scanned is everything that ships: every non-test file under `src/`
 * (code, CSS, JSON), `index.html` and `vite.config.ts`. Comments are stripped first — provenance notes that
 * name the parent product are documentation, not
 * product, and a guard that fires on its own documentation gets deleted.
 * Tests are not scanned: their fixtures may name the parent product's hosts.
 * The components both apps import from `packages/web-ui` ship here too; that
 * package's own `test/noParentBrand.test.ts` scans them.
 */

const srcRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const appRoot = dirname(srcRoot);

/** The parent product's name in any spacing or case, and its domains. */
const PARENT_BRAND = /magick[\s_-]?voice|magic[\s_-]?voice/i;

const SCANNED_EXT = new Set(['.ts', '.tsx', '.css', '.json', '.html']);

function shipped(): string[] {
  return [
    ...shippedFiles(srcRoot, SCANNED_EXT),
    join(appRoot, 'index.html'),
    join(appRoot, 'vite.config.ts'),
  ];
}

/** `path:line` for every mention of the parent brand left after comments are stripped. */
function parentBrandMentions(): string[] {
  return shipped().flatMap((path) => {
    const rel = relative(appRoot, path);
    return stripComments(readFileSync(path, 'utf8'))
      .split('\n')
      .flatMap((line, index) => (PARENT_BRAND.test(line) ? [`${rel}:${index + 1}: ${line.trim()}`] : []));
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
      const hits = shippedFiles(join(dir, 'src'), SCANNED_EXT)
        .filter((path) => PARENT_BRAND.test(stripComments(readFileSync(path, 'utf8'))))
        .map((path) => relative(dir, path))
        .sort();
      expect(hits).toEqual([join('src', 'new-file.ts'), join('src', 'tracked-ignored.ts')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is branded Magick Agency', () => {
    expect(brand.id).toBe('magick-agency');
    expect(brand.name).toBe('Magick Agency');
  });

  it('attributes API calls as magick-agency-super-admin', () => {
    expect(ORIGINATOR).toBe('magick-agency-super-admin');
  });

  it('strips comments but still sees strings', () => {
    expect(PARENT_BRAND.test(stripComments('// ported from MagickVoice\nconst x = 1;'))).toBe(false);
    expect(PARENT_BRAND.test(stripComments('/** Magick Voice */\n{/* magick-voice */}<div />'))).toBe(false);
    expect(PARENT_BRAND.test(stripComments('<!-- MagickVoice --><title>x</title>'))).toBe(false);
    expect(PARENT_BRAND.test(stripComments("const s = 'Back to MagickVoice';"))).toBe(true);
    expect(PARENT_BRAND.test(stripComments('<a href="https://docs.magickvoice.com">'))).toBe(true);
    // JSX prose with an apostrophe does not hide the next line.
    expect(PARENT_BRAND.test(stripComments("<p>don't</p>\nconst u = 'magickvoice.com';"))).toBe(true);
  });

  it('sees unquoted URLs, where `//` follows a scheme rather than opening a comment', () => {
    expect(PARENT_BRAND.test(stripComments('<p>Visit https://docs.magickvoice.com for help</p>'))).toBe(true);
    expect(PARENT_BRAND.test(stripComments('.x { background: url(https://cdn.magickvoice.com/a.png) }'))).toBe(true);
    expect(PARENT_BRAND.test(stripComments('<a href=https://magickvoice.com>'))).toBe(true);
    // A real line comment that contains a URL is still a comment.
    expect(PARENT_BRAND.test(stripComments('const x = 1; // see https://magickvoice.com'))).toBe(false);
  });
});
