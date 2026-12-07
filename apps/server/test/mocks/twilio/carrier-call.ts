/**
 * One call as the mock Twilio carrier runs it, driven by a per-call {@link TwilioCallScript}.
 *
 * Twilio runs a call the other way round from its REST API (docs/twilio.md §2.3–§2.5): once the
 * create-call is answered `201 queued`, it posts form-encoded, `X-Twilio-Signature`-signed
 * callbacks to the URLs the dial named (`StatusCallback` for the events asked for in
 * `StatusCallbackEvent`; the answer `Url` when the callee picks up), runs the TwiML the answer
 * returns, and opens the WebSocket its `<Connect><Stream url>` names. A script is the list of the
 * carrier's steps in order, so a scenario reads the way the carrier behaves: "ring, answer (fetch
 * and follow the TwiML), connect the stream, `start`, 25 μ-law frames, customer hangs up".
 *
 * What the mock does by itself, as Twilio does, without a script step:
 *  - the answer TwiML is followed: `<Start><Recording>` starts a recording, `<Say>` is noted,
 *    `<Hangup/>` (or the end of the document) ends the call `completed`, `<Connect><Stream>`
 *    waits for the stream; a document that does not parse, or an answer that is not 2xx, ends the
 *    call (Twilio's "application error"), after the inbound fallback URL when there is one;
 *  - the stream URL's query string is DROPPED before connecting (checked on Twilio: `<Stream
 *    url>` takes none), so a token in the query never reaches the server;
 *  - on `connect`, `connected` is sent first; `mark` frames from the server are echoed back once
 *    the audio queued before them has played (20 ms a frame), or at once on a `clear`;
 *  - when the stream closes, from either side, the verbs after `<Connect>` run and the call ends
 *    `completed`;
 *  - when the call ends (a `hangup` step, our REST update, the TwiML): `stop` on the stream and the
 *    socket closed, the terminal status callback posted (when `completed` was asked for), then
 *    each finished recording's status callback (unless the carrier's `autoRecordingCallbacks` is
 *    off: then a `recording` step posts them, as late as the script likes); a script can have the
 *    recordings end `absent` (no audio), whose callback goes only where `absent` was asked for;
 *  - a callback URL's fragment is Twilio's connection overrides ("Webhooks connection overrides"
 *    on Twilio's site): never signed and never sent, and read for `rc` (retries, 0 to 5, default
 *    1) and `rp` (what is retried: `ct`, the default, `rt`, `4xx`, `5xx`, `all`). A callback is
 *    posted again, its signature and `I-Twilio-Idempotency-Token` unchanged, while its answer is
 *    one `rp` names (a connection that failed counts as `ct`) and retries remain. Each attempt
 *    is one entry on `callbacks` (`attempt`: 0 for the first);
 *  - the server's `media` frames must carry a payload that is canonical base64 of at least one
 *    μ-law byte (else a `frameProblems` entry).
 *
 * Every step records what happened (each callback's URL, params, signature, HTTP status and body;
 * the TwiML and what was read from it; the frames the server sent back; the close) on the call, so
 * a test asserts on recorded state. A step never throws out of the run: a failure is recorded on
 * `errors` and the script carries on. Once the call has ended, steps that need a live call are
 * skipped (listed on `skippedSteps`); `post`, `replay`, `recording` and the waits still run, so a
 * late or repeated callback can be scripted. `done` always resolves.
 */
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { mulawFrame } from '../voicelink/audio-pattern.js';
import { rfc2822, twilioSid, TWILIO_API_VERSION } from './ids.js';
import { signTwilioRequest, TWILIO_SIGNATURE_HEADER } from './signature.js';
import { parseTwiml, type TwimlNode } from './twiml.js';

/** The create-call a dial sent (`POST …/Accounts/{sid}/Calls.json`), as the mock read it. */
export interface TwilioDialRequest {
  To: string;
  From: string;
  Url: string;
  Method: string;
  StatusCallback: string | null;
  StatusCallbackMethod: string;
  /** Each value asked for (the param repeated, or space-separated in one value). */
  StatusCallbackEvent: string[];
  Timeout: number | null;
  TimeLimit: number | null;
  /** Every form param as sent; a repeated name is an array. */
  params: Record<string, string | string[]>;
}

/**
 * How a callback is signed. `valid` (the default): with the account's CURRENT Auth Token over the
 * exact URL Twilio was given. `none`: no signature header. `{ token }`: with that token instead
 * (another account's, a rotated-out one). `{ url }`: over another URL.
 */
export type SignMode = 'valid' | 'none' | { token: string } | { url: string };

export type CallbackTarget = 'answer' | 'status' | 'recording' | 'fallback';

export type TwilioCallStatus = 'queued' | 'ringing' | 'in-progress' | TwilioTerminalStatus;
export type TwilioTerminalStatus = 'completed' | 'busy' | 'no-answer' | 'failed' | 'canceled';

export type TwilioCallStep =
  /** The callee's phone rings: status `ringing`, posted when `ringing` was asked for. */
  | { do: 'ring'; sign?: SignMode }
  /**
   * The callee answers: status `in-progress` (posted when `answered` was asked for), the answer
   * `Url` fetched (`CallStatus=in-progress`; `ringing` on an inbound call) and its TwiML followed.
   */
  /**
   * On a dial that asked for synchronous answering-machine detection (`MachineDetection`, no
   * `AsyncAmd=true`), the answer callback carries `AnsweredBy`: `machine` names it (`machine_start`,
   * `fax`, `human`, `unknown`), `human` when unset.
   */
  | { do: 'answer'; sign?: SignMode; machine?: 'machine_start' | 'fax' | 'human' | 'unknown' }
  /**
   * The far end ends the call: the customer hangs up (`completed`, the default once answered) or
   * the network ends it unanswered (`busy`, `no-answer` (the default before an answer), `failed`).
   * `callback: false` loses the terminal status callback (a lost callback).
   */
  | { do: 'hangup'; status?: TwilioTerminalStatus; sipResponseCode?: number; callback?: boolean; sign?: SignMode }
  /**
   * Post every recording status callback not posted yet (the recordings are finished first): late,
   * when the carrier's `autoRecordingCallbacks` is off.
   */
  | { do: 'recording'; sign?: SignMode }
  /**
   * Any callback, with these params merged over the call's own: a forged, stale or out-of-order
   * one (e.g. `{ to: 'status', params: { CallStatus: 'ringing', SequenceNumber: '0' } }` after the
   * call ended). `token` replaces the URL's `token` query value.
   */
  | { do: 'post'; to: CallbackTarget; params?: Record<string, string>; sign?: SignMode; token?: string }
  /**
   * The last callback posted again byte for byte, its signature and `I-Twilio-Idempotency-Token`
   * included: Twilio's own retry of a callback, or a captured one replayed.
   */
  | { do: 'replay' }
  /** Open the WebSocket the TwiML's `<Connect><Stream url>` named (query dropped, rewritten to the server under test); sends `connected` unless `connected: false`. */
  | { do: 'connect'; connected?: boolean }
  /** The `start` frame: μ-law 8 kHz mono unless overridden (to test a refusal). */
  | { do: 'start'; encoding?: string; sampleRate?: number; channels?: number }
  /** Paced 20 ms μ-law `media` frames, loud/quiet per bit; `frameMs` 0 blasts them. */
  | { do: 'media'; pattern: boolean[]; frameMs?: number }
  /** The caller's audio on a loop in the background until the socket closes; the script goes on at once. */
  | { do: 'mediaBackground'; pattern: boolean[] }
  | { do: 'pauseMedia' }
  | { do: 'resumeMedia' }
  | { do: 'dtmf'; digit: string }
  /** The `stop` frame alone (the socket stays open). */
  | { do: 'stop' }
  /** The carrier closes the socket (no `stop`); the call then runs the TwiML after `<Connect>` and ends. */
  | { do: 'close'; code?: number }
  | { do: 'wait'; ms: number }
  | { do: 'waitFor'; until: (call: TwilioCall) => boolean; timeoutMs?: number; what?: string }
  | { do: 'waitForServerClose'; timeoutMs?: number }
  /** Wait until the call has ended (our REST hangup, the TwiML, a stream close). */
  | { do: 'waitForEnd'; timeoutMs?: number };

export interface TwilioCallScript {
  name: string;
  steps: TwilioCallStep[];
  /**
   * How the call's recordings end: `completed` (the default), or `absent` (no audio was recorded:
   * the recording's media is never served, and its status callback is posted only where the
   * `absent` event was asked for, as Twilio does; we ask for `completed` alone).
   */
  recordings?: 'completed' | 'absent';
}

export interface CallbackResult {
  to: CallbackTarget;
  /** `CallStatus` sent, or `RecordingStatus` for a recording callback. */
  what: string;
  /** The URL as Twilio was given it, any fragment (its connection overrides) included. */
  url: string;
  /** The URL signed and posted: {@link url} without its fragment. */
  signedUrl: string;
  /** 0 for the first delivery; n for Twilio's n-th retry of it (connection overrides `rc`, `rp`). */
  attempt: number;
  params: Record<string, string>;
  /** `X-Twilio-Signature` sent, or null for `sign: 'none'`. */
  signature: string | null;
  idempotencyToken: string;
  status: number;
  contentType: string;
  body: string;
  error?: string;
}

/** A retry policy value of Twilio's connection overrides (`rp`). */
export type TwilioRetryPolicy = 'ct' | 'rt' | '4xx' | '5xx' | 'all';

/** Twilio's connection overrides as read from a callback URL's fragment. */
export interface TwilioConnectionOverrides {
  /** `rc`: retries after the first attempt (0–5; default 1). */
  retries: number;
  /** `rp`: what is retried (default `ct` alone). */
  policy: ReadonlySet<TwilioRetryPolicy>;
}

const RETRY_POLICIES = new Set<TwilioRetryPolicy>(['ct', 'rt', '4xx', '5xx', 'all']);
/** The keys Twilio documents for connection overrides; the mock acts on `rc` and `rp`. */
const OVERRIDE_KEYS = new Set(['ct', 'rt', 'tt', 'rc', 'rp', 'sni', 'e']);

/**
 * A callback URL split as Twilio uses it: the URL it signs and posts (no fragment), and the
 * connection overrides its fragment carries (Twilio's defaults when it has none). `problems`
 * lists anything in the fragment Twilio does not document (the default is kept for it).
 */
export function readConnectionOverrides(url: string): { url: string; overrides: TwilioConnectionOverrides; problems: string[] } {
  const hash = url.indexOf('#');
  const bare = hash >= 0 ? url.slice(0, hash) : url;
  let retries = 1;
  let policy = new Set<TwilioRetryPolicy>(['ct']);
  const problems: string[] = [];
  if (hash >= 0) {
    for (const pair of url.slice(hash + 1).split('&').filter(Boolean)) {
      const eq = pair.indexOf('=');
      const key = eq >= 0 ? pair.slice(0, eq) : pair;
      const value = eq >= 0 ? pair.slice(eq + 1) : '';
      if (!OVERRIDE_KEYS.has(key)) {
        problems.push(`unknown connection override ${JSON.stringify(key)}`);
      } else if (key === 'rc') {
        if (/^[0-5]$/.test(value)) retries = Number(value);
        else problems.push(`rc must be 0 to 5, was ${JSON.stringify(value)}`);
      } else if (key === 'rp') {
        const values = value.split(',');
        if (values.every((v) => RETRY_POLICIES.has(v as TwilioRetryPolicy))) {
          policy = new Set(values as TwilioRetryPolicy[]);
        } else {
          problems.push(`rp must be some of ${[...RETRY_POLICIES].join(', ')}, was ${JSON.stringify(value)}`);
        }
      }
    }
  }
  return { url: bare, overrides: { retries, policy }, problems };
}

/** Whether Twilio retries an attempt answered this way under `policy` (a failed connection is `ct`). */
function retried(res: Pick<CallbackResult, 'status' | 'error'>, policy: ReadonlySet<TwilioRetryPolicy>): boolean {
  if (policy.has('all')) return res.error !== undefined || res.status >= 400;
  if (res.error !== undefined) return policy.has('ct');
  if (res.status >= 500 && res.status < 600) return policy.has('5xx');
  if (res.status >= 400 && res.status < 500) return policy.has('4xx');
  return false;
}

/** Canonical base64 of at least one byte: what a `media` frame's payload must be. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** A recording on a call: started by `<Start><Recording>` in the TwiML or by the REST API. */
export interface TwilioRecording {
  sid: string;
  accountSid: string;
  callSid: string;
  source: 'StartCallRecordingTwiML' | 'StartCallRecordingAPI';
  callbackUrl: string | null;
  callbackEvents: string[];
  channels: 1 | 2;
  /** The attributes or form params it was started with, as sent. */
  asked: Record<string, string>;
  status: 'in-progress' | 'completed' | 'absent';
  startedAt: number;
  durationSeconds: number | null;
  /** The status callback's result once posted. */
  posted: CallbackResult | null;
}

export interface TwilioCallAccount {
  sid: string;
  /** The account's Auth Token as it is NOW (rotation changes it). */
  authToken: () => string;
}

export interface TwilioCallOptions {
  sid?: string;
  account: TwilioCallAccount;
  request: TwilioDialRequest;
  direction: 'outbound-api' | 'inbound';
  /** The inbound Application's `VoiceFallbackUrl`, tried when the answer fails. */
  fallbackUrl?: string | null;
  rewrite: (url: string) => string;
  sockets: Set<WebSocket>;
  /** Background work the carrier's `settled()` waits for. */
  track: (p: Promise<unknown>) => void;
  /** A recording was started (the carrier keeps every account's recordings for media fetches). */
  onRecording: (rec: TwilioRecording) => void;
  /** Post each finished recording's callback when the call ends (default true). */
  autoRecordingCallbacks?: boolean;
}

const DEFAULT_WAIT_TIMEOUT_MS = 15_000;
const LIVE_STEPS = new Set<TwilioCallStep['do']>([
  'ring', 'answer', 'hangup', 'connect', 'start', 'media', 'mediaBackground', 'pauseMedia', 'resumeMedia', 'dtmf', 'stop', 'close',
]);
const DEFAULT_SIP: Record<TwilioTerminalStatus, number> = { completed: 200, busy: 486, 'no-answer': 487, failed: 503, canceled: 487 };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A form POST with node:http(s), independent of any `fetch` a test may have stubbed. */
function postForm(url: string, params: Record<string, string>, headers: Record<string, string>): Promise<{ status: number; contentType: string; body: string }> {
  const payload = new URLSearchParams(params).toString();
  const lib = url.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        'user-agent': 'TwilioProxy/1.1 (mock)',
        accept: '*/*',
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        contentType: String(res.headers['content-type'] ?? ''),
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function withQueryToken(url: string, token: string): string {
  const u = new URL(url);
  u.searchParams.set('token', token);
  return u.toString();
}

export class TwilioCall {
  readonly sid: string;
  readonly accountSid: string;
  readonly request: TwilioDialRequest;
  readonly direction: 'outbound-api' | 'inbound';
  /** Our call id, read off the answer URL's path (`…/webrtc-answer/<id>?…`); for inbound, the credential id. */
  readonly callId: string;
  readonly createdAt = Date.now();

  status: TwilioCallStatus = 'queued';
  answered = false;
  answeredAt: number | null = null;
  ringingAt: number | null = null;
  endedAt: number | null = null;
  ended = false;
  /** The call is held in Twilio's queue (the account's calls-per-second); the script has not started. */
  queued = true;
  /** Our REST update (`Status=canceled`, or `completed` before an answer) ended it unanswered. */
  canceledByApi = false;
  /** Our REST update (`Status=completed`) hung it up live. */
  hungUpByApi = false;
  /** Every REST update that reached this call: the `Status` asked and the call's status before it. */
  readonly apiUpdates: Array<{ asked: string; was: TwilioCallStatus; answered: number }> = [];
  /** Every `TimeLimit` a REST update set on this call while it was up, in order (recorded, not enforced). */
  readonly timeLimitUpdates: number[] = [];
  sipResponseCode: number | null = null;

  /** The answer's reply, verbatim (the fallback's, when the fallback was used). */
  twiml: string | null = null;
  /** Why the TwiML could not be followed (not 2xx, or did not parse); the call then ended. */
  twimlError: string | null = null;
  /** The verbs read, in order, by name (`Start/Recording`, `Connect/Stream`, `Say`, `Hangup`, …). */
  readonly verbs: string[] = [];
  readonly said: Array<{ text: string; attrs: Record<string, string> }> = [];
  readonly unknownVerbs: string[] = [];
  /** `<Connect><Stream url>` exactly as the TwiML gave it. */
  streamUrl: string | null = null;
  /** `<Parameter>` children of the `<Stream>` (they arrive in `start.customParameters`). */
  streamParameters: Record<string, string> = {};
  /** The URL actually dialled for the socket: {@link streamUrl} without its query. */
  streamUrlConnected: string | null = null;
  /** The TwiML's stream URL carried a query, and Twilio dropped it. */
  streamQueryDropped = false;
  /** A `<Stream url>` Twilio would refuse (not `wss://`); the verbs after it run. */
  streamError: string | null = null;
  readonly recordings: TwilioRecording[] = [];

  /** Twilio's stream id (`MZ…`), named in `start` and expected on every frame we receive. */
  readonly streamSid = twilioSid('MZ');
  ws: WebSocket | null = null;
  opened = false;
  /** Every frame the server sent on the stream, parsed. */
  readonly received: Array<Record<string, unknown>> = [];
  /** Decoded μ-law payloads of the server's `media` frames, in order. */
  readonly receivedMedia: Buffer[] = [];
  /** When each `media` frame arrived (`Date.now()`), index for index with {@link receivedMedia}. */
  readonly receivedMediaAt: number[] = [];
  /** `mark` names the server sent, and the ones echoed back to it. */
  readonly marksReceived: string[] = [];
  readonly marksEchoed: string[] = [];
  clears = 0;
  /** Frames from the server Twilio would not accept (no or another `streamSid`, unknown event, no payload). */
  readonly frameProblems: string[] = [];
  readonly mediaSentPattern: boolean[] = [];
  readonly callbacks: CallbackResult[] = [];
  readonly errors: string[] = [];
  readonly skippedSteps: string[] = [];
  closeCode: number | null = null;
  closedBy: 'carrier' | 'server' | null = null;
  scriptName = '';

  private readonly account: TwilioCallAccount;
  private readonly fallbackUrl: string | null;
  private readonly rewrite: (url: string) => string;
  private readonly sockets: Set<WebSocket>;
  private readonly track: (p: Promise<unknown>) => void;
  private readonly onRecording: (rec: TwilioRecording) => void;
  private readonly autoRecordingCallbacks: boolean;
  /** How this call's recordings end (the script's `recordings`). */
  private recordingOutcome: 'completed' | 'absent' = 'completed';
  private afterConnect: TwimlNode[] = [];
  private sequence = 0;
  private frameSeq = 0;
  private closeRequested = false;
  private playoutUntil = 0;
  private readonly pendingMarks: Array<{ name: string; timer: NodeJS.Timeout }> = [];
  private backgroundMedia: { pattern: boolean[]; paused: boolean } | null = null;
  private lastPosted: { to: CallbackTarget; url: string; params: Record<string, string>; headers: Record<string, string>; signature: string | null } | null = null;
  private resolveDone!: () => void;
  readonly done: Promise<void>;

  constructor(opts: TwilioCallOptions) {
    this.sid = opts.sid ?? twilioSid('CA');
    this.account = opts.account;
    this.accountSid = opts.account.sid;
    this.request = opts.request;
    this.direction = opts.direction;
    this.fallbackUrl = opts.fallbackUrl ?? null;
    this.rewrite = opts.rewrite;
    this.sockets = opts.sockets;
    this.track = opts.track;
    this.onRecording = opts.onRecording;
    this.autoRecordingCallbacks = opts.autoRecordingCallbacks ?? true;
    this.callId = TwilioCall.callIdFromUrl(opts.request.Url);
    this.done = new Promise<void>((resolve) => { this.resolveDone = resolve; });
  }

  /** `…/webrtc-answer/<id>?…` → `<id>`. */
  static callIdFromUrl(url: string): string {
    try {
      return new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '';
    } catch {
      return '';
    }
  }

  get receivedFrameCount(): number {
    return this.receivedMedia.length;
  }

  /** How many `media` frames from the server arrived after `at` (`Date.now()` time). */
  framesReceivedAfter(at: number): number {
    return this.receivedMediaAt.filter((t) => t > at).length;
  }

  /** The HTTP statuses of every callback to `to`, in order. */
  statusesFor(to: CallbackTarget): number[] {
    return this.callbacks.filter((c) => c.to === to).map((c) => c.status);
  }

  /** The `CallStatus` of every status callback posted, in order. */
  get statusCallbackSequence(): string[] {
    return this.callbacks.filter((c) => c.to === 'status').map((c) => c.what);
  }

  /** The call resource as `GET …/Calls/{sid}.json` answers it. */
  resource(): Record<string, unknown> {
    const uri = `/${TWILIO_API_VERSION}/Accounts/${this.accountSid}/Calls/${this.sid}.json`;
    const start = this.answeredAt ?? this.ringingAt;
    return {
      sid: this.sid,
      account_sid: this.accountSid,
      api_version: TWILIO_API_VERSION,
      date_created: rfc2822(this.createdAt),
      date_updated: rfc2822(this.endedAt ?? this.answeredAt ?? this.ringingAt ?? this.createdAt),
      parent_call_sid: null,
      to: this.request.To,
      to_formatted: this.request.To,
      from: this.request.From,
      from_formatted: this.request.From,
      phone_number_sid: null,
      status: this.status,
      start_time: start === null ? null : rfc2822(start),
      end_time: this.endedAt === null ? null : rfc2822(this.endedAt),
      // A string, empty-ish (null) until the call has ended.
      duration: this.ended ? String(this.durationSeconds()) : null,
      price: null,
      price_unit: 'USD',
      direction: this.direction,
      answered_by: null,
      forwarded_from: null,
      group_sid: null,
      caller_name: null,
      queue_time: '0',
      trunk_sid: null,
      uri,
      subresource_uris: {
        recordings: uri.replace(/\.json$/, '/Recordings.json'),
        notifications: uri.replace(/\.json$/, '/Notifications.json'),
        events: uri.replace(/\.json$/, '/Events.json'),
      },
    };
  }

  durationSeconds(): number {
    if (this.answeredAt === null) return 0;
    return Math.max(0, Math.round(((this.endedAt ?? Date.now()) - this.answeredAt) / 1000));
  }

  async run(script: TwilioCallScript): Promise<void> {
    this.scriptName = script.name;
    this.recordingOutcome = script.recordings ?? 'completed';
    this.queued = false;
    try {
      if (!this.ended && this.wants('initiated')) await this.postStatus('initiated');
      for (const step of script.steps) {
        if (this.ended && LIVE_STEPS.has(step.do)) {
          this.skippedSteps.push(step.do);
          continue;
        }
        try {
          await this.runStep(step);
        } catch (err) {
          this.errors.push(`${step.do}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      this.resolveDone();
    }
  }

  /** The script will not run (the carrier stopped, or the call was cancelled in the queue). */
  abandon(): void {
    this.queued = false;
    this.resolveDone();
  }

  // ── Callbacks ─────────────────────────────────────────────────────────────

  /** Whether a status callback for `event` was asked for (`completed` is the default when none is named). */
  private wants(event: 'initiated' | 'ringing' | 'answered' | 'completed'): boolean {
    if (!this.request.StatusCallback) return false;
    if (this.direction === 'inbound') return event === 'completed';
    const asked = this.request.StatusCallbackEvent;
    return asked.length === 0 ? event === 'completed' : asked.includes(event);
  }

  private baseParams(callStatus: string): Record<string, string> {
    return {
      AccountSid: this.accountSid,
      ApiVersion: TWILIO_API_VERSION,
      CallSid: this.sid,
      CallStatus: callStatus,
      Called: this.request.To,
      Caller: this.request.From,
      Direction: this.direction,
      From: this.request.From,
      To: this.request.To,
    };
  }

  private statusParams(callStatus: string): Record<string, string> {
    const p: Record<string, string> = {
      ...this.baseParams(callStatus),
      CallbackSource: 'call-progress-events',
      Timestamp: rfc2822(),
      SequenceNumber: String(this.sequence),
    };
    this.sequence += 1;
    if (this.ended) {
      p['CallDuration'] = String(this.durationSeconds());
      p['Duration'] = String(Math.ceil(this.durationSeconds() / 60));
      if (this.sipResponseCode !== null) p['SipResponseCode'] = String(this.sipResponseCode);
    }
    return p;
  }

  private recordingParams(rec: TwilioRecording): Record<string, string> {
    return {
      AccountSid: this.accountSid,
      CallSid: this.sid,
      RecordingSid: rec.sid,
      // Twilio's callback names the recording resource without an extension.
      RecordingUrl: `https://api.twilio.com/${TWILIO_API_VERSION}/Accounts/${this.accountSid}/Recordings/${rec.sid}`,
      RecordingStatus: rec.status,
      RecordingDuration: String(rec.durationSeconds ?? 0),
      RecordingChannels: String(rec.channels),
      RecordingStartTime: rfc2822(rec.startedAt),
      RecordingSource: rec.source,
      RecordingTrack: 'both',
      ErrorCode: '0',
    };
  }

  private targetUrl(to: CallbackTarget): string {
    switch (to) {
      case 'answer': return this.request.Url;
      case 'status':
        if (!this.request.StatusCallback) throw new Error('the dial named no StatusCallback');
        return this.request.StatusCallback;
      case 'fallback':
        if (!this.fallbackUrl) throw new Error('no fallback URL');
        return this.fallbackUrl;
      case 'recording': {
        const rec = this.recordings.find((r) => r.callbackUrl);
        if (!rec) throw new Error('no recording with a status callback');
        return rec.callbackUrl!;
      }
    }
  }

  private defaultParams(to: CallbackTarget): Record<string, string> {
    switch (to) {
      case 'answer': return this.baseParams(this.direction === 'inbound' ? 'ringing' : 'in-progress');
      case 'fallback': return { ...this.baseParams('in-progress'), ErrorCode: '11200', ErrorUrl: this.request.Url };
      case 'status': return this.statusParams(this.status === 'queued' ? 'initiated' : this.status);
      case 'recording': {
        const rec = this.recordings.find((r) => r.callbackUrl)!;
        return this.recordingParams(rec);
      }
    }
  }

  /**
   * POST one callback as Twilio does: form params, signed over the URL as given less its fragment
   * (its connection overrides), then rewritten to the server; posted again, unchanged, as the
   * overrides say (`rc`, `rp`). Returns the last attempt.
   */
  async callback(to: CallbackTarget, url: string, params: Record<string, string>, sign: SignMode = 'valid'): Promise<CallbackResult> {
    const { url: bare, overrides, problems } = readConnectionOverrides(url);
    for (const p of problems) this.errors.push(`${to} callback URL: ${p}`);
    const headers: Record<string, string> = { 'I-Twilio-Idempotency-Token': randomUUID() };
    let signature: string | null = null;
    if (sign !== 'none') {
      const token = typeof sign === 'object' && 'token' in sign ? sign.token : this.account.authToken();
      const signedUrl = typeof sign === 'object' && 'url' in sign ? sign.url : bare;
      signature = signTwilioRequest(token, signedUrl, params);
      headers[TWILIO_SIGNATURE_HEADER] = signature;
    }
    this.lastPosted = { to, url, params, headers, signature };
    let result = await this.post(to, url, params, headers, signature, 0);
    for (let attempt = 1; attempt <= overrides.retries && retried(result, overrides.policy); attempt++) {
      result = await this.post(to, url, params, headers, signature, attempt);
    }
    return result;
  }

  private async post(
    to: CallbackTarget, url: string, params: Record<string, string>, headers: Record<string, string>, signature: string | null, attempt: number,
  ): Promise<CallbackResult> {
    const what = params['CallStatus'] && to !== 'recording' ? params['CallStatus'] : (params['RecordingStatus'] ?? to);
    const signedUrl = readConnectionOverrides(url).url;
    const base = { to, what, url, signedUrl, attempt, params, signature, idempotencyToken: headers['I-Twilio-Idempotency-Token']! };
    let result: CallbackResult;
    try {
      const res = await postForm(this.rewrite(signedUrl), params, headers);
      result = { ...base, ...res };
    } catch (err) {
      result = { ...base, status: 0, contentType: '', body: '', error: err instanceof Error ? err.message : String(err) };
    }
    this.callbacks.push(result);
    return result;
  }

  private async postStatus(callStatus: string, sign?: SignMode): Promise<CallbackResult> {
    return this.callback('status', this.request.StatusCallback!, this.statusParams(callStatus), sign);
  }

  /**
   * Post the status callback of every recording not posted yet, finishing any still running; only
   * for the event the recording ended with (`completed`, or `absent`) and only where it was asked for.
   */
  async postRecordings(sign?: SignMode): Promise<void> {
    for (const rec of this.recordings) {
      if (rec.posted || !rec.callbackUrl) continue;
      this.finishRecording(rec);
      if (!rec.callbackEvents.includes(rec.status)) continue;
      rec.posted = await this.callback('recording', rec.callbackUrl, this.recordingParams(rec), sign);
    }
  }

  private finishRecording(rec: TwilioRecording): void {
    if (rec.status !== 'in-progress') return;
    if (this.recordingOutcome === 'absent') {
      rec.status = 'absent';
      rec.durationSeconds = 0;
      return;
    }
    rec.status = 'completed';
    rec.durationSeconds = Math.max(1, Math.round(((this.endedAt ?? Date.now()) - rec.startedAt) / 1000));
  }

  // ── Recordings ────────────────────────────────────────────────────────────

  /** Start a recording (`<Start><Recording>` or `POST …/Calls/{sid}/Recordings.json`). */
  startRecording(source: TwilioRecording['source'], asked: Record<string, string>, callbackUrl: string | null, events: string[], channels: 1 | 2): TwilioRecording {
    const rec: TwilioRecording = {
      sid: twilioSid('RE'),
      accountSid: this.accountSid,
      callSid: this.sid,
      source,
      callbackUrl,
      callbackEvents: events.length > 0 ? events : ['completed'],
      channels,
      asked,
      status: 'in-progress',
      startedAt: Date.now(),
      durationSeconds: null,
      posted: null,
    };
    this.recordings.push(rec);
    this.onRecording(rec);
    return rec;
  }

  // ── Ending ────────────────────────────────────────────────────────────────

  /**
   * The call ends at the carrier with `status`. Its state changes before this returns its promise
   * (so a REST answer that follows reads it ended); the stream gets `stop` and is closed, then the
   * terminal status callback and the recordings' callbacks are posted.
   */
  async finish(status: TwilioTerminalStatus, opts: { sipResponseCode?: number; callback?: boolean; sign?: SignMode } = {}): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.queued = false;
    this.status = status;
    this.endedAt = Date.now();
    this.sipResponseCode = opts.sipResponseCode ?? DEFAULT_SIP[status];
    for (const m of this.pendingMarks.splice(0)) clearTimeout(m.timer);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendFrame({ event: 'stop', sequenceNumber: String(++this.frameSeq), streamSid: this.streamSid, stop: { accountSid: this.accountSid, callSid: this.sid } });
      this.closeRequested = true;
      this.ws.close(1000);
    }
    for (const rec of this.recordings) this.finishRecording(rec);
    if (opts.callback !== false && this.wants('completed')) {
      await this.postStatus(status, opts.sign);
    }
    if (this.autoRecordingCallbacks) await this.postRecordings();
  }

  /**
   * Our REST update (`POST …/Calls/{sid}.json`, `Status=…`). Returns `ended` when the call had
   * already ended (the carrier answers that as Twilio's 21220). `canceled` ends a queued or
   * ringing call and leaves a live one alone; `completed` ends it in any state. A call cancelled
   * while still in Twilio's queue sends no status callback (checked on Twilio).
   */
  applyApiStatus(asked: 'completed' | 'canceled'): 'ok' | 'ended' {
    this.apiUpdates.push({ asked, was: this.status, answered: Date.now() });
    if (this.ended) return 'ended';
    if (this.status === 'in-progress') {
      if (asked === 'canceled') return 'ok';
      this.hungUpByApi = true;
      this.track(this.finish('completed'));
      return 'ok';
    }
    const wasQueued = this.status === 'queued';
    this.canceledByApi = true;
    this.track(this.finish('canceled', { callback: !wasQueued }));
    return 'ok';
  }

  /** Our REST update with `TimeLimit` alone. Returns `ended` when the call had already ended (21220). */
  applyApiTimeLimit(seconds: number): 'ok' | 'ended' {
    if (this.ended) return 'ended';
    this.timeLimitUpdates.push(seconds);
    return 'ok';
  }

  // ── TwiML ─────────────────────────────────────────────────────────────────

  /** Whether the dial asked for synchronous answering-machine detection. */
  private asksMachineDetection(): boolean {
    return typeof this.request.params['MachineDetection'] === 'string' && this.request.params['AsyncAmd'] !== 'true';
  }

  private async fetchTwiml(sign?: SignMode, extra: Record<string, string> = {}): Promise<void> {
    let res = await this.callback('answer', this.request.Url, { ...this.defaultParams('answer'), ...extra }, sign);
    let ok = !res.error && res.status >= 200 && res.status < 300;
    if (!ok && this.fallbackUrl) {
      res = await this.callback('fallback', this.fallbackUrl, this.defaultParams('fallback'), sign);
      ok = !res.error && res.status >= 200 && res.status < 300;
    }
    if (!ok) {
      this.twimlError = `answer ${res.error ?? `HTTP ${res.status}`}`;
      await this.finish('completed');
      return;
    }
    this.twiml = res.body;
    const parsed = parseTwiml(res.body);
    if (!parsed.ok) {
      this.twimlError = `parse: ${parsed.error}`;
      await this.finish('completed');
      return;
    }
    await this.follow(parsed.root.children);
  }

  /** Run TwiML verbs in order; stops at `<Connect>` (the rest run when the stream closes) or `<Hangup/>`. */
  private async follow(verbs: TwimlNode[]): Promise<void> {
    for (let i = 0; i < verbs.length; i++) {
      if (this.ended) return;
      const v = verbs[i]!;
      switch (v.name) {
        case 'Start':
          for (const c of v.children) {
            this.verbs.push(`Start/${c.name}`);
            if (c.name === 'Recording') this.startTwimlRecording(c);
          }
          break;
        case 'Connect': {
          const stream = v.children.find((c) => c.name === 'Stream');
          this.verbs.push(`Connect/${stream ? 'Stream' : v.children[0]?.name ?? ''}`);
          if (!stream) break;
          const url = stream.attrs['url'] ?? '';
          this.streamUrl = url;
          this.streamParameters = Object.fromEntries(stream.children
            .filter((p) => p.name === 'Parameter' && p.attrs['name'])
            .map((p) => [p.attrs['name']!, p.attrs['value'] ?? '']));
          if (!/^wss:\/\/[^/?#]+\//.test(url)) {
            this.streamError = `<Stream url> must be an absolute wss:// URL, was ${JSON.stringify(url)}`;
            break;
          }
          this.afterConnect = verbs.slice(i + 1);
          return;
        }
        case 'Say':
          this.verbs.push('Say');
          this.said.push({ text: v.text, attrs: v.attrs });
          break;
        case 'Pause':
          this.verbs.push('Pause');
          break;
        case 'Hangup':
          this.verbs.push('Hangup');
          await this.finish('completed');
          return;
        case 'Reject':
          this.verbs.push('Reject');
          await this.finish(v.attrs['reason'] === 'busy' ? 'busy' : 'failed');
          return;
        default:
          this.verbs.push(v.name);
          this.unknownVerbs.push(v.name);
          break;
      }
    }
    // The end of the document: Twilio hangs up.
    await this.finish('completed');
  }

  private startTwimlRecording(node: TwimlNode): void {
    const a = node.attrs;
    const events = (a['recordingStatusCallbackEvent'] ?? 'completed').split(/\s+/).filter(Boolean);
    const url = a['recordingStatusCallback'] ?? null;
    if (url !== null && !/^https?:\/\//.test(url)) {
      this.errors.push(`<Recording recordingStatusCallback> is not an absolute URL: ${url}`);
    }
    this.startRecording('StartCallRecordingTwiML', a, url, events, a['channels'] === 'dual' ? 2 : 1);
  }

  // ── Steps ─────────────────────────────────────────────────────────────────

  private async runStep(step: TwilioCallStep): Promise<void> {
    switch (step.do) {
      case 'ring':
        this.status = 'ringing';
        this.ringingAt = Date.now();
        if (this.wants('ringing')) await this.postStatus('ringing', step.sign);
        return;
      case 'answer':
        this.status = 'in-progress';
        this.answered = true;
        this.answeredAt = Date.now();
        if (this.direction !== 'inbound' && this.wants('answered')) await this.postStatus('in-progress', step.sign);
        await this.fetchTwiml(step.sign, this.asksMachineDetection()
          ? { AnsweredBy: step.machine ?? 'human', MachineDetectionDuration: '2300' } : {});
        return;
      case 'hangup':
        await this.finish(step.status ?? (this.answered ? 'completed' : 'no-answer'), {
          ...(step.sipResponseCode !== undefined ? { sipResponseCode: step.sipResponseCode } : {}),
          ...(step.callback !== undefined ? { callback: step.callback } : {}),
          ...(step.sign ? { sign: step.sign } : {}),
        });
        return;
      case 'recording':
        await this.postRecordings(step.sign);
        return;
      case 'post': {
        let url = this.targetUrl(step.to);
        if (step.token !== undefined) url = withQueryToken(url, step.token);
        await this.callback(step.to, url, { ...this.defaultParams(step.to), ...step.params }, step.sign);
        return;
      }
      case 'replay': {
        const last = this.lastPosted;
        if (!last) throw new Error('nothing posted to replay');
        await this.post(last.to, last.url, last.params, last.headers, last.signature, 0);
        return;
      }
      case 'connect':
        await this.connect(step.connected !== false);
        return;
      case 'start':
        this.sendFrame({
          event: 'start',
          sequenceNumber: String(++this.frameSeq),
          start: {
            accountSid: this.accountSid,
            streamSid: this.streamSid,
            callSid: this.sid,
            tracks: ['inbound'],
            mediaFormat: { encoding: step.encoding ?? 'audio/x-mulaw', sampleRate: step.sampleRate ?? 8000, channels: step.channels ?? 1 },
            customParameters: this.streamParameters,
          },
          streamSid: this.streamSid,
        });
        return;
      case 'media':
        await this.streamMedia(step.pattern, step.frameMs ?? 20);
        return;
      case 'mediaBackground':
        if (this.backgroundMedia) throw new Error('background media is already running');
        this.backgroundMedia = { pattern: step.pattern, paused: false };
        this.track(this.runBackgroundMedia(this.backgroundMedia));
        return;
      case 'pauseMedia':
        if (!this.backgroundMedia) throw new Error('no background media to pause');
        this.backgroundMedia.paused = true;
        return;
      case 'resumeMedia':
        if (!this.backgroundMedia) throw new Error('no background media to resume');
        this.backgroundMedia.paused = false;
        return;
      case 'dtmf':
        this.sendFrame({ event: 'dtmf', streamSid: this.streamSid, sequenceNumber: String(++this.frameSeq), dtmf: { track: 'inbound_track', digit: step.digit } });
        return;
      case 'stop':
        this.sendFrame({ event: 'stop', sequenceNumber: String(++this.frameSeq), streamSid: this.streamSid, stop: { accountSid: this.accountSid, callSid: this.sid } });
        return;
      case 'close':
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.closeRequested = true;
          this.ws.close(step.code ?? 1000);
          await this.waitClosed(DEFAULT_WAIT_TIMEOUT_MS);
        }
        return;
      case 'wait':
        await sleep(step.ms);
        return;
      case 'waitFor': {
        const deadline = Date.now() + (step.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
        while (!step.until(this)) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${step.what ?? 'condition'}`);
          await sleep(10);
        }
        return;
      }
      case 'waitForServerClose':
        await this.waitClosed(step.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
        return;
      case 'waitForEnd': {
        const deadline = Date.now() + (step.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
        while (!this.ended) {
          if (Date.now() > deadline) throw new Error('timed out waiting for the call to end');
          await sleep(10);
        }
        return;
      }
    }
  }

  // ── The stream ────────────────────────────────────────────────────────────

  private async waitClosed(timeoutMs: number): Promise<void> {
    if (!this.ws) return;
    const deadline = Date.now() + timeoutMs;
    while (this.ws.readyState !== WebSocket.CLOSED) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the media socket to close');
      await sleep(10);
    }
  }

  private connect(sendConnected: boolean): Promise<void> {
    if (!this.streamUrl || this.streamError) {
      return Promise.reject(new Error(this.streamError ?? 'no <Connect><Stream url> in the TwiML'));
    }
    const q = this.streamUrl.search(/[?#]/);
    this.streamQueryDropped = q >= 0;
    const url = q >= 0 ? this.streamUrl.slice(0, q) : this.streamUrl;
    this.streamUrlConnected = url;
    const ws = new WebSocket(this.rewrite(url), {
      // Twilio signs the WebSocket handshake too: over the stream URL, with no params.
      headers: { [TWILIO_SIGNATURE_HEADER]: signTwilioRequest(this.account.authToken(), url, {}) },
    });
    this.ws = ws;
    this.opened = false;
    this.sockets.add(ws);
    ws.on('message', (data, isBinary) => this.onServerFrame(isBinary ? Buffer.from(data as Buffer).toString('utf8') : data.toString()));
    ws.on('close', (code) => {
      this.sockets.delete(ws);
      this.closeCode = code;
      this.closedBy = this.closeRequested ? 'carrier' : 'server';
      if (!this.ended) this.track(this.afterStream());
    });
    ws.on('error', (err) => { this.errors.push(`ws: ${err.message}`); });
    return new Promise<void>((resolve) => {
      ws.once('open', () => {
        this.opened = true;
        if (sendConnected) this.sendFrame({ event: 'connected', protocol: 'Call', version: '1.0.0' });
        resolve();
      });
      ws.once('close', () => resolve());
    });
  }

  /** The stream is over: the verbs after `<Connect>` run, then the call ends. */
  private async afterStream(): Promise<void> {
    const rest = this.afterConnect;
    this.afterConnect = [];
    await this.follow(rest);
  }

  private onServerFrame(text: string): void {
    let frame: Record<string, unknown>;
    try { frame = JSON.parse(text) as Record<string, unknown>; } catch {
      this.frameProblems.push('a frame that is not JSON');
      return;
    }
    this.received.push(frame);
    const event = frame['event'];
    if (event !== 'media' && event !== 'mark' && event !== 'clear') {
      this.frameProblems.push(`unknown event ${JSON.stringify(event)}`);
      return;
    }
    if (frame['streamSid'] !== this.streamSid) {
      this.frameProblems.push(`${String(event)} with streamSid ${JSON.stringify(frame['streamSid'])}, not ${this.streamSid}`);
      return;
    }
    const now = Date.now();
    if (event === 'media') {
      const payload = (frame['media'] as { payload?: unknown } | undefined)?.payload;
      if (typeof payload !== 'string') {
        this.frameProblems.push('media with no payload');
        return;
      }
      // Twilio takes base64 μ-law: `Buffer.from` would decode anything, so the text is checked.
      if (payload === '' || !BASE64.test(payload)) {
        this.frameProblems.push(`media whose payload is not base64 μ-law audio (${payload.length} characters)`);
        return;
      }
      const audio = Buffer.from(payload, 'base64');
      this.receivedMedia.push(audio);
      this.receivedMediaAt.push(now);
      // μ-law 8 kHz: one byte a sample, 8 a millisecond.
      this.playoutUntil = Math.max(this.playoutUntil, now) + audio.length / 8;
      return;
    }
    if (event === 'mark') {
      const name = (frame['mark'] as { name?: unknown } | undefined)?.name;
      if (typeof name !== 'string') {
        this.frameProblems.push('mark with no name');
        return;
      }
      this.marksReceived.push(name);
      const timer = setTimeout(() => this.echoMark(name), Math.max(0, this.playoutUntil - now));
      this.pendingMarks.push({ name, timer });
      return;
    }
    // clear: the buffered audio is dropped and every pending mark comes back at once.
    this.clears += 1;
    this.playoutUntil = now;
    for (const m of this.pendingMarks.splice(0)) {
      clearTimeout(m.timer);
      this.echoMark(m.name, false);
    }
  }

  private echoMark(name: string, fromTimer = true): void {
    if (fromTimer) {
      const i = this.pendingMarks.findIndex((m) => m.name === name);
      if (i >= 0) this.pendingMarks.splice(i, 1);
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.marksEchoed.push(name);
    this.ws.send(JSON.stringify({ event: 'mark', sequenceNumber: String(++this.frameSeq), streamSid: this.streamSid, mark: { name } }));
  }

  private sendFrame(frame: unknown): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.errors.push('send on a socket that is not open');
      return;
    }
    this.ws.send(JSON.stringify(frame));
  }

  private sendMediaFrame(loud: boolean): void {
    const index = this.mediaSentPattern.length;
    this.ws!.send(JSON.stringify({
      event: 'media',
      sequenceNumber: String(++this.frameSeq),
      media: { track: 'inbound', chunk: String(index + 1), timestamp: String(index * 20), payload: mulawFrame(index, loud).toString('base64') },
      streamSid: this.streamSid,
    }));
    this.mediaSentPattern.push(loud);
  }

  private async runBackgroundMedia(media: { pattern: boolean[]; paused: boolean }): Promise<void> {
    if (media.pattern.length === 0) return;
    const t0 = performance.now();
    for (let k = 0; ; k++) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (!media.paused) this.sendMediaFrame(media.pattern[k % media.pattern.length]!);
      const wait = t0 + (k + 1) * 20 - performance.now();
      if (wait > 0) await sleep(wait);
    }
  }

  private async streamMedia(pattern: boolean[], frameMs: number): Promise<void> {
    const t0 = performance.now();
    for (let k = 0; k < pattern.length; k++) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.sendMediaFrame(pattern[k]!);
      if (frameMs > 0) {
        const wait = t0 + (k + 1) * frameMs - performance.now();
        if (wait > 0) await sleep(wait);
      }
    }
  }
}
