#!/usr/bin/env node
// Writes each web UI's nginx header snippet: its Content-Security-Policy and Permissions-Policy,
// after the headers both share (docker/nginx-security-headers.conf). docs/security.md §4
// (SEC60–SEC65).
//
// docker/web.Dockerfile runs it in the build stage, right after the two Vite builds, because two
// things in the policy are known only then:
//   - the hashes of the inline scripts in each BUILT index.html (the theme pre-paint script,
//     packages/web-ui/src/theme/prepaint.ts). They are read from the files nginx will serve, so a
//     change to the script can never leave a stale hash behind: the hash is the script's;
//   - the hosts the console talks to, from the same build args the console is built with:
//     VITE_FIREBASE_AUTH_DOMAIN (the Google sign-in pop-up's frame), VITE_POSTHOG_KEY and
//     VITE_POSTHOG_HOST (analytics, only when a key is set), CONSOLE_API_BASE_URL (the API on its
//     own host) and VOICELINK_RECORDING_HOSTS (the carrier hosts a recording plays from in the
//     browser; unset = VoiceLink's own, as the server reads it).
//
//   node docker/web-headers.mjs --console <dist> --super-admin <dist> --out <dir>
//
// writes <dir>/console-headers.conf and <dir>/super-admin-headers.conf, which docker/nginx.conf
// includes in every location of the matching server block. A value that is not what it should be
// (a host with a path, a scheme other than https, an inline event handler in index.html) fails
// the build: a policy that silently dropped a host would break sign-in or playback in production,
// and one that let a stray character through would break the header.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** VoiceLink's recording host, the server's default for VOICELINK_RECORDING_HOSTS. */
export const DEFAULT_VOICELINK_RECORDING_HOST = 'recording.app.voicelink.co.in';

/** The shared headers file, as the image installs it. */
export const SHARED_HEADERS = '/etc/nginx/snippets/security-headers.conf';

/**
 * Google's profile-photo hosts: the only pictures the server keeps and the console shows
 * (packages/domain/src/avatar-url.ts, SEC68, SEC75). A copy, because this script runs in plain Node
 * at image build; the two lists are held equal by apps/server/test/unit/deploy/web-edge.test.ts.
 */
export const AVATAR_IMAGE_HOSTS = [
  'lh3.googleusercontent.com',
  'lh4.googleusercontent.com',
  'lh5.googleusercontent.com',
  'lh6.googleusercontent.com',
];

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function fail(message) {
  throw new Error(`web-headers: ${message}`);
}

/** A bare hostname, lowercased, or a build failure naming `what`. */
function hostname(value, what) {
  const host = String(value).trim().toLowerCase();
  if (!HOSTNAME.test(host)) fail(`${what} must be a bare hostname (no scheme, port or path), got: ${value}`);
  return host;
}

/**
 * The origin of an https URL (http only for localhost), or a build failure. A path is allowed and
 * dropped (PostHog's host may carry one behind a reverse proxy); userinfo, a query or a fragment
 * are not.
 */
function origin(value, what) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    fail(`${what} must be a URL, got: ${value}`);
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) fail(`${what} must be https (http only for localhost), got: ${value}`);
  if (url.username || url.password || url.search || url.hash) fail(`${what} must not carry credentials, a query or a fragment, got: ${value}`);
  if (!local) hostname(url.hostname, what);
  return url.origin;
}

/** The WebSocket origin that goes with an http(s) origin. */
const socketOrigin = (o) => o.replace(/^http/, 'ws');

/**
 * Where posthog-js sends events and fetches its own scripts from, for an `api_host`. PostHog
 * Cloud's ingestion hosts split into an API host and an assets host by region; any other host
 * (a reverse proxy, self-hosted) serves both.
 */
export function posthogOrigins(apiHost) {
  const o = origin(apiHost || 'https://us.i.posthog.com', 'VITE_POSTHOG_HOST');
  const cloud = o.match(/^https:\/\/(app|us|eu)(?:-assets)?(?:\.i)?\.posthog\.com$/);
  if (!cloud) return { api: [o], assets: [o] };
  const region = cloud[1] === 'app' ? 'us' : cloud[1];
  return { api: [`https://${region}.i.posthog.com`], assets: [`https://${region}-assets.i.posthog.com`] };
}

/**
 * The bodies of the inline scripts in an index.html, in order. Refuses inline event handlers and
 * `javascript:` URLs, which a hash cannot allow.
 */
export function inlineScripts(html) {
  if (/<[^>]+\son[a-z]+\s*=/i.test(html)) fail('index.html has an inline event handler (on…=), which the CSP cannot allow by hash');
  if (/javascript:/i.test(html)) fail('index.html has a javascript: URL, which the CSP cannot allow');
  const out = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = m[1] ?? '';
    if (/\ssrc\s*=/i.test(attrs)) continue;
    out.push(m[2] ?? '');
  }
  return out;
}

/** CSP hash sources for every inline script, as the browser computes them (UTF-8, SHA-256). */
export function scriptHashes(html) {
  return inlineScripts(html).map((body) => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function policy(directives) {
  return Object.entries(directives)
    .map(([name, sources]) => (sources.length ? `${name} ${unique(sources).join(' ')}` : name))
    .join('; ');
}

/**
 * The recording hosts a browser may play from: VOICELINK_RECORDING_HOSTS as the server reads it
 * (unset = VoiceLink's own host; set = exactly the comma list, so empty = none), each exact or any
 * subdomain, as the server's allow-list matches them.
 */
export function recordingSources(env) {
  const raw = env.VOICELINK_RECORDING_HOSTS;
  const hosts = raw === undefined ? [DEFAULT_VOICELINK_RECORDING_HOST] : raw.split(',').map((h) => h.trim()).filter(Boolean);
  return hosts.map((h) => hostname(h, 'VOICELINK_RECORDING_HOSTS')).flatMap((h) => [`https://${h}`, `https://*.${h}`]);
}

/**
 * Sources both UIs share. `$csp_socket_self` is nginx's (docker/nginx.conf): `wss://` and this
 * request's own host, for browsers whose `'self'` does not cover WebSockets.
 */
const BASE = {
  'default-src': ["'self'"],
  'base-uri': ["'self'"],
  'object-src': ["'none'"],
  'frame-ancestors': ["'none'"],
  'form-action': ["'self'"],
  // Google Fonts: packages/web-ui/src/global.css and the console's index.html load Inter there.
  // 'unsafe-inline' for styles only: the pre-paint palette <style>, the console's brand <style>
  // added at run time and React's style attributes. A style cannot run script.
  'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
  'font-src': ["'self'", 'https://fonts.gstatic.com'],
};

/** The console's policy. */
export function consolePolicy(html, env) {
  const firebaseFrame = env.VITE_FIREBASE_AUTH_DOMAIN ? [`https://${hostname(env.VITE_FIREBASE_AUTH_DOMAIN, 'VITE_FIREBASE_AUTH_DOMAIN')}`] : [];
  const api = env.CONSOLE_API_BASE_URL ? origin(env.CONSOLE_API_BASE_URL, 'CONSOLE_API_BASE_URL') : null;
  const posthog = env.VITE_POSTHOG_KEY ? posthogOrigins(env.VITE_POSTHOG_HOST) : { api: [], assets: [] };
  const recordings = recordingSources(env);
  // App Check's token exchange, only where the build turns App Check on.
  const appCheck = env.VITE_FIREBASE_APPCHECK_SITE_KEY ? ['https://content-firebaseappcheck.googleapis.com'] : [];
  // reCAPTCHA: Firebase Auth runs it before it sends a sign-in code by SMS
  // (docs/mobile-number-sign-in.md), and when the project turns on email/password protection.
  const recaptcha = ['https://www.google.com/recaptcha/', 'https://www.gstatic.com/recaptcha/'];
  return policy({
    ...BASE,
    // blob: is the soft phone's audio worklet (apps/console/src/utils/audio-worklet-processor.ts),
    // built in the page; apis.google.com is Firebase's Google sign-in pop-up helper.
    'script-src': ["'self'", ...scriptHashes(html), 'blob:', 'https://apis.google.com', ...recaptcha, ...posthog.assets],
    'connect-src': [
      "'self'",
      '$csp_socket_self',
      ...(api ? [api, socketOrigin(api)] : []),
      'https://identitytoolkit.googleapis.com',
      'https://securetoken.googleapis.com',
      'https://www.google.com/recaptcha/',
      ...appCheck,
      ...posthog.api,
      ...posthog.assets,
      // The waveform reads the audio it plays: a blob, or a carrier's public recording.
      'blob:',
      ...recordings,
    ],
    'img-src': ["'self'", 'data:', 'blob:', ...AVATAR_IMAGE_HOSTS.map((h) => `https://${h}`)],
    'media-src': ["'self'", 'blob:', ...recordings],
    'frame-src': [...firebaseFrame, 'https://www.google.com/recaptcha/', 'https://recaptcha.google.com/recaptcha/'],
    'worker-src': ["'self'", 'blob:'],
  });
}

/** The super-admin's policy: its own origin only. */
export function superAdminPolicy(html) {
  return policy({
    ...BASE,
    'script-src': ["'self'", ...scriptHashes(html)],
    'connect-src': ["'self'"],
    'img-src': ["'self'", 'data:', 'blob:'],
    'frame-src': ["'none'"],
  });
}

/** Microphone for the console's soft phone and station; nothing else either UI does not use. */
export const PERMISSIONS = {
  console: 'camera=(), microphone=(self), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()',
  superAdmin: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), magnetometer=(), gyroscope=(), accelerometer=()',
};

/** One snippet: the shared headers, then this UI's two. */
export function snippet(csp, permissions) {
  for (const value of [csp, permissions]) if (/["\\\r\n]/.test(value)) fail(`a header value holds a quote, backslash or line break: ${value}`);
  return [
    '# Generated by docker/web-headers.mjs at image build (docs/security.md §4). Do not edit.',
    `include ${SHARED_HEADERS};`,
    `add_header Content-Security-Policy "${csp}" always;`,
    `add_header Permissions-Policy "${permissions}" always;`,
    '',
  ].join('\n');
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    if (!key || argv[i + 1] === undefined) fail('usage: web-headers.mjs --console <dist> --super-admin <dist> --out <dir>');
    out[key] = argv[i + 1];
  }
  for (const k of ['console', 'super-admin', 'out']) if (!out[k]) fail(`missing --${k}`);
  return out;
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const a = args(argv);
  const consoleHtml = readFileSync(join(a.console, 'index.html'), 'utf8');
  const superAdminHtml = readFileSync(join(a['super-admin'], 'index.html'), 'utf8');
  if (scriptHashes(consoleHtml).length === 0 || scriptHashes(superAdminHtml).length === 0) {
    // Both builds inline the theme pre-paint script; its absence means the wrong file was read.
    fail('an index.html has no inline script: expected the theme pre-paint script');
  }
  mkdirSync(a.out, { recursive: true });
  writeFileSync(join(a.out, 'console-headers.conf'), snippet(consolePolicy(consoleHtml, env), PERMISSIONS.console));
  writeFileSync(join(a.out, 'super-admin-headers.conf'), snippet(superAdminPolicy(superAdminHtml), PERMISSIONS.superAdmin));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
