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
 *  (b) each in-repo name in its exact full form, listed below by kind:
 *      - {@link ALLOWED_CODE_IDENTIFIERS}: code and env names, each a whole token (a property
 *        read after it, `MAGICKVOICE_KEY_PATTERN.test`, is code; `NAME://` is not);
 *      - {@link ALLOWED_FILE_NAMES}: file names with their extension, in any directory, followed
 *        by nothing that continues a name or a path;
 *      - {@link ALLOWED_CONFIG_PATHS}: the config block's path, `agency.magickvoice`, bare or with
 *        one of its three keys (or `.*`), and nothing after;
 *      - {@link ALLOWED_ROUTE_PATHS}: the link's routes, `integrations/magickvoice` and its
 *        `/verify`, `/rotate`, `/connections`, `/templates`, `/signing-secret`, `/automations` and
 *        `/automations/:id` (the parameter by that name, or the route tables' `:_`), and nothing
 *        after (no `/..`, no other segment, no real id);
 *      - the webhook receiver's route (MV111), `webhooks/magickvoice` followed by nothing, by
 *        `/:linkId` (or the route tables' `/:_`), or by one lowercase UUID, and nothing after ({@link WEBHOOK_ROUTE});
 *      - {@link ALLOWED_CONFIG_KEYS}: the block's key in code, `magickvoice:` only where it opens
 *        the block's object (`magickvoice: {`) or its schema (`magickvoice: magickvoiceSchema.default({})`);
 *  (c) the SDK's name from before it was published, `@magickvoice/sdk` (optionally `/testing`).
 *      The package is `@magick-comms/sdk` (amended 2026-12-24, MV171), which does not hold the name
 *      and so needs no mask; the server's `no-external-references` guard refuses every other
 *      package of its scope;
 *  (d) the public v1 API host, `https://appi.magickvoice.com` or `appi.magickvoice.com`, optionally
 *      followed by `/integrations/v1` and then optionally `/me`, and nothing more.
 *
 * Every other spelling, casing, URL, host, path, address or package of that name is refused.
 * Add a name here deliberately, in its exact form, with a refused sample beside it when the
 * form could be stretched.
 */

/** (b) Code and env names, each a whole token. */
const ALLOWED_CODE_IDENTIFIERS = [
  'AGENCY_MAGICKVOICE_BASE_URL',
  'AGENCY_MAGICKVOICE_TIMEOUT_MS',
  'AGENCY_MAGICKVOICE_READ_TIMEOUT_MS',
  'AGENCY_MAGICKVOICE_TRANSPORT',
  'AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL',
  'AGENCY_MAGICKVOICE_*',
  'MAGICKVOICE_API_ERROR_CODES',
  'MAGICKVOICE_CLIENT_ERROR_CODES',
  'MAGICKVOICE_ERROR_TABLE',
  'MAGICKVOICE_SCOPES',
  'MAGICKVOICE_KEY_PATTERN',
  'MAGICKVOICE_KEY_SHAPE_MESSAGE',
  'MAGICKVOICE_KEY_PREFIX_LENGTH',
  'MAGICKVOICE_PROVIDER',
  'MAGICKVOICE_DEFAULT_BASE_URL',
  'MagickVoiceErrorCode',
  'MagickVoiceApiErrorCode',
  'MagickVoiceClientErrorCode',
  'MagickVoiceScope',
  'MagickVoiceFetchTransportOptions',
  // The SDK's own error class (MV171).
  'MagickVoiceError',
  'createMagickVoiceFetchTransport',
  'magickvoiceSchema',
  'magickvoice_account_id',
  'integration-magickvoice',
];

/** (b) File names, with their extension. */
const ALLOWED_FILE_NAMES = [
  'magickvoice-fetch-transport.ts',
  'magickvoice-fetch-transport.js',
  'magickvoice-fetch-transport.test.ts',
  'magickvoice-config.test.ts',
];

/** (b) The config block's path, bare or with one of its keys. */
const ALLOWED_CONFIG_PATHS = [
  'agency.magickvoice.baseUrl',
  'agency.magickvoice.timeoutMs',
  'agency.magickvoice.transport',
  'agency.magickvoice.webhookBaseUrl',
  'agency.magickvoice.*',
  'agency.magickvoice',
];

/** (b) The link's routes. */
const ALLOWED_ROUTE_PATHS = [
  'integrations/magickvoice/verify',
  'integrations/magickvoice/rotate',
  // The rule editor's live reads of the linked account (MV77).
  'integrations/magickvoice/connections',
  'integrations/magickvoice/templates',
  // The link's signing secret (MV108).
  'integrations/magickvoice/signing-secret',
  // The rule editor's automation picker (MV140).
  'integrations/magickvoice/automations/:id',
  'integrations/magickvoice/automations/:_',
  'integrations/magickvoice/automations',
  'integrations/magickvoice',
];

/** (b) The block's key in code, only where it opens the block. */
const ALLOWED_CONFIG_KEYS = [
  'magickvoice: {',
  'magickvoice: magickvoiceSchema.default({})',
];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const alternation = (list) => [...list].sort((a, b) => b.length - a.length).map(esc).join('|');

/** Nothing that continues a name, a path or a host: no letter, digit, `_`, `/`, `:`, `@`, `-`, nor `.`/`-` and an alphanumeric. */
const ENDS = '(?![\\w/:@-]|[.-][A-Za-z0-9*])';

const HOST = /(?<![\w.@/:-])(?:https:\/\/)?appi\.magickvoice\.com(?:\/integrations\/v1(?:\/me)?)?(?![\w/:@-]|\.[A-Za-z0-9])/g;
const SDK = /(?<![\w.@/:-])@magickvoice\/sdk(?:\/testing)?(?![\w/:@-]|\.[A-Za-z0-9])/g;
const CODE = new RegExp(`(?<![\\w-])(?:${alternation(ALLOWED_CODE_IDENTIFIERS)})(?![\\w-]|:\\/\\/)`, 'g');
const FILES = new RegExp(`(?<![\\w.@:-])(?:${alternation(ALLOWED_FILE_NAMES)})${ENDS}`, 'g');
const CONFIG_PATHS = new RegExp(`(?<![\\w-])(?:${alternation(ALLOWED_CONFIG_PATHS)})${ENDS}`, 'g');
const ROUTES = new RegExp(`(?<![\\w.@:-])(?:${alternation(ALLOWED_ROUTE_PATHS)})${ENDS}`, 'g');
const CONFIG_KEYS = new RegExp(`(?<![\\w.@/:-])(?:${alternation(ALLOWED_CONFIG_KEYS)})`, 'g');
/** The webhook receiver's route (MV111): bare, with its `:linkId` parameter, or with one lowercase UUID. */
const WEBHOOK_ROUTE = new RegExp(
  `(?<![\\w.@:-])webhooks/magickvoice(?:/(?::linkId|:_|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?${ENDS}`, 'g');
const BARE = /(?<![\w.@/:-])(?:MagickVoice|magickvoice|MAGICKVOICE)(?![\w/:@]|[.-][A-Za-z0-9])/g;

const mask = (m) => '#'.repeat(m.length);

/**
 * The line with every allowed mention masked, so the product-name pattern still sees whatever
 * else the line says, a refused spelling beside an allowed one included.
 */
export function maskAllowedIntegrationNames(line) {
  return line
    .replace(HOST, mask)
    .replace(SDK, mask)
    .replace(CONFIG_KEYS, mask)
    .replace(FILES, mask)
    .replace(ROUTES, mask)
    .replace(WEBHOOK_ROUTE, mask)
    .replace(CONFIG_PATHS, mask)
    .replace(CODE, mask)
    .replace(BARE, mask);
}

/** Forms the amendment allows: every guard must pass each of them. */
export const ALLOWED_INTEGRATION_NAME_SAMPLES = [
  'Connect your MagickVoice account.',
  "provider: 'magickvoice'",
  "import { createMagickVoiceFetchTransport } from './magickvoice-fetch-transport.js';",
  'export const MAGICKVOICE_API_ERROR_CODES = [',
  'AGENCY_MAGICKVOICE_BASE_URL=https://appi.magickvoice.com',
  'config.agency.magickvoice.baseUrl',
  "import { MagickVoice, MagickVoiceError } from '@magick-comms/sdk';",
  "import { mock } from '@magick-comms/sdk/testing';",
  '"@magick-comms/sdk": "0.4.0"',
  'the SDK, once `@magickvoice/sdk`',
  'GET https://appi.magickvoice.com/integrations/v1/me',
  'the host appi.magickvoice.com/integrations/v1, nothing else',
  'type MagickVoiceErrorCode = string;',
  'POST /proxy/agency/integrations/magickvoice/verify',
  'GET /proxy/agency/integrations/magickvoice/templates?language=en',
  'magickvoice: magickvoiceSchema.default({}),',
  '    magickvoice: {',
  'const mv = config.agency.magickvoice;',
  "describe('agency.magickvoice config', () => {",
  '`agency.magickvoice.*`',
  "import { x } from '../../../../src/agency/integrations/magickvoice-fetch-transport.js';",
  '| `apps/server/test/unit/config/magickvoice-config.test.ts` |',
  "const LINK = `${API_BASE}/proxy/agency/integrations/magickvoice`;",
  "const PATH = '/integrations/magickvoice';",
  'MAGICKVOICE_KEY_PATTERN.test(apiKey)',
  '(`AGENCY_MAGICKVOICE_*`, MV18)',
  'data-testid="integration-magickvoice"',
  'PUT /proxy/agency/integrations/magickvoice/signing-secret',
  'POST /api/v1/webhooks/magickvoice/:linkId',
  "['POST /api/v1/webhooks/magickvoice/:_', 'the route table']",
  'https://agency.example.com/api/v1/webhooks/magickvoice/0b7e1f2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b',
  'AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL=https://agency.example.com',
  'config.agency.magickvoice.webhookBaseUrl',
  'GET /proxy/agency/integrations/magickvoice/automations',
  'GET /proxy/agency/integrations/magickvoice/automations/:id',
  "['GET /proxy/agency/integrations/magickvoice/automations/:_', 'the route table']",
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
  'https://appi.magickvoice.com/v2/me',
  'http://appi.magickvoice.com',
  // The default before 2026-12-26: not MagickVoice's API host.
  'https://api.magickvoice.com',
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
  'appi.magickvoice.com/integrations/v1/admin/tenants',
  'https://appi.magickvoice.com/integrations/v1/me/keys',
  'MagickVoice: the internal admin',
  'MAGICKVOICE_INTERNAL_TOKEN',
  'magickvoice://evil.host/x',
  'agency.magickvoice.evil',
  'integrations/magickvoice/../../x',
  'magickvoice: the internal admin',
  'integrations/magickvoice/admin',
  'magickvoice-fetch-transport.ts.evil.com',
  'evil/magickvoice-fetch-transport/x',
  'magickvoice-fetch-transport',
  'AGENCY_MAGICKVOICE_SECRET',
  'MAGICKVOICE_PROVIDER://evil.host',
  'agency.magickvoice/x',
  'magickvoice: "https://evil.host"',
  'webhooks/magickvoice/admin',
  'webhooks/magickvoice/../x',
  'webhooks/magickvoice/0b7e1f2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b/x',
  'integrations/magickvoice/signing-secret/x',
  'agency.magickvoice.webhookBaseUrl.evil',
  'integrations/magickvoice/automations/auto_123',
  'integrations/magickvoice/automations/:id/runs',
  'integrations/magickvoice/automations/../x',
];
