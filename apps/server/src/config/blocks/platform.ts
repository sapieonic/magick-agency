import { z } from 'zod';
import { AGENCY_PLATFORM_CALLING_CEILING } from '@magick-agency/contracts/agency';
import { blankAsUnset, envBoolean, type Env } from '../env.js';
import { DEFAULT_RATE_LIMIT_USER_MAX } from '../../api/middleware/rate-limit-defaults.js';
import { APNS_ENVIRONMENTS, parseApnsKey, parseFcmServiceAccount } from '../../notifications/push/credentials.js';
import { DEFAULT_BRAND_ACCENT } from '../../notifications/templates/invite-email.layout.js';

/**
 * Platform config: identity, tenancy, invites, super-admin, notifications.
 *
 *  - `firebase` is OPTIONAL: a minimal env (DATABASE_URL + REDIS_URL) must parse, so a
 *    missing block must not fail the schema; instead `startPlatform` refuses to boot in
 *    production without it, and outside production every Firebase verify fails closed
 *    (401). Only the project id is read: token verification needs no service account.
 *  - `consoleBaseUrl` (`CONSOLE_BASE_URL`): the console origin invite links point at.
 *  - `userRateLimit` (`RATE_LIMIT_USER_MAX`): the per-USER bucket the session middleware
 *    charges once it has verified who is calling. It keys on identity, which is platform's;
 *    the IP buckets (`rateLimit`, `RATE_LIMIT_MAX`, `RATE_LIMIT_IP_AUTH_MAX`, …) live in the
 *    voice block. Same window as those (`RATE_LIMIT_WINDOW`).
 *  - `mobile` (`MOBILE_*`): the mobile app's version gate, served by `GET /client-config`.
 *  - `push` (`PUSH_*`): the carriers that ring an away agent's phone (Mode B; `docs/seams.md`
 *    §3.6): `fcm` (Android) and `apns` (iOS VoIP), each present only when its keys are set and
 *    parsed into keys at load, so a broken credential fails boot, not the first ring.
 *  - `sessions` (`AUTH_SESSION_MAX_AGE_HOURS`, `FIREBASE_AUTH_EMULATOR_HOST`): the server's own
 *    session rules (SEC20, SEC24); see the schema.
 *  - `auditNumberHashSecret` (`AUDIT_NUMBER_HASH_SECRET`, docs/security.md SEC102): the HMAC key
 *    an audit row's customer number is hashed with (a DNC removal, an erasure), so a later
 *    complaint can be matched without the trail storing the number. Optional in the schema, as
 *    `firebase` is; the platform plugin refuses to boot in production without it, and outside
 *    production a fixed development key is used (`audit/number-hash.ts`). Never rotate it: a new
 *    key cannot match the hashes written under the old one.
 *  - `phoneSignIn` (`PHONE_SIGN_IN_*`, docs/mobile-number-sign-in.md): agents who sign in with a
 *    mobile number instead of an email address. Off by default.
 *  - There are no peer-service, encryption, service-token, webhook, LLM, scheduler, SQS or
 *    credit blocks (no peer service, no API keys, no credits).
 */

const firebaseSchema = z.object({
  projectId: z.string(),
  authEmulatorHost: z.string().optional(),
});

/**
 * `sessions`: what the server enforces on a signed-in person's Firebase ID token beyond its
 * signature and expiry (docs/security.md §2).
 *
 *  - `maxAgeHours` (`AUTH_SESSION_MAX_AGE_HOURS`, default 720 = 30 days, 1–8760): a token whose
 *    sign-in (`auth_time`) is older is refused 401 `session_too_old` (SEC24). Longer than the
 *    console's own 6 h cap on purpose: the console signs itself out first, and the agent app,
 *    which stays signed in on a phone with no cap of its own, is sent back to sign-in once a
 *    month rather than once a shift.
 *  - `firebaseAuthEmulatorHost` (`FIREBASE_AUTH_EMULATOR_HOST`), read whether or not the
 *    `firebase` block is on, because firebase-admin reads it from the environment itself: with it
 *    set, ID tokens are accepted UNSIGNED. Refused at boot when `NODE_ENV=production` (SEC20).
 *  - `production`: set by the env reader when `NODE_ENV=production`.
 */
export const SESSION_MAX_AGE_HOURS_DEFAULT = 720;
const sessionsSchema = z.object({
  maxAgeHours: z.preprocess(blankAsUnset, z.coerce.number().int().min(1).max(8760).default(SESSION_MAX_AGE_HOURS_DEFAULT)),
  firebaseAuthEmulatorHost: z.preprocess(blankAsUnset, z.string().optional()),
  production: z.boolean().default(false),
}).superRefine((data, ctx) => {
  if (data.production && data.firebaseAuthEmulatorHost !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['firebaseAuthEmulatorHost'],
      message: FIREBASE_EMULATOR_IN_PRODUCTION_MESSAGE,
    });
  }
});

/** The refusal's words, shared by the config check and the runtime check in `auth/firebase.ts` (SEC20). */
export const FIREBASE_EMULATOR_IN_PRODUCTION_MESSAGE =
  'FIREBASE_AUTH_EMULATOR_HOST is set with NODE_ENV=production: firebase-admin would then accept '
  + 'unsigned sign-in tokens, so anyone could sign in as anyone. It is for tests and the e2e stack '
  + 'only; unset it in production (SEC20)';

/** A country calling code, as the lists of them in the environment hold one. */
const CALLING_CODE = /^[1-9]\d{0,2}$/;
/** `91, +971` as `['91', '971']`, each once. Not checked: each list words its own refusal. */
const splitCallingCodes = (raw: string): string[] =>
  [...new Set(raw.split(',').map((c) => c.trim().replace(/^\+/, '')))];

/**
 * `phoneSignIn`: agents invited by, and signing in with, a mobile number
 * (docs/mobile-number-sign-in.md MN9, MN10, MN12). Firebase sends and checks the codes; this server
 * sends no SMS.
 *
 *  - `enabled` (`PHONE_SIGN_IN_ENABLED`, default off): turn it on only after the Firebase project is
 *    set up (DEPLOYMENT.md 8.10). Off, no new invitation goes to a number and clients hide the
 *    option, so people who have only a number are locked out once their current sign-in ends.
 *  - `callingCodes` (`PHONE_SIGN_IN_CALLING_CODES`, comma separated, default `91`): the countries a
 *    number may belong to. Keep it the same as Firebase's SMS region policy.
 *  - `invitesPerDay` (`PHONE_SIGN_IN_INVITES_PER_DAY`, default 200): one organisation's invitations
 *    to mobile numbers in any 24 hours, resends included.
 *  - `pauseAfterDays` (`PHONE_SIGN_IN_PAUSE_AFTER_DAYS`, default 60, at most 85): a seat whose person
 *    has not proved their number for this long is paused. Under 90 because a mobile operator may give
 *    a disconnected number to somebody else after 90 days. It must be longer than a sign-in lasts
 *    (`sessions.maxAgeHours`), or somebody still working would be paused (checked below).
 */
const phoneSignInSchema = z.object({
  enabled: envBoolean.default(false),
  callingCodes: z.preprocess(
    (v) => (typeof v === 'string' ? splitCallingCodes(v).filter(Boolean) : v),
    z.array(z.string().regex(CALLING_CODE, 'PHONE_SIGN_IN_CALLING_CODES must be calling codes such as 91,971'))
      .min(1)
      .default(['91']),
  ),
  invitesPerDay: z.coerce.number().int().min(1).max(10_000).default(200),
  pauseAfterDays: z.coerce.number().int().min(2).max(85).default(60),
  /** `AUTH_SESSION_MAX_AGE_HOURS` again, only for the check below. */
  sessionMaxAgeHours: z.coerce.number().default(SESSION_MAX_AGE_HOURS_DEFAULT),
}).superRefine((data, ctx) => {
  // Only while it is on: a server that has never used it must not be stopped by a long session age.
  if (data.enabled && data.pauseAfterDays * 24 <= data.sessionMaxAgeHours) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['pauseAfterDays'],
      message:
        'PHONE_SIGN_IN_PAUSE_AFTER_DAYS must be longer than AUTH_SESSION_MAX_AGE_HOURS: an agent still '
        + 'signed in would have their access paused while working (MN12)',
    });
  }
});

/** The block's defaults, for a process that never configures it (route tests). */
export const PHONE_SIGN_IN_DEFAULTS = phoneSignInSchema.parse({});

const superAdminSchema = z.object({
  jwtSecret: z.string().min(16, 'SUPER_ADMIN_JWT_SECRET must be at least 16 characters'),
}).optional();

const mailjetSchema = z.object({
  apiKey: z.string(),
  apiSecret: z.string(),
  fromEmail: z.string().email().default('noreply@sapionic.ai'),
  fromName: z.string().default('Magick Agency'),
});

/**
 * `.default({})`, not `.optional()`, so the template renderer reads defaults without a
 * second copy.
 */
const brandSchema = z.object({
  /**
   * `PLATFORM_BRAND_NAME`. Composed into the product noun by `agencyProductName`
   * ("Magick Agency Dialer" for the default). Default `Magick Agency` (decision B17).
   */
  name: z.string().min(1).default('Magick Agency'),
  /**
   * `PLATFORM_BRAND_ACCENT`. Validated as a hex triplet: it goes straight into an
   * inline `style` attribute AND a `bgcolor` of mail sent outside the tenant. Defaults to
   * `DEFAULT_BRAND_ACCENT`, the one place the mail accent is written (it follows the default
   * palette's light `accent-fill` by hand).
   */
  accent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'PLATFORM_BRAND_ACCENT must be a #RRGGBB hex colour')
    .default(DEFAULT_BRAND_ACCENT),
  /** `PLATFORM_BRAND_LOGO_URL`. Optional — a wrong logo is worse than none. */
  logoUrl: z.string().url().optional(),
});

/** The ONLY place the seven days is written. */
const invitesSchema = z.object({
  tokenTtlDays: z.coerce.number().int().min(1).max(90).default(7),
});

/** Defaults OFF: enabling the in-process cache is a deliberate rollout step. */
const localCacheSchema = z.object({
  enabled: envBoolean.default(false),
  ttlMs: z.coerce.number().int().positive().max(60_000).default(5_000),
  maxEntries: z.coerce.number().int().positive().max(200_000).default(10_000),
});

/**
 * Runtime maintenance of the two monthly-partitioned audit tables
 * (`audit/audit-partition-maintenance.ts`). The baseline creates partitions
 * 2026-01..2027-12 only. `retentionDays` defaults to the production retention policy
 * (85 days), with a floor of 30.
 */
const auditPartitionsSchema = z.object({
  enabled: envBoolean.default(true),
  retentionDays: z.coerce.number().int().min(30).default(85),
  monthsAhead: z.coerce.number().int().min(1).max(24).default(3),
  intervalMs: z.coerce.number().int().min(60_000).default(24 * 60 * 60 * 1000),
});

/**
 * Decision Q9 (amended 2026-11-01): one bucket per verified user, so agents behind one
 * carrier-grade NAT each get their own budget. 600/min is 10 requests a second sustained:
 * a supervisor on the campaigns home with ~40 active campaigns in two tabs, far above an
 * agent's traffic (a station's pings ride the socket, not HTTP). Sizing:
 * `api/middleware/rate-limit-defaults.ts`.
 */
const userRateLimitSchema = z.object({
  max: z.coerce.number().int().min(1).default(DEFAULT_RATE_LIMIT_USER_MAX),
});

/**
 * `MAJOR.MINOR.PATCH`, the core of semver without prerelease or build. A store version has
 * neither, and leaving them out keeps the app's comparison three integers.
 */
const CORE_SEMVER = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

/** Compares two {@link CORE_SEMVER} strings; only call with values that matched it. */
function compareCoreSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const httpsUrl = (name: string) => z
  .string()
  .url(`${name} must be a URL`)
  .refine((v) => v.startsWith('https://'), `${name} must be an https:// URL`);

/** The mobile app's version gate (`GET /client-config`, `ClientConfigResponse`). */
const mobileSchema = z.object({
  minSupportedVersion: z.string()
    .regex(CORE_SEMVER, 'MOBILE_MIN_SUPPORTED_VERSION must be MAJOR.MINOR.PATCH')
    .default('0.1.0'),
  latestVersion: z.string()
    .regex(CORE_SEMVER, 'MOBILE_LATEST_VERSION must be MAJOR.MINOR.PATCH')
    .default('0.1.0'),
  iosStoreUrl: httpsUrl('MOBILE_IOS_STORE_URL').optional(),
  androidStoreUrl: httpsUrl('MOBILE_ANDROID_STORE_URL').optional(),
}).superRefine((data, ctx) => {
  // Runs on a DIRTY result too (a field above may have failed), so compare only two
  // values that both parsed: `compareCoreSemver` assumes the shape.
  if (!CORE_SEMVER.test(data.minSupportedVersion) || !CORE_SEMVER.test(data.latestVersion)) return;
  if (compareCoreSemver(data.minSupportedVersion, data.latestVersion) > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['minSupportedVersion'],
      message: 'MOBILE_MIN_SUPPORTED_VERSION must not be newer than MOBILE_LATEST_VERSION: every installed app would be told to update to a version that does not exist',
    });
  }
});

/**
 * `PUSH_FCM_SERVICE_ACCOUNT_JSON_B64`: the base64 of a service account key file of the Firebase
 * project the Android app is built for (it needs `cloudmessaging.messages.create`). Parsed to its
 * project id, client email and RSA key; nothing else of the file is kept.
 */
const pushFcmSchema = z.object({ serviceAccountJsonB64: z.string() }).transform((v, ctx) => {
  const parsed = parseFcmServiceAccount(v.serviceAccountJsonB64);
  if (parsed.ok) return parsed.value;
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['serviceAccountJsonB64'], message: parsed.message });
  return z.NEVER;
});

/** Apple's key and team ids: ten upper-case letters and digits. */
const APPLE_ID = /^[A-Z0-9]{10}$/;
const apnsRequired = (name: string) => ({ required_error: `${name} is required when any PUSH_APNS_* key is set` });

/**
 * `PUSH_APNS_*`: all five or none. The key is the team's APNs auth key (`.p8`, base64), named by
 * its key id; `PUSH_APNS_ENV` picks the APNs a token belongs to and has no default, because a
 * debug build's token sent to production is refused `BadDeviceToken`, which revokes the device.
 */
const pushApnsSchema = z.object({
  keyP8B64: z.string(apnsRequired('PUSH_APNS_KEY_P8_B64')).transform((raw, ctx) => {
    const parsed = parseApnsKey(raw);
    if (parsed.ok) return parsed.value;
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: parsed.message });
    return z.NEVER;
  }),
  keyId: z.string(apnsRequired('PUSH_APNS_KEY_ID'))
    .regex(APPLE_ID, 'PUSH_APNS_KEY_ID must be the 10-character key id of the .p8 key'),
  teamId: z.string(apnsRequired('PUSH_APNS_TEAM_ID'))
    .regex(APPLE_ID, 'PUSH_APNS_TEAM_ID must be the 10-character Apple team id'),
  bundleId: z.string(apnsRequired('PUSH_APNS_BUNDLE_ID'))
    .regex(/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/, 'PUSH_APNS_BUNDLE_ID must be the app\'s bundle id (reverse DNS)')
    .refine((v) => !v.endsWith('.voip'), 'PUSH_APNS_BUNDLE_ID is the bundle id without .voip (the VoIP topic adds it)'),
  env: z.enum(APNS_ENVIRONMENTS, {
    errorMap: () => ({ message: 'PUSH_APNS_ENV must be sandbox or production (required when any PUSH_APNS_* key is set)' }),
  }),
}).transform(({ keyP8B64, ...rest }) => ({ key: keyP8B64, ...rest }));

const pushSchema = z.object({
  fcm: pushFcmSchema.optional(),
  apns: pushApnsSchema.optional(),
});

/**
 * `dialling` (docs/security.md SEC12, SEC14): the platform's defaults for a tenant whose
 * dialling policy (`tenant_dialling_policy`, a super admin's) leaves a column unset.
 *
 *  - `ceiling` (`DIALLING_DEFAULT_CEILING`, default `08:00-19:00`, SEC-B): the calling ceiling,
 *    `HH:MM-HH:MM`, start before end (`24:00` a lawful end). In production it may narrow the
 *    8 AM–7 PM ceiling, never widen it: a wider value is refused at load, so only a super admin's
 *    per-tenant setting, which is audited, can widen it for a tenant, and only up to the absolute
 *    bound, 8 AM–9 PM (`AGENCY_ABSOLUTE_CALLING_BOUND`, SEC19a).
 *  - `callingCodes` (`DIALLING_DEFAULT_CALLING_CODES`, default the home code,
 *    `DEFAULT_PHONE_COUNTRY_CODE` else `91`): the country calling codes calls may go to, comma
 *    separated digits, or `*` for any. `*` is refused in production: it is for tests and dev
 *    machines that dial other countries' test numbers. The built-in block (SEC15) applies to `*`
 *    too.
 *  - `production`: set by the env reader when `NODE_ENV=production`.
 */
const DIALLING_PLATFORM_CEILING = AGENCY_PLATFORM_CALLING_CEILING;

function minutesOf(hhmm: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h === 24 && mi === 0) return 1440;
  return h <= 23 && mi <= 59 ? h * 60 + mi : null;
}

const diallingSchema = z.object({
  ceiling: z.preprocess(blankAsUnset, z.string().default(`${DIALLING_PLATFORM_CEILING.start}-${DIALLING_PLATFORM_CEILING.end}`)),
  callingCodes: z.preprocess(blankAsUnset, z.string().default('91')),
  production: z.boolean().default(false),
}).transform((data, ctx) => {
  const parts = /^\s*(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})\s*$/.exec(data.ceiling);
  const start = parts ? minutesOf(parts[1]!) : null;
  const end = parts ? minutesOf(parts[2]!) : null;
  if (!parts || start === null || end === null || start >= end) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['ceiling'], message: 'DIALLING_DEFAULT_CEILING must be HH:MM-HH:MM with the start before the end, e.g. 08:00-19:00' });
    return z.NEVER;
  }
  if (data.production && (start < minutesOf(DIALLING_PLATFORM_CEILING.start)! || end > minutesOf(DIALLING_PLATFORM_CEILING.end)!)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['ceiling'],
      message: 'DIALLING_DEFAULT_CEILING may not widen 08:00-19:00 in production (SEC-B). A wider ceiling is set per tenant by a super admin (Dialling tab), up to 08:00-21:00 (SEC19a)',
    });
    return z.NEVER;
  }
  const raw = data.callingCodes.trim();
  let callingCodes: string[] | '*';
  if (raw === '*') {
    if (data.production) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['callingCodes'], message: 'DIALLING_DEFAULT_CALLING_CODES=* is for tests and dev machines; list the codes in production' });
      return z.NEVER;
    }
    callingCodes = '*';
  } else {
    const codes = splitCallingCodes(raw);
    if (codes.length === 0 || codes.some((c) => !CALLING_CODE.test(c))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['callingCodes'], message: 'DIALLING_DEFAULT_CALLING_CODES must be country calling codes, comma separated (e.g. 91 or 91,44), or *' });
      return z.NEVER;
    }
    callingCodes = codes;
  }
  return { ceiling: { start: parts[1]!, end: parts[2]! }, callingCodes };
});

export const platformConfigSchema = z.object({
  firebase: firebaseSchema.optional(),
  superAdmin: superAdminSchema,
  mailjet: mailjetSchema.optional(),
  brand: brandSchema.default({}),
  invites: invitesSchema.default({}),
  localCache: localCacheSchema.default({}),
  /** `CONSOLE_BASE_URL` — the agency console origin invite links are built on. */
  consoleBaseUrl: z.string().url().optional(),
  auditPartitions: auditPartitionsSchema.default({}),
  userRateLimit: userRateLimitSchema.default({}),
  mobile: mobileSchema.default({}),
  push: pushSchema.default({}),
  dialling: diallingSchema.default({}),
  sessions: sessionsSchema.default({}),
  phoneSignIn: phoneSignInSchema.default({}),
  /** `AUDIT_NUMBER_HASH_SECRET`: at least 32 characters (SEC102). Required in production (platform plugin). */
  auditNumberHashSecret: z.string().min(32, 'AUDIT_NUMBER_HASH_SECRET must be at least 32 characters').optional(),
});

/** Drop unset values so `.default({})` blocks see an absent key, not `{ x: undefined }`. */
function compact(obj: Record<string, string | undefined>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== '') out[k] = v;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function readPlatformEnv(env: Env): Record<string, unknown> {
  return {
    // The block exists iff the project id is set.
    firebase: env['FIREBASE_PROJECT_ID']
      ? {
          projectId: env['FIREBASE_PROJECT_ID'],
          authEmulatorHost: env['FIREBASE_AUTH_EMULATOR_HOST'],
        }
      : undefined,
    superAdmin: env['SUPER_ADMIN_JWT_SECRET']
      ? { jwtSecret: env['SUPER_ADMIN_JWT_SECRET'] }
      : undefined,
    mailjet: env['MAILJET_API_KEY']
      ? {
          apiKey: env['MAILJET_API_KEY'],
          apiSecret: env['MAILJET_API_SECRET'],
          fromEmail: env['MAILJET_FROM_EMAIL'],
          fromName: env['MAILJET_FROM_NAME'],
        }
      : undefined,
    brand: compact({
      name: env['PLATFORM_BRAND_NAME'],
      accent: env['PLATFORM_BRAND_ACCENT'],
      logoUrl: env['PLATFORM_BRAND_LOGO_URL'],
    }),
    invites: compact({ tokenTtlDays: env['INVITE_TOKEN_TTL_DAYS'] }),
    localCache: compact({
      enabled: env['LOCAL_CACHE_ENABLED'],
      ttlMs: env['LOCAL_CACHE_TTL_MS'],
      maxEntries: env['LOCAL_CACHE_MAX_ENTRIES'],
    }),
    consoleBaseUrl: env['CONSOLE_BASE_URL'] || undefined,
    auditNumberHashSecret: env['AUDIT_NUMBER_HASH_SECRET'] || undefined,
    auditPartitions: compact({
      enabled: env['AUDIT_PARTITION_MAINTENANCE_ENABLED'],
      retentionDays: env['AUDIT_RETENTION_DAYS'],
      monthsAhead: env['AUDIT_PARTITION_MONTHS_AHEAD'],
      intervalMs: env['AUDIT_PARTITION_MAINTENANCE_INTERVAL_MS'],
    }),
    userRateLimit: compact({ max: env['RATE_LIMIT_USER_MAX'] }),
    mobile: compact({
      minSupportedVersion: env['MOBILE_MIN_SUPPORTED_VERSION'],
      latestVersion: env['MOBILE_LATEST_VERSION'],
      iosStoreUrl: env['MOBILE_IOS_STORE_URL'],
      androidStoreUrl: env['MOBILE_ANDROID_STORE_URL'],
    }),
    dialling: {
      ceiling: env['DIALLING_DEFAULT_CEILING'],
      callingCodes: env['DIALLING_DEFAULT_CALLING_CODES'] || env['DEFAULT_PHONE_COUNTRY_CODE']?.replace(/^\+/, '') || undefined,
      production: env['NODE_ENV'] === 'production',
    },
    sessions: {
      maxAgeHours: env['AUTH_SESSION_MAX_AGE_HOURS'],
      firebaseAuthEmulatorHost: env['FIREBASE_AUTH_EMULATOR_HOST'],
      production: env['NODE_ENV'] === 'production',
    },
    phoneSignIn: compact({
      enabled: env['PHONE_SIGN_IN_ENABLED'],
      callingCodes: env['PHONE_SIGN_IN_CALLING_CODES'],
      invitesPerDay: env['PHONE_SIGN_IN_INVITES_PER_DAY'],
      pauseAfterDays: env['PHONE_SIGN_IN_PAUSE_AFTER_DAYS'],
      sessionMaxAgeHours: env['AUTH_SESSION_MAX_AGE_HOURS'],
    }),
    push: {
      fcm: env['PUSH_FCM_SERVICE_ACCOUNT_JSON_B64']
        ? { serviceAccountJsonB64: env['PUSH_FCM_SERVICE_ACCOUNT_JSON_B64'] }
        : undefined,
      // Any one key set makes the block present, so a partial set fails naming each missing key.
      apns: compact({
        keyP8B64: env['PUSH_APNS_KEY_P8_B64'],
        keyId: env['PUSH_APNS_KEY_ID'],
        teamId: env['PUSH_APNS_TEAM_ID'],
        bundleId: env['PUSH_APNS_BUNDLE_ID'],
        env: env['PUSH_APNS_ENV'],
      }),
    },
  };
}
