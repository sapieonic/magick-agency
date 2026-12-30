/**
 * The wire format between the primary and the processes it forks (`docs/scaling.md` §4):
 * one envelope over Node's `child_process` channel (JSON serialisation, so a socket handle
 * can ride along), and one decoder per message type.
 *
 * ── Decoders, in the pacing bus's pattern ───────────────────────────────────
 * Every type has a decoder `(raw: unknown) => Body | null`, like
 * `parsePacingInvalidationEvent`: a malformed body or an unknown type decodes to null and
 * is dropped (an event) or answered `malformed` / `unsupported` (a request), never thrown
 * on. Both ends run the same bundle, so a mismatch is a bug, not a rolling upgrade; it is
 * still refused rather than trusted, because these messages drive dials and shutdowns.
 *
 * ── What may cross ──────────────────────────────────────────────────────────
 * Plain JSON: ids, numbers, strings, and records whose dates the decoder revives. Never a
 * callback, a class instance or a socket's audio. No media frame ever crosses IPC.
 */
import { AGENCY_STATION_CAPABILITIES, type AgencyStationCapability, type AgencyStationServerFrame } from '@magick-agency/contracts/agency';
import { parsePacingInvalidationEvent, type PacingInvalidationEvent } from '../agency/pacing/invalidation-bus.js';
import { parseCacheInvalidation, type CacheInvalidation } from '../cache/cache-invalidation.js';
import type { DialCommand } from '../agency/dial-dispatcher.js';
import type { AgencyManualCallRecord } from '../db/models/agency.model.js';
import type { UnrecordedEnd } from '../agency/reaper.js';
import type { PlivoCallbackKind } from '../telephony/plivo/plivo.webhook.js';
import type { TwilioCallbackKind } from '../api/routes/webhooks/twilio.js';
import { PLIVO_SIGNATURE_V3_HEADER, PLIVO_SIGNATURE_V3_NONCE_HEADER } from '../telephony/plivo/plivo-signature.js';
import { CHILD_ROLES, type ChildRole } from './roles.js';
import { decodeDialCommand, decodeManualCallRecord } from './record-codecs.js';
import { stateFromWire, type TenantAccessState } from '../tenant-access/types.js';

export const IPC_PROTOCOL_VERSION = 1 as const;

export const IPC_ERROR_CODES = [
  /** No response within the request's deadline. The receiver may still act on it. */
  'timeout',
  /** The channel closed (the other process exited) with the request outstanding. */
  'gone',
  /** Not sent: the channel is closed, or the in-flight cap is reached. */
  'refused',
  /** The receiver has no handler for this request type. */
  'unsupported',
  /** The request or response body did not decode. */
  'malformed',
  /** The receiver's handler threw. */
  'handler_error',
] as const;
export type IpcErrorCode = (typeof IPC_ERROR_CODES)[number];

export interface IpcEventEnvelope {
  v: typeof IPC_PROTOCOL_VERSION;
  kind: 'event';
  type: string;
  body: unknown;
  /** W3C `traceparent` of the sender's active span, when there is one. */
  tp?: string;
}

export interface IpcRequestEnvelope {
  v: typeof IPC_PROTOCOL_VERSION;
  kind: 'req';
  id: number;
  type: string;
  body: unknown;
  /** The sender gives up after this long; the receiver may use it to bound its own work. */
  deadlineMs: number;
  tp?: string;
}

export type IpcResponseEnvelope =
  | { v: typeof IPC_PROTOCOL_VERSION; kind: 'res'; id: number; ok: true; body: unknown }
  | { v: typeof IPC_PROTOCOL_VERSION; kind: 'res'; id: number; ok: false; error: { code: IpcErrorCode; message: string } };

/**
 * An upgraded socket handed to a media worker (`docs/scaling.md` §2.2), sent WITH the
 * socket handle. Not a request: the worker completes the handshake on the socket itself.
 */
export interface WsHandoff {
  v: typeof IPC_PROTOCOL_VERSION;
  kind: 'handoff';
  route: 'station' | 'pstn' | 'listen';
  method: 'GET';
  /** Path and query, verbatim. */
  url: string;
  httpVersion: string;
  /** Verbatim header pairs, so `x-forwarded-for`, `x-client` and `sec-websocket-*` survive. */
  rawHeaders: string[];
  /** Base64 of the bytes after the headers (usually empty). */
  head: string;
  /** The primary's request id, so both processes' lines for the upgrade join. */
  requestId: string;
}

export type IpcEnvelope = IpcEventEnvelope | IpcRequestEnvelope | IpcResponseEnvelope;

const MAX_HANDOFF_HEADERS = 256;

export function parseWsHandoff(raw: unknown): WsHandoff | null {
  if (!isRecord(raw) || raw['v'] !== IPC_PROTOCOL_VERSION || raw['kind'] !== 'handoff') return null;
  const { route, method, url, httpVersion, rawHeaders, head, requestId } = raw;
  if (route !== 'station' && route !== 'pstn' && route !== 'listen') return null;
  if (method !== 'GET' || typeof url !== 'string' || !url.startsWith('/') || url.length > 8192) return null;
  if (typeof httpVersion !== 'string' || !/^1\.[01]$/.test(httpVersion)) return null;
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0 || rawHeaders.length > MAX_HANDOFF_HEADERS * 2) return null;
  if (!rawHeaders.every((h) => typeof h === 'string')) return null;
  if (typeof head !== 'string' || typeof requestId !== 'string' || requestId.length > 256) return null;
  return { v: 1, kind: 'handoff', route, method, url, httpVersion, rawHeaders: rawHeaders as string[], head, requestId };
}

const MAX_TYPE_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 500;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isPositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isNonNegativeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128;
const isIdList = (v: unknown, max = 100_000): v is string[] => Array.isArray(v) && v.length <= max && v.every(isId);
const isType = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_TYPE_LENGTH && /^[a-z][a-z0-9_.]*$/.test(v);

/** Decode the envelope only (not the body). Null for anything that is not one. */
export function parseIpcEnvelope(raw: unknown): IpcEnvelope | null {
  if (!isRecord(raw) || raw['v'] !== IPC_PROTOCOL_VERSION) return null;
  const tp = typeof raw['tp'] === 'string' && raw['tp'].length <= 128 ? raw['tp'] : undefined;
  switch (raw['kind']) {
    case 'event':
      if (!isType(raw['type'])) return null;
      return { v: 1, kind: 'event', type: raw['type'], body: raw['body'], ...(tp ? { tp } : {}) };
    case 'req':
      if (!isPositiveInt(raw['id']) || !isType(raw['type']) || !isPositiveInt(raw['deadlineMs'])) return null;
      return { v: 1, kind: 'req', id: raw['id'], type: raw['type'], body: raw['body'], deadlineMs: raw['deadlineMs'], ...(tp ? { tp } : {}) };
    case 'res': {
      if (!isPositiveInt(raw['id'])) return null;
      if (raw['ok'] === true) return { v: 1, kind: 'res', id: raw['id'], ok: true, body: raw['body'] };
      if (raw['ok'] !== false || !isRecord(raw['error'])) return null;
      const code = raw['error']['code'];
      const message = raw['error']['message'];
      if (!(IPC_ERROR_CODES as readonly unknown[]).includes(code) || typeof message !== 'string') return null;
      return {
        v: 1, kind: 'res', id: raw['id'], ok: false,
        error: { code: code as IpcErrorCode, message: message.slice(0, MAX_ERROR_MESSAGE_LENGTH) },
      };
    }
    default:
      return null;
  }
}

// ─── Bodies ─────────────────────────────────────────────────────────────────

/** A child announcing it has booted and will now take work. */
export interface ReadyBody {
  role: ChildRole;
  slot: number;
  pid: number;
  /** A media worker's replica id (the station ownership keys name it). */
  replicaId?: string;
}

/** One analysis process's vendor rate-limit pause, to be applied by every other one (D10). */
export interface RatePausedBody {
  /** Epoch ms the pause ends. Same host, same clock. */
  untilMs: number;
  /** How many consecutive openings this is, so the others escalate in step. */
  consecutive: number;
}

export interface ShutdownBody {
  /** How long the child has before the primary stops waiting and kills it. */
  graceMs: number;
}

export interface HealthBody {
  role: ChildRole;
  slot: number;
  pid: number;
  /** Event-loop utilisation since the previous ping, 0..1. */
  elu: number;
  /** Units of work in flight: analysis jobs, or live calls on a media worker. */
  inFlight: number;
  /** An analysis process: how long its vendor rate-limit pause has left (0 when not paused). */
  pausedForMs: number;
  /** p99 event-loop delay since the previous ping, ms. */
  loopDelayP99Ms: number;
  draining: boolean;
}

export type EmptyBody = Record<string, never>;

export function parseEmptyBody(raw: unknown): EmptyBody | null {
  return raw === undefined || isRecord(raw) ? {} : null;
}

export function parseReadyBody(raw: unknown): ReadyBody | null {
  if (!isRecord(raw)) return null;
  const { role, slot, pid } = raw;
  if (!(CHILD_ROLES as readonly unknown[]).includes(role) || !isNonNegativeInt(slot) || !isPositiveInt(pid)) return null;
  const replicaId = raw['replicaId'];
  if (replicaId !== undefined && !isId(replicaId)) return null;
  return { role: role as ChildRole, slot, pid, ...(replicaId !== undefined ? { replicaId } : {}) };
}

export function parseRatePausedBody(raw: unknown): RatePausedBody | null {
  if (!isRecord(raw)) return null;
  const { untilMs, consecutive } = raw;
  if (!isPositiveInt(untilMs) || !isPositiveInt(consecutive) || consecutive > 64) return null;
  return { untilMs, consecutive };
}

export function parseShutdownBody(raw: unknown): ShutdownBody | null {
  if (!isRecord(raw) || !isPositiveInt(raw['graceMs'])) return null;
  return { graceMs: raw['graceMs'] };
}

export function parseHealthBody(raw: unknown): HealthBody | null {
  if (!isRecord(raw)) return null;
  const { role, slot, pid, elu, inFlight, pausedForMs, loopDelayP99Ms, draining } = raw;
  if (!(CHILD_ROLES as readonly unknown[]).includes(role) || !isNonNegativeInt(slot) || !isPositiveInt(pid)) return null;
  if (typeof elu !== 'number' || !(elu >= 0 && elu <= 1) || !isNonNegativeInt(inFlight)) return null;
  if (!isNonNegativeInt(pausedForMs) || typeof draining !== 'boolean') return null;
  if (typeof loopDelayP99Ms !== 'number' || !(loopDelayP99Ms >= 0)) return null;
  return { role: role as ChildRole, slot, pid, elu, inFlight, pausedForMs, loopDelayP99Ms, draining };
}

// ─── Media worker bodies ────────────────────────────────────────────────────

export interface StationAttachedBody {
  sessionId: string;
  campaignId: string | null;
  tenantId: string;
  accountId: string;
  /** The station's capabilities (known values only, `AGENCY_STATION_CAPABILITIES`). */
  caps: AgencyStationCapability[];
  replicaId: string;
}
export interface StationDetachedBody { sessionId: string }
/** A worker's session ended (left): the primary forgets its detach time (agent station BE-11). */
export interface StationEndedBody { sessionId: string }
export interface StationSnapshotBody {
  replicaId: string;
  sessions: Array<{ sessionId: string; campaignId: string | null; tenantId: string; accountId: string; caps: AgencyStationCapability[] }>;
}
export interface StationBroadcastBody { campaignId: string; frame: AgencyStationServerFrame }
export interface StationSendBody { sessionId: string; frame: AgencyStationServerFrame }
export interface PacingRevokeBody { campaignId: string | null; upTo: number }
export interface AccountScopeBody { tenantId: string; accountId: string }
/** One tenant carrier account (a `telephony_credentials` id). */
export interface CredentialScopeBody { credentialId: string }
export interface AttemptIdsBody { attemptIds: string[] }
export interface DialExecuteBody { cmd: DialCommand; grant: number }
export interface CoreInjectBody { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; url: string; headers: Record<string, string>; payload?: string }
export interface CoreInjectAnswer { statusCode: number; headers: Record<string, string | string[]>; body: string }
export interface CarrierWebhookBody { callId: string; token: string | null; body: unknown }
export interface CarrierWebhookAnswer { statusCode: number; body: { status: boolean } }
/**
 * A Plivo callback forwarded to the worker that holds its call (`docs/scaling.md` §3.2):
 * the route's parsed input, with exactly what the V3 signature check needs (the public
 * URL Plivo called, the form params, and only the two signature headers).
 */
export interface CarrierPlivoCallbackBody {
  kind: PlivoCallbackKind;
  callId: string;
  token: string | null;
  url: string;
  params: Record<string, string>;
  headers: Partial<Record<PlivoSignatureHeader, string>>;
}
/** What Plivo is answered with: the answer callback's XML, or a status body. */
export interface CarrierPlivoCallbackAnswer { statusCode: number; contentType: 'text/xml' | 'application/json'; body: string }
/**
 * A Twilio callback forwarded to the worker that holds its call (docs/twilio.md §2.7, blocker 6):
 * the same shape as Plivo's, with only Twilio's one signature header. The handler that verifies
 * and runs it is `handleTwilioCallback` (`api/routes/webhooks/twilio.ts`).
 */
export interface CarrierTwilioCallbackBody {
  kind: TwilioCallbackKind;
  callId: string;
  token: string | null;
  url: string;
  params: Record<string, string>;
  headers: Partial<Record<TwilioSignatureHeader, string>>;
}
/** What Twilio is answered with: the answer callback's TwiML, or a status body. */
export interface CarrierTwilioCallbackAnswer { statusCode: number; contentType: 'text/xml' | 'application/json'; body: string }
/**
 * A GosSIP callback the primary has verified, for the worker that holds its call (docs/gossip.md
 * §6): the call's token, checked there, and the body as received. The handler is
 * `handleGossipCallback` (`api/routes/webhooks/gossip.ts`).
 */
export interface CarrierGossipCallbackBody { callId: string; token: string | null; body: string }
/** Why the trunk sync should push to the GosSIP edge again (docs/gossip.md GS8). */
export interface GossipRequestSyncBody { reason: string }
export interface SessionBody { sessionId: string }
/**
 * The slots one live call holds, so the primary can release them if its worker dies.
 * `credentialId`: the tenant carrier account it was admitted on (CR13), null on the service's
 * own account; a lease without the field (an older worker) reads as null.
 */
export interface CallLease {
  callId: string;
  concurrencyKey: string;
  tenantId: string;
  accountId: string;
  provider: string;
  credentialId: string | null;
}
export interface ReaperSnapshotBody {
  activeAttemptIds: string[];
  /** Attempts the worker's dialer could not write `ended`, each saying whether its dial's outcome is unknown. */
  unrecordedEnds: UnrecordedEnd[];
  manualActiveIds: string[];
  activeCallIds: string[];
  leases: CallLease[];
}
export interface ManualCallRowsBody { rows: AgencyManualCallRecord[] }
/**
 * Live call listening (`docs/listening.md` §4, LS10): end a supervisor's listens wherever they are.
 * `permission_revoked`: their membership changed (the primary's member routes); each worker
 * re-checks that supervisor's sessions against the database now and ends those that may no longer
 * go on (`listenIds` null), and `change` says how the membership changed: `revoked` (a role change
 * or a removal) fails closed, `added` (a seat added) leaves a check it could not make to the
 * periodic pass (LS22 w). `superseded`: their new listen was admitted in another process; exactly
 * `listenIds` end (no `change`; a worker sends this to the primary, which ends its own and relays
 * it to the other workers).
 */
export interface ListenRevokeBody {
  tenantId: string;
  userId: string;
  reason: 'permission_revoked' | 'superseded';
  listenIds: string[] | null;
  /** How the membership changed: on `permission_revoked` only. */
  change?: 'added' | 'revoked';
}
/**
 * Primary → every media worker: a tenant's access changed (docs/tenant-access.md TA15). `state`
 * null: the account is active again. The body is snake_case `tenant_id` and the state, whose dates
 * cross as ISO strings (`TenantAccessWire`, docs/tenant-access.md §5) and are revived on decode.
 */
export interface TenantAccessChangedBody {
  tenant_id: string;
  state: TenantAccessState | null;
}
/** A media worker took or gave back a call's slots (`docs/scaling.md` §6.1). */
export type CallLeaseBody = { op: 'held'; lease: CallLease } | { op: 'released'; concurrencyKey: string };

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const nullableId = (v: unknown): v is string | null => v === null || isId(v);

/** A station's capabilities: an array of strings, the known ones kept (an unknown one is ignored, as on the upgrade). */
function parseCapsList(v: unknown): AgencyStationCapability[] | null {
  if (!Array.isArray(v) || v.length > 16 || !v.every((c) => typeof c === 'string')) return null;
  return AGENCY_STATION_CAPABILITIES.filter((c) => (v as string[]).includes(c));
}
export function parseStationAttached(raw: unknown): StationAttachedBody | null {
  if (!isRecord(raw) || !isId(raw['sessionId']) || !nullableId(raw['campaignId']) || !isId(raw['replicaId'])
    || !isId(raw['tenantId']) || !isId(raw['accountId'])) return null;
  const caps = parseCapsList(raw['caps']);
  if (!caps) return null;
  return {
    sessionId: raw['sessionId'], campaignId: raw['campaignId'], tenantId: raw['tenantId'], accountId: raw['accountId'],
    caps, replicaId: raw['replicaId'],
  };
}
export function parseStationDetached(raw: unknown): StationDetachedBody | null {
  return isRecord(raw) && isId(raw['sessionId']) ? { sessionId: raw['sessionId'] } : null;
}
export function parseStationEnded(raw: unknown): StationEndedBody | null {
  return isRecord(raw) && isId(raw['sessionId']) ? { sessionId: raw['sessionId'] } : null;
}
export function parseStationSnapshot(raw: unknown): StationSnapshotBody | null {
  if (!isRecord(raw) || !isId(raw['replicaId']) || !Array.isArray(raw['sessions'])) return null;
  const sessions: StationSnapshotBody['sessions'] = [];
  for (const s of raw['sessions']) {
    if (!isRecord(s) || !isId(s['sessionId']) || !nullableId(s['campaignId']) || !isId(s['tenantId']) || !isId(s['accountId'])) return null;
    const caps = parseCapsList(s['caps']);
    if (!caps) return null;
    sessions.push({ sessionId: s['sessionId'], campaignId: s['campaignId'], tenantId: s['tenantId'], accountId: s['accountId'], caps });
  }
  return { replicaId: raw['replicaId'], sessions };
}
export function parseStationBroadcast(raw: unknown): StationBroadcastBody | null {
  if (!isRecord(raw) || !isId(raw['campaignId']) || !isRecord(raw['frame']) || typeof raw['frame']['event'] !== 'string') return null;
  return { campaignId: raw['campaignId'], frame: raw['frame'] as unknown as AgencyStationServerFrame };
}
export function parseStationSend(raw: unknown): StationSendBody | null {
  if (!isRecord(raw) || !isId(raw['sessionId']) || !isRecord(raw['frame']) || typeof raw['frame']['event'] !== 'string') return null;
  return { sessionId: raw['sessionId'], frame: raw['frame'] as unknown as AgencyStationServerFrame };
}
export function parsePacingRevoke(raw: unknown): PacingRevokeBody | null {
  if (!isRecord(raw) || !nullableId(raw['campaignId']) || !isNonNegativeInt(raw['upTo'])) return null;
  return { campaignId: raw['campaignId'], upTo: raw['upTo'] };
}
export function parseAccountScope(raw: unknown): AccountScopeBody | null {
  return isRecord(raw) && isId(raw['tenantId']) && isId(raw['accountId']) ? { tenantId: raw['tenantId'], accountId: raw['accountId'] } : null;
}
export function parseCredentialScope(raw: unknown): CredentialScopeBody | null {
  return isRecord(raw) && isId(raw['credentialId']) ? { credentialId: raw['credentialId'] } : null;
}
export function parseAttemptIds(raw: unknown): AttemptIdsBody | null {
  return isRecord(raw) && isIdList(raw['attemptIds']) ? { attemptIds: raw['attemptIds'] } : null;
}
export function parseDialExecute(raw: unknown): DialExecuteBody | null {
  if (!isRecord(raw) || !isNonNegativeInt(raw['grant'])) return null;
  const cmd = decodeDialCommand(raw['cmd']);
  return cmd ? { cmd, grant: raw['grant'] } : null;
}
function isValueRecord(v: unknown, values: (x: unknown) => boolean): boolean {
  return isRecord(v) && Object.values(v).every(values);
}
export function parseCoreInject(raw: unknown): CoreInjectBody | null {
  if (!isRecord(raw)) return null;
  const { method, url, headers, payload } = raw;
  if (!(HTTP_METHODS as readonly unknown[]).includes(method) || typeof url !== 'string' || !url.startsWith('/api/v1/')) return null;
  if (!isValueRecord(headers, (x) => typeof x === 'string')) return null;
  if (payload !== undefined && typeof payload !== 'string') return null;
  return { method: method as CoreInjectBody['method'], url, headers: headers as Record<string, string>, ...(payload !== undefined ? { payload } : {}) };
}
export function parseCoreInjectAnswer(raw: unknown): CoreInjectAnswer | null {
  if (!isRecord(raw) || !isNonNegativeInt(raw['statusCode']) || typeof raw['body'] !== 'string') return null;
  if (!isValueRecord(raw['headers'], (x) => typeof x === 'string' || (Array.isArray(x) && x.every((y) => typeof y === 'string')))) return null;
  return { statusCode: raw['statusCode'], headers: raw['headers'] as Record<string, string | string[]>, body: raw['body'] };
}
export function parseCarrierWebhook(raw: unknown): CarrierWebhookBody | null {
  if (!isRecord(raw) || !isId(raw['callId'])) return null;
  const token = raw['token'];
  if (token !== null && typeof token !== 'string') return null;
  return { callId: raw['callId'], token, body: raw['body'] };
}
export function parseCarrierWebhookAnswer(raw: unknown): CarrierWebhookAnswer | null {
  if (!isRecord(raw) || !isNonNegativeInt(raw['statusCode']) || !isRecord(raw['body']) || typeof raw['body']['status'] !== 'boolean') return null;
  return { statusCode: raw['statusCode'], body: { status: raw['body']['status'] } };
}
const PLIVO_CALLBACK_KINDS: readonly PlivoCallbackKind[] = ['answer', 'status', 'recording'];
/** The only headers a forwarded Plivo callback carries: the two its signature is read from. */
export const PLIVO_SIGNATURE_HEADERS = [PLIVO_SIGNATURE_V3_HEADER, PLIVO_SIGNATURE_V3_NONCE_HEADER] as const;
export type PlivoSignatureHeader = (typeof PLIVO_SIGNATURE_HEADERS)[number];
const MAX_PLIVO_PARAMS = 256;
const MAX_PLIVO_PARAM_LENGTH = 8192;
const MAX_PLIVO_URL_LENGTH = 8192;
const MAX_PLIVO_ANSWER_BODY = 64 * 1024;
const PLIVO_ANSWER_TYPES = ['text/xml', 'application/json'] as const;

/**
 * Whether `url` is an absolute `https:` URL, read as the dial and the config read it (`new URL`,
 * so the scheme's case does not matter): a base written `HTTPS://…` dials and verifies in one
 * process, so its forwarded callbacks must decode too.
 */
function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * A forwarded carrier callback (Plivo's, Twilio's): a known kind, a call id, the token, the
 * https URL the carrier called, bounded form params, and exactly the carrier's signature
 * headers, nothing else.
 */
function parseForwardedCallback<K extends string, H extends string>(
  raw: unknown,
  kinds: readonly K[],
  signatureHeaders: readonly H[],
): { kind: K; callId: string; token: string | null; url: string; params: Record<string, string>; headers: Partial<Record<H, string>> } | null {
  if (!isRecord(raw) || !isId(raw['callId'])) return null;
  const { kind, token, url, params, headers } = raw;
  if (!(kinds as readonly unknown[]).includes(kind)) return null;
  if (token !== null && typeof token !== 'string') return null;
  if (typeof url !== 'string' || url.length > MAX_PLIVO_URL_LENGTH || !isHttpsUrl(url)) return null;
  if (!isRecord(params)) return null;
  const entries = Object.entries(params);
  if (entries.length > MAX_PLIVO_PARAMS) return null;
  if (!entries.every(([k, v]) => k.length <= 128 && typeof v === 'string' && v.length <= MAX_PLIVO_PARAM_LENGTH)) return null;
  // Exactly the signature headers, nothing else: a forwarded callback carries no other.
  if (!isRecord(headers)) return null;
  const out: Partial<Record<H, string>> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!(signatureHeaders as readonly string[]).includes(k) || typeof v !== 'string' || v.length > 4096) return null;
    out[k as H] = v;
  }
  return { kind: kind as K, callId: raw['callId'], token, url, params: params as Record<string, string>, headers: out };
}
/** A forwarded callback's answer: an HTTP status, XML or JSON, a bounded body. */
function parseForwardedCallbackAnswer(raw: unknown): CarrierPlivoCallbackAnswer | null {
  if (!isRecord(raw)) return null;
  const { statusCode, contentType, body } = raw;
  if (!isNonNegativeInt(statusCode) || statusCode < 100 || statusCode > 599) return null;
  if (!(PLIVO_ANSWER_TYPES as readonly unknown[]).includes(contentType)) return null;
  if (typeof body !== 'string' || body.length > MAX_PLIVO_ANSWER_BODY) return null;
  return { statusCode, contentType: contentType as CarrierPlivoCallbackAnswer['contentType'], body };
}
export function parseCarrierPlivoCallback(raw: unknown): CarrierPlivoCallbackBody | null {
  return parseForwardedCallback(raw, PLIVO_CALLBACK_KINDS, PLIVO_SIGNATURE_HEADERS);
}
export function parseCarrierPlivoCallbackAnswer(raw: unknown): CarrierPlivoCallbackAnswer | null {
  return parseForwardedCallbackAnswer(raw);
}

/** The route's own limit (`GOSSIP_CALLBACK_MAX_BYTES`). */
const MAX_GOSSIP_CALLBACK_BODY = 64 * 1024;

const TWILIO_CALLBACK_KINDS: readonly TwilioCallbackKind[] = ['answer', 'status', 'recording'];
/**
 * The only header a forwarded Twilio callback carries: `X-Twilio-Signature`, lower-cased as
 * Fastify reads it (docs/twilio.md §2.7). The Twilio signature module's header name must be
 * this one (`test/unit/cluster/ipc-protocol.test.ts`).
 */
export const TWILIO_SIGNATURE_HEADERS = ['x-twilio-signature'] as const;
export type TwilioSignatureHeader = (typeof TWILIO_SIGNATURE_HEADERS)[number];

export function parseCarrierTwilioCallback(raw: unknown): CarrierTwilioCallbackBody | null {
  return parseForwardedCallback(raw, TWILIO_CALLBACK_KINDS, TWILIO_SIGNATURE_HEADERS);
}
export function parseCarrierTwilioCallbackAnswer(raw: unknown): CarrierTwilioCallbackAnswer | null {
  return parseForwardedCallbackAnswer(raw);
}
export function parseCarrierGossipCallback(raw: unknown): CarrierGossipCallbackBody | null {
  if (!isRecord(raw) || !isId(raw['callId'])) return null;
  const { token, body } = raw;
  if (token !== null && (typeof token !== 'string' || token.length > 1024)) return null;
  if (typeof body !== 'string' || body.length > MAX_GOSSIP_CALLBACK_BODY) return null;
  return { callId: raw['callId'], token, body };
}
export function parseGossipRequestSync(raw: unknown): GossipRequestSyncBody | null {
  return isRecord(raw) && isId(raw['reason']) ? { reason: raw['reason'] } : null;
}
export function parseSessionBody(raw: unknown): SessionBody | null {
  return isRecord(raw) && isId(raw['sessionId']) ? { sessionId: raw['sessionId'] } : null;
}
function parseUnrecordedEnds(raw: unknown): UnrecordedEnd[] | null {
  if (!Array.isArray(raw) || raw.length > 100_000) return null;
  const out: UnrecordedEnd[] = [];
  for (const e of raw) {
    if (!isRecord(e) || !isId(e['attemptId']) || typeof e['dialOutcomeUnknown'] !== 'boolean') return null;
    out.push({ attemptId: e['attemptId'], dialOutcomeUnknown: e['dialOutcomeUnknown'] });
  }
  return out;
}
export function parseReaperSnapshot(raw: unknown): ReaperSnapshotBody | null {
  if (!isRecord(raw)) return null;
  const { activeAttemptIds, manualActiveIds, activeCallIds, leases } = raw;
  const unrecordedEnds = parseUnrecordedEnds(raw['unrecordedEnds']);
  if (!isIdList(activeAttemptIds) || !unrecordedEnds || !isIdList(manualActiveIds) || !isIdList(activeCallIds)) return null;
  if (!Array.isArray(leases)) return null;
  const out: CallLease[] = [];
  for (const l of leases) {
    if (!isRecord(l) || !isId(l['callId']) || !isId(l['concurrencyKey']) || !isId(l['tenantId']) || !isId(l['accountId']) || !isId(l['provider'])) return null;
    const credentialId = l['credentialId'] ?? null;
    if (!nullableId(credentialId)) return null;
    out.push({ callId: l['callId'], concurrencyKey: l['concurrencyKey'], tenantId: l['tenantId'], accountId: l['accountId'], provider: l['provider'], credentialId });
  }
  return { activeAttemptIds, unrecordedEnds, manualActiveIds, activeCallIds, leases: out };
}
export function parseCallLease(raw: unknown): CallLeaseBody | null {
  if (!isRecord(raw)) return null;
  if (raw['op'] === 'released') return isId(raw['concurrencyKey']) ? { op: 'released', concurrencyKey: raw['concurrencyKey'] } : null;
  if (raw['op'] !== 'held') return null;
  const snap = parseReaperSnapshot({ activeAttemptIds: [], unrecordedEnds: [], manualActiveIds: [], activeCallIds: [], leases: [raw['lease']] });
  return snap ? { op: 'held', lease: snap.leases[0]! } : null;
}

const LISTEN_REVOKE_MAX_IDS = 100;
export function parseListenRevoke(raw: unknown): ListenRevokeBody | null {
  if (!isRecord(raw) || !isId(raw['tenantId']) || !isId(raw['userId'])) return null;
  const reason = raw['reason'];
  if (reason !== 'permission_revoked' && reason !== 'superseded') return null;
  const ids = raw['listenIds'];
  if (ids !== null && !isIdList(ids, LISTEN_REVOKE_MAX_IDS)) return null;
  // A supersede names what it ends; a revocation re-checks the supervisor, and says how their
  // membership changed.
  if ((reason === 'superseded') !== (ids !== null)) return null;
  const change = raw['change'];
  if (reason === 'superseded') {
    if (change !== undefined) return null;
    return { tenantId: raw['tenantId'], userId: raw['userId'], reason, listenIds: ids === null ? null : [...ids] };
  }
  if (change !== 'added' && change !== 'revoked') return null;
  return { tenantId: raw['tenantId'], userId: raw['userId'], reason, listenIds: null, change };
}

export function parseManualCallRows(raw: unknown): ManualCallRowsBody | null {
  if (!isRecord(raw) || !Array.isArray(raw['rows'])) return null;
  const rows: AgencyManualCallRecord[] = [];
  for (const r of raw['rows']) {
    const row = decodeManualCallRecord(r);
    if (!row) return null;
    rows.push(row);
  }
  return { rows };
}

export function parseTenantAccessChanged(raw: unknown): TenantAccessChangedBody | null {
  if (!isRecord(raw) || !isId(raw['tenant_id'])) return null;
  const state = raw['state'];
  if (state === null) return { tenant_id: raw['tenant_id'], state: null };
  let decoded: TenantAccessState;
  try {
    decoded = stateFromWire(state);
  } catch {
    return null;
  }
  if (decoded.tenantId !== raw['tenant_id']) return null;
  return { tenant_id: raw['tenant_id'], state: decoded };
}

// ─── The catalogue ──────────────────────────────────────────────────────────

/** Fire-and-forget messages, either direction. */
export interface IpcEventMap {
  ready: ReadyBody;
  'analysis.wake': EmptyBody;
  'analysis.rate_paused': RatePausedBody;
  'pacing.invalidate': PacingInvalidationEvent;
  'pacing.revoke': PacingRevokeBody;
  /** Media worker → primary: an in-process cache entry the worker's write made stale (`cache/cache-invalidation.ts`). */
  'cache.invalidate': CacheInvalidation;
  'station.attached': StationAttachedBody;
  'station.detached': StationDetachedBody;
  /** Media worker → primary: a session ended (agent station BE-11: its detach time is forgotten). */
  'station.ended': StationEndedBody;
  'station.snapshot': StationSnapshotBody;
  'station.broadcast': StationBroadcastBody;
  'station.send': StationSendBody;
  'concurrency.invalidate': AccountScopeBody;
  /** Primary → every media worker: a carrier account's own cap changed (CR13). */
  'concurrency.invalidate_credential': CredentialScopeBody;
  /** Primary → every media worker: drop the dialable caller-ID cache (PL13, `campaign-dialability.ts`). */
  'dialable.invalidate': EmptyBody;
  'reaper.forget_unrecorded': AttemptIdsBody;
  'voice.wake_self_heal': EmptyBody;
  'call.lease': CallLeaseBody;
  /** Either way: end a supervisor's listens (revoked, or superseded by a listen elsewhere). */
  'listen.revoke': ListenRevokeBody;
  /** Primary → every media worker: a tenant's account went on hold, changed, or was restored (TA15). */
  'tenant_access.changed': TenantAccessChangedBody;
  /** Media worker → primary: a dial learnt that the GosSIP edge lacks our trunks (docs/gossip.md GS8). */
  'gossip.request_sync': GossipRequestSyncBody;
  /** Primary → every media worker: the GosSIP edge restarted; end the calls it lost (docs/gossip.md §5). */
  'gossip.edge_restarted': EmptyBody;
}

/** Request and response bodies, by request type. */
export interface IpcRequestMap {
  'health.ping': { req: EmptyBody; res: HealthBody };
  shutdown: { req: ShutdownBody; res: EmptyBody };
  'dial.execute': { req: DialExecuteBody; res: EmptyBody };
  'core.inject': { req: CoreInjectBody; res: CoreInjectAnswer };
  'carrier.webhook': { req: CarrierWebhookBody; res: CarrierWebhookAnswer };
  'carrier.plivo_callback': { req: CarrierPlivoCallbackBody; res: CarrierPlivoCallbackAnswer };
  'carrier.twilio_callback': { req: CarrierTwilioCallbackBody; res: CarrierTwilioCallbackAnswer };
  'carrier.gossip_callback': { req: CarrierGossipCallbackBody; res: CarrierWebhookAnswer };
  'agent.return_reserved': { req: SessionBody; res: EmptyBody };
  'reaper.snapshot': { req: EmptyBody; res: ReaperSnapshotBody };
  'softphone.closed_by_sweep': { req: ManualCallRowsBody; res: EmptyBody };
}

export type IpcEventType = keyof IpcEventMap;
export type IpcRequestType = keyof IpcRequestMap;

type Decoder<T> = (raw: unknown) => T | null;

export const IPC_EVENT_DECODERS: { readonly [K in IpcEventType]: Decoder<IpcEventMap[K]> } = {
  ready: parseReadyBody,
  'analysis.wake': parseEmptyBody,
  'analysis.rate_paused': parseRatePausedBody,
  'pacing.invalidate': parsePacingInvalidationEvent,
  'pacing.revoke': parsePacingRevoke,
  'cache.invalidate': parseCacheInvalidation,
  'station.attached': parseStationAttached,
  'station.detached': parseStationDetached,
  'station.ended': parseStationEnded,
  'station.snapshot': parseStationSnapshot,
  'station.broadcast': parseStationBroadcast,
  'station.send': parseStationSend,
  'concurrency.invalidate': parseAccountScope,
  'concurrency.invalidate_credential': parseCredentialScope,
  'dialable.invalidate': parseEmptyBody,
  'reaper.forget_unrecorded': parseAttemptIds,
  'voice.wake_self_heal': parseEmptyBody,
  'call.lease': parseCallLease,
  'listen.revoke': parseListenRevoke,
  'tenant_access.changed': parseTenantAccessChanged,
  'gossip.request_sync': parseGossipRequestSync,
  'gossip.edge_restarted': parseEmptyBody,
};

export const IPC_REQUEST_DECODERS: {
  readonly [K in IpcRequestType]: { req: Decoder<IpcRequestMap[K]['req']>; res: Decoder<IpcRequestMap[K]['res']> };
} = {
  'health.ping': { req: parseEmptyBody, res: parseHealthBody },
  shutdown: { req: parseShutdownBody, res: parseEmptyBody },
  'dial.execute': { req: parseDialExecute, res: parseEmptyBody },
  'core.inject': { req: parseCoreInject, res: parseCoreInjectAnswer },
  'carrier.webhook': { req: parseCarrierWebhook, res: parseCarrierWebhookAnswer },
  'carrier.plivo_callback': { req: parseCarrierPlivoCallback, res: parseCarrierPlivoCallbackAnswer },
  'carrier.twilio_callback': { req: parseCarrierTwilioCallback, res: parseCarrierTwilioCallbackAnswer },
  'carrier.gossip_callback': { req: parseCarrierGossipCallback, res: parseCarrierWebhookAnswer },
  'agent.return_reserved': { req: parseSessionBody, res: parseEmptyBody },
  'reaper.snapshot': { req: parseEmptyBody, res: parseReaperSnapshot },
  'softphone.closed_by_sweep': { req: parseManualCallRows, res: parseEmptyBody },
};

/**
 * How long a sender waits for each request type unless the caller says otherwise. A
 * shutdown is bounded by its own body's grace plus a margin; see `IpcChannel.request`.
 */
export const IPC_DEFAULT_DEADLINES_MS: { readonly [K in IpcRequestType]: number } = {
  'health.ping': 1_000,
  shutdown: 35_000,
  'dial.execute': 40_000,
  'core.inject': 15_000,
  'carrier.webhook': 10_000,
  'carrier.plivo_callback': 10_000,
  'carrier.twilio_callback': 10_000,
  // The edge itself waits 5 s for the answer.
  'carrier.gossip_callback': 4_000,
  'agent.return_reserved': 5_000,
  'reaper.snapshot': 5_000,
  'softphone.closed_by_sweep': 10_000,
};

export function isIpcEventType(type: string): type is IpcEventType {
  return Object.prototype.hasOwnProperty.call(IPC_EVENT_DECODERS, type);
}

export function isIpcRequestType(type: string): type is IpcRequestType {
  return Object.prototype.hasOwnProperty.call(IPC_REQUEST_DECODERS, type);
}
