/**
 * The parent product's name in any spacing or case, and its domains (decision B17).
 *
 * Assembled from parts so this file — and every test that imports it to assert
 * the name is absent — does not itself spell the name the repository-wide
 * self-containment guard (`apps/server/test/unit/branding/no-external-references.test.ts`)
 * forbids.
 */
export const PARENT_BRAND = new RegExp(['mag', 'ick?', '[\\s_-]?', 'voi', 'ce'].join(''), 'i');

/**
 * B17 as amended 2026-11-28 (Manas): MagickVoice may be named as an integration and as a
 * dependency (Settings › Integrations). The guard masks exactly these forms before it looks,
 * and nothing else: the name as one word in the casings `MagickVoice`, `magickvoice` and
 * `MAGICKVOICE` (alone or inside an identifier, file name or config key), the SDK package
 * `@magickvoice/sdk`, and the public v1 API host `https://api.magickvoice.com` (optionally with an
 * `/integrations/v1` path). Every other spelling, casing, URL, host, address, package of that
 * scope or repository-shaped name is still refused.
 *
 * A copy of `apps/server/test/unit/branding/integration-name-allowance.ts` (the apps share no
 * test helpers): keep the copies the same.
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
export function maskAllowedIntegrationNames(line: string): string {
  return line.replace(TOKEN, (token) => (allowedToken(token) ? token.replace(NAME, '#') : token));
}

/** Forms the amendment allows: the guards must pass each of them. */
export const ALLOWED_INTEGRATION_NAME_SAMPLES: readonly string[] = [
  'Connect your MagickVoice account.',
  "provider: 'magickvoice'",
  "import { createMagickVoiceFetchTransport } from './magickvoice-fetch-transport.js';",
  'export const MAGICKVOICE_API_ERROR_CODES = [',
  'AGENCY_MAGICKVOICE_BASE_URL=https://api.magickvoice.com',
  'config.agency.magickvoice.baseUrl',
  "import { Client } from '@magickvoice/sdk';",
  '"@magickvoice/sdk": "^1.2.0"',
  'GET https://api.magickvoice.com/integrations/v1/me',
  'type MagickVoiceErrorCode = string;',
];

/** Forms that stay forbidden: the guards must still fail on each of them. */
export const REFUSED_INTEGRATION_NAME_SAMPLES: readonly string[] = [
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
