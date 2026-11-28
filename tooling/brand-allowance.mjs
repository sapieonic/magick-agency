/**
 * B17 as amended 2026-11-28 (Manas): MagickVoice may be named as an integration and as a
 * dependency. The ONE statement of what the brand guards let through, imported by all three:
 * `apps/server/test/unit/branding/{no-parent-brand,no-external-references}.test.ts`,
 * `apps/console/src/__tests__/branding/noParentBrand.test.ts` and
 * `packages/web-ui/test/noParentBrand.test.ts`.
 *
 * Exactly these forms are masked before a guard looks for the name, and nothing else:
 *
 *  (a) the bare name as one whole word in its three casings (`MagickVoice`, `magickvoice`,
 *      `MAGICKVOICE`), not joined to anything before it (a letter, digit, `_`, `-`, `.`, `/`, `@`
 *      or `:`) and not followed by `/`, `:`, `@`, a letter, digit or `_`, or `.` / `-` and a
 *      letter or digit: so `MagickVoice.` ends a sentence, but `magickvoice.tech`,
 *      `magickvoice-api` and `magickvoice/docs` are refused;
 *  (b) the in-repo identifiers, file names and config keys listed in {@link ALLOWED_IDENTIFIERS},
 *      each as a whole token (nothing joined before or after it but `.`, `/` or punctuation);
 *  (c) the SDK package, `@magickvoice/sdk` (optionally `/testing`);
 *  (d) the public v1 API host, `https://api.magickvoice.com` or `api.magickvoice.com`, optionally
 *      followed by `/integrations/v1` and then optionally `/me`, and nothing more.
 *
 * Every other spelling, casing, URL, host, path, address or package of that name is refused.
 */

/** (b) The identifiers, file names and config keys the repository uses. Add a name here deliberately. */
export const ALLOWED_IDENTIFIERS = [
  'AGENCY_MAGICKVOICE_BASE_URL',
  'AGENCY_MAGICKVOICE_TIMEOUT_MS',
  'AGENCY_MAGICKVOICE_TRANSPORT',
  'AGENCY_MAGICKVOICE_',
  'MAGICKVOICE_API_ERROR_CODES',
  'MAGICKVOICE_CLIENT_ERROR_CODES',
  'MAGICKVOICE_SCOPES',
  'MAGICKVOICE_KEY_PATTERN',
  'MAGICKVOICE_KEY_PREFIX_LENGTH',
  'MAGICKVOICE_PROVIDER',
  'MAGICKVOICE_DEFAULT_BASE_URL',
  'MagickVoiceErrorCode',
  'MagickVoiceApiErrorCode',
  'MagickVoiceClientErrorCode',
  'MagickVoiceScope',
  'MagickVoiceFetchTransportOptions',
  'createMagickVoiceFetchTransport',
  'magickvoice-fetch-transport',
  'magickvoice-config',
  'magickvoiceSchema',
  'magickvoice_account_id',
  'integration-magickvoice',
  'agency.magickvoice',
  'magickvoice:',
  'integrations/magickvoice/verify',
  'integrations/magickvoice/rotate',
  'integrations/magickvoice',
];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

const HOST = /(?<![\w.@/:-])(?:https:\/\/)?api\.magickvoice\.com(?:\/integrations\/v1(?:\/me)?)?(?![\w/:@-]|\.[A-Za-z0-9])/g;
const SDK = /(?<![\w.@/:-])@magickvoice\/sdk(?:\/testing)?(?![\w/:@-]|\.[A-Za-z0-9])/g;
const IDENTIFIER = new RegExp(
  `(?<![\\w-])(?:${[...ALLOWED_IDENTIFIERS].sort((a, b) => b.length - a.length).map(esc).join('|')})(?![\\w-])`,
  'g',
);
const BARE = /(?<![\w.@/:-])(?:MagickVoice|magickvoice|MAGICKVOICE)(?![\w/:@]|[.-][A-Za-z0-9])/g;

const mask = (m) => '#'.repeat(m.length);

/**
 * The line with every allowed mention masked, so the product-name pattern still sees whatever
 * else the line says, a refused spelling beside an allowed one included.
 */
export function maskAllowedIntegrationNames(line) {
  return line.replace(HOST, mask).replace(SDK, mask).replace(IDENTIFIER, mask).replace(BARE, mask);
}

/** Forms the amendment allows: every guard must pass each of them. */
export const ALLOWED_INTEGRATION_NAME_SAMPLES = [
  'Connect your MagickVoice account.',
  "provider: 'magickvoice'",
  "import { createMagickVoiceFetchTransport } from './magickvoice-fetch-transport.js';",
  'export const MAGICKVOICE_API_ERROR_CODES = [',
  'AGENCY_MAGICKVOICE_BASE_URL=https://api.magickvoice.com',
  'config.agency.magickvoice.baseUrl',
  "import { Client } from '@magickvoice/sdk';",
  "import { mock } from '@magickvoice/sdk/testing';",
  '"@magickvoice/sdk": "^1.2.0"',
  'GET https://api.magickvoice.com/integrations/v1/me',
  'the host api.magickvoice.com/integrations/v1, nothing else',
  'type MagickVoiceErrorCode = string;',
  'POST /proxy/agency/integrations/magickvoice/verify',
  'magickvoice: magickvoiceSchema.default({}),',
];

/** Forms that stay forbidden: every guard must still fail on each of them. */
export const REFUSED_INTEGRATION_NAME_SAMPLES = [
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
  '@magickvoice/sdk-internal',
  'magickvoice-core/src/x.ts',
  'github.com/magickvoice/sdk',
  'url(https://cdn.magickvoice.com/a.png)',
  'MagickVoice and Magick Voice',
  '../magickvoice/apps/server/src/x.ts',
  'magickvoice/docs/architecture.md',
  'staging.magickvoice.tech',
  'magickvoice.xyz/admin',
  'magickvoice.local:3000/v1',
  'magickvoice-api',
  'api.magickvoice.com/integrations/v1/admin/tenants',
  'https://api.magickvoice.com/integrations/v1/me/keys',
  'MagickVoice: the internal admin',
  'MAGICKVOICE_INTERNAL_TOKEN',
];
