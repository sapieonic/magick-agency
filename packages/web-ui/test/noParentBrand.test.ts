import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
 * Amended 2026-11-28 (Manas): the integration's own name is allowed in the forms listed below.
 */

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const srcRoot = join(pkgRoot, 'src');

/** The parent product's name in any spacing or case, and its domains. */
const PARENT_BRAND = /magick[\s_-]?voice|magic[\s_-]?voice/i;

const SCANNED_EXT = new Set(['.ts', '.tsx', '.css', '.json', '.html']);

/**
 * B17 as amended 2026-11-28 (Manas): MagickVoice may be named as an integration and as a
 * dependency. The scan masks exactly these forms before it looks, and nothing else: the name as
 * one word in the casings `MagickVoice`, `magickvoice` and `MAGICKVOICE` (alone or inside an
 * identifier, file name or config key), the SDK package `@magickvoice/sdk`, and the public v1 API
 * host `https://api.magickvoice.com` (optionally with an `/integrations/v1` path). Every other
 * spelling, casing, URL, host, address, package of that scope or repository-shaped name is still
 * refused. A copy of `apps/server/test/unit/branding/integration-name-allowance.ts` (the apps and
 * this package share no test helpers): keep the copies the same.
 */

const NAME = /MagickVoice|magickvoice|MAGICKVOICE/g;
/** A run of characters that could be one identifier, path, package, address or URL. */
const TOKEN = /[\w.@/:-]*(?:MagickVoice|magickvoice|MAGICKVOICE)[\w.@/:-]*/g;
const API_HOST = /^(?:https:\/\/)?api\.magickvoice\.com(?:\/integrations\/v1(?:\/[\w/-]*)?)?$/;
const SDK_PACKAGE = /^@magickvoice\/sdk(?:@[\w.^~-]+)?$/;
const DOMAIN = /(?:MagickVoice|magickvoice|MAGICKVOICE)\.(?:com|in|ai|io|co|app|net|org|dev|cloud)\b/i;
const REPO_SHAPED = /(?:MagickVoice|magickvoice|MAGICKVOICE)-(?:core|master|comms)\b|github|gitlab|bitbucket/i;

function allowedToken(token: string): boolean {
  const bare = token.replace(/[.:]+$/, '');
  if (API_HOST.test(bare) || SDK_PACKAGE.test(bare)) return true;
  if (bare.includes('://') || bare.includes('@')) return false;
  return !DOMAIN.test(bare) && !REPO_SHAPED.test(bare);
}

/**
 * The line with every allowed mention of the name masked (each name becomes `#`), so the
 * product-name pattern still sees whatever else the line says, a refused spelling beside an
 * allowed one included.
 */
function maskAllowedIntegrationNames(line: string): string {
  return line.replace(TOKEN, (token) => (allowedToken(token) ? token.replace(NAME, '#') : token));
}

/** Forms the amendment allows: the guards must pass each of them. */
const ALLOWED_INTEGRATION_NAME_SAMPLES: readonly string[] = [
  'Connect your MagickVoice account.',
  "provider: 'magickvoice'",
  "import { createMagickVoiceFetchTransport } from './magickvoice-fetch-transport.js';",
  'const MAGICKVOICE_API_ERROR_CODES = [',
  'AGENCY_MAGICKVOICE_BASE_URL=https://api.magickvoice.com',
  'config.agency.magickvoice.baseUrl',
  "import { Client } from '@magickvoice/sdk';",
  '"@magickvoice/sdk": "^1.2.0"',
  'GET https://api.magickvoice.com/integrations/v1/me',
  'type MagickVoiceErrorCode = string;',
];

/** Forms that stay forbidden: the guards must still fail on each of them. */
const REFUSED_INTEGRATION_NAME_SAMPLES: readonly string[] = [
  'Magick Voice',
  'magick-voice',
  'magic_voice',
  'MagicVoice',
  'Magickvoice',
  'const magickVoiceLink = 1;',
  'Visit https://magickvoice.com',
  'see docs.magickvoice.com',
  'magickvoice.in',
  'support@magickvoice.com',
  'https://api.magickvoice.com/v2/me',
  'http://api.magickvoice.com',
  "import x from '@magickvoice/internal';",
  'magickvoice-core/src/x.ts',
  'github.com/magickvoice/sdk',
  'url(https://cdn.magickvoice.com/a.png)',
  'MagickVoice and Magick Voice',
];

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

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return walk(path);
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
