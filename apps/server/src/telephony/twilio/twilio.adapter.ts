// The Twilio adapter (docs/twilio.md §2.3–§2.8): calls on the service's own Twilio account
// (`createTwilioServiceAdapter`, from env; optional, TW3) or on a tenant's own account
// (`createTwilioAdapter`, from the credential a call is pinned to, TW4). One class, two modes.
//
// Carrier facts it relies on:
//  - Create call (`POST /2010-04-01/Accounts/{sid}/Calls.json`, form-encoded) answers with the
//    call's own id (`sid`, `CA…`): it is the `providerCallId`, and the only id a hangup takes.
//  - `POST …/Calls/{sid}.json` with `Status=completed` ends a call ringing or live (TW10). An
//    unknown call is 404; an ended one is 400 with code 21220: both are "already gone".
//  - On answer Twilio fetches the answer `Url` and runs the TwiML we return: `<Start><Recording>`
//    when the call records, then `<Connect><Stream>` to our bridge, the token in the path (TW8).
//  - Callbacks are signed (`twilio-signature.ts`) with the account's Auth Token.
//  - Twilio retries a callback only as its URL's connection overrides say; by default once, and
//    only when it cannot connect, never on an HTTP answer. The status and recording callbacks we
//    hand it carry overrides that retry a 5xx too (`withTwilioCallbackRetries`).
//  - Twilio QUEUES dials past an account's calls a second rather than refusing them, so the
//    calls-per-second gate in front of the create-call keeps us under it (TW12). The gate counts
//    a subaccount's dials in its owner's window (`twilio-account-owner.ts`), read from the
//    account's `owner_account_sid` (`GET /2010-04-01/Accounts/{sid}.json`).
//  - Answering-machine detection, when the dial asks (`MachineDetection=Enable` with
//    `MachineDetectionTimeout`, `AsyncAmd` left false): synchronous, so Twilio holds the call until
//    its verdict and then fetches the answer `Url` with `AnsweredBy` (`human`, `machine_start`,
//    `fax`, `unknown`; `unknown` when the timeout is reached). Twilio's AMD reference
//    (docs/twilio.md TW11, amended).
//
// Every request goes to the fixed host `TWILIO_API_BASE` (TW5), never one from tenant data or
// env, with redirects refused (so the Authorization header cannot be forwarded) and a timeout.
// The Auth Token is held as a `Secret` and revealed only into the Authorization header and the
// HMAC: it is never logged, put in an error, or on a span; nor is a URL carrying a token.
import { createChildLogger } from '@magick-agency/observability';
import { trackCarrierDialRefusal } from '@magick-agency/observability/metrics/voice';
import {
  MACHINE_DETECTION_MAX_SECONDS,
  type AnnouncementResponseParams,
  type AnswerResponseOptions,
  type CallEvent,
  type CarrierHttpRequest,
  type InitiateCallResult,
  type IvrStepRenderParams,
  type MediaStreamConfig,
  type OutboundCallRequest,
  type ProviderCallStatus,
  type ProviderCapabilities,
  type StartRecordingRequest,
  type TelephonyProvider,
} from '../types.js';
import type { AppConfig } from '../../config/index.js';
import type { ResolvedCredential } from '../credentials/credential-service.js';
import { Secret } from '../credentials/secret.js';
import {
  CarrierAuthRejectedError,
  CarrierDialAbortedError,
  CarrierDialNotSentError,
  CarrierDialOutcomeUnknownError,
  CarrierDialRefusedError,
  CarrierRateLimitedError,
  CarrierRequestTimeoutError,
  isAbortTimeout,
  isConnectPhaseFailure,
  isDialOutcomeUnknown,
  type CarrierDialNotSentReason,
} from '../carrier-errors.js';
import { acquireDialSlot, dialRateKey, getDialRateLimiter, type DialRateLimiter } from '../dial-rate.js';
import { redactUrlTail } from '../voicelink/voicelink.adapter.js';
import { normalizeWebhookBase } from '../../utils/webhook-base.js';
import {
  TWILIO_ACCOUNT_SID,
  TWILIO_API_BASE,
  TWILIO_CALL_SID,
  TWILIO_RECORDING_SID,
  twilioAccountPath,
  twilioRecordingUrl,
} from './twilio-ids.js';
import { verifyTwilioSignature } from './twilio-signature.js';
import {
  inferTwilioCallbackKind,
  normalizeTwilioCallback,
  twilioCallEvent,
  twilioRecordingUrlFromCallback,
  type NormalizedTwilioCallback,
} from './twilio.webhook.js';
import { TWILIO_STREAM_SAMPLE_RATE } from './twilio.media.js';
import { twilioDialRateAccount } from './twilio-account-owner.js';

const log = createChildLogger({ component: 'twilio-adapter' });

const PROVIDER = 'twilio';

/** Count a create-call that did not place a known call (`carrier_dial_refusals_total`), and hand back its error to throw. */
function dialRefused<E>(kind: 'auth_rejected' | 'rate_limited' | 'outcome_unknown' | 'refused' | 'not_sent', err: E): E {
  trackCarrierDialRefusal(PROVIDER, kind);
  return err;
}

/** A dial refused before anything was sent. Counted (`not_sent`) where `initiateCall` throws it. */
function notSent(reason: CarrierDialNotSentReason, detail: string): CarrierDialNotSentError {
  return new CarrierDialNotSentError(PROVIDER, reason, detail);
}

/** The env settings every Twilio adapter shares (`config.telephony.twilio`). */
export interface TwilioSettings {
  /** `TWILIO_WEBHOOK_BASE_URL`: our public base for Twilio's callbacks. Env only. */
  webhookBaseUrl: string;
  /** `TWILIO_CALLS_PER_SECOND`: new calls a second per Twilio account. */
  callsPerSecond: number;
  /** `TWILIO_DIAL_RATE_MAX_WAIT_MS`: the longest a dial waits for a calls-per-second slot. */
  dialRateMaxWaitMs: number;
  /** `TWILIO_REQUEST_TIMEOUT_MS`: each REST request (the create-call included) is abandoned after this. */
  requestTimeoutMs: number;
  /** `TWILIO_RING_TIMEOUT_SECONDS`: how long Twilio lets a dial ring (`Timeout`). */
  ringTimeoutSeconds: number;
}

export const DEFAULT_TWILIO_SETTINGS: TwilioSettings = {
  webhookBaseUrl: '',
  callsPerSecond: 1,
  dialRateMaxWaitMs: 5_000,
  requestTimeoutMs: 15_000,
  ringTimeoutSeconds: 45,
};

/** What the adapter needs from `fetch`. */
export type TwilioFetch = (url: string, init: RequestInit) => Promise<Pick<Response, 'status' | 'text'>>;

/**
 * A Twilio REST request that did not do what was asked, outside a dial (which has its own error
 * classes): `auth_rejected` (401), `unreachable` (no answer: network, timeout), `refused` (any
 * other answer, or a request refused before sending). Carries Twilio's own error `code` when its
 * body named one. Never carries a secret.
 */
export class TwilioApiError extends Error {
  constructor(
    readonly kind: 'auth_rejected' | 'unreachable' | 'refused',
    readonly operation: string,
    readonly httpStatus: number | null,
    detail: string,
    readonly twilioCode: number | null = null,
  ) {
    super(`${operation}: ${detail}`);
    this.name = 'TwilioApiError';
  }
}

/** Twilio's error body (`{ code, message, … }`), read safely; only its code and a bounded message. */
export function readTwilioError(text: string): { code: number | null; message: string } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const { code, message } = parsed as { code?: unknown; message?: unknown };
      return {
        code: typeof code === 'number' && Number.isInteger(code) ? code : null,
        message: typeof message === 'string' ? message.slice(0, 200) : '',
      };
    }
  } catch {
    // Not JSON: nothing to read.
  }
  return { code: null, message: '' };
}

/** `status (code N): message`, for an error message and a log line. */
function describeAnswer(status: number, text: string): { code: number | null; detail: string } {
  const { code, message } = readTwilioError(text);
  return { code, detail: `HTTP ${status}${code !== null ? ` (code ${code})` : ''}${message ? `: ${message}` : ''}` };
}

/**
 * The failure a non-2xx answer to a REST request outside a dial means, as this folder's inbound API
 * reads it too (`twilioInboundStatusFailure`): 401 or 403 `auth_rejected`; 429 or 5xx
 * `unreachable` (Twilio busy or failing: nothing was decided about the request); anything else
 * `refused`.
 */
export function twilioStatusFailure(operation: string, status: number, text: string): TwilioApiError {
  const { code, detail } = describeAnswer(status, text);
  if (status === 401 || status === 403) return new TwilioApiError('auth_rejected', operation, status, detail, code);
  if (status === 429 || status >= 500) return new TwilioApiError('unreachable', operation, status, detail, code);
  return new TwilioApiError('refused', operation, status, detail, code);
}

/**
 * The connection overrides on the status and recording callback URLs we hand Twilio (TW9). The
 * carrier facts they rely on:
 *  - by default Twilio retries a callback once (`rc=1`) and only on a TCP connect or TLS handshake
 *    failure (`rp=ct`): a 4xx or 5xx we answer is never retried, so a status or recording callback
 *    answered 503 (a database blip) would be lost;
 *  - `rc` is 0 to 5 retries, `rp` any of `4xx`, `5xx`, `ct`, `rt`, `all`, comma-separated; an
 *    attempt and all its retries fit in the total time `tt` (15 s by default and at most), and
 *    call-related requests are held to 15 s whatever is asked;
 *  - the overrides go in the URL's FRAGMENT, of an API resource's URL (`StatusCallback`,
 *    `RecordingStatusCallback`) and of a TwiML attribute alike (`<Recording
 *    recordingStatusCallback>`). Twilio leaves the fragment out of the signature, and an HTTP request never
 *    carries one, so the URL our routes verify (`twilioCallbackPublicUrl`) is unchanged;
 *  - a retry carries the same `I-Twilio-Idempotency-Token`: the same callback, the same signature.
 *    Our routes give a failed callback's replay key back, so its retry is processed.
 *
 * `5xx` and not `4xx`: a 4xx is our refusal (a bad token or signature, a replay), which a retry
 * cannot change. Not `rt` either: a callback that timed out may have been processed. Never on the
 * answer `Url`: the answer has its own deadline at Twilio, and a call we cannot answer is put down.
 * The inbound TwiML App's `StatusCallback` carries the same (`TWILIO_INBOUND_STATUS_OVERRIDES`).
 */
export const TWILIO_CALLBACK_RETRY_OVERRIDES = 'rc=2&rp=ct,5xx';

/** `url` with {@link TWILIO_CALLBACK_RETRY_OVERRIDES} as its fragment (any fragment it had is replaced). */
export function withTwilioCallbackRetries(url: string): string {
  const hash = url.indexOf('#');
  return `${hash >= 0 ? url.slice(0, hash) : url}#${TWILIO_CALLBACK_RETRY_OVERRIDES}`;
}

/** The longest a dial waits for its account's owner (`lookupOwner`) before counting in the account's own window. */
export const OWNER_LOOKUP_TIMEOUT_MS = 3_000;

/** The longest `TimeLimit` Twilio takes, in seconds (24 hours). */
export const TWILIO_MAX_TIME_LIMIT_SECONDS = 86_400;

/** Twilio's error code for "the call is not in progress" (a hangup of a call that has ended). */
export const TWILIO_CALL_NOT_IN_PROGRESS = 21220;

/** The answer TwiML for a call we will not bridge (unknown, ending, bad token or signature). */
export const TWILIO_HANGUP_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>';

/** Escape text for an XML attribute value or element body. */
export function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const positiveInt = (n: number | undefined): number | undefined =>
  typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined;

/**
 * The TwiML Twilio runs on answer (§2.4): `<Start><Recording>` when the call records (mono, its
 * status callback on `completed`, retried on a 5xx: {@link withTwilioCallbackRetries}), then
 * `<Connect><Stream url>`, bidirectional, which keeps the
 * call up while our socket is open. Nothing follows it, so the call ends when the socket closes.
 * The stream URL must be `wss://` and carry no query (Twilio would drop it, TW8). Every attribute
 * value is XML-escaped.
 */
export function renderTwilioAnswerTwiml(streamUrl: string, options: AnswerResponseOptions = {}): string {
  if (!/^wss:\/\/[^/?#]+\//i.test(streamUrl)) throw new Error('Twilio stream URL must be an absolute wss:// URL');
  if (/[?#]/.test(streamUrl)) throw new Error('Twilio stream URL must carry no query or fragment (its token goes in the path)');
  const parts: string[] = ['<?xml version="1.0" encoding="UTF-8"?><Response>'];
  if (options.enableRecording) {
    const callback = options.recordingCallbackUrl
      ? ` recordingStatusCallback="${xmlEscape(withTwilioCallbackRetries(options.recordingCallbackUrl))}" recordingStatusCallbackMethod="POST"`
        + ' recordingStatusCallbackEvent="completed"'
      : '';
    parts.push(`<Start><Recording${callback} channels="mono" trim="do-not-trim"/></Start>`);
  }
  parts.push(`<Connect><Stream url="${xmlEscape(streamUrl)}"/></Connect>`);
  parts.push('</Response>');
  return parts.join('');
}

/**
 * A phone number as Twilio's `To`/`From` take it: E.164 with `+`. Separators are dropped;
 * anything else (a `sip:` or `client:` target, letters, a leading zero) is refused before
 * sending, so a dial can never reach anything but the one phone number it names (TW7).
 */
export function twilioNumber(raw: string, field: 'To' | 'From'): string {
  const cleaned = (raw ?? '').trim().replace(/[\s\-().]/g, '');
  const digits = cleaned.startsWith('+') ? cleaned.slice(1) : cleaned;
  if (!/^[1-9]\d{6,14}$/.test(digits)) {
    // `To` is the contact's number; `From` is the campaign's caller ID, shared by its dials.
    throw notSent(field === 'To' ? 'destination' : 'configuration', `'${field}' is not a phone number with its country code`);
  }
  return `+${digits}`;
}

export interface TwilioAdapterOptions extends TwilioSettings {
  /** Which account this is: the service's (from env) or a tenant's (from a credential). */
  accountMode: 'service' | 'tenant';
  /**
   * The Account SID (`AC…`). Empty with an empty token only on the service's account while it is
   * not configured: the adapter then refuses every dial unsent and verifies no callback.
   */
  accountSid: string;
  authToken: Secret<string>;
  /** Tokens a rotation retired that are still inside the grace window: signature checks only. */
  previousAuthTokens?: ReadonlyArray<Secret<string>>;
  /** Tests only. */
  fetchImpl?: TwilioFetch;
  /** Tests only: replaces the process-wide limiter. */
  rateLimiter?: DialRateLimiter;
  /** Tests only. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The create-call parameters that ask Twilio for synchronous answering-machine detection:
 * `MachineDetection=Enable` (a verdict as soon as Twilio has one: `human`, `machine_start`, `fax`
 * or `unknown`; `DetectMessageEnd` would wait for the greeting to end, holding a person longer
 * for a verdict we only hang up on) and `MachineDetectionTimeout`, the longest it listens before
 * answering `unknown`, {@link MACHINE_DETECTION_MAX_SECONDS} (Twilio takes 3–59, default 30).
 * `AsyncAmd` is left false (its default): asynchronous detection answers the call to us first and
 * sends a machine's verdict after an agent may have been joined.
 */
export function appendTwilioMachineDetection(form: URLSearchParams): void {
  form.append('MachineDetection', 'Enable');
  form.append('MachineDetectionTimeout', String(MACHINE_DETECTION_MAX_SECONDS));
}

export class TwilioAdapter implements TelephonyProvider {
  readonly name = PROVIDER;
  /**
   * `cancelRinging`: the dial answers with the call id, and `endCall` ends it ringing or live
   * (TW10). `ringTimeoutSeconds`: the `Timeout` every dial carries, so the bridge ends a call
   * whose callbacks were lost soon after it. `recordsOnDemand`: a live call is recorded from now
   * on with the Recordings API ({@link startRecording}). Nothing is queued by us: the gate holds
   * a dial before sending it, and refuses it unsent past its wait.
   */
  readonly capabilities: ProviderCapabilities;
  readonly accountMode: 'service' | 'tenant';
  /** The account's SID ('' only on an unconfigured service account). Public: not a secret. */
  readonly accountSid: string;

  private readonly authToken: Secret<string>;
  private readonly previousAuthTokens: ReadonlyArray<Secret<string>>;
  private readonly settings: TwilioSettings;
  private readonly fetchImpl: TwilioFetch;
  private readonly rateLimiter: DialRateLimiter | undefined;
  private readonly sleep: ((ms: number) => Promise<void>) | undefined;

  constructor(opts: TwilioAdapterOptions) {
    const unconfigured = opts.accountMode === 'service' && opts.accountSid === '' && opts.authToken.reveal() === '';
    if (!unconfigured) {
      if (!TWILIO_ACCOUNT_SID.test(opts.accountSid ?? '')) throw new Error('Twilio adapter: the Account SID is malformed');
      if (!opts.authToken.reveal()) throw new Error('Twilio adapter: no Auth Token');
    }
    this.accountMode = opts.accountMode;
    this.accountSid = unconfigured ? '' : opts.accountSid;
    this.authToken = opts.authToken;
    this.previousAuthTokens = opts.previousAuthTokens ?? [];
    this.capabilities = { cancelRinging: true, ringTimeoutSeconds: opts.ringTimeoutSeconds, recordsOnDemand: true };
    this.settings = {
      webhookBaseUrl: opts.webhookBaseUrl,
      callsPerSecond: opts.callsPerSecond,
      dialRateMaxWaitMs: opts.dialRateMaxWaitMs,
      requestTimeoutMs: opts.requestTimeoutMs,
      ringTimeoutSeconds: opts.ringTimeoutSeconds,
    };
    this.fetchImpl = opts.fetchImpl ?? (fetch as TwilioFetch);
    this.rateLimiter = opts.rateLimiter;
    this.sleep = opts.sleep;
  }

  /** Whether this adapter has an account to act on (false only for an unconfigured service account). */
  get configured(): boolean {
    return this.accountSid !== '';
  }

  private basicAuth(): string {
    return `Basic ${Buffer.from(`${this.accountSid}:${this.authToken.reveal()}`).toString('base64')}`;
  }

  /**
   * One request to Twilio under this account's root (`path` is relative to
   * `/2010-04-01/Accounts/{sid}/`, e.g. `Calls.json`), form-encoded when `form` is given, bounded
   * by `requestTimeoutMs` (the body read included). Returns the status and body, or throws: a
   * timeout as {@link CarrierRequestTimeoutError} (its `dialOutcomeUnknown` as the caller says),
   * anything else (network, a redirect) as is. For this folder's inbound API too (TW-E).
   */
  async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    operation: string,
    form?: URLSearchParams,
    opts: { timeoutMeansMaybePlaced?: boolean } = {},
  ): Promise<{ status: number; text: string }> {
    if (!this.configured) throw new TwilioApiError('refused', operation, null, 'the service Twilio account is not configured');
    const timeoutMs = this.settings.requestTimeoutMs;
    let status: number | null = null;
    try {
      const res = await this.fetchImpl(`${TWILIO_API_BASE}${twilioAccountPath(this.accountSid)}/${path}`, {
        method,
        headers: {
          Authorization: this.basicAuth(),
          Accept: 'application/json',
          ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        },
        ...(form ? { body: form.toString() } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = res.status;
      return { status, text: await res.text() };
    } catch (err) {
      if (!isAbortTimeout(err)) throw err;
      // Headers arrived and said no: a slow body does not make a refusal unknown.
      const maybePlaced = Boolean(opts.timeoutMeansMaybePlaced) && (status === null || (status >= 200 && status < 300));
      log.error({ operation, timeoutMs, status, maybePlaced }, 'Twilio request timed out');
      if (status !== null && !(status >= 200 && status < 300)) return { status, text: '' };
      throw new CarrierRequestTimeoutError(operation, timeoutMs, maybePlaced);
    }
  }

  /**
   * A callback URL must be under our env webhook base (its origin and path), over https, with no
   * fragment of its own (the fragment is Twilio's connection overrides, ours to add).
   */
  private checkCallbackUrl(raw: string, field: string): string {
    const base = this.settings.webhookBaseUrl;
    if (!base) throw notSent('configuration', 'TWILIO_WEBHOOK_BASE_URL is not set');
    let url: URL;
    let baseUrl: URL;
    try {
      url = new URL(raw);
      baseUrl = new URL(normalizeWebhookBase(base));
    } catch {
      throw notSent('configuration', `${field} is not a URL`);
    }
    const basePath = baseUrl.pathname.replace(/\/+$/, '');
    if (url.protocol !== 'https:' || url.origin !== baseUrl.origin || !url.pathname.startsWith(`${basePath}/`)
      || url.username !== '' || url.password !== '' || raw.includes('#')) {
      throw notSent('configuration', `${field} is not under TWILIO_WEBHOOK_BASE_URL`);
    }
    return raw;
  }

  /**
   * Place a call (§2.3). Returns `{ providerCallId: <CA…> }`: Twilio names the call at once.
   *
   * Before anything is sent: the account is configured, the numbers are E.164 phone numbers,
   * both callback URLs are under our webhook base, the call has a max duration (`TimeLimit`), and
   * the calls-per-second gate admits the dial within `dialRateMaxWaitMs` (keyed by the account's
   * owner once known, so a subaccount counts in its parent's window, TW12). The body is
   * `To`, `From`, `Url` + `Method=POST`, `StatusCallback` (retried on a 5xx:
   * {@link withTwilioCallbackRetries}) + `StatusCallbackMethod=POST` for `ringing` and `completed`,
   * `Timeout` and `TimeLimit` (TW7). No `Twiml`, no AMD (TW11).
   *
   * Outcomes (§2.6), each but a placed and an aborted call counted once in
   * `carrier_dial_refusals_total{provider="twilio"}`:
   *  - 2xx with a `sid` of a call: placed.
   *  - 401: {@link CarrierAuthRejectedError} (PL2).
   *  - 429: {@link CarrierRateLimitedError} (`carrier`); no slot at our gate: (`local_gate`).
   *  - any other non-2xx: {@link CarrierDialRefusedError} with the status and Twilio's code.
   *  - a timeout, a 2xx without a readable call `sid`, or a network failure after the request may
   *    have been written: the call may be placed (`dialOutcomeUnknown`); never retried here.
   *  - a connection that failed before the request was written: {@link CarrierDialNotSentError} (`network`).
   *  - `req.signal` aborted before sending (before or after the gate): {@link CarrierDialAbortedError}, not counted.
   */
  async initiateCall(req: OutboundCallRequest): Promise<InitiateCallResult> {
    let to: string;
    let from: string;
    let answerUrl: string;
    let statusUrl: string;
    let timeLimit: number | undefined;
    try {
      if (!this.configured) {
        throw notSent('configuration', 'the service Twilio account is not configured (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)');
      }
      to = twilioNumber(req.to, 'To');
      from = twilioNumber(req.from, 'From');
      answerUrl = this.checkCallbackUrl(req.webhookUrl, 'Url');
      statusUrl = this.checkCallbackUrl(req.statusCallbackUrl, 'StatusCallback');
      timeLimit = positiveInt(req.maxDuration);
      if (!timeLimit) throw notSent('configuration', 'no max duration for TimeLimit');
    } catch (err) {
      throw dialRefused('not_sent', err);
    }
    if (req.signal?.aborted) throw new CarrierDialAbortedError(PROVIDER);

    // A subaccount counts in its owner's window (TW12): learnt at this account's first dial here.
    const rateAccount = await twilioDialRateAccount(this.accountSid, () => this.lookupOwner());
    const gate = await acquireDialSlot(this.rateLimiter ?? getDialRateLimiter(), dialRateKey(PROVIDER, rateAccount), {
      perSecond: this.settings.callsPerSecond,
      maxWaitMs: this.settings.dialRateMaxWaitMs,
      ...(this.sleep ? { sleep: this.sleep } : {}),
    });
    if (!gate.admitted) {
      log.warn({ callId: req.callId, waitedMs: gate.waitedMs, accountMode: this.accountMode }, 'Twilio dial not sent: no calls-per-second slot in time');
      throw dialRefused('rate_limited', new CarrierRateLimitedError(PROVIDER, 'local_gate', gate.waitedMs));
    }
    // The wait at the gate can be long: a call torn down meanwhile must not ring a customer for nobody.
    if (req.signal?.aborted) {
      log.info({ callId: req.callId, waitedMs: gate.waitedMs }, 'Twilio dial not sent: the call ended while it waited for a calls-per-second slot');
      throw new CarrierDialAbortedError(PROVIDER);
    }

    const form = new URLSearchParams();
    form.append('To', to);
    form.append('From', from);
    form.append('Url', answerUrl);
    form.append('Method', 'POST');
    form.append('StatusCallback', withTwilioCallbackRetries(statusUrl));
    form.append('StatusCallbackMethod', 'POST');
    form.append('StatusCallbackEvent', 'ringing');
    form.append('StatusCallbackEvent', 'completed');
    form.append('Timeout', String(this.settings.ringTimeoutSeconds));
    form.append('TimeLimit', String(timeLimit));
    if (req.machineDetection) appendTwilioMachineDetection(form);
    log.info(
      {
        callId: req.callId,
        to,
        from,
        accountMode: this.accountMode,
        answerUrl: redactUrlTail(answerUrl),
        statusUrl: redactUrlTail(statusUrl),
        timeLimit,
        machineDetection: req.machineDetection === true,
        rateWaitMs: gate.waitedMs,
      },
      'Initiating Twilio call',
    );

    let answer: { status: number; text: string };
    try {
      answer = await this.request('POST', 'Calls.json', 'Twilio create call', form, { timeoutMeansMaybePlaced: true });
    } catch (err) {
      if (isDialOutcomeUnknown(err)) throw dialRefused('outcome_unknown', err);
      if (isConnectPhaseFailure(err)) {
        log.warn({ err, callId: req.callId }, 'Twilio dial not sent: the API could not be reached');
        throw dialRefused('not_sent', new CarrierDialNotSentError(PROVIDER, 'network', 'the carrier API could not be reached'));
      }
      log.error({ err, callId: req.callId }, 'Twilio create call failed on the network; the call may be placed');
      throw dialRefused('outcome_unknown', new CarrierDialOutcomeUnknownError(
        'Twilio create call failed on the network after it may have been sent; the call may be placed',
        { cause: err },
      ));
    }
    const { status, text } = answer;
    if (status < 200 || status >= 300) {
      const { code, detail } = describeAnswer(status, text);
      log.warn({ callId: req.callId, status, twilioCode: code, accountMode: this.accountMode }, 'Twilio refused the create call');
      if (status === 401) throw dialRefused('auth_rejected', new CarrierAuthRejectedError(PROVIDER, status));
      if (status === 429) throw dialRefused('rate_limited', new CarrierRateLimitedError(PROVIDER, 'carrier', 0));
      throw dialRefused('refused', new CarrierDialRefusedError(PROVIDER, status, `Twilio create call error ${detail}`));
    }
    let sid: unknown;
    try {
      sid = (JSON.parse(text) as { sid?: unknown }).sid;
    } catch {
      sid = undefined;
    }
    if (typeof sid !== 'string' || !TWILIO_CALL_SID.test(sid)) {
      throw dialRefused('outcome_unknown', new CarrierDialOutcomeUnknownError(
        `Twilio create call answered ${status} without a readable call sid; the call may be placed`,
      ));
    }
    log.info({ callId: req.callId, callSid: sid }, 'Twilio call dispatched');
    return { providerCallId: sid };
  }

  /**
   * The account's owner (`GET /2010-04-01/Accounts/{sid}.json`, `owner_account_sid`): its parent's
   * SID for a subaccount, its own for a main account. Null on anything else (a non-2xx, no
   * answer within {@link OWNER_LOOKUP_TIMEOUT_MS}, an unreadable body), which leaves the account
   * in its own window for now. The body carries the account's Auth Token: only the owner is read,
   * and the body is never logged. Never throws.
   */
  private async lookupOwner(): Promise<string | null> {
    try {
      const res = await this.fetchImpl(`${TWILIO_API_BASE}${twilioAccountPath(this.accountSid)}.json`, {
        method: 'GET',
        headers: { Authorization: this.basicAuth(), Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(Math.min(this.settings.requestTimeoutMs, OWNER_LOOKUP_TIMEOUT_MS)),
      });
      if (res.status < 200 || res.status >= 300) {
        log.warn({ accountSid: this.accountSid, status: res.status, accountMode: this.accountMode },
          'Could not read the Twilio account`s owner; its dials count in its own calls-per-second window for now');
        return null;
      }
      const body: unknown = JSON.parse(await res.text());
      const owner = body && typeof body === 'object' ? (body as { owner_account_sid?: unknown }).owner_account_sid : undefined;
      if (typeof owner !== 'string' || !TWILIO_ACCOUNT_SID.test(owner)) {
        log.warn({ accountSid: this.accountSid, accountMode: this.accountMode },
          'Twilio sent the account with no readable owner; its dials count in its own calls-per-second window for now');
        return null;
      }
      if (owner !== this.accountSid) {
        log.info({ accountSid: this.accountSid, ownerAccountSid: owner, accountMode: this.accountMode },
          'The Twilio account is a subaccount: its dials count in its owner`s calls-per-second window');
      }
      return owner;
    } catch (err) {
      // The error's name only: never the body, which carries the Auth Token.
      log.warn({ accountSid: this.accountSid, error: err instanceof Error ? err.name : 'Error', accountMode: this.accountMode },
        'Could not read the Twilio account`s owner; its dials count in its own calls-per-second window for now');
      return null;
    }
  }

  /** The id checked before any URL is built: a Call SID, never empty, never anything else. */
  private requireCallSid(id: string, what: string): string {
    if (typeof id !== 'string' || !TWILIO_CALL_SID.test(id)) {
      throw new Error(`Twilio ${what} refused: ${id ? 'malformed' : 'empty'} call id`);
    }
    return id;
  }

  /**
   * End a call, ringing or live (`Status=completed`, TW10). Already gone resolves: 404 (an unknown
   * call) and 400 with code 21220 (a call no longer in progress). Throws on an empty or malformed
   * id before any request, on 401 ({@link CarrierAuthRejectedError}) and on any other answer.
   *
   * Twilio documents `completed` for a call in progress and `canceled` for one queued or ringing
   * (TW30 checks what `completed` answers on a ringing call). So a 21220 is not taken as "gone" at
   * once: one `Status=canceled` is sent first, which ends a call still queued or ringing and is
   * itself refused by a call that has really ended. Its answer, whatever it is, is the end of it
   * (best effort: logged, never thrown), so the hangup still resolves as before.
   */
  async endCall(providerCallId: string): Promise<void> {
    const id = this.requireCallSid(providerCallId, 'hangup');
    const form = new URLSearchParams({ Status: 'completed' });
    const { status, text } = await this.request('POST', `Calls/${id}.json`, 'Twilio hangup', form);
    if (status >= 200 && status < 300) return;
    if (status === 404) return;
    const { code, detail } = describeAnswer(status, text);
    if (status === 400 && code === TWILIO_CALL_NOT_IN_PROGRESS) {
      await this.cancelNotInProgress(id);
      return;
    }
    if (status === 401) throw new CarrierAuthRejectedError(PROVIDER, status);
    throw new Error(`Twilio hangup error ${detail}`);
  }

  /** The one `Status=canceled` {@link endCall} sends after a 21220. Never throws. */
  private async cancelNotInProgress(id: string): Promise<void> {
    try {
      const form = new URLSearchParams({ Status: 'canceled' });
      const { status, text } = await this.request('POST', `Calls/${id}.json`, 'Twilio cancel', form);
      if (status >= 200 && status < 300) {
        log.info({ callSid: id }, 'Twilio hangup: the call was not in progress; cancelled it while queued or ringing');
        return;
      }
      const { code } = describeAnswer(status, text);
      log.info({ callSid: id, status, twilioCode: code }, 'Twilio hangup: the call was not in progress and could not be cancelled — treated as gone');
    } catch (err) {
      log.warn({ err, callSid: id }, 'Twilio cancel after a not-in-progress hangup failed — treated as gone');
    }
  }

  async getMediaStreamConfig(_providerCallId: string): Promise<MediaStreamConfig> {
    return { type: 'websocket', codec: 'pcmu', sampleRate: TWILIO_STREAM_SAMPLE_RATE, direction: 'both' };
  }

  /** `rawBody` is the callback's form params; the kind is inferred (recording, else status). */
  parseWebhookEvent(rawBody: unknown, _headers: Record<string, string>): CallEvent {
    const params = (rawBody ?? {}) as Record<string, string>;
    const n = normalizeTwilioCallback(inferTwilioCallbackKind(params), params);
    const event = twilioCallEvent(n, '');
    if (event) return event;
    return {
      providerCallId: n.callSid,
      callId: '',
      provider: PROVIDER,
      eventType: 'error',
      timestamp: new Date(),
      metadata: { informational: true, rawEvent: n.kind, rawCallStatus: n.callStatus },
    };
  }

  /**
   * The URL to store for a recording callback (§2.8), built by us, or null: only a `completed`
   * recording, its Recording SID well-formed, on THIS adapter's account (the callback's
   * `AccountSid` must be this account's). The callback's `RecordingUrl` is never read.
   */
  recordingUrlFromCallback(n: NormalizedTwilioCallback): string | null {
    if (!this.configured) return null;
    return twilioRecordingUrlFromCallback(n, this.accountSid);
  }

  generateAnswerResponse(_callId: string, streamUrl: string, options?: AnswerResponseOptions): string {
    return renderTwilioAnswerTwiml(streamUrl, options);
  }

  generateAnnouncementResponse(_params: AnnouncementResponseParams): string {
    // Clips are played over the media socket, never by TwiML.
    return '';
  }

  generateIvrResponse(_steps: IvrStepRenderParams[]): string {
    throw new Error('IVR not supported for twilio');
  }

  /**
   * The call's state (`GET …/Calls/{sid}.json`): Twilio's `status` as it names it (`queued`,
   * `ringing`, `in-progress`, `busy`, `failed`, `no-answer`, `canceled`, `completed`), the
   * vocabulary the ring deadline reads. Best effort: `unknown` on a malformed id, a non-2xx, an
   * unreadable body or any error.
   */
  async getCallStatus(providerCallId: string): Promise<ProviderCallStatus> {
    if (!this.configured || !TWILIO_CALL_SID.test(providerCallId ?? '')) return { status: 'unknown' };
    try {
      const { status, text } = await this.request('GET', `Calls/${providerCallId}.json`, 'Twilio get call');
      if (status < 200 || status >= 300) return { status: 'unknown' };
      const call = JSON.parse(text) as { status?: unknown; duration?: unknown };
      const state = typeof call.status === 'string' ? call.status.trim().toLowerCase() : '';
      if (!/^[a-z-]{1,32}$/.test(state)) return { status: 'unknown' };
      const duration = typeof call.duration === 'string' && /^\d{1,9}$/.test(call.duration) ? Number(call.duration) : undefined;
      return { status: state, ...(duration !== undefined ? { duration } : {}) };
    } catch (err) {
      log.warn({ err, providerCallId }, 'Twilio call status fetch failed');
      return { status: 'unknown' };
    }
  }

  /**
   * The call's first finished recording, as the URL we build for it
   * (`GET …/Calls/{sid}/Recordings.json`), or null. Held to what a recording callback must show
   * ({@link recordingUrlFromCallback}): `completed`, its Recording SID well-formed, on THIS
   * adapter's account; the answer's URLs are never read. What the bridge asks for a recording
   * whose callback never came (TW31). Best effort.
   */
  async getRecordingUrl(providerCallId: string): Promise<string | null> {
    if (!this.configured || !TWILIO_CALL_SID.test(providerCallId ?? '')) return null;
    try {
      const { status, text } = await this.request('GET', `Calls/${providerCallId}/Recordings.json`, 'Twilio list recordings');
      if (status < 200 || status >= 300) return null;
      const list = JSON.parse(text) as { recordings?: Array<{ sid?: unknown; status?: unknown; account_sid?: unknown }> };
      const sid = list.recordings?.find((r) =>
        typeof r?.sid === 'string' && TWILIO_RECORDING_SID.test(r.sid)
        && r.status === 'completed' && r.account_sid === this.accountSid)?.sid;
      return typeof sid === 'string' ? twilioRecordingUrl(this.accountSid, sid) : null;
    } catch (err) {
      log.warn({ err, providerCallId }, 'Twilio recording lookup failed');
      return null;
    }
  }

  /**
   * Record a live call from now on (`POST …/Calls/{sid}/Recordings.json`, §2.8): mono, its status
   * callback (under our webhook base, over https; retried on a 5xx: {@link withTwilioCallbackRetries})
   * on `completed`. Twilio bounds a call recording by the call, which `TimeLimit` bounds. Resolves
   * Twilio's Recording SID (null when its answer names none); throws a {@link TwilioApiError}:
   * `refused` on a malformed id or callback URL (before any request), `unreachable` on no answer,
   * and as {@link twilioStatusFailure} reads any other non-2xx.
   */
  async startRecording(carrierCallId: string, req: StartRecordingRequest): Promise<{ recordingId: string | null }> {
    const op = 'Twilio record call';
    if (!TWILIO_CALL_SID.test(carrierCallId ?? '')) throw new TwilioApiError('refused', op, null, 'malformed call id');
    let callbackUrl: string;
    try {
      callbackUrl = this.checkCallbackUrl(req.callbackUrl, 'RecordingStatusCallback');
    } catch (err) {
      throw new TwilioApiError('refused', op, null, err instanceof Error ? err.message : 'RecordingStatusCallback refused');
    }
    const form = new URLSearchParams({
      RecordingStatusCallback: withTwilioCallbackRetries(callbackUrl),
      RecordingStatusCallbackMethod: 'POST',
      RecordingStatusCallbackEvent: 'completed',
      RecordingChannels: 'mono',
      Trim: 'do-not-trim',
    });
    let answer: { status: number; text: string };
    try {
      answer = await this.request('POST', `Calls/${carrierCallId}/Recordings.json`, op, form);
    } catch (err) {
      if (err instanceof TwilioApiError) throw err;
      log.warn({ err, operation: op }, 'Twilio request failed before an answer');
      throw new TwilioApiError('unreachable', op, null, 'Twilio could not be reached');
    }
    const { status, text } = answer;
    if (status < 200 || status >= 300) throw twilioStatusFailure(op, status, text);
    let sid: unknown;
    try {
      sid = (JSON.parse(text) as { sid?: unknown }).sid;
    } catch {
      sid = undefined;
    }
    return { recordingId: typeof sid === 'string' && TWILIO_RECORDING_SID.test(sid) ? sid : null };
  }

  /**
   * Bound a live call's length on Twilio's side (`POST …/Calls/{sid}.json`, `TimeLimit`): for an
   * inbound call, whose answer TwiML has no limit of its own (a dial carries `TimeLimit` from the
   * start, TW7). Capped at {@link TWILIO_MAX_TIME_LIMIT_SECONDS}. Throws a {@link TwilioApiError}:
   * `refused` on a malformed id or limit (before any request), `unreachable` on no answer, and as
   * {@link twilioStatusFailure} reads any other non-2xx.
   */
  async limitCallDuration(carrierCallId: string, maxSeconds: number): Promise<void> {
    const op = 'Twilio limit call';
    if (!TWILIO_CALL_SID.test(carrierCallId ?? '')) throw new TwilioApiError('refused', op, null, 'malformed call id');
    const limit = positiveInt(maxSeconds);
    if (!limit) throw new TwilioApiError('refused', op, null, 'no time limit');
    const form = new URLSearchParams({ TimeLimit: String(Math.min(limit, TWILIO_MAX_TIME_LIMIT_SECONDS)) });
    let answer: { status: number; text: string };
    try {
      answer = await this.request('POST', `Calls/${carrierCallId}.json`, op, form);
    } catch (err) {
      if (err instanceof TwilioApiError) throw err;
      log.warn({ err, operation: op }, 'Twilio request failed before an answer');
      throw new TwilioApiError('unreachable', op, null, 'Twilio could not be reached');
    }
    const { status, text } = answer;
    if (status >= 200 && status < 300) return;
    throw twilioStatusFailure(op, status, text);
  }

  /** Twilio's signature covers the URL and every param, which this signature cannot carry. */
  validateWebhookSignature(_rawBody: string, _signature: string): boolean {
    return false;
  }

  /** `X-Twilio-Signature` against the current Auth Token and those still inside the rotation grace. */
  verifyCarrierRequest(req: CarrierHttpRequest): boolean {
    if (!this.configured) return false;
    return verifyTwilioSignature([this.authToken.reveal(), ...this.previousAuthTokens.map((t) => t.reveal())], req);
  }
}

/**
 * The transport adapters built by the two factories send their requests through. Null
 * (production): the global `fetch`. Only a test sets it, to the mock carrier
 * (`test/mocks/twilio`), which serves Twilio's own paths: every URL is still built on the fixed
 * `TWILIO_API_BASE`, so this moves no host and no configuration can reach it.
 */
let transport: TwilioFetch | null = null;

/** Tests only: route new Twilio adapters' requests through `fetchImpl` (null restores `fetch`). */
export function setTwilioTransportForTests(fetchImpl: TwilioFetch | null): void {
  transport = fetchImpl;
}

function settingsFrom(config: AppConfig): TwilioSettings {
  const t = config.telephony.twilio;
  return {
    webhookBaseUrl: t?.webhookBaseUrl ?? DEFAULT_TWILIO_SETTINGS.webhookBaseUrl,
    callsPerSecond: t?.callsPerSecond ?? DEFAULT_TWILIO_SETTINGS.callsPerSecond,
    dialRateMaxWaitMs: t?.dialRateMaxWaitMs ?? DEFAULT_TWILIO_SETTINGS.dialRateMaxWaitMs,
    requestTimeoutMs: t?.requestTimeoutMs ?? DEFAULT_TWILIO_SETTINGS.requestTimeoutMs,
    ringTimeoutSeconds: t?.ringTimeoutSeconds ?? DEFAULT_TWILIO_SETTINGS.ringTimeoutSeconds,
  };
}

/**
 * The service-account factory (`SERVICE_ADAPTERS`): the service's own Twilio account from env
 * (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`). With neither set (TW3: the account is optional)
 * it builds an adapter that refuses every dial unsent and verifies no callback, so a lookup by
 * name never throws for a deployment without one.
 */
export function createTwilioServiceAdapter(config: AppConfig): TwilioAdapter {
  const t = config.telephony.twilio;
  return new TwilioAdapter({
    ...settingsFrom(config),
    accountMode: 'service',
    accountSid: t?.accountSid ?? '',
    authToken: new Secret(t?.authToken ?? ''),
    ...(transport ? { fetchImpl: transport } : {}),
  });
}

/** The tenant factory (`TENANT_ADAPTERS`): a Twilio adapter on the credential's account, with the env settings. */
export function createTwilioAdapter(credential: ResolvedCredential, config: AppConfig): TwilioAdapter {
  const token = credential.secret.reveal()['auth_token'];
  if (!token) throw new Error(`Telephony credential ${credential.id} has no auth_token`);
  const previous = credential.previous
    .map((p) => p.secret.reveal()['auth_token'])
    .filter((t): t is string => typeof t === 'string' && t.length > 0)
    .map((t) => new Secret(t));
  return new TwilioAdapter({
    ...settingsFrom(config),
    accountMode: 'tenant',
    accountSid: credential.accountRef,
    authToken: new Secret(token),
    previousAuthTokens: previous,
    ...(transport ? { fetchImpl: transport } : {}),
  });
}
