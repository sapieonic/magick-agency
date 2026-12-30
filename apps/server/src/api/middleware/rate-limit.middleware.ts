// The app-wide rate limiter, registered once, globally, in `app.ts`, and the per-user bucket
// the session middleware charges once it has verified the caller (`registerUserRateLimit`).
//
// There are no API keys, so no bucket is keyed on a client-supplied header: unauthenticated
// traffic keys on the IP. (Whether `Authorization: Bearer` is PRESENT picks the `ip_auth`
// ceiling, but the key is still the IP and the header's value is never read: see
// `hasBearer`.) A header that authenticates nothing would be an unauthenticated
// bucket-rotation knob — a fresh value per request would reset every IP budget (including
// `POST /super-admin/login`'s 5/minute, since per-route configs inherit this `keyGenerator`),
// a client-chosen value would grow the Redis key space without bound, and a duplicated header
// could make the `keyGenerator` throw (a 500 on any route).
//
// The bucket predicates, prefix tables and `RATE_LIMIT_ROUTE_CLASSES` also cover surfaces this
// app does not serve (AI media-stream, static/IVR calls, tts-audio, messaging, `/internal/*`):
// the predicate is the contract, so a route added later lands in the right bucket without
// re-deciding it here.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { UserRecord } from '@magick-agency/db/models/user.model';
import rateLimit from '@fastify/rate-limit';
import { createChildLogger } from '@magick-agency/observability';
import { trackRateLimitRejected } from '@magick-agency/observability/metrics/voice';
import {
  DEFAULT_RATE_LIMIT_CARRIER_MEDIA_MAX,
  DEFAULT_RATE_LIMIT_INTERNAL_MAX,
  DEFAULT_RATE_LIMIT_IP_AUTH_MAX,
  DEFAULT_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_STATION_MAX,
  DEFAULT_RATE_LIMIT_USER_MAX,
  DEFAULT_RATE_LIMIT_WEBHOOK_MAX,
  DEFAULT_RATE_LIMIT_WINDOW,
} from './rate-limit-defaults.js';

const log = createChildLogger({ component: 'rate-limit' });

// Defaults and their sizing for a 500-agent floor behind one NAT: `rate-limit-defaults.ts`.
const DEFAULT_MAX = DEFAULT_RATE_LIMIT_MAX;
const DEFAULT_IP_AUTH_MAX = DEFAULT_RATE_LIMIT_IP_AUTH_MAX;
const DEFAULT_USER_MAX = DEFAULT_RATE_LIMIT_USER_MAX;
const DEFAULT_WEBHOOK_MAX = DEFAULT_RATE_LIMIT_WEBHOOK_MAX;
const DEFAULT_CARRIER_MEDIA_MAX = DEFAULT_RATE_LIMIT_CARRIER_MEDIA_MAX;
/**
 * The station socket upgrade's ceiling per IP. Sized for a reconnect storm behind one NAT
 * (Q9): a Wi-Fi blip on a floor sends every agent down the reconnect ladder at once, 6
 * upgrades in ~33 s each, so 3600/min holds a 500-agent floor all walking the whole ladder
 * inside one window. Generous because a refused upgrade is the expensive failure here (a
 * mid-call agent who cannot reconnect misses the 8 s deferred hangup), and safe because the
 * upgrade is gated by a single-use token minted over authenticated, per-user-limited HTTP:
 * an upgrade without one costs a Redis lookup and a 4401 close, and buys nothing.
 */
const DEFAULT_STATION_MAX = DEFAULT_RATE_LIMIT_STATION_MAX;
const DEFAULT_INTERNAL_MAX = DEFAULT_RATE_LIMIT_INTERNAL_MAX;
const DEFAULT_WINDOW = DEFAULT_RATE_LIMIT_WINDOW;

/**
 * Unauthenticated carrier/provider webhooks all mount under this prefix
 * (telephony status + answer callbacks, WhatsApp, Telegram, GREEN-API, Resend).
 * They are keyed and budgeted separately from tenant API traffic — see
 * {@link registerRateLimit}.
 */
const WEBHOOK_PATH_PREFIX = '/api/v1/webhooks';

/**
 * The agency area's session-less callback, `POST /webhooks/reports/rendered` (the report
 * renderer, docs/reports.md RP13, `routes/webhooks/report-rendered.ts`). Outside
 * {@link WEBHOOK_PATH_PREFIX} because its path is the render protocol's, and in the same
 * `webhook` bucket for the same reason as the carrier callbacks: machine traffic from a few
 * egress IPs that retries, which must not spend (or be refused against) the console's ceiling.
 */
const REPORT_WEBHOOK_PATH_PREFIX = '/webhooks/reports';

/**
 * Carrier-facing media paths: the AI media-stream WS upgrade, the WS-static one
 * nested beneath it (`/api/v1/media-stream/static`, so the prefix below already
 * covers it — see `ws-static-media-url.ts` for why it nests), the legacy static
 * prefix retained for rolling deploys, and the unauthenticated pre-generated-TTS
 * clip an XML carrier fetches from `<Play>`.
 *
 * These share the *client IPs* of the webhook traffic above but must not share
 * its bucket: a webhook storm that exhausted this budget would 429 a WebSocket
 * upgrade, and a 429 on an upgrade is not a retryable failure — it is a live
 * callee hearing silence for the rest of the call.
 *
 * The two WebRTC human-bridge media legs join this bucket as well — see
 * {@link WEBRTC_MEDIA_LEG_SUFFIXES}, which cannot be expressed as a prefix.
 *
 * They are ONE bucket rather than several because they scale with the same dial
 * rate from the same carrier on the same call, so splitting them further would
 * not remove any cross-purpose exhaustion risk — unlike the split from the
 * self-amplifying webhook stream, which does. Two consequences worth stating:
 * a media upgrade can still be starved by clip fetches on the same batch (at
 * most ~2 requests per call; VoiceLink fetches no clips, its one upgrade per dial
 * is ~510/min on a 500-call floor against the 2000/min default), and
 * `/api/v1/tts-audio/:hash` — unauthenticated and NOT token-gated — sits under
 * this ceiling rather than the plain `ip` one.
 * That is a deliberate trade: it is the same handful of carrier IPs, and the
 * endpoint serves an immutable content-addressed clip from disk.
 */
const CARRIER_MEDIA_PATH_PREFIXES = [
  '/api/v1/media-stream',
  '/api/v1/static-media-stream',
  '/api/v1/tts-audio',
] as const;

/**
 * The WebRTC human-bridge media legs — `/api/v1/webrtc-call/:id/{pstn,browser}-stream`.
 *
 * Matched on a SUFFIX under the parent prefix rather than by prefix, because the
 * parent (`/api/v1/webrtc-call`) is authenticated HTTP control API and belongs in
 * the `ip` bucket; only these two leaves are unauthenticated WebSocket upgrades
 * registered at the plugin root (`webrtc-call.routes.ts` — the auth hook is scoped
 * to an encapsulated child). The `pstn-stream` leg is dialled by the carrier from the
 * same carrier egress IPs as the webhooks, and `browser-stream` is the live
 * agent's own socket: a 429 on either drops the upgrade and the bridge is silent
 * for the rest of the call.
 *
 * The `pstn-stream` leg also has a path-token form, `…/:id/pstn-stream/:token[/:w]`
 * (docs/twilio.md TW8: a carrier that drops the stream URL's query string), matched by
 * {@link WEBRTC_PSTN_PATH_TOKEN_LEG}: one token segment and at most one hint segment, so the
 * same bucket and label as the query form.
 */
const WEBRTC_MEDIA_PARENT_PREFIX = '/api/v1/webrtc-call';
const WEBRTC_MEDIA_LEG_SUFFIXES = ['/pstn-stream', '/browser-stream'] as const;
const WEBRTC_PSTN_PATH_TOKEN_LEG = /^\/api\/v1\/webrtc-call\/[^/]+\/pstn-stream\/[^/]+(?:\/[^/]+)?$/;

/**
 * The agent station socket upgrade, `/proxy/agency/station/:sessionId` (`agency.plugin.ts`).
 * Its credential is a single-use query token, not a bearer, so without its own bucket it
 * shared the plain 200/min `<ip>` counter with every unauthenticated request from that IP —
 * sign-in, invites, `/client-config` — and a floor behind one NAT reconnecting at once could
 * spend it. See {@link DEFAULT_STATION_MAX}.
 */
const STATION_PATH_PREFIX = '/proxy/agency/station';

/**
 * The supervisor's listener socket upgrade, `/proxy/agency/listen/:sessionId/:listenId`
 * (docs/listening.md): a single-use query token like the station's, so the station's bucket. A
 * console reconnecting a dropped listen (up to 15 s of re-mints) must not spend the `ip` bucket
 * the sign-in shares.
 */
const LISTEN_PATH_PREFIX = '/proxy/agency/listen';

/** Control-plane prefix (bearer-authenticated callers). No route is served there today. */
const INTERNAL_PATH_PREFIX = '/internal';

/**
 * Liveness/readiness probes, exempted outright. A 429 here fails the readiness
 * gate and takes the replica out of service — the limiter would be causing the
 * outage it exists to prevent — and a probe endpoint that returns a static body
 * is not a resource worth protecting. (`/metrics` needs no entry: this app
 * registers no such route.)
 */
// The probe paths `app.ts` serves. A probe missing from this list would land in the `ip`
// bucket, where a 429 fails the readiness gate.
const EXEMPT_PATHS = ['/healthz', '/readyz'] as const;

/**
 * The bucket a request is charged to. Also the `bucket_kind` metric label, so
 * this union is a closed, code-owned set — do not derive a value from a request.
 */
export type RateLimitBucketKind =
  | 'exempt'
  | 'webhook'
  | 'carrier_media'
  | 'station'
  | 'internal'
  | 'ip_auth'
  | 'ip';

/**
 * The `bucket_kind` of a 429: every app-scope bucket but `exempt` (never counted, never
 * limited, so never rejected), plus `user`, the per-user bucket the session middleware
 * charges ({@link registerUserRateLimit}).
 */
export type RateLimitRejectedBucketKind = Exclude<RateLimitBucketKind, 'exempt'> | 'user';

/**
 * Route classes for the 429 counter's `route_class` label.
 *
 * Deliberately COARSE and bounded by this table rather than by traffic. The two
 * obvious alternatives are both wrong here: `request.url` carries `:callId`,
 * `:staticCallId` and a `?token=` (a series per call, and a live credential in
 * the metric store), and `request.routeOptions.url` — the matched pattern, which
 * `api_requests_total` records through `routeMetricLabel` — would
 * multiply ~250 route patterns by the bucket kinds. This label only has to
 * answer "which surface is being throttled", which the risk classes below
 * already do.
 */
export const RATE_LIMIT_ROUTE_CLASSES = [
  'webhooks',
  'media_stream',
  'tts_audio',
  'internal',
  'health',
  'calls',
  'static_calls',
  'ivr_calls',
  'agency',
  'messaging',
  'api',
  'other',
] as const;

export type RateLimitRouteClass = (typeof RATE_LIMIT_ROUTE_CLASSES)[number];

/**
 * Ordered prefix → class table, first match wins, so the more specific prefixes
 * must stay above `/api/v1`. Mirrors the registration prefixes in `src/index.ts`.
 */
const ROUTE_CLASS_PREFIXES: ReadonlyArray<readonly [string, RateLimitRouteClass]> = [
  [WEBHOOK_PATH_PREFIX, 'webhooks'],
  [REPORT_WEBHOOK_PATH_PREFIX, 'webhooks'],
  ['/api/v1/media-stream', 'media_stream'],
  ['/api/v1/static-media-stream', 'media_stream'],
  ['/api/v1/tts-audio', 'tts_audio'],
  [INTERNAL_PATH_PREFIX, 'internal'],
  // Currently unreachable from `routeClassFor`, which is only called for a
  // REJECTED request, and a probe is exempt so it can never be rejected. Kept
  // deliberately: the table doubles as the map of surfaces, and if the exemption
  // is ever narrowed the class already exists rather than collapsing to `other`.
  ['/healthz', 'health'],
  ['/readyz', 'health'],
  ['/api/v1/calls', 'calls'],
  // The bulk-dispatch surfaces get their own classes rather than falling into
  // `api`: they are the ones a tenant client is most likely to be throttled on,
  // and "a batch dispatch is being refused" and "a CRUD read is being refused"
  // are different operator actions.
  ['/api/v1/static-calls', 'static_calls'],
  ['/api/v1/ivr-calls', 'ivr_calls'],
  // The agency API is served at the console's paths (decision B16); without the
  // `/proxy/agency` and `/dnc` rows every throttled console request would be labelled
  // `other`. The `/api/v1/agency*` rows match no public route (those paths exist only on
  // the internal handler instance).
  ['/proxy/agency', 'agency'],
  ['/dnc', 'agency'],
  ['/api/v1/agency', 'agency'],
  ['/api/v1/agency-campaigns', 'agency'],
  ['/api/v1/agency-agents', 'agency'],
  ['/api/v1/messaging', 'messaging'],
  ['/api/v1', 'api'],
];

/**
 * The path portion of a request URL.
 *
 * Tolerates a missing url rather than throwing: this runs inside
 * `keyGenerator`, and a throwing key generator fails the request itself — a
 * 500 on every call would be a far worse outcome than mis-bucketing one.
 */
function pathOf(url: string | undefined): string {
  if (!url) return '';
  // `request.url` carries the query string (VoiceLink's status callback is
  // `…/static-status/:callId?token=…`), so compare on the path only.
  return url.split('?', 1)[0] ?? '';
}

/** Prefix match on a path BOUNDARY, so `/api/v1/calls` can't match `/api/v1/call-ids`. */
function hasPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** True for any request routed to a provider webhook endpoint. */
function isWebhookPath(path: string): boolean {
  return hasPrefix(path, WEBHOOK_PATH_PREFIX) || hasPrefix(path, REPORT_WEBHOOK_PATH_PREFIX);
}

/**
 * True for the two unauthenticated WebRTC media legs, and NOT for the
 * authenticated control API above them — see {@link WEBRTC_MEDIA_LEG_SUFFIXES}.
 * Shared by `budgetFor` and `routeClassFor` so the bucket and the label can't
 * disagree about what counts as a media leg.
 */
function isWebrtcMediaLeg(path: string): boolean {
  if (!hasPrefix(path, WEBRTC_MEDIA_PARENT_PREFIX)) return false;
  return WEBRTC_MEDIA_LEG_SUFFIXES.some((suffix) => path.endsWith(suffix)) || WEBRTC_PSTN_PATH_TOKEN_LEG.test(path);
}

/** True for any carrier-facing media/clip path — the `carrier_media` bucket. */
function isCarrierMediaPath(path: string): boolean {
  return CARRIER_MEDIA_PATH_PREFIXES.some((p) => hasPrefix(path, p)) || isWebrtcMediaLeg(path);
}

/**
 * Whether the request carries `Authorization: Bearer …`, the one credential the session
 * middleware accepts, spelled exactly as it tests it (`startsWith('Bearer ')`).
 *
 * PRESENCE only: the token is not verified here (the limiter runs in `onRequest`, before
 * any auth), and its value never reaches a key. So a forged bearer buys exactly one thing,
 * the larger `ip_auth` ceiling for its IP, and is then refused 401 by `sessionMiddleware`
 * on every route that reads it. That is the accepted cost of letting a call floor behind
 * one carrier-grade NAT share an IP (decision Q9, amended 2026-11-01): the per-IP ceiling
 * stops being the binding one for verified traffic, and the per-USER bucket
 * (`registerUserRateLimit`) becomes it. An array (a duplicated header) is not a bearer.
 */
function hasBearer(headers: Record<string, unknown>): boolean {
  const auth = headers['authorization'];
  return typeof auth === 'string' && auth.startsWith('Bearer ');
}

/**
 * Which bucket this request belongs to — the SINGLE decision that `keyGenerator`,
 * `max` and `allowList` must all agree on.
 *
 * They have to share it rather than each testing the path: if `max` and
 * `keyGenerator` decided separately, a request could be measured against one
 * bucket's ceiling while counted in another's key — putting two budgets in one
 * counter, which is precisely what namespacing exists to prevent. The regression test asserts
 * that invariant (webhook ceiling iff `wh:` key) across every auth/path
 * combination; extend it here rather than adding a parallel decision path.
 *
 * The plugin calls this two to four times per request — `keyGenerator` and
 * `allowList` always, `max` only for a non-exempt one, and `onExceeded` again on
 * a rejection — so it must stay allocation-light, synchronous and
 * side-effect-free. Memoising it on the request would be a fifth place the
 * decision could go stale, for a couple of `startsWith` calls saved.
 *
 * Order is load-bearing:
 *  - `exempt` first, so a probe is never limited whatever headers it carries;
 *  - `/internal/*` is checked on the path and NOT on `Authorization: Bearer`,
 *    which is what it actually authenticates with: a request that forgot the
 *    header would otherwise silently land in a different bucket than the one
 *    the route serves;
 *  - `station` on the path, ahead of `ip_auth`, so the upgrade lands in its own bucket
 *    whatever headers it carries;
 *  - `ip_auth` (a bearer is present, {@link hasBearer}) last, so a bearer moves
 *    only what would otherwise be `ip`: webhook, carrier-media, station and internal
 *    traffic keep their own buckets whatever headers they carry.
 *
 * ⚠️ **Classification is pre-authentication, so the raised ceilings are
 * claimable by anyone who can reach the path.** The limiter runs in `onRequest`,
 * ahead of `internalAuthMiddleware`, so 1000 unauthenticated (401) requests to
 * `/internal/x` still consume the `int:` budget rather than the `ip` one — one
 * IP's total allowance across all buckets is the SUM of the ceilings, not
 * `RATE_LIMIT_MAX`. That is the accepted cost of namespacing on the path (see
 * `rateLimitSchema` in `config/blocks/voice.ts`); making `int:` genuinely
 * caller-restricted would mean assigning the bucket in a post-auth hook, which is
 * a different design.
 *
 * Every IP-keyed bucket assumes `request.ip` identifies a client. Decisions Q7/Q9:
 * `app.ts` sets `trustProxy` to `TRUST_PROXY_HOPS` (`server.trustProxyHops`,
 * default 1) — a hop count, never `true` — so `request.ip` is the address the last
 * trusted proxy observed. A client cannot rotate `X-Forwarded-For` to evade these
 * buckets (an extra leftmost entry is beyond the trusted hops and ignored), and
 * clients behind the proxy do not share one bucket.
 */
export function budgetFor(
  request: { url?: string; headers: Record<string, unknown> },
): RateLimitBucketKind {
  const path = pathOf(request.url);
  // EXACT match, deliberately not `hasPrefix`: exemption means *unlimited*, and
  // neither probe has sub-routes, so a prefix match would leave `/health/<junk>`
  // — an arbitrary-volume 404 path — as the one uncapped surface at the edge.
  if (EXEMPT_PATHS.some((p) => path === p)) return 'exempt';
  if (isWebhookPath(path)) return 'webhook';
  if (isCarrierMediaPath(path)) return 'carrier_media';
  if (hasPrefix(path, STATION_PATH_PREFIX) || hasPrefix(path, LISTEN_PATH_PREFIX)) return 'station';
  if (hasPrefix(path, INTERNAL_PATH_PREFIX)) return 'internal';
  if (hasBearer(request.headers)) return 'ip_auth';
  return 'ip';
}

/** Bounded slug for the 429 counter. Never a URL — see {@link RATE_LIMIT_ROUTE_CLASSES}. */
export function routeClassFor(url: string | undefined): RateLimitRouteClass {
  const path = pathOf(url);
  // Checked ahead of the prefix table: these two leaves live under the
  // authenticated `/api/v1/webrtc-call` control API, which the table would
  // otherwise classify as plain `api`.
  if (isWebrtcMediaLeg(path)) return 'media_stream';
  for (const [prefix, cls] of ROUTE_CLASS_PREFIXES) {
    if (hasPrefix(path, prefix)) return cls;
  }
  return 'other';
}

export interface RateLimitOptions {
  /** Max requests per window per key (unauthenticated). Default 2000 (`rate-limit-defaults.ts`). */
  max?: number;
  /** Max requests per window per IP for requests carrying `Authorization: Bearer`. Default 20 000. */
  ipAuthMax?: number;
  /** Max requests per window for `/api/v1/webhooks/*`. Default 5000 (`DEFAULT_WEBHOOK_MAX`). */
  webhookMax?: number;
  /** Max requests per window for carrier-facing media/clip paths. Default 2000. */
  carrierMediaMax?: number;
  /** Max requests per window for `/internal/*` traffic. Default 1000. */
  internalMax?: number;
  /**
   * Max station socket upgrades per window per IP. Default 3600 (`DEFAULT_STATION_MAX`);
   * `RATE_LIMIT_STATION_MAX` in the voice config block, like the ceilings above.
   */
  stationMax?: number;
  /** Window size (fastify-rate-limit duration string or ms). Default '1 minute'. */
  timeWindow?: string | number;
}

/**
 * Register the global rate limiter.
 *
 * When a Redis client is provided the limiter uses it as its store, so the
 * budget is enforced **cluster-wide** rather than per-replica (N replicas
 * previously meant an effective `max × N` limit that also reset on every
 * deploy). Without Redis it falls back to the plugin's in-memory store.
 *
 * Because moving to a shared store lowers the *effective* cluster-wide ceiling
 * (from `max × N` to `max`), `max`/`timeWindow` are configurable (env
 * `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW`) so operators can right-size the budget
 * without a code change.
 *
 * The rate-limit key is the bucket's namespace plus the client IP (see
 * `keyGenerator`); no client-supplied header picks it.
 *
 * **Traffic is split into per-purpose buckets, each with its own ceiling.** A
 * request can only key on the client IP — and one client IP can be an entire
 * carrier. A single bucket put an entire call batch's lifecycle traffic under ONE
 * API-sized ceiling:
 * on 2026-09-03 a ~3k-call VoiceLink static batch sustained ~220 webhooks/min
 * against a 200/min ceiling and had 17.5k status callbacks rejected with 429 —
 * and because the carrier retries a rejected delivery, the breach fed itself.
 * The namespaces are what make a per-request `max` meaningful at all: the plugin
 * keeps one counter per key, so without them whichever request happened to trip
 * the limit would decide which ceiling applied.
 *
 * | bucket          | key            | why it is separate |
 * |-----------------|----------------|--------------------|
 * | `webhook`       | `wh:<ip>`      | Volume scales with DIAL RATE, not tenant API usage — several lifecycle callbacks per call, all from a handful of carrier IPs. |
 * | `carrier_media` | `cm:<ip>`      | Same IPs, but a 429 on a WS upgrade is dead air on a live call, not a retryable failure. Must not be exhaustible by a webhook storm. Covers the AI + WS-static media streams, the pre-generated TTS clip, and both WebRTC bridge legs. |
 * | `station`       | `st:<ip>`      | The agent station socket upgrade (its credential is a single-use query token, not a bearer). A NAT'd floor reconnecting at once must not 429 a mid-call agent's reconnect, nor spend the plain bucket. |
 * | `internal`      | `int:<ip>`     | Control-plane callers authenticate with `Authorization: Bearer` from a few egress IPs and retry, so at the `ip` ceiling a breach would amplify exactly as the incident did. |
 * | `ip_auth`       | `ipa:<ip>`     | Any other request carrying `Authorization: Bearer`: a call floor behind one NAT shares an IP (Q9, amended 2026-11-01). Coarse; the per-user bucket below binds verified traffic. |
 * | `ip`            | `<ip>`         | Everything else: unauthenticated traffic. |
 * | `exempt`        | (not limited)  | `/healthz`, `/readyz` (exact paths only) — a 429 here fails the readiness gate. |
 *
 * Behind those, inside the authenticated scopes, every request whose bearer verified is
 * charged once more, to `u:<user id>` ({@link registerUserRateLimit}, default 300). That
 * one is keyed on WHO is calling, so two agents behind one IP never share it, and one agent
 * cannot spend a colleague's budget.
 *
 * One consequence of exempting the probes: the plugin's store errors are not
 * swallowed (`skipOnError` is left at its default `false`), so during a Redis
 * outage limited traffic 500s, but the exempt probes never reach the limiter.
 * Readiness still fails in that outage because `/readyz` pings Redis itself
 * (`app.ts`). Degrading a limiter store failure to unlimited (`skipOnError: true`)
 * would be a deliberate change of its own and is NOT made here. One request is excepted, by its
 * route's `config.limiterDown` ({@link letThroughWhenLimiterIsDown}): a media upgrade GosSIP signed
 * (`webrtc-call.routes.ts`), where the 500 would end a live call.
 *
 * Note every ceiling is still a ceiling: webhook and carrier-media volume grow
 * with dial rate, so raising per-account concurrency requires raising
 * `RATE_LIMIT_WEBHOOK_MAX` (and `RATE_LIMIT_CARRIER_MEDIA_MAX`) with it. That
 * dependency is exactly why the `rate_limit_rejected_total` counter below exists
 * — the previous breach was invisible until someone went looking in the logs.
 */
export async function registerRateLimit(
  app: FastifyInstance,
  redis?: Redis | null,
  opts?: RateLimitOptions,
): Promise<void> {
  const max = opts?.max ?? DEFAULT_MAX;
  const ipAuthMax = opts?.ipAuthMax ?? DEFAULT_IP_AUTH_MAX;
  const webhookMax = opts?.webhookMax ?? DEFAULT_WEBHOOK_MAX;
  const carrierMediaMax = opts?.carrierMediaMax ?? DEFAULT_CARRIER_MEDIA_MAX;
  const internalMax = opts?.internalMax ?? DEFAULT_INTERNAL_MAX;
  const stationMax = opts?.stationMax ?? DEFAULT_STATION_MAX;
  const timeWindow = opts?.timeWindow ?? DEFAULT_WINDOW;

  const ceilings = { max, ipAuthMax, webhookMax, carrierMediaMax, stationMax, internalMax, timeWindow };
  if (redis) {
    log.info(ceilings, 'Rate limiter using Redis store (cluster-wide limits)');
  } else {
    log.warn(ceilings, 'Rate limiter using in-memory store (per-replica limits) — no Redis client provided');
  }

  /** Ceiling per bucket. `exempt` is unreachable (allowList short-circuits first). */
  const maxFor = (kind: RateLimitBucketKind): number => {
    switch (kind) {
      case 'webhook': return webhookMax;
      case 'carrier_media': return carrierMediaMax;
      case 'station': return stationMax;
      case 'internal': return internalMax;
      case 'ip_auth': return ipAuthMax;
      case 'ip': return max;
      // `exempt` is never limited, so its ceiling is unreachable — but it is
      // enumerated rather than swallowed by a `default`, because a `default`
      // here would silently hand a NEWLY ADDED bucket kind the shared `ip`
      // ceiling instead of its own — exactly the kind of drift no test would
      // catch. Adding a kind must fail
      // the compiler here and in `keyGenerator` below.
      case 'exempt': return max;
      default: {
        const unreachable: never = kind;
        return unreachable;
      }
    }
  };

  await app.register(rateLimit, {
    // Per-request ceiling. Keyed off the SAME predicate as `keyGenerator` and
    // `allowList` (`budgetFor`), so the bucket a request lands in and the budget
    // it is measured against can never disagree — one counter never holds two
    // ceilings.
    max: (request) => maxFor(budgetFor(request)),
    timeWindow,
    ...(redis ? { redis } : {}),
    // Probes are exempted through the shared predicate rather than per-route
    // `config: { rateLimit: false }`, so the exemption stays visible in the one
    // place every other bucket decision is made (and stays testable alongside
    // the `max`/`keyGenerator` invariant). The plugin runs `keyGenerator` before
    // consulting this, so an exempt request still computes a key — it is simply
    // never counted against it.
    allowList: (request) => budgetFor(request) === 'exempt',
    keyGenerator: (request) => {
      // Namespaced so one purpose's storm can't exhaust another's budget for the
      // same client IP. Resolved from `budgetFor` first so it stays in lockstep
      // with `max` above.
      const kind = budgetFor(request);
      switch (kind) {
        case 'webhook': return `wh:${request.ip}`;
        case 'carrier_media': return `cm:${request.ip}`;
        case 'station': return `st:${request.ip}`;
        case 'internal': return `int:${request.ip}`;
        // Its own namespace, never the plain `<ip>` counter: one counter under two ceilings
        // would let a NAT's bearer traffic 429 every unauthenticated request from that IP.
        case 'ip_auth': return `ipa:${request.ip}`;
        // `exempt` is not limited, but the plugin still computes a key for it
        // before consulting `allowList`, so it needs a value. The plain IP is
        // the honest one — nothing is ever counted against it.
        case 'exempt': case 'ip': return request.ip;
        // Exhaustive on purpose — see the note in `maxFor` above.
        default: {
          const unreachable: never = kind;
          return unreachable;
        }
      }
    },
    // The ONLY 429 emission point. The plugin calls it exactly once per rejected
    // request, immediately before throwing the 429, and its re-entry latch
    // (`rateLimitRan`) means a request cannot be counted twice. It is `onExceeded`
    // and NOT `onExceeding`, which fires on every request that is *not* exceeded
    // and is therefore an allowed-request hook, not a rejection signal. Counting
    // here rather than inferring from the error handler also keeps 429s we raise
    // elsewhere out of the series. `bucket_kind` comes from the same predicate
    // that charged the bucket, so the metric cannot drift from the ceiling in
    // effect.
    //
    // Wrapped: the plugin awaits this hook inside the request path, so a throw
    // here would turn the intended 429 into a 500 — the same failure mode this
    // file's header calls out for `keyGenerator`. `trackRateLimitRejected`
    // already guards both metric writes with `safeEmit`, so this is depth rather
    // than the only defence, and it must never swallow anything but its own
    // observability work.
    onExceeded: (request: FastifyRequest) => {
      try {
        const kind = budgetFor(request);
        // Narrowing, not a guess: `allowList` returns true for `exempt`, so the
        // plugin cannot reach this hook with one.
        if (kind === 'exempt') return;
        trackRateLimitRejected(kind, routeClassFor(request.url));
      } catch {
        // Losing one 429 sample is strictly better than converting a rate-limit
        // rejection into a server error.
      }
    },
    errorResponseBuilder: (_request, context) => rateLimitErrorBody(context.ttl),
  });
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * Whether this request goes on when the limiter's store cannot be reached, instead of the 500
     * every other request gets. Never a `rateLimit` option: a route with an object there gets a
     * counter of its own and leaves the bucket it shares with the other routes.
     */
    limiterDown?: (request: FastifyRequest) => boolean;
  }
}

/**
 * For a route with `config.limiterDown`: wrap the limiter's own hook, so its store failing lets the
 * requests the route names through. The count, the ceiling and the 429 are untouched. Called by the
 * plugin that registers the route, before it: the limiter's app-scope `onRoute` runs first and
 * leaves the limiter last in the route's `onRequest`. An app with no limiter has nothing to wrap.
 */
export function letThroughWhenLimiterIsDown(app: FastifyInstance): void {
  app.addHook('onRoute', (route) => {
    const goesOn = route.config?.limiterDown;
    if (!goesOn || !route.onRequest) return;
    const hooks = (Array.isArray(route.onRequest) ? [...route.onRequest] : [route.onRequest]) as unknown[];
    const limiter = hooks.pop() as (this: unknown, request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    const guarded = async function limiterOrThrough(this: unknown, request: FastifyRequest, reply: FastifyReply): Promise<void> {
      try {
        await limiter.call(this, request, reply);
      } catch (err) {
        // The 429 is thrown too, as the authored body.
        if ((err as { statusCode?: unknown } | null)?.statusCode === 429 || !goesOn(request)) throw err;
        log.warn({ err, route: route.url }, 'Rate limiter unavailable — letting a signed media upgrade through to its own checks');
      }
    };
    route.onRequest = [...hooks, guarded] as typeof route.onRequest;
  });
}

/**
 * The authored 429 body, THROWN as a plain object (as `@fastify/rate-limit` throws it);
 * `error-handler.middleware.ts` keeps its label and `retryAfter`. One builder for both
 * limiters, so a client reads one shape whichever bucket refused it.
 */
function rateLimitErrorBody(ttlMs: number, message?: (retryAfterSeconds: number) => string): {
  error: string; message: string; statusCode: 429; retryAfter: number;
} {
  const seconds = Math.round(ttlMs / 1000);
  return {
    error: 'Too Many Requests',
    message: message ? message(seconds) : `Rate limit exceeded. Try again in ${seconds} seconds.`,
    statusCode: 429,
    retryAfter: seconds,
  };
}

/** Charges the per-user bucket for a verified caller; throws the 429 when it is spent. */
export type ChargeUserRateLimit = (request: FastifyRequest & { user: UserRecord }, reply: FastifyReply) => Promise<void>;

declare module 'fastify' {
  interface FastifyInstance {
    /**
     * Set on the root app by {@link registerUserRateLimit} (`app.ts`), so every scope
     * inherits it. Optional because an app built from route plugins alone (unit tests)
     * has none, and the session middleware then charges nothing.
     */
    chargeUserRateLimit?: ChargeUserRateLimit;
  }
}

export interface UserRateLimitOptions {
  /** Max requests per window per verified user. Default 600 (`RATE_LIMIT_USER_MAX`). */
  max?: number;
  /** The IP buckets' window (`RATE_LIMIT_WINDOW`). Default '1 minute'. */
  timeWindow?: string | number;
}

/**
 * The per-USER bucket (decision Q9, amended 2026-11-01), keyed `u:<user id>` on the user
 * the session middleware verified, never on anything a client sent. `sessionMiddleware`
 * charges it once `request.user` is set, so it covers every route that authenticates a
 * person and no route can forget it. Super-admin routes (their own JWT, no `request.user`)
 * are not charged; they stay on the IP buckets.
 *
 * Built on `createRateLimit`, not `app.rateLimit()`: the latter's handler returns at once
 * on a request the app-scope limiter already ran on (both share the plugin's one
 * per-request latch), so a second limiter built that way would count nothing.
 * `createRateLimit` only counts, so the 429 is raised here, with the plugin's body and
 * headers and the same `rate_limit_rejected_total` series (`bucket_kind="user"`).
 *
 * Same store as the IP buckets (Redis in production) and the same `skipOnError: false`:
 * during a Redis outage an authenticated request is a masked 5xx, never a 401 (which the
 * console reads as a signed-out session). On success it sets no `x-ratelimit-*` header;
 * those stay the IP bucket's.
 *
 * Register after {@link registerRateLimit}, which provides `createRateLimit`.
 */
export function registerUserRateLimit(app: FastifyInstance, opts?: UserRateLimitOptions): void {
  const max = opts?.max ?? DEFAULT_USER_MAX;
  const timeWindow = opts?.timeWindow ?? DEFAULT_WINDOW;
  app.decorate('chargeUserRateLimit', createUserRateLimit(app, { namespace: 'u', max, timeWindow }));
  log.info({ max, timeWindow }, 'Per-user rate limit registered');
}

/**
 * A per-USER bucket keyed `<namespace>:<user id>`: the mechanism behind
 * {@link registerUserRateLimit}, and a route's own tighter per-user cap (the uplink probe's
 * `up:`), charged after `request.user` is set. The namespace keeps each cap its own counter,
 * so a route cap never spends, or is spent by, the general per-user budget. A 429 is the
 * same body and headers as every other bucket's, counted as `bucket_kind="user"`.
 *
 * Needs `createRateLimit`, which {@link registerRateLimit} provides; throws without it, so
 * a cap cannot silently be missing.
 */
export function createUserRateLimit(
  app: FastifyInstance,
  opts: {
    namespace: string;
    max: number;
    timeWindow?: string | number;
    /** The 429's `message`, from the seconds to wait; default "Rate limit exceeded. Try again in N seconds." */
    message?: (retryAfterSeconds: number) => string;
  },
): ChargeUserRateLimit {
  if (!app.hasDecorator('createRateLimit')) {
    throw new Error('createUserRateLimit needs @fastify/rate-limit registered first (registerRateLimit)');
  }
  const limit = app.createRateLimit({
    max: opts.max,
    timeWindow: opts.timeWindow ?? DEFAULT_WINDOW,
    // `request.user` is set by every caller before this runs; a missing one (unreachable)
    // lands in one shared bucket rather than throwing inside the request path.
    keyGenerator: (request) => `${opts.namespace}:${request.user?.id ?? ''}`,
  });

  return async (request, reply) => {
    const result = await limit(request);
    if (result.isAllowed || !result.isExceeded) return;
    try {
      trackRateLimitRejected('user', routeClassFor(request.url));
    } catch {
      // As in `onExceeded`: losing one sample beats turning the 429 into a 500.
    }
    void reply.header('x-ratelimit-limit', result.max);
    void reply.header('x-ratelimit-remaining', 0);
    void reply.header('x-ratelimit-reset', result.ttlInSeconds);
    void reply.header('retry-after', result.ttlInSeconds);
    throw rateLimitErrorBody(result.ttl, opts.message);
  };
}
