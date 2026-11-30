import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ORIGINATOR } from '../../config';
import { brand } from '../../brand';
import {
  ALLOWED_INTEGRATION_NAME_SAMPLES,
  PARENT_BRAND,
  REFUSED_INTEGRATION_NAME_SAMPLES,
  maskAllowedIntegrationNames,
} from '../helpers/parentBrand';
import { shippedFiles, stripComments } from './sourceScan';

/**
 * Magick Agency ships no link to, and no visible mention of, the parent product
 * (decision B17, Manas 2026-10-09: "this shouldn't have any linking present").
 *
 * A source scan, for the reason
 * `agencyShellBoundary.test.ts` gives for being one: a link to the parent product
 * renders and navigates perfectly, so nothing at the DOM can tell it is wrong.
 *
 * What is scanned is everything that ships: every non-test file under `src/`
 * (code, CSS, JSON), `index.html`, `vite.config.ts` (it picks the default brand)
 * and the brand packs. Comments are stripped first — provenance notes such as
 * a note saying which brand a line used to carry is documentation, not
 * product, and a guard that fires on its own documentation gets deleted.
 * Tests are not scanned: their fixtures may name the parent product's hosts.
 * The components both apps import from `packages/web-ui` ship here too; that
 * package's own `test/noParentBrand.test.ts` scans them.
 *
 * Amended 2026-11-28 (Manas): MagickVoice may be named as an integration (Settings ›
 * Integrations says "MagickVoice"). The scan masks exactly the forms `tooling/brand-allowance.mjs`
 * lists (the one statement the server's, this and web-ui's guards import) before it looks; every other spelling, link, host or address of that name still fails.
 */

const srcRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const appRoot = dirname(srcRoot);

const SCANNED_EXT = new Set(['.ts', '.tsx', '.css', '.json', '.html']);

function shipped(): string[] {
  return [
    ...shippedFiles(srcRoot, SCANNED_EXT),
    ...shippedFiles(join(appRoot, 'brands'), SCANNED_EXT),
    join(appRoot, 'index.html'),
    join(appRoot, 'vite.config.ts'),
  ];
}

/** Whether a line names the parent product in a form the B17 amendment does not allow. */
function mentionsParentBrand(line: string): boolean {
  return PARENT_BRAND.test(maskAllowedIntegrationNames(line));
}

/** `path:line` for every mention of the parent brand left after comments are stripped. */
function parentBrandMentions(): string[] {
  return shipped().flatMap((path) => {
    const rel = relative(appRoot, path);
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

describe('no parent-product branding or links (B17)', () => {
  it('names the parent product nowhere in shipped source, outside comments', () => {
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

  // B17 as amended 2026-10-11: the default pack ships the logo artwork (its own
  // public/logo.png and favicon.png), but the old pack folder stays gone and the
  // tab title and icon come from the brand, never a hard-coded file.
  it('ships Magick Agency as the default brand, and not the old brand pack', () => {
    expect(brand.id).toBe('magick-agency');
    expect(brand.name).toBe('Magick Agency');
    expect(existsSync(join(appRoot, 'brands', 'magickvoice'))).toBe(false);
    const html = readFileSync(join(appRoot, 'index.html'), 'utf8');
    expect(html).toContain('<title>%BRAND_NAME%</title>');
    expect(html).toContain('<link rel="icon" href="%BRAND_FAVICON%" />');
  });

  it('lets through only the forms the 2026-11-28 amendment allows (self-test)', () => {
    for (const line of ALLOWED_INTEGRATION_NAME_SAMPLES) expect(mentionsParentBrand(line), line).toBe(false);
    for (const line of REFUSED_INTEGRATION_NAME_SAMPLES) expect(mentionsParentBrand(line), line).toBe(true);
    // A refused link in copy that also names the integration is still caught.
    expect(mentionsParentBrand("const s = 'Open MagickVoice at https://magickvoice.com';")).toBe(true);
  });

  it('attributes API calls as magick-agency-console', () => {
    expect(ORIGINATOR).toBe('magick-agency-console');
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
