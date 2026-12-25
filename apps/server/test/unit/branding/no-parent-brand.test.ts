import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { platformConfigSchema } from '../../../src/config/blocks/platform.js';
import {
  agencyProductName,
  renderAgentInviteEmail,
} from '../../../src/notifications/templates/agent-invite.template.js';
import { maskedErrorBody } from '../../../src/api/middleware/error-mask.middleware.js';
import { FLAGS } from '../../../src/feature-flags/registry.js';
import {
  ALLOWED_INTEGRATION_NAME_SAMPLES,
  REFUSED_INTEGRATION_NAME_SAMPLES,
  maskAllowedIntegrationNames,
} from '../../../../../tooling/brand-allowance.mjs';
import { gitIgnoredFilter } from '../../../../../tooling/git-ignored.mjs';

/**
 * The server sends nobody the parent product's name or link (decision B17: no
 * linking to it). Two halves:
 *  - the surfaces a person reads — the invite mail, the claim page's product
 *    noun, the masked error body — rendered from their defaults;
 *  - a scan of every `.ts` file under `apps/server/src` and the shipped
 *    packages' `src` (contracts, db, domain, observability), comments stripped, because a CSV
 *    preamble, an error body or a log line a support engineer pastes to a
 *    customer is user-facing too, and the next one will not be in this list.
 * Comments are excluded: they are documentation, not product. The internal
 * `x-mgkvc-*` header names do not match the pattern and are out of scope.
 *
 * Amended 2026-11-28 (Manas): MagickVoice may be named as an integration and as a dependency
 * (Settings › Integrations, the link's server code, `@magick-comms/sdk`). The scan masks exactly
 * the forms `tooling/brand-allowance.mjs` lists before it looks; every other spelling, link,
 * host or address of that name is still refused.
 */

const PARENT_BRAND = /magick[\s_-]?voice|magic[\s_-]?voice/i;
const serverRoot = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const repoRoot = dirname(dirname(serverRoot));
/**
 * The server's own `src` and the workspace packages it ships (compiled into the
 * bundle). `packages/contracts` is also compiled into both SPAs.
 */
const SCANNED_ROOTS = [
  join(serverRoot, 'src'),
  join(repoRoot, 'packages', 'contracts', 'src'),
  join(repoRoot, 'packages', 'db', 'src'),
  join(repoRoot, 'packages', 'domain', 'src'),
  join(repoRoot, 'packages', 'observability', 'src'),
];

type Mode = 'code' | 'line' | 'block' | 'single' | 'double' | 'template';

/** Remove `//` and slash-star comments, keep strings and line numbers. */
function stripComments(source: string): string {
  let out = '';
  let mode: Mode = 'code';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const pair = source.slice(i, i + 2);
    if (mode === 'code') {
      // `://` is a URL scheme, not a comment — unquoted URLs live in JSX prose,
      // CSS `url(...)` and unquoted attributes, and must stay visible.
      if (pair === '//' && (i === 0 || source[i - 1] !== ':')) { mode = 'line'; i += 2; continue; }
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
    if (ch === '\\') { out += source.slice(i, i + 2); i += 2; continue; }
    const closer = mode === 'single' ? "'" : mode === 'double' ? '"' : '`';
    if (ch === closer || (ch === '\n' && mode !== 'template')) mode = 'code';
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Every `.ts` file under `dir`, skipping what git ignores (`ignored`, `tooling/git-ignored.mjs`): a
 * path never committed is never shipped, and its text is not this repo's.
 */
function walk(dir: string, ignored: (path: string) => boolean): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (ignored(path)) return [];
    if (statSync(path).isDirectory()) return walk(path, ignored);
    // `.ts` only: the `.json` files under `src/` are test-transcription fixtures
    // (e.g. `voicelink-carrier.fixture.json`) whose `description` names the
    // source repo, and JSON has no comment syntax to put that in.
    return entry.endsWith('.ts') ? [path] : [];
  });
}

/** Whether a line names the parent product in a form the B17 amendment does not allow. */
function mentionsParentBrand(line: string): boolean {
  return PARENT_BRAND.test(maskAllowedIntegrationNames(line));
}

function parentBrandMentions(roots: readonly string[] = SCANNED_ROOTS, base = repoRoot): string[] {
  const ignored = gitIgnoredFilter(base);
  return roots.flatMap((root) => walk(root, ignored)).flatMap((path) => {
    const rel = relative(base, path);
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

describe('no parent-product branding in what the server sends (B17)', () => {
  it('names the parent product nowhere in src or the shipped packages, outside comments', () => {
    expect(parentBrandMentions()).toEqual([]);
  });

  it('skips what git ignores, and still scans a tracked file and an untracked one no rule covers', () => {
    const SENT = "export const s = 'Sent by Magick Voice';\n";
    const dir = tempRepo({
      'src/scratch/notes.ts': SENT,
      'src/report.local.ts': SENT,
      'src/tracked-ignored.ts': SENT,
      'src/new-file.ts': SENT,
      'src/clean.ts': 'export const x = 1;\n',
    }, 'scratch/\n*.local.ts\ntracked-ignored.ts\n', ['src/tracked-ignored.ts', 'src/clean.ts']);
    try {
      expect(parentBrandMentions([join(dir, 'src')], dir).map((hit) => hit.split(':')[0]).sort())
        .toEqual([join('src', 'new-file.ts'), join('src', 'tracked-ignored.ts')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults the brand to Magick Agency', () => {
    const brand = platformConfigSchema.parse({}).brand;
    expect(brand.name).toBe('Magick Agency');
    expect(agencyProductName(brand.name)).toBe('Magick Agency Dialer');
  });

  it('defaults the mail sender name to Magick Agency', () => {
    const { mailjet } = platformConfigSchema.parse({ mailjet: { apiKey: 'k', apiSecret: 's' } });
    expect(mailjet?.fromName).toBe('Magick Agency');
  });

  it('renders the default invite mail without the parent brand', () => {
    const mail = renderAgentInviteEmail({
      brandName: platformConfigSchema.parse({}).brand.name,
      joinUrl: 'https://console.example.com/agency/join/tok_abc',
      email: 'newagent@example.com',
      tenantName: 'Acme Collections',
      inviterName: 'Priya Sharma',
      roleLabel: 'Agent',
      expiresAt: new Date('2026-01-08T00:00:00Z'),
    });
    expect(mail.subject).toBe("You've been added to the Magick Agency Dialer");
    for (const part of [mail.subject, mail.textBody, mail.htmlBody]) {
      expect(part).not.toMatch(PARENT_BRAND);
    }
    expect(mail.textBody).toContain('Sent by Magick Agency.');
  });

  it('strips comments but sees strings and unquoted URLs', () => {
    expect(PARENT_BRAND.test(stripComments('// ported from MagickVoice\nconst x = 1;'))).toBe(false);
    expect(PARENT_BRAND.test(stripComments('/** master: MagickVoice */\nconst x = 1;'))).toBe(false);
    expect(PARENT_BRAND.test(stripComments('const x = 1; // see https://magickvoice.com'))).toBe(false);
    expect(PARENT_BRAND.test(stripComments("const s = 'Sent by MagickVoice';"))).toBe(true);
    // `//` after a scheme is a URL, not a comment.
    expect(PARENT_BRAND.test(stripComments('<p>Visit https://docs.magickvoice.com for help</p>'))).toBe(true);
    expect(PARENT_BRAND.test(stripComments('.x { background: url(https://cdn.magickvoice.com/a.png) }'))).toBe(true);
    expect(PARENT_BRAND.test(stripComments('<a href=https://magickvoice.com>'))).toBe(true);
  });

  it('lets through only the forms the 2026-11-28 amendment allows (self-test)', () => {
    for (const line of ALLOWED_INTEGRATION_NAME_SAMPLES) expect(mentionsParentBrand(line), line).toBe(false);
    for (const line of REFUSED_INTEGRATION_NAME_SAMPLES) expect(mentionsParentBrand(line), line).toBe(true);
  });

  // The super-admin console renders every flag's description (TenantFeatureFlags), and B17's
  // amendment keeps the parent product's name out of that console altogether: no allowance here.
  it('names no product in a feature flag\'s description, which the super-admin console shows', () => {
    const named = Object.values(FLAGS).filter((flag) => PARENT_BRAND.test(flag.description)).map((flag) => flag.key);
    expect(named).toEqual([]);
  });

  it('masks errors without a support address', () => {
    for (const status of [400, 500]) {
      const { message } = maskedErrorBody('req-1', status);
      expect(message).toContain('contact support and quote the request ID');
      expect(message).not.toMatch(/@/);
    }
  });
});
