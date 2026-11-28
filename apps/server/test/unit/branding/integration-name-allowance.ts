/**
 * B17 as amended 2026-11-28 (Manas): MagickVoice may be named as an integration and as a
 * dependency. The brand guards take out exactly these forms before they look for the name, and
 * nothing else:
 *
 *  - the name written as one word in one of three casings, alone or inside an identifier, a
 *    file name or a config key: `MagickVoice` (copy, types), `magickvoice` (the provider code,
 *    file names, config keys), `MAGICKVOICE` (constants, env names);
 *  - the SDK package, `@magickvoice/sdk` (with a version, as a manifest writes it);
 *  - the public v1 API host, `https://api.magickvoice.com` (bare or with `https://`, optionally
 *    followed by an `/integrations/v1` path).
 *
 * Still refused: any other spacing, joining or casing of the name (`Magick Voice`,
 * `magick-voice`, `magickVoice`, the "magic voice" spellings), every other URL, host, subdomain
 * or address at a domain of that name, any other package of that scope, and repository-shaped
 * names (`<name>-core`, `<name>-master`, `<name>-comms`, a code host's path).
 *
 * Copied, not shared, into the console's and the shared UI package's guards: the apps and the
 * packages share no test helpers. Keep the copies the same.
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
