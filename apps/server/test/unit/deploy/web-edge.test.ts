import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_VOICELINK_RECORDING_HOST } from '../../../src/config/blocks/analysis.js';
import { CREDENTIAL_PATH_LITERALS, redactUrl } from '../../../src/utils/redact-url.js';
import { AVATAR_IMAGE_HOSTS } from '@magick-agency/domain/avatar-url';

/**
 * The web edge in `docker/` (docs/security.md §4): the browser security headers on every response
 * of both UIs (SEC60–SEC65) and logs with no secrets in them (SEC70–SEC72, SEC74). Both fail
 * silently in production: an nginx location with an `add_header` of its own inherits none from its
 * server block, so one location without the include serves pages with no policy at all; and a
 * log line written with `$request` holds every token a URL carried.
 */

const DOCKER = fileURLToPath(new URL('../../../../../docker/', import.meta.url));
const read = (name: string) => readFileSync(DOCKER + name, 'utf8');
const NGINX = read('nginx.conf');
const WEB_DOCKERFILE = read('web.Dockerfile');
const COMPOSE = read('docker-compose.prod.yml');
const SHARED = read('nginx-security-headers.conf');
const GENERATOR = DOCKER + 'web-headers.mjs';

/** The text of the nginx `server { ... }` block that listens on `port`. */
function serverBlock(port: number): string {
  const blocks = NGINX.split(/^server \{$/m).slice(1);
  const block = blocks.find((b) => new RegExp(`^\\s*listen ${port};`, 'm').test(b));
  expect(block, `no nginx server block listens on ${port}`).toBeDefined();
  return block!;
}

/** Every `location … { body }` of a block, with its matcher. */
function locations(block: string): { matcher: string; body: string }[] {
  return [...block.matchAll(/location ([^{]+)\{([^}]*)\}/g)].map(([, matcher = '', body = '']) => ({ matcher: matcher.trim(), body }));
}

const UIS = [
  { port: 8080, snippet: '/etc/nginx/snippets/console-headers.conf' },
  { port: 8081, snippet: '/etc/nginx/snippets/super-admin-headers.conf' },
] as const;

describe('docker/nginx.conf sends the security headers on every response (SEC60)', () => {
  it.each(UIS)('every location on :$port includes $snippet', ({ port, snippet }) => {
    const locs = locations(serverBlock(port));
    expect(locs.length).toBeGreaterThan(1);
    const missing = locs.filter((l) => !l.body.includes(`include ${snippet};`)).map((l) => l.matcher);
    expect(missing, `locations on :${port} without the header include`).toEqual([]);
  });

  it('includes nothing else as headers in a block: the other UI’s snippet never', () => {
    expect(serverBlock(8080)).not.toContain('super-admin-headers.conf');
    expect(serverBlock(8081)).not.toContain('console-headers.conf');
  });

  it('the shared snippet sets frame, sniffing, referrer and HSTS headers, each `always`', () => {
    const headers = [...SHARED.matchAll(/^add_header (\S+) (.+) always;$/gm)].map((m) => [m[1], m[2]]);
    expect(Object.fromEntries(headers)).toEqual({
      'X-Frame-Options': '"DENY"',
      'X-Content-Type-Options': '"nosniff"',
      'Referrer-Policy': '"strict-origin-when-cross-origin"',
      'Strict-Transport-Security': '$strict_transport_security',
    });
    // Every add_header line is one of those (none without `always`).
    expect(SHARED.match(/^add_header /gm)).toHaveLength(4);
  });

  it('sends HSTS only when the TLS terminator says the request was https (SEC64)', () => {
    const map = NGINX.match(/map \$forwarded_proto \$strict_transport_security \{([^}]*)\}/)?.[1] ?? '';
    expect(map).toMatch(/^\s*https\s+"max-age=31536000";$/m);
    expect(map).toMatch(/^\s*default\s+"";$/m);
    expect(map).not.toContain('includeSubDomains');
  });

  it("names this host's wss:// in connect-src only for a plain hostname", () => {
    const map = NGINX.match(/map \$host \$csp_socket_self \{([^}]*)\}/)?.[1] ?? '';
    const pattern = new RegExp(map.match(/"~(.+?)"/)?.[1] ?? '^$');
    expect(pattern.test('agency.example.com')).toBe(true);
    for (const bad of ["evil.example; script-src *", 'a b', "x'y"]) expect(pattern.test(bad)).toBe(false);
  });
});

/** Run the generator on two fixture builds; returns the two snippets, or the failure. */
function generate(consoleHtml: string, superAdminHtml: string, env: Record<string, string | undefined>) {
  const dir = mkdtempSync(join(tmpdir(), 'web-headers-'));
  try {
    for (const [name, html] of [['console', consoleHtml], ['super-admin', superAdminHtml]] as const) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, 'index.html'), html);
    }
    const childEnv: Record<string, string> = { PATH: process.env['PATH'] ?? '' };
    for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
    const res = spawnSync(process.execPath, [GENERATOR, '--console', join(dir, 'console'), '--super-admin', join(dir, 'super-admin'), '--out', join(dir, 'out')], {
      env: childEnv,
      encoding: 'utf8',
    });
    if (res.status !== 0) return { ok: false as const, error: res.stderr };
    return {
      ok: true as const,
      console: readFileSync(join(dir, 'out', 'console-headers.conf'), 'utf8'),
      superAdmin: readFileSync(join(dir, 'out', 'super-admin-headers.conf'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The Content-Security-Policy of a snippet, as directive → sources. */
function csp(snippet: string): Record<string, string[]> {
  const value = snippet.match(/^add_header Content-Security-Policy "([^"]*)" always;$/m)?.[1];
  expect(value, 'no CSP line').toBeDefined();
  return Object.fromEntries(value!.split('; ').map((d) => {
    const [name = '', ...sources] = d.split(' ');
    return [name, sources];
  }));
}

/** An index.html in the shape Vite writes it, with the theme pre-paint script inline. */
function html(script: string): string {
  return `<!DOCTYPE html><html><head><script type="module" crossorigin src="/assets/index-a1.js"></script>`
    + `<script id="theme-prepaint">${script}</script><style id="palette">:root{--bg:#000}</style></head>`
    + `<body><div id="root"></div></body></html>`;
}
const SCRIPT = "(function(){var t=null;try{t=localStorage.getItem(\"magick-agency-theme-choice\");}catch(e){}})();";
const sha = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;
const PROD = { VITE_FIREBASE_AUTH_DOMAIN: 'acme-agency.firebaseapp.com', VITE_POSTHOG_KEY: 'phc_x' };

describe('docker/web-headers.mjs writes each UI’s policy from its build (SEC61–SEC63)', () => {
  it('allows exactly the inline scripts of the BUILT index.html by hash, so a changed script gets a new hash', () => {
    const a = generate(html(SCRIPT), html(SCRIPT + ' '), PROD);
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(csp(a.console)['script-src']).toContain(sha(SCRIPT));
    expect(csp(a.superAdmin)['script-src']).toContain(sha(SCRIPT + ' '));
    expect(csp(a.superAdmin)['script-src']).not.toContain(sha(SCRIPT));
    // No blanket inline script, no eval, anywhere.
    for (const s of [a.console, a.superAdmin]) {
      expect(csp(s)['script-src']).not.toContain("'unsafe-inline'");
      expect(s).not.toContain("'unsafe-eval'");
    }
  });

  it('refuses an index.html it cannot allow by hash, or one with no inline script', () => {
    expect(generate(html(SCRIPT).replace('<body>', '<body onload="x()">'), html(SCRIPT), PROD).ok).toBe(false);
    expect(generate(html(SCRIPT).replace('<body>', '<body><a href="javascript:void 0">x</a>'), html(SCRIPT), PROD).ok).toBe(false);
    expect(generate(html(SCRIPT), html(SCRIPT).replace(/<script id[\s\S]*?<\/script>/, ''), PROD).ok).toBe(false);
  });

  it('locks down what both UIs must never allow', () => {
    const a = generate(html(SCRIPT), html(SCRIPT), PROD);
    if (!a.ok) throw new Error(a.error);
    for (const s of [a.console, a.superAdmin]) {
      const p = csp(s);
      expect(p['default-src']).toEqual(["'self'"]);
      expect(p['object-src']).toEqual(["'none'"]);
      expect(p['base-uri']).toEqual(["'self'"]);
      expect(p['frame-ancestors']).toEqual(["'none'"]);
      expect(p['form-action']).toEqual(["'self'"]);
      expect(s).toContain('include /etc/nginx/snippets/security-headers.conf;');
    }
    expect(csp(a.superAdmin)['connect-src']).toEqual(["'self'"]);
    expect(a.console).toMatch(/Permissions-Policy "[^"]*microphone=\(self\)/);
    expect(a.superAdmin).toMatch(/Permissions-Policy "[^"]*microphone=\(\)/);
    for (const s of [a.console, a.superAdmin]) expect(s).toMatch(/Permissions-Policy "[^"]*camera=\(\)[^"]*geolocation=\(\)/);
  });

  it('lets the console reach Firebase sign-in, its PostHog region and its API origin, and nothing by wildcard', () => {
    const a = generate(html(SCRIPT), html(SCRIPT), { ...PROD, CONSOLE_API_BASE_URL: 'https://api.example.com' });
    if (!a.ok) throw new Error(a.error);
    const p = csp(a.console);
    expect(p['frame-src']).toContain('https://acme-agency.firebaseapp.com');
    expect(p['script-src']).toContain('https://apis.google.com');
    expect(p['connect-src']).toEqual(expect.arrayContaining([
      "'self'", '$csp_socket_self', 'https://api.example.com', 'wss://api.example.com',
      'https://identitytoolkit.googleapis.com', 'https://securetoken.googleapis.com',
      'https://us.i.posthog.com', 'https://us-assets.i.posthog.com',
    ]));
    expect(p['script-src']).toContain('https://us-assets.i.posthog.com');
    for (const sources of Object.values(p)) for (const s of sources) expect(s).not.toMatch(/^(\*|https:|wss:|http:|data:\*)$/);
  });

  it('lets the console run what a sign-in code by SMS needs, and App Check only when the build has its key', () => {
    const exchange = 'https://content-firebaseappcheck.googleapis.com';
    const off = generate(html(SCRIPT), html(SCRIPT), PROD);
    const on = generate(html(SCRIPT), html(SCRIPT), { ...PROD, VITE_FIREBASE_APPCHECK_SITE_KEY: 'site-key' });
    if (!off.ok || !on.ok) throw new Error('no headers');
    for (const p of [csp(off.console), csp(on.console)]) {
      expect(p['script-src']).toEqual(expect.arrayContaining(['https://www.google.com/recaptcha/', 'https://www.gstatic.com/recaptcha/']));
      expect(p['frame-src']).toEqual(expect.arrayContaining(['https://www.google.com/recaptcha/', 'https://recaptcha.google.com/recaptcha/']));
      expect(p['connect-src']).toContain('https://www.google.com/recaptcha/');
    }
    expect(csp(off.console)['connect-src']).not.toContain(exchange);
    expect(csp(on.console)['connect-src']).toContain(exchange);
    expect(csp(on.superAdmin)['connect-src']).toEqual(["'self'"]);
  });

  it.each([
    ['https://eu.i.posthog.com', ['https://eu.i.posthog.com', 'https://eu-assets.i.posthog.com']],
    ['https://us.i.posthog.com', ['https://us.i.posthog.com', 'https://us-assets.i.posthog.com']],
    ['https://ph.example.com/ingest', ['https://ph.example.com']],
  ])('PostHog host %s is allowed as %j', (host, origins) => {
    const a = generate(html(SCRIPT), html(SCRIPT), { ...PROD, VITE_POSTHOG_HOST: host });
    if (!a.ok) throw new Error(a.error);
    expect(csp(a.console)['connect-src']).toEqual(expect.arrayContaining(origins));
  });

  it('names no PostHog host when the build has no key (analytics off)', () => {
    const a = generate(html(SCRIPT), html(SCRIPT), { VITE_FIREBASE_AUTH_DOMAIN: 'acme-agency.firebaseapp.com' });
    if (!a.ok) throw new Error(a.error);
    expect(a.console).not.toContain('posthog');
  });

  it('plays recordings from the server’s recording hosts: unset = VoiceLink’s, set = exactly the list', () => {
    const dflt = generate(html(SCRIPT), html(SCRIPT), PROD);
    if (!dflt.ok) throw new Error(dflt.error);
    expect(csp(dflt.console)['media-src']).toEqual(["'self'", 'blob:', `https://${DEFAULT_VOICELINK_RECORDING_HOST}`, `https://*.${DEFAULT_VOICELINK_RECORDING_HOST}`]);

    const none = generate(html(SCRIPT), html(SCRIPT), { ...PROD, VOICELINK_RECORDING_HOSTS: '' });
    if (!none.ok) throw new Error(none.error);
    expect(csp(none.console)['media-src']).toEqual(["'self'", 'blob:']);

    const listed = generate(html(SCRIPT), html(SCRIPT), { ...PROD, VOICELINK_RECORDING_HOSTS: 'rec.example.com, Media.Example.org' });
    if (!listed.ok) throw new Error(listed.error);
    expect(csp(listed.console)['media-src']).toEqual(["'self'", 'blob:', 'https://rec.example.com', 'https://*.rec.example.com', 'https://media.example.org', 'https://*.media.example.org']);
  });

  it.each([
    ['VITE_FIREBASE_AUTH_DOMAIN', 'https://acme.firebaseapp.com'],
    ['VITE_FIREBASE_AUTH_DOMAIN', 'acme.firebaseapp.com; script-src *'],
    ['VITE_POSTHOG_HOST', 'http://ph.example.com'],
    ['CONSOLE_API_BASE_URL', 'https://user:pw@api.example.com'],
    ['VOICELINK_RECORDING_HOSTS', 'rec.example.com/path'],
    ['VOICELINK_RECORDING_HOSTS', '*.example.com'],
  ])('fails the build on %s=%s', (key, value) => {
    expect(generate(html(SCRIPT), html(SCRIPT), { ...PROD, [key]: value }).ok).toBe(false);
  });

  it('allows the shared avatar hosts as images, and only those (SEC68, SEC75)', () => {
    // The one list the server's write and the console's avatar both run (`@magick-agency/domain/avatar-url`).
    const hosts = AVATAR_IMAGE_HOSTS.map((h) => `https://${h}`);
    expect(hosts.length).toBeGreaterThan(0);
    const a = generate(html(SCRIPT), html(SCRIPT), PROD);
    if (!a.ok) throw new Error(a.error);
    expect(csp(a.console)['img-src']).toEqual(["'self'", 'data:', 'blob:', ...hosts]);
  });
});

describe('docker/web.Dockerfile builds and installs the header snippets', () => {
  const instructions = WEB_DOCKERFILE.replace(/\\\n/g, '').split('\n').filter((l) => /^[A-Z]+ /.test(l));

  it('generates them after both UIs are built, from the built files', () => {
    const build = instructions.findIndex((l) => l.startsWith('RUN ') && l.includes('@magick-agency/super-admin build'));
    const gen = instructions.findIndex((l) => l.startsWith('RUN node docker/web-headers.mjs'));
    expect(build).toBeGreaterThan(-1);
    expect(gen).toBeGreaterThan(build);
    expect(instructions[gen]).toContain('--console apps/console/dist --super-admin apps/super-admin/dist --out /repo/web-headers');
  });

  it('installs the shared snippet and both generated ones where nginx.conf includes them', () => {
    expect(instructions).toContain('COPY docker/nginx-security-headers.conf /etc/nginx/snippets/security-headers.conf');
    expect(instructions).toContain('COPY --from=web-builder /repo/web-headers/console-headers.conf /repo/web-headers/super-admin-headers.conf /etc/nginx/snippets/');
  });

  it("passes the server's recording hosts to the build, with the server's own default", () => {
    expect(instructions).toContain(`ARG VOICELINK_RECORDING_HOSTS=${DEFAULT_VOICELINK_RECORDING_HOST}`);
    expect(COMPOSE).toContain(`VOICELINK_RECORDING_HOSTS: \${VOICELINK_RECORDING_HOSTS-${DEFAULT_VOICELINK_RECORDING_HOST}}`);
  });

  it('runs nginx from the stable branch, pinned by digest (SEC73)', () => {
    const from = instructions.filter((l) => l.startsWith('FROM nginx'));
    expect(from).toHaveLength(1);
    expect(from[0]).toMatch(/^FROM nginx:1\.(2[89]|3\d)-alpine@sha256:[0-9a-f]{64}$/);
    // Stable branches are even minor versions.
    expect(Number(from[0]!.match(/nginx:1\.(\d+)/)?.[1]) % 2).toBe(0);
  });
});

describe('docker/nginx.conf logs no secrets (SEC70–SEC72, SEC74)', () => {
  const format = NGINX.match(/log_format magick_edge escape=json([\s\S]*?);\n/)?.[1] ?? '';

  it('has the one masked format', () => {
    expect(format).toContain('"path":"$log_path"');
  });

  it('logs no variable that carries a query string, a raw path, a Referer, a cookie or a credential', () => {
    for (const v of ['$request', '$request_uri', '$uri', '$args', '$arg_', '$query_string', '$is_args', '$http_referer', '$http_cookie', '$http_authorization', '$request_body', '$document_uri']) {
      expect(format.match(new RegExp(`\\${v}(?![a-z_])`)), `log_format uses ${v}`).toBeNull();
    }
  });

  it.each(UIS)('the :$port block writes only that format, so the image’s default log (with $request) is never used', ({ port }) => {
    const lines = [...serverBlock(port).matchAll(/^\s*access_log\s+([^;]+);/gm)].map((m) => m[1]);
    expect(lines).toEqual(['/var/log/nginx/access.log magick_edge']);
  });

  it('sets no access_log anywhere else (a location would override the block)', () => {
    expect(NGINX.match(/^\s*access_log\s/gm)).toHaveLength(2);
  });

  it('logs requests’ errors at crit and above only, once for both blocks, so an upstream failure writes no request line (SEC74)', () => {
    // At `error`, a refused upstream writes `request: "GET /proxy/agency/station/s-1?token=… HTTP/1.1"`.
    const lines = [...NGINX.matchAll(/^(\s*)error_log\s+([^;]+);/gm)];
    expect(lines.map(([, indent, value]) => [indent, value])).toEqual([['', '/var/log/nginx/error.log crit']]);
    for (const { port } of UIS) expect(serverBlock(port)).not.toMatch(/error_log/);
  });

  it('says in the access log which upstream failed and what it answered, for the error log’s missing lines (SEC74)', () => {
    expect(format).toContain('"upstream_status":"$upstream_status"');
    expect(format).toContain('"upstream_addr":"$upstream_addr"');
  });

  /** nginx's two maps, applied as nginx applies them: the first matching regex wins. */
  function logPath(requestUri: string): string {
    const raw = requestUri.match(/^([^?#]*)/)?.[1] ?? '-';
    const body = NGINX.match(/map \$log_path_raw \$log_path \{([\s\S]*?)\n\}/)?.[1] ?? '';
    const rules = [...body.matchAll(/^\s*"~(.+)"\s+"([^"]*)";$/gm)].map(([, re = '', value = '']) => ({ re: new RegExp(re), value }));
    expect(rules.length).toBeGreaterThanOrEqual(4);
    for (const { re, value } of rules) {
      const m = raw.match(re);
      if (m) return value.replace(/\$\{(\w+)\}/g, (_, name: string) => m.groups?.[name] ?? '');
    }
    return raw;
  }

  it.each([
    ['/invites/RAWTOKEN', '/invites/:token'],
    ['/invites/RAWTOKEN/claim', '/invites/:token/claim'],
    ['/invites/resend', '/invites/resend'],
    ['/invites', '/invites'],
    ['/agency/join/RAWTOKEN', '/agency/join/:token'],
    ['/join/RAWTOKEN?utm=1', '/join/:token'],
    ['/api/v1/webrtc-call/c-1/pstn-stream/RAWTOKEN', '/api/v1/webrtc-call/c-1/pstn-stream/:token'],
    ['/api/v1/webrtc-call/c-1/pstn-stream/RAWTOKEN/w2', '/api/v1/webrtc-call/c-1/pstn-stream/:token/w2'],
    ['/api/v1/media-stream/static/c-1/RAWTOKEN', '/api/v1/media-stream/static/c-1/:token'],
    ['/api/v1/static-media-stream/c-1/RAWTOKEN', '/api/v1/static-media-stream/c-1/:token'],
    ['/api/v1/browser-stream/c-1/RAWTOKEN', '/api/v1/browser-stream/c-1/:token'],
    ['/api/v1/media-stream/c-1', '/api/v1/media-stream/c-1'],
    ['/proxy/agency/station/s-1?token=RAWTOKEN&client=web', '/proxy/agency/station/s-1'],
    ['/api/v1/recordings/r-1?sig=RAWTOKEN', '/api/v1/recordings/r-1'],
    ['/agency/campaigns/c-1', '/agency/campaigns/c-1'],
  ])('logs %s as %s', (uri, logged) => {
    expect(logPath(uri)).toBe(logged);
    expect(logPath(uri)).not.toContain('RAWTOKEN');
  });

  it('masks the same invite paths the server masks in its own logs', () => {
    // The literal segments under /invites that are routes, not tokens (redact-url.ts).
    const literals = [...(CREDENTIAL_PATH_LITERALS.get('invites') ?? [])];
    expect(literals.length).toBeGreaterThan(0);
    for (const literal of literals) expect(logPath(`/invites/${literal}`)).toBe(redactUrl(`/invites/${literal}`));
    expect(logPath('/invites/RAWTOKEN/claim')).toBe(redactUrl('/invites/RAWTOKEN/claim'));
  });
});
