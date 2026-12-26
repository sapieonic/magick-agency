import { z } from 'zod';
import { blankAsUnset, envBoolean, type Env } from '../env.js';

/**
 * Agency config (decision B4: one config block per area, so blocks never collide).
 */

/**
 * `rosterReplaceEnabled` (`AGENCY_ROSTER_REPLACE_ENABLED`) gates the two DESTRUCTIVE roster
 * paths — `mode: 'replace'` on an ingest, and the roster-clear endpoint. **Defaults OFF**:
 * every replace fails at the in-process supersede (decision B15:
 * there is no supersede primitive), so a surface that is visible and always fails is a
 * support ticket per operator, while a surface that is not registered is a feature that has
 * not shipped. Enable it only once a real supersede exists.
 *
 * `serviceCallerIdInventoryCheck` (`AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK`, docs/decisions.md
 * AN2): a campaign on the service's own carrier account may take, and dial, only caller IDs that
 * are the organisation's active numbers available to the campaign's account. **Defaults OFF**
 * while the one-off report (`scripts/report-service-campaign-caller-ids.ts`, docs/operations.md)
 * is worked through: switched on before then, a campaign holding a number the organisation does
 * not have would stop dialling from it. Numbers dedicated to other accounts are refused and never
 * dialled whatever this says (AN5).
 *
 * There is no credits threshold: the app has no credits (decision S6).
 *
 * `insightsRollup`: the insights rollup job (`agency/insights-rollup-job.ts`, migration 0012).
 *  - `intervalMs` (`AGENCY_INSIGHTS_ROLLUP_INTERVAL_MS`, default 15 s): how often a pass runs.
 *    The page's range sections are at most about this far behind the attempts table.
 *  - `batchSize` (`AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE`, default 200): dirty MARKS claimed per
 *    batch, oldest first, one transaction each (`INSIGHTS_CLAIM_SQL`'s LIMIT). The batch then
 *    collapses every other mark of the buckets those marks name and recomputes each bucket once,
 *    so it recomputes at most this many buckets (fewer when several claimed marks share one). A
 *    pass keeps taking batches while they come back full (a backfill, a burst), within half an
 *    interval.
 */
const insightsRollupSchema = z.object({
  intervalMs: z.coerce.number().int().min(1000).max(600_000).default(15_000),
  batchSize: z.coerce.number().int().min(1).max(5000).default(200),
});

/**
 * `customerHistory`: the customer-history search (`docs/customer-history.md`, CH6 and CH11).
 *  - `searchesPerMinute` (`AGENCY_CUSTOMER_SEARCH_PER_MINUTE`, default 30): searches and exports a
 *    minute per user, their own bucket (`chs:<user id>`) besides the general per-user one.
 *  - `searchTtlMinutes` (`AGENCY_CUSTOMER_SEARCH_TTL_MINUTES`, default 30): how long a `search_id`
 *    names its search for the timeline pages and the export.
 *  - `exportMaxRows` (`AGENCY_CUSTOMER_EXPORT_MAX_ROWS`, default 10000): the export's row cap;
 *    past it the CSV is cut and answers `X-Export-Truncated: true`.
 */
const customerHistorySchema = z.object({
  searchesPerMinute: z.coerce.number().int().min(1).max(10_000).default(30),
  searchTtlMinutes: z.coerce.number().int().min(1).max(24 * 60).default(30),
  exportMaxRows: z.coerce.number().int().min(1).max(100_000).default(10_000),
});

/**
 * `campaignStatsCacheMs` (`AGENCY_CAMPAIGN_STATS_CACHE_MS`, default 2000, 0–10000): how long one
 * campaign's stats read (`GET /api/v1/agency-campaigns/:id/stats`, its two campaign-wide SQL
 * reads) is shared between the supervisors who ask for it (`agency/campaign-stats-reads.ts`).
 * Concurrent requests for one campaign always share one read; this is how long a settled read
 * is served after it. `0` keeps the sharing of a read in flight and serves nothing settled.
 *
 * Why 2 s: a supervisor's page asks every 10 s, so N supervisors on one campaign ask about
 * N times per 10 s at moments that do not line up. Two seconds folds every request in a fifth of
 * that interval into one read (about five reads per 10 s however many watch, plus one after each write that drops it, instead of N), and
 * an answer is at most 2 s older than the request, beside the 10 s a page already waits between
 * two of its reads. A campaign's own writes (start, pause, stop, a settings save), a
 * supervisor's force-available and a completed roster upload drop its shared read at once, so the
 * read that follows them is fresh; contacts arriving (each roster chunk) only stop the read in
 * flight being kept, so an ingest never overlaps two scans. At most 10 s: longer would serve one answer to two polls of one page.
 */
// Blank is unset (the default), not 0, which would silently turn the sharing of settled reads off.
const campaignStatsCacheMs = z.preprocess(blankAsUnset, z.coerce.number().int().min(0).max(10_000).default(2_000));

/**
 * `reports`: agent, campaign and account reports (docs/reports.md "Config", RP8, RP12, RP13).
 *  - `renderer` (`AGENCY_REPORTS_RENDERER`, default `inline`): `inline` renders in process (dev
 *    and tests); `sqs` sends each run to the renderer Lambda through `sqsQueueUrl`, which calls
 *    back at `${callbackBaseUrl}/webhooks/reports/rendered` signed with `callbackSecret`. Under
 *    `sqs` all three are required, the secret must be at least 32 characters, and the `s3` block
 *    (`S3_AUDIO_BUCKET`) must be set ({@link agencyCrossBlockIssues}): boot fails otherwise,
 *    rather than queueing runs nothing can ever finish. The secret is never trimmed: leading or
 *    trailing whitespace fails boot.
 *  - `callbackSecretPrevious` (`AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS`, optional): a second
 *    secret the webhook also accepts, never signs with. It exists for a rotation (aws/README.md,
 *    "Rotating the callback secret"): the server takes the new secret while still accepting the
 *    old one, so callbacks from renders that started before the Lambda switched still verify.
 *    Same rules as the secret (as written, no outer whitespace, at least 32 characters under
 *    `sqs`). Remove it once the rotation is done.
 *  - `chromePath` (`AGENCY_REPORTS_CHROME_PATH`): Chromium for `inline` (else the renderer's own
 *    discovery).
 *  - `maxDetailRows` (`AGENCY_REPORTS_MAX_DETAIL_ROWS`, 100,000): a detail sheet's row cap (RP12).
 *  - `assemblerIntervalMs` (2 s) and `tickIntervalMs` (60 s): the assembler's poll and the
 *    reports tick (notify, reconcile, subscriptions, expiry).
 *  - `renderTimeoutMs` (15 min) and `maxAttempts` (3): a run with no callback after the timeout
 *    is re-sent, up to the attempts, then fails `render_timed_out` (RP13). The timeout counts from
 *    the send, queue wait included: size it above the renderer's backlog (docs/operations.md,
 *    "Reports: sizing the render timeout").
 *  - `retentionDays` (90): a ready run's `expires_at` (RP8; the bucket's lifecycle matches it).
 *  - `tenantPendingLimit` (5): runs queued, assembling or rendering per tenant
 *    (`report_queue_full` past it). `userPerMinute` (3): ad hoc requests per user per minute
 *    (`report_rate_limited`).
 */
export const REPORTS_CALLBACK_SECRET_MIN_LENGTH = 32;

const optionalText = z.string().trim().optional().transform((v) => (v === undefined || v === '' ? undefined : v));
/**
 * The callback secret is used exactly as written, never trimmed: the renderer Lambda signs with
 * its own copy byte for byte, so a trimmed server copy would refuse every callback. Leading or
 * trailing whitespace is refused at load instead (below); empty is absent.
 */
const untrimmedOptionalText = z.string().optional().transform((v) => (v === undefined || v === '' ? undefined : v));

const reportsSchema = z.object({
  renderer: z.enum(['inline', 'sqs']).default('inline'),
  sqsQueueUrl: optionalText,
  callbackBaseUrl: optionalText,
  callbackSecret: untrimmedOptionalText,
  callbackSecretPrevious: untrimmedOptionalText,
  chromePath: optionalText,
  maxDetailRows: z.coerce.number().int().min(1).max(1_000_000).default(100_000),
  assemblerIntervalMs: z.coerce.number().int().min(250).max(600_000).default(2_000),
  tickIntervalMs: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  renderTimeoutMs: z.coerce.number().int().min(10_000).max(24 * 3_600_000).default(900_000),
  maxAttempts: z.coerce.number().int().min(1).max(10).default(3),
  retentionDays: z.coerce.number().int().min(1).max(3650).default(90),
  tenantPendingLimit: z.coerce.number().int().min(1).max(1000).default(5),
  userPerMinute: z.coerce.number().int().min(1).max(1000).default(3),
}).superRefine((data, ctx) => {
  for (const [key, env] of [['callbackSecret', 'AGENCY_REPORTS_CALLBACK_SECRET'], ['callbackSecretPrevious', 'AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS']] as const) {
    const value = data[key];
    if (value !== undefined && value !== value.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [key],
        message: `${env} has leading or trailing whitespace: remove it here and in the renderer's copy `
          + '(the callback is signed with the value exactly as written)',
      });
    }
  }
  if (data.renderer !== 'sqs') return;
  if (data.sqsQueueUrl === undefined || !/^https:\/\/\S+$/.test(data.sqsQueueUrl)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['sqsQueueUrl'],
      message: 'AGENCY_REPORTS_RENDERER=sqs needs AGENCY_REPORTS_SQS_QUEUE_URL (the https:// queue URL)',
    });
  }
  // Scheme and host only (a trailing slash is fine): the dispatcher appends the webhook path, and
  // a base with a path (`https://host/api`) would send every callback to a route that 404s.
  if (data.callbackBaseUrl === undefined || !/^https?:\/\/[^\s/]+\/?$/.test(data.callbackBaseUrl)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['callbackBaseUrl'],
      message: 'AGENCY_REPORTS_RENDERER=sqs needs AGENCY_REPORTS_CALLBACK_BASE_URL (the server\'s public base URL, http(s)://host, no path)',
    });
  }
  if (data.callbackSecret === undefined || data.callbackSecret.length < REPORTS_CALLBACK_SECRET_MIN_LENGTH) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['callbackSecret'],
      message: `AGENCY_REPORTS_RENDERER=sqs needs AGENCY_REPORTS_CALLBACK_SECRET of at least ${REPORTS_CALLBACK_SECRET_MIN_LENGTH} characters`,
    });
  }
  if (data.callbackSecretPrevious !== undefined && data.callbackSecretPrevious.length < REPORTS_CALLBACK_SECRET_MIN_LENGTH) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['callbackSecretPrevious'],
      message: `AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS must be at least ${REPORTS_CALLBACK_SECRET_MIN_LENGTH} characters, like the secret`,
    });
  }
}).transform((data) => ({
  ...data,
  // Joined with `/webhooks/reports/rendered` by the dispatcher: no trailing slash.
  callbackBaseUrl: data.callbackBaseUrl?.replace(/\/+$/, ''),
}));

/**
 * The checks that read another area's block, run by `parseConfig` (`config/load.ts`) on the
 * parsed config. `AGENCY_REPORTS_RENDERER=sqs` needs the app's bucket (the voice block's `s3`,
 * `S3_AUDIO_BUCKET`): the server writes each dataset there and the renderer reads it and writes
 * the files back, so without it every run would be queued and never finish.
 */
export function agencyCrossBlockIssues(config: {
  s3?: { audioBucket: string } | undefined;
  agency: { reports: { renderer: 'inline' | 'sqs' } };
}): z.ZodIssue[] {
  const issues: z.ZodIssue[] = [];
  if (config.agency.reports.renderer === 'sqs' && !config.s3?.audioBucket) {
    issues.push({
      code: z.ZodIssueCode.custom,
      path: ['agency', 'reports', 'renderer'],
      message: 'AGENCY_REPORTS_RENDERER=sqs needs the S3 bucket the renderer reads and writes: set S3_AUDIO_BUCKET '
        + '(with AWS_REGION, and AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY unless the instance role grants it)',
    });
  }
  return issues;
}

/**
 * `awayRingMaxMs` (`AGENCY_AWAY_RING_MAX_MS`, default 4 h; Mode B, IQ67): how long one absence on
 * the `away_ring` break may last, measured from `agency_agent_sessions.away_ring_since` (kept
 * across the rings and the returns to `away_ring` within it). It is the Redis key's TTL, and the
 * reconcile ends an absence past it (`device_away`, a `ring_off` push with `max_age`). 1 min–24 h.
 */
export const AGENCY_AWAY_RING_MAX_MS_DEFAULT = 4 * 60 * 60 * 1000;

/**
 * `listen`: live call listening (docs/listening.md "Config"; decisions LS5, LS8, LS10).
 *  - `maxPerCall` (`AGENCY_LISTEN_MAX_PER_CALL`, default 2, 1–5): supervisors listening to one call
 *    at once; past it the grant answers `listen_limit_call` and the live row says why.
 *  - `maxPerProcess` (`AGENCY_LISTEN_MAX_PER_PROCESS`, default 20, 1–200): listeners one process
 *    (the primary, or each media worker) carries at once, across its calls; past it the grant
 *    answers `listen_limit_server`. Each listener costs one socket and, for a Plivo call or a
 *    `pcm16` agent, a transcode per frame while it listens, on the process that relays the call.
 *  - `maxPerUser` (`AGENCY_LISTEN_MAX_PER_USER`, default 1, 1–5): listens one supervisor holds at
 *    once; a new one past it ends their oldest (`superseded`).
 *  - `recheckMs` (`AGENCY_LISTEN_RECHECK_MS`, default 30 s, 5 s–5 min): how often each open session
 *    re-reads the supervisor's membership (from the database, not the cache) and the flags; a
 *    session that fails it ends `permission_revoked`. The longest a revocation that missed the
 *    immediate path takes to bite (LS10).
 *  - `tokenTtlMs` (`AGENCY_LISTEN_TOKEN_TTL_MS`, default 60 s, 5 s–5 min): how long a grant's
 *    single-use socket token stays valid.
 *  - `faultBudget` (`AGENCY_LISTEN_FAULT_BUDGET`, default 50, 1–1000): consecutive frames the tap may
 *    fail (decode, encode, framing) before it detaches and ends its sessions `tap_error`: 50 frames
 *    is one second of one leg. A failed frame is dropped and counted either way; the call is never
 *    touched.
 */
const listenSchema = z.object({
  maxPerCall: z.coerce.number().int().min(1).max(5).default(2),
  maxPerProcess: z.coerce.number().int().min(1).max(200).default(20),
  maxPerUser: z.coerce.number().int().min(1).max(5).default(1),
  recheckMs: z.coerce.number().int().min(5_000).max(300_000).default(30_000),
  tokenTtlMs: z.coerce.number().int().min(5_000).max(300_000).default(60_000),
  faultBudget: z.coerce.number().int().min(1).max(1_000).default(50),
});

/**
 * `magickvoice`: the account's link to MagickVoice (docs/integrations.md §5, MV18).
 *  - `baseUrl` (`AGENCY_MAGICKVOICE_BASE_URL`, default `https://appi.magickvoice.com`): where the
 *    public v1 API is; the fetch transport calls `${baseUrl}/integrations/v1/me`. An absolute
 *    `https:` URL with no query or fragment; `http:` only for `localhost` and `127.0.0.1` (a
 *    local stand-in). A trailing slash is dropped.
 *  - `sendTimeoutMs` (`AGENCY_MAGICKVOICE_TIMEOUT_MS`, default 25 s, 1–60 s): a send's whole budget,
 *    the body read included. There are no retries: the caller decides. 25 s by default (MV84):
 *    MagickVoice's own send can take its 15 s provider bound plus its template read and credit hold,
 *    and a slow send that succeeded must not read as a timeout here. The automation worker's per-send
 *    deadline is derived from it (this plus a 5 s margin, `deadlineAboveBudgetMs`), so the
 *    transport always answers first, well inside the worker's 2-minute lease (MV36).
 *  - `readTimeoutMs` (`AGENCY_MAGICKVOICE_READ_TIMEOUT_MS`, default 10 s, 1–30 s): every other call's
 *    budget (the link's check, the rule editor's reads, the status check's read): interactive reads
 *    a person waits on, which need not wait out a send's provider bound.
 *  - `transport` (`AGENCY_MAGICKVOICE_TRANSPORT`, default `fetch`): `fetch` calls MagickVoice;
 *    `fake` answers in process and calls nobody (tests and the e2e stack). With
 *    `NODE_ENV=production` the fake is refused at load (`production`, set by the env reader), as a
 *    missing VoiceLink credential is.
 */
export const MAGICKVOICE_DEFAULT_BASE_URL = 'https://appi.magickvoice.com';

const magickvoiceSchema = z.object({
  baseUrl: z.preprocess(blankAsUnset, z.string().default(MAGICKVOICE_DEFAULT_BASE_URL)).superRefine((value, ctx) => {
    let url: URL | null = null;
    try {
      url = new URL(value);
    } catch {
      url = null;
    }
    const local = url !== null && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
    const schemeOk = url !== null && (url.protocol === 'https:' || (url.protocol === 'http:' && local));
    if (!url || !schemeOk || url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'AGENCY_MAGICKVOICE_BASE_URL must be an absolute https: URL with no query or fragment '
          + '(http: only for localhost), e.g. https://appi.magickvoice.com',
      });
    }
  }).transform((value) => value.replace(/\/+$/, '')),
  sendTimeoutMs: z.preprocess(blankAsUnset, z.coerce.number().int().min(1_000).max(60_000).default(25_000)),
  readTimeoutMs: z.preprocess(blankAsUnset, z.coerce.number().int().min(1_000).max(30_000).default(10_000)),
  transport: z.preprocess(blankAsUnset, z.enum(['fetch', 'fake']).default('fetch')),
  /**
   * `AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL` (MV106): this server's public base URL, scheme and host
   * only (a trailing slash dropped), that MagickVoice posts a link's signed events to
   * (`<base>/api/v1/webhooks/<provider>/<link id>`, shown on Settings › Integrations). Unset: no
   * receiver URL is shown (the receiver still answers). `https:`, or `http:` for localhost only.
   * The host is letters, digits, dots and hyphens only, with an optional `:port`: no user info
   * (`https://a@evil`), percent-escapes or backslashes, which a URL parser may read as another host.
   * On `https:` the port, if written, is 443 (MV153): MagickVoice refuses a webhook URL on any other
   * https port, at the save and at each delivery. `http:` (localhost only) keeps any port.
   */
  webhookBaseUrl: z.preprocess(blankAsUnset, z.string().optional()).superRefine((value, ctx) => {
    if (value === undefined) return;
    const m = /^(https?):\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(:\d{1,5})?\/?$/.exec(value);
    const local = m !== null && (m[2] === 'localhost' || m[2] === '127.0.0.1');
    const httpsOtherPort = m !== null && m[1] === 'https' && m[3] !== undefined && m[3] !== ':443';
    if (!m || (m[1] === 'http' && !local) || httpsOtherPort) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL must be this server\'s public base URL, https://host with no path '
          + 'and no port but 443, which MagickVoice delivers to (http: only for localhost)',
      });
    }
  }).transform((value) => value?.replace(/\/+$/, '')),
  /** Set by the env reader when `NODE_ENV=production`: the fake transport is then refused at boot. */
  production: z.boolean().default(false),
}).superRefine((data, ctx) => {
  if (data.production && data.transport === 'fake') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['transport'],
      message: 'AGENCY_MAGICKVOICE_TRANSPORT=fake is for tests and the e2e stack: it checks no key and sends nothing. '
        + 'Unset it (fetch) in production',
    });
  }
});

/**
 * `automations`: the safety limits on the automation rules' sends (docs/integrations.md §8,
 * MV53, MV54).
 *  - `contactCap` (`AGENCY_AUTOMATION_CONTACT_CAP`, default 1, 1–20): WhatsApp messages of one
 *    template to one customer's number, per linked account, within `contactCapHours`. A run past it
 *    is `skipped` (`contact_cap_reached`), at the enqueue and again just before the send.
 *  - `contactCapHours` (`AGENCY_AUTOMATION_CONTACT_CAP_HOURS`, default 24, 1–720): that window.
 *  - `sendsPerMinute` (`AGENCY_AUTOMATION_SENDS_PER_MINUTE`, default 20, 1–600): sends the worker
 *    makes per linked account in any minute. A run past it waits (`pace_limited`, its due time
 *    moved on, not a try); it is never skipped. WhatsApp messages only.
 *  - `startsPerMinute` (`AGENCY_AUTOMATION_STARTS_PER_MINUTE`, default 120, 1–600, MV164): the same
 *    for the automations it starts, counted apart, so neither takes the other's room.
 *  - `statusFirstCheckSeconds` (`AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS`, default 60, 5–600,
 *    MV99): how long after a send MagickVoice accepted the status check first looks at it. Every
 *    later look is timed from the send (`STATUS_CHECK_AFTER_S`, MV73), so this moves the first look
 *    only, never adds a read, and the last stays just before 48 hours. While the account's events
 *    flow, the first look is the fallback's (MV126) and this does not move it. The e2e stack sets
 *    it lower (`docs/e2e.md` §2).
 *  - `unclearAfterStopHours` (`AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS`, default 24, 1–168,
 *    MV98): how long after a campaign's Stop a run whose last send is unclear may still be sent
 *    again under its key (MV48 amended). Past it the run is `cancelled`
 *    (`unclear_send_after_stop`), and nothing is sent.
 *  - `eventsSweepSeconds` (`AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS`, default 60, 10–3600, or 0 for
 *    off, MV128): how often the events sweep reads each live link's MagickVoice events
 *    (`GET /events`), the safety net under the webhook receiver (MV120). `0`: the sweep is not
 *    started. The e2e stack sets 0, so the sweep never runs during a run there (`docs/e2e.md` §2).
 *  - `eventsPageSize` (`AGENCY_AUTOMATION_EVENTS_PAGE_SIZE`, default 100, 1–100) and `eventsMaxPages`
 *    (`AGENCY_AUTOMATION_EVENTS_MAX_PAGES`, default 10, 1–100): a page's size and the most pages one
 *    link is read in one pass (MV124).
 */
const automationsSchema = z.object({
  contactCap: z.preprocess(blankAsUnset, z.coerce.number().int().min(1).max(20).default(1)),
  contactCapHours: z.preprocess(blankAsUnset, z.coerce.number().int().min(1).max(720).default(24)),
  sendsPerMinute: z.preprocess(blankAsUnset, z.coerce.number().int().min(1).max(600).default(20)),
  startsPerMinute: z.preprocess(blankAsUnset, z.coerce.number().int().min(1).max(600).default(120)),
  statusFirstCheckSeconds: z.preprocess(blankAsUnset, z.coerce.number().int().min(5).max(600).default(60)),
  unclearAfterStopHours: z.preprocess(blankAsUnset, z.coerce.number().int().min(1).max(168).default(24)),
  eventsSweepSeconds: z.preprocess(blankAsUnset, z.coerce.number().int()
    .refine((n) => n === 0 || (n >= 10 && n <= 3600), 'AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS must be 0 (off) or 10 to 3600')
    .default(60)),
  eventsPageSize: z.preprocess(blankAsUnset, z.coerce.number().int().min(1).max(100).default(100)),
  eventsMaxPages: z.preprocess(blankAsUnset, z.coerce.number().int().min(1).max(100).default(10)),
});

const agencySchema = z.object({
  rosterReplaceEnabled: envBoolean.default(false),
  serviceCallerIdInventoryCheck: envBoolean.default(false),
  awayRingMaxMs: z.coerce.number().int().min(60_000).max(24 * 3_600_000).default(AGENCY_AWAY_RING_MAX_MS_DEFAULT),
  insightsRollup: insightsRollupSchema.default({}),
  customerHistory: customerHistorySchema.default({}),
  reports: reportsSchema.default({}),
  listen: listenSchema.default({}),
  magickvoice: magickvoiceSchema.default({}),
  automations: automationsSchema.default({}),
  campaignStatsCacheMs,
});

export const agencyConfigSchema = z.object({
  agency: agencySchema.default({}),
});

export function readAgencyEnv(env: Env): Record<string, unknown> {
  return {
    agency: {
      rosterReplaceEnabled: env['AGENCY_ROSTER_REPLACE_ENABLED'],
      serviceCallerIdInventoryCheck: env['AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK'],
      awayRingMaxMs: env['AGENCY_AWAY_RING_MAX_MS'],
      insightsRollup: {
        intervalMs: env['AGENCY_INSIGHTS_ROLLUP_INTERVAL_MS'],
        batchSize: env['AGENCY_INSIGHTS_ROLLUP_BATCH_SIZE'],
      },
      customerHistory: {
        searchesPerMinute: env['AGENCY_CUSTOMER_SEARCH_PER_MINUTE'],
        searchTtlMinutes: env['AGENCY_CUSTOMER_SEARCH_TTL_MINUTES'],
        exportMaxRows: env['AGENCY_CUSTOMER_EXPORT_MAX_ROWS'],
      },
      campaignStatsCacheMs: env['AGENCY_CAMPAIGN_STATS_CACHE_MS'],
      reports: {
        renderer: env['AGENCY_REPORTS_RENDERER'] || undefined,
        sqsQueueUrl: env['AGENCY_REPORTS_SQS_QUEUE_URL'],
        callbackBaseUrl: env['AGENCY_REPORTS_CALLBACK_BASE_URL'],
        callbackSecret: env['AGENCY_REPORTS_CALLBACK_SECRET'],
        callbackSecretPrevious: env['AGENCY_REPORTS_CALLBACK_SECRET_PREVIOUS'],
        chromePath: env['AGENCY_REPORTS_CHROME_PATH'],
        maxDetailRows: env['AGENCY_REPORTS_MAX_DETAIL_ROWS'],
        assemblerIntervalMs: env['AGENCY_REPORTS_ASSEMBLER_INTERVAL_MS'],
        tickIntervalMs: env['AGENCY_REPORTS_TICK_INTERVAL_MS'],
        renderTimeoutMs: env['AGENCY_REPORTS_RENDER_TIMEOUT_MS'],
        maxAttempts: env['AGENCY_REPORTS_MAX_ATTEMPTS'],
        retentionDays: env['AGENCY_REPORTS_RETENTION_DAYS'],
        tenantPendingLimit: env['AGENCY_REPORTS_TENANT_PENDING_LIMIT'],
        userPerMinute: env['AGENCY_REPORTS_USER_PER_MINUTE'],
      },
      listen: {
        maxPerCall: env['AGENCY_LISTEN_MAX_PER_CALL'],
        maxPerProcess: env['AGENCY_LISTEN_MAX_PER_PROCESS'],
        maxPerUser: env['AGENCY_LISTEN_MAX_PER_USER'],
        recheckMs: env['AGENCY_LISTEN_RECHECK_MS'],
        tokenTtlMs: env['AGENCY_LISTEN_TOKEN_TTL_MS'],
        faultBudget: env['AGENCY_LISTEN_FAULT_BUDGET'],
      },
      magickvoice: {
        baseUrl: env['AGENCY_MAGICKVOICE_BASE_URL'],
        sendTimeoutMs: env['AGENCY_MAGICKVOICE_TIMEOUT_MS'],
        readTimeoutMs: env['AGENCY_MAGICKVOICE_READ_TIMEOUT_MS'],
        transport: env['AGENCY_MAGICKVOICE_TRANSPORT'],
        webhookBaseUrl: env['AGENCY_MAGICKVOICE_WEBHOOK_BASE_URL'],
        production: env['NODE_ENV'] === 'production',
      },
      automations: {
        contactCap: env['AGENCY_AUTOMATION_CONTACT_CAP'],
        contactCapHours: env['AGENCY_AUTOMATION_CONTACT_CAP_HOURS'],
        sendsPerMinute: env['AGENCY_AUTOMATION_SENDS_PER_MINUTE'],
        startsPerMinute: env['AGENCY_AUTOMATION_STARTS_PER_MINUTE'],
        statusFirstCheckSeconds: env['AGENCY_AUTOMATION_STATUS_FIRST_CHECK_SECONDS'],
        unclearAfterStopHours: env['AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS'],
        eventsSweepSeconds: env['AGENCY_AUTOMATION_EVENTS_SWEEP_SECONDS'],
        eventsPageSize: env['AGENCY_AUTOMATION_EVENTS_PAGE_SIZE'],
        eventsMaxPages: env['AGENCY_AUTOMATION_EVENTS_MAX_PAGES'],
      },
    },
  };
}
