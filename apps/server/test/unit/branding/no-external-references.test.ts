import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_INTEGRATION_NAME_SAMPLES,
  REFUSED_INTEGRATION_NAME_SAMPLES,
  maskAllowedIntegrationNames,
} from '../../../../../tooling/brand-allowance.mjs';
import { gitIgnoredFilter } from '../../../../../tooling/git-ignored.mjs';

/**
 * Magick Agency is a self-contained application: no file in the repository — code,
 * comments, tests, docs or config — names another system or points at a document
 * outside the repository. This scans every text file in the tree (comments included)
 * for the names and references that would break that.
 *
 * Two exceptions. B17 as amended 2026-11-28 (Manas): MagickVoice is an integration and a
 * dependency, so it may be named as one, with its SDK package and its public v1 API host. The
 * product-name pattern masks exactly those forms first (`tooling/brand-allowance.mjs`, the one statement all three guards import); every
 * other spelling, host or link of that name, and every other pattern below, is refused as before.
 * And as amended 2026-12-31: GosSIP, with its SDK package ({@link GOSSIP_SDK_FILES}); never its repository or docs.
 */

/** What a pattern looks at: the line itself, or the line with the allowed forms masked. */
const AS_WRITTEN = (line: string): string => line;

/**
 * The GosSIP SDK (docs/gossip.md §8): the carrier's dependency, so the server's code, its manifest,
 * the lockfile and the docs may name it (B17, amended 2026-12-31): this package and its `/testing`
 * alone, and nowhere in the UIs or the shared packages, which have no use for it.
 */
const GOSSIP_SDK_FILES = /^(?:pnpm-lock\.yaml|apps\/server\/package\.json|apps\/server\/(?:src|test|scripts)\/.+|(?:docs|apps\/server)\/[\w-]+\.md|[\w-]+\.md)$/;
const GOSSIP_SDK_FORMS = /@magick-comms\/gossip-sdk(?:\/testing)?(?![\w/-])/g;
const maskGossipSdk = (line: string, file: string): string =>
  (GOSSIP_SDK_FILES.test(file.split(sep).join('/')) ? line.replace(GOSSIP_SDK_FORMS, '') : line);

const FORBIDDEN: Array<[label: string, pattern: RegExp, seen?: (line: string, file: string) => string]> = [
  ['another repository name', /magic-voice-core|magick-master|magick-comms-cusui|\bcusui\b/i],
  ['the previous product name', /magick[\s_-]?voice|magic[\s_-]?voice/i, maskAllowedIntegrationNames],
  // MV171: the integration's SDK (and its `/testing`), and nothing else of its publisher's scope.
  ['another package of the SDK\'s scope', /magick-comms(?!\/sdk(?:\/testing)?(?![\w/-]))/i, maskGossipSdk],
  ['the SIP edge\'s repository or docs', /\bsapieonic\/gossip\b|\bconsumer-guide\.md\b|\bsdk\/node\//i],
  ['a pinned source commit', /\b(4850d1d9|a1f0756a|ee5beb44)\b/],
  ['a porting ledger reference', /PORTING\.md|PORT NOTE|\bported from\b/i],
  ['an external design doc', /docs\/reference\/|docs\/history\/|\bservice-map\.md\b|(?<![\w/-])agency\.md\b/],
  ['an external planning document', /\bretry design\b|\btest[\s-]plan\b|\bUX spec\b|\bextraction plan\b/i],
  ['an external ticket id', /\bMAG-\d+\b/],
  ['an external plan item id', /\bAD-P\d/],
  ['an external design rule id', /\bDR-\d+\b/],
  ['a ClickUp task id', /\b86d[0-9a-z]{6,}\b/],
  ['another repository\'s migration number', /\bmigrations? 0?(0[2-9]\d|[1-9]\d\d)\b|\b0\d\d['’]s\b|\bpre-0\d\d\b/i],
  ['a file in another repository', /\b(core|master):(src|test)\//],
  ['a cross-service contract', /\bS2S\b|agency-s2s-contract|\b[Cc]ross-repo\b/],
  ['a multi-service framing', /\b(both|two) services\b|\beither service\b/i],
  ['the previous product split', /\bAI product\b|\bprimary (AI )?app(lication)?\b|\b(both|two) products\b/i],
  // B17 amended: MagickVoice is named as the integration, its SDK and its public v1 API, never by
  // its own documents or source paths (MV1). This repo's own sections are `docs/<file>.md §n`.
  ['a document or path of the integration', /\bcontract(?:'s)? §\d|\bpackages\/node\/src\/|\bintegrations-v1\.yaml\b/],
];

/** For each pattern, text it must catch and look-alikes it must leave alone. */
const SELF_TEST: Record<string, { hits: string[]; misses: string[] }> = {
  'another repository name': {
    hits: ['see magick-master src', 'magic-voice-core/src', 'the cusui shell', 'magick-comms-cusui'],
    misses: ['magick-agency', 'the console'],
  },
  'the previous product name': {
    hits: ['Magick Voice', 'magic_voice', 'magic-voice', 'MagicVoice', 'see docs.magickvoice.com'],
    // The last two: allowed by the 2026-11-28 amendment (the integration, its SDK).
    misses: ['Magick Agency', 'voice engine', 'Connect MagickVoice', '@magick-comms/sdk'],
  },
  'the SIP edge\'s repository or docs': {
    hits: ['github.com/sapieonic/GosSIP', 'see consumer-guide.md', 'sdk/node/README.md'],
    misses: ['GosSIP', 'docs/gossip.md §5', '@magick-comms/gossip-sdk', 'sapieonic/magick-agency'],
  },
  'another package of the SDK\'s scope': {
    hits: ['@magick-comms/internal', '@magick-comms/sdk-internal', '@magick-comms/sdk/dist/index.js', 'the magick-comms org'],
    misses: ['@magick-comms/sdk', "from '@magick-comms/sdk/testing'", '"@magick-comms/sdk": "0.4.0"', '`@magick-comms/sdk`.'],
  },
  'a pinned source commit': { hits: ['core@4850d1d9', 'a1f0756a', 'ee5beb44'], misses: ['4850d1d90abc'] },
  'a porting ledger reference': {
    hits: ['PORTING.md row', 'PORT NOTE (x)', 'ported from the old route', 'Ported from x'],
    misses: ['imported from ./x', 'exported from the barrel', 'reported from the worker', 'supported from v2'],
  },
  'an external design doc': {
    hits: ['docs/reference/x.md', 'docs/history/y.md', 'see service-map.md', 'see agency.md §6'],
    misses: ['docs/architecture.md', 'magick-agency.md', 'docs/agency.md'],
  },
  'an external planning document': {
    hits: ['the retry design says', 'per the test plan', 'test-plan row 4', 'the UX spec', 'the extraction plan'],
    misses: ['retry designer', 'test planner', 'a test planned for later'],
  },
  'an external ticket id': { hits: ['MAG-138', '(MAG-7)'], misses: ['IMAG-138', 'MAG-x'] },
  'an external plan item id': { hits: ['AD-P4-M-02', 'AD-P1'], misses: ['LOAD-P4', 'AD-PX'] },
  'an external design rule id': { hits: ['DR-3', '(DR-12)'], misses: ['ADDR-3', 'DR-x', 'DRY-3'] },
  'a ClickUp task id': { hits: ['86d2hme6q', 'ClickUp 86d0abcdef'], misses: ['0x86d2hme6q', '86d12', 'a86d2hme6q'] },
  "another repository's migration number": {
    hits: ['since migration 083', 'Migration 105 added', 'migrations 064 and 060', "072's DEFAULT", '074’s index', 'pre-083 rows', 'Pre-064'],
    misses: ['migration 0001', '0001_baseline.sql', "0001's header", 'migrations run at boot', 'port 5436', 'HTTP 404', 'a 503', 'pre-dial', 'migration 1'],
  },
  'a file in another repository': {
    hits: ['// core:test/integration/agency/x.test.ts', 'master:src/db/x.ts'],
    misses: ["id: 'core:c1'", '`master:${row.id}`', 'apps/server/test/x.ts'],
  },
  'a cross-service contract': {
    hits: ['the S2S fixture', 'agency-s2s-contract.fixture.json', 'a cross-repo check', 'Cross-repo'],
    misses: ['s2s', 'S2Sx', 'across the repo', 'cross-reference'],
  },
  'a multi-service framing': {
    hits: ['both services accept', 'on either service', 'Two services stamping'],
    misses: ['both service hooks', 'the services directory', 'two servicers'],
  },
  'a document or path of the integration': {
    hits: ['(contract §4)', "contract's §4 amendment", 'packages/node/src/errors.ts', 'spec/integrations-v1.yaml'],
    misses: ['docs/integrations.md §4', '`errors.ts` §11', 'packages/contracts/src/errors.ts', 'the wire contract', 'apps/mobile/packages/agency_wire'],
  },
  'the previous product split': {
    hits: ['the AI product', 'the primary app', 'the primary application', 'primary AI application', 'both products', 'two products'],
    misses: ['the AI provider', 'primary key', 'products table', 'primary applicant'],
  },
};

const repoRoot = dirname(dirname(dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))))));
// Build output, tool caches and local agent worktrees: never committed, and full of
// third-party text (a Flutter build embeds the SDK's own doc comments).
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'coverage', '.git', '.vite', '.turbo',
  'build', '.dart_tool', '.gradle', 'Pods', '.symlinks', '.claude',
]);
const TEXT_EXT = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.sql', '.css', '.html', '.yml', '.yaml', '.sh', '.example', '.txt', '',
  // The agent mobile app (apps/mobile): Dart, the Android and iOS hosts, the audio plugin.
  '.dart', '.kt', '.kts', '.swift', '.xml', '.plist', '.podspec', '.entitlements', '.properties', '.pbxproj',
  '.xcconfig', '.gradle',
]);
/** Files that must spell the patterns out to enforce them. */
const ALLOWED = new Set([
  join('apps', 'server', 'test', 'unit', 'branding', 'no-external-references.test.ts'),
  join('apps', 'server', 'test', 'unit', 'branding', 'no-parent-brand.test.ts'),
  join('apps', 'console', 'src', '__tests__', 'branding', 'noParentBrand.test.ts'),
  join('apps', 'super-admin', 'src', '__tests__', 'branding', 'noParentBrand.test.ts'),
  join('packages', 'web-ui', 'test', 'noParentBrand.test.ts'),
  join('tooling', 'brand-allowance.mjs'),
  join('apps', 'console', 'src', '__tests__', 'helpers', 'parentBrand.ts'),
]);

/**
 * A developer's own git-ignored copy, never committed: `.env*`, `*.local.json` (the app's
 * `env/dev.local.json`, `.test-env.local.json`) and Firebase's downloaded native config.
 * They hold real hosts and project ids by design, so following the setup steps must not
 * turn this test red. `.env.example` is the committed template and is scanned.
 */
function isLocalOnly(name: string): boolean {
  if (name === '.env.example') return false;
  return name.startsWith('.env') || name.endsWith('.local.json')
    || name === 'google-services.json' || name === 'GoogleService-Info.plist';
}

/**
 * Every text file under `dir`, skipping SKIP_DIRS, the local copies and whatever else git ignores
 * (`ignored`, `tooling/git-ignored.mjs`: a scratch folder, a test report, a tool's cache), which no
 * commit contains.
 */
function walk(dir: string, out: string[], ignored: (path: string) => boolean): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (ignored(path)) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(path, out, ignored);
    } else if (TEXT_EXT.has(extname(entry.name)) && !isLocalOnly(entry.name)) {
      out.push(path);
    }
  }
}

/** `path:line` under `root` for every line `pattern` sees in the files the walk keeps. */
function hitsUnder(root: string, files: readonly string[], pattern: RegExp, seen: (line: string, file: string) => string): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const rel = relative(root, file);
    if (ALLOWED.has(rel)) continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (pattern.test(seen(line, rel))) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  return hits;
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

describe('the repository is self-contained', () => {
  const files: string[] = [];
  walk(repoRoot, files, gitIgnoredFilter(repoRoot));

  it('scans the whole tree, not an empty directory', () => {
    expect(files.length).toBeGreaterThan(500);
    expect(files.some((f) => f.endsWith(`${sep}docs${sep}architecture.md`))).toBe(true);
    expect(files.some((f) => f.endsWith(`${sep}src${sep}index.ts`))).toBe(true);
  });

  it('skips only the git-ignored local copies, never a committed file', () => {
    for (const name of ['.env', '.env.local', '.test-env.local.json', 'dev.local.json', 'google-services.json', 'GoogleService-Info.plist']) {
      expect(isLocalOnly(name), name).toBe(true);
    }
    for (const name of ['.env.example', 'dev.json', 'staging.json', 'package.json', 'Info.plist']) {
      expect(isLocalOnly(name), name).toBe(false);
    }
  });

  it.each(FORBIDDEN)('no file contains %s', (_label, pattern, seen = AS_WRITTEN) => {
    expect(hitsUnder(repoRoot, files, pattern, seen)).toEqual([]);
  });

  it('skips what git ignores, and still scans a tracked file and an untracked one no rule covers', () => {
    const LINE = 'see magick-master src\n';
    const dir = tempRepo({
      'playwright-report/index.md': LINE,
      'tools/cache/notes.md': LINE,
      'docs/draft.scratch.md': LINE,
      'docs/kept.scratch.md': LINE,
      'docs/new.md': LINE,
      'docs/clean.md': 'nothing to see\n',
    }, 'playwright-report/\ncache/\n*.scratch.md\n', ['docs/kept.scratch.md', 'docs/clean.md']);
    try {
      const kept: string[] = [];
      walk(dir, kept, gitIgnoredFilter(dir));
      const [, pattern] = FORBIDDEN.find(([label]) => label === 'another repository name')!;
      expect(hitsUnder(dir, kept, pattern, AS_WRITTEN).map((hit) => hit.split(':')[0]).sort())
        .toEqual([join('docs', 'kept.scratch.md'), join('docs', 'new.md')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('outside a git work tree nothing is skipped (the walk scans what it always did)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brand-guard-nogit-'));
    // Not vacuous: `.gitignore` names the file, so inside a work tree it WOULD be skipped; git is
    // kept from finding a work tree above the temp dir, so `false` is the no-git fallback's answer.
    const ceiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = dirname(dir);
    try {
      mkdirSync(join(dir, 'scratch'));
      writeFileSync(join(dir, 'scratch', '.gitignore'), 'a.md\n');
      writeFileSync(join(dir, 'scratch', 'a.md'), 'x\n');
      const ignored = gitIgnoredFilter(join(dir, 'scratch'));
      expect(ignored(join(dir, 'scratch', 'a.md'))).toBe(false);
    } finally {
      if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = ceiling;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('has a self-test for every pattern', () => {
    expect(Object.keys(SELF_TEST).sort()).toEqual(FORBIDDEN.map(([label]) => label).sort());
  });

  it.each(FORBIDDEN)('the pattern for %s catches what it should and nothing else (self-test)', (label, pattern, seen = AS_WRITTEN) => {
    const { hits, misses } = SELF_TEST[label]!;
    for (const s of hits) expect(pattern.test(seen(s, 'docs/x.md')), s).toBe(true);
    for (const s of misses) expect(pattern.test(seen(s, 'docs/x.md')), s).toBe(false);
  });

  it('masks only the integration forms B17 allows, and only for the product name (self-test)', () => {
    const [, productName, seen] = FORBIDDEN.find(([label]) => label === 'the previous product name')!;
    for (const s of ALLOWED_INTEGRATION_NAME_SAMPLES) expect(productName.test(seen!(s, 'docs/x.md')), s).toBe(false);
    for (const s of REFUSED_INTEGRATION_NAME_SAMPLES) expect(productName.test(seen!(s, 'docs/x.md')), s).toBe(true);
    // Only the product name and the SDK's scope are masked: every other pattern reads the line as written.
    expect(FORBIDDEN.filter(([, , mask]) => mask !== undefined).map(([label]) => label))
      .toEqual(['the previous product name', 'another package of the SDK\'s scope']);
  });

  it('lets the GosSIP SDK through only in the server\'s code, its manifest, the lockfile and the docs (self-test)', () => {
    const [, scope, seen] = FORBIDDEN.find(([label]) => label === 'another package of the SDK\'s scope')!;
    const refused = (line: string, file: string) => scope.test(seen!(line, file));
    const PKG = '@magick-comms/gossip-sdk';
    for (const file of ['apps/server/src/telephony/gossip/x.ts', 'apps/server/test/unit/x.test.ts', 'apps/server/package.json', 'pnpm-lock.yaml', 'docs/gossip.md', 'CLAUDE.md', 'apps/server/CLAUDE.md']) {
      for (const line of [`from '${PKG}'`, `from '${PKG}/testing'`, `"${PKG}": "0.1.0"`]) {
        expect(refused(line, file), `${file}: ${line}`).toBe(false);
      }
      for (const line of [`${PKG}-internal`, `${PKG}/dist/index.js`, '@magick-comms/gossip', 'magick-comms-gossip-sdk']) {
        expect(refused(line, file), `${file}: ${line}`).toBe(true);
      }
    }
    for (const file of ['apps/console/src/x.ts', 'apps/super-admin/src/x.tsx', 'packages/contracts/src/x.ts', 'package.json']) {
      expect(refused(`from '${PKG}'`, file), file).toBe(true);
    }
  });
});
