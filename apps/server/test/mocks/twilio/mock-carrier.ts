/**
 * A scriptable mock of Twilio, for end-to-end tests of calls on the service's Twilio account and
 * on tenants' own (docs/twilio.md §2, package TW-C). Node-native, in-process, on `node:http` and
 * `ws`, like the Plivo and VoiceLink ones: the carrier is a CLIENT of ours for the callbacks and
 * the media socket. Written from §2 and Twilio's public documents, not from the adapter in
 * `src/telephony/twilio/`, so the two check each other.
 *
 * ── Accounts ─────────────────────────────────────────────────────────────────
 * Any number of accounts at once (the service's and each tenant's), each with its own Account SID
 * (`AC` + 32 hex), Auth Token (32 hex), status, numbers, Applications, calls-per-second and owner
 * (a subaccount's parent, `ownerSid`; the calls-per-second queue stays the account's own). Every
 * request is HTTP Basic `AccountSid:AuthToken`; a request authenticated as one account for a path
 * under another is 404 (20404), as Twilio does not tell a caller what another account holds.
 *
 * ── What it serves (under `/2010-04-01/Accounts/{AccountSid}`) ──────────────────
 *  - `GET  .json`                                 the account: `sid`, `owner_account_sid`, `status`
 *    (`active`, `suspended`, `closed`), `type`, and `auth_token`, which Twilio really returns (so a client
 *    must never log this body)
 *  - `POST /Calls.json`                           form-encoded; checks `To`, `From` (E.164),
 *    `Url`, `Method`, `StatusCallback`, `StatusCallbackMethod`, `StatusCallbackEvent` (repeated or
 *    space-separated: `initiated`, `ringing`, `answered`, `completed`), `Timeout` (1–600),
 *    `TimeLimit` (1–86400); 201 with the call resource (`sid` `CA` + 32 hex, `status: queued`),
 *    then the call runs the script `scriptFor` chooses, after the account's calls-per-second queue
 *  - `GET  /Calls/{CA}.json`                      the call resource, live or ended; 404 unknown
 *  - `POST /Calls/{CA}.json`                      `Status=completed` (ends it in any state) or
 *    `canceled` (queued or ringing only); 200 with the resource; an ended call is 400 (21220).
 *    `TimeLimit` alone (1–86400) is recorded on the call (`timeLimitUpdates`), not enforced
 *  - `POST /Calls/{CA}/Recordings.json`           start recording a live call: 201 `RE…`; its
 *    callback (`RecordingStatusCallback`) is posted when the call ends; 400 (21220) unless live
 *  - `GET  /Recordings/{RE}.json`                 the recording resource
 *  - `GET  /Recordings/{RE}.mp3` (`.wav`, none)  the media, Basic auth required; 404 until the
 *    recording is `completed`; a 302 to `recordingMediaRedirect` instead when that is set
 *  - `GET  /IncomingPhoneNumbers.json`            paged: `PageSize` (default 50, 1–1000), `Page`,
 *    `PageToken`, `next_page_uri` (null on the last page); filters `PhoneNumber`, `FriendlyName`
 *  - `GET | POST /IncomingPhoneNumbers/{PN}.json` a number; update `VoiceApplicationSid` (an
 *    Application of this account, or empty to clear), `VoiceUrl`, `FriendlyName`; `trunk_sid` is
 *    the SIP trunk a number is attached to (`trunkSid`), null for most. As Twilio, setting a
 *    `VoiceApplicationSid` clears the number's trunk, and attaching it to a trunk
 *    (`attachNumberToTrunk`) clears its App; taking it off (`detachNumberFromTrunk`) leaves it on
 *    no App. `pointNumberAt` is the tenant moving a number to another App in the console
 *  - `GET | POST /Applications.json`              list (`FriendlyName` filter, paged) and create
 *  - `GET | POST | DELETE /Applications/{AP}.json` fetch, update (200) and delete (204: numbers on it
 *    are left with none)
 * Every request is recorded (route, account, auth, form body, the status it was answered with,
 * the fault applied). Error bodies are Twilio's: `{ code, message, more_info, status }`.
 *
 * ── Faults ───────────────────────────────────────────────────────────────────
 * Per route (optionally per account): any status (401, 403, 429, 5xx) with Twilio's error body,
 * `hang` (never answers: the client's own timeout fires), `malformed` (2xx, unreadable body),
 * `reset`, `latency`, `rewrite` (the real answer's JSON edited, e.g. a foreign `next_page_uri`).
 * Callback faults (a wrong signature, a repeated callback, callbacks out of order, a lost
 * terminal) are script steps on the call (`carrier-call.ts`).
 *
 * ── Pointing the server at it ────────────────────────────────────────────────
 * Twilio's REST host is fixed in the server (TW5). {@link MockTwilioCarrier.fetch} is a fetch that
 * accepts ONLY `https://api.twilio.com/…` URLs and sends them to this server's loopback port; a
 * test installs it as the adapters' transport (`setTwilioTransportForTests(carrier.fetch)`) and
 * hands it to the credential service. A request to any other host is refused and recorded in
 * `offHost`. The callback and stream URLs the server built (`https://agency.test/…`,
 * `wss://agency.test/…`) are rewritten by `targetOrigin` to the listening app.
 */
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type WebSocket from 'ws';
import { TwilioCall, type TwilioCallScript, type TwilioDialRequest, type TwilioRecording } from './carrier-call.js';
import { rfc2822, SID_PATTERN, twilioSid, TWILIO_API_VERSION } from './ids.js';

/** Twilio's one REST host (TW5). The mock's own constant, not the server's. */
export const TWILIO_API_BASE = 'https://api.twilio.com';

export type TwilioRoute =
  | 'account' | 'create_call' | 'get_call' | 'update_call' | 'start_recording' | 'list_call_recordings' | 'get_recording' | 'recording_media'
  | 'list_numbers' | 'get_number' | 'update_number'
  | 'list_applications' | 'create_application' | 'get_application' | 'update_application' | 'delete_application'
  | 'unknown';

export type TwilioFault =
  | { kind: 'latency'; ms: number }
  /** That status with Twilio's error body (`code` defaults to the status's usual one), or `body` verbatim. */
  | { kind: 'status'; status: number; code?: number; body?: string }
  /** Never answered; the client's timeout aborts it, `stop()` destroys the connection. */
  | { kind: 'hang' }
  /** A 2xx (201 for a create) whose body is not JSON. */
  | { kind: 'malformed' }
  /** The TCP connection destroyed with no response. */
  | { kind: 'reset' }
  /** The real answer, its JSON body passed through `edit` (status unchanged). */
  | { kind: 'rewrite'; edit: (body: Record<string, unknown>) => unknown };

export interface RecordedTwilioRequest {
  seq: number;
  route: TwilioRoute;
  method: string;
  path: string;
  /** The query string, without `?`. */
  query: string;
  /** The account named in the path. */
  accountSid: string | null;
  /** The resource id in the path (`CA…`, `RE…`, `PN…`, `AP…`). */
  id: string | null;
  /** The Basic auth user (an Account SID), or null without Basic auth. */
  authUser: string | null;
  authorized: boolean;
  contentType: string;
  /** The form body; a repeated name is an array. */
  body: Record<string, string | string[]>;
  status: number;
  fault: TwilioFault['kind'] | null;
}

export interface TwilioNumberEntry {
  /** E.164 with `+`. */
  phoneNumber: string;
  sid?: string;
  friendlyName?: string;
  /** `capabilities.voice` (default true). */
  voice?: boolean;
  /** Listed under this account but naming another (`other_account`); default the account's own. */
  accountSid?: string;
  voiceApplicationSid?: string | null;
  voiceUrl?: string | null;
  /**
   * The Elastic SIP Trunk the number is attached to (`trunk_sid`, `TK…`), or null (default). Twilio
   * routes such a number's calls by the trunk. The two exclude each other, as at Twilio: an
   * update setting a `VoiceApplicationSid` clears the trunk (an empty one, clearing the App, leaves
   * it), and {@link MockTwilioCarrier.attachNumberToTrunk} clears the App.
   */
  trunkSid?: string | null;
}

export interface MockTwilioNumber {
  sid: string;
  accountSid: string;
  phoneNumber: string;
  friendlyName: string;
  voice: boolean;
  voiceApplicationSid: string | null;
  voiceUrl: string | null;
  voiceMethod: string;
  trunkSid: string | null;
}

/** A TwiML App on an account, as Twilio holds it. */
export interface MockTwilioApplication {
  sid: string;
  accountSid: string;
  friendlyName: string;
  voiceUrl: string;
  voiceMethod: string;
  statusCallback: string;
  statusCallbackMethod: string;
  voiceFallbackUrl: string;
  voiceFallbackMethod: string;
  dateCreated: number;
}

export interface MockTwilioAccountOptions {
  sid?: string;
  authToken?: string;
  friendlyName?: string;
  status?: 'active' | 'suspended' | 'closed';
  type?: 'Full' | 'Trial';
  numbers?: TwilioNumberEntry[];
  /** New calls a second before Twilio queues them (Twilio's default is 1); unset: no queue. */
  callsPerSecond?: number;
  /** The parent account's SID, for a subaccount (`owner_account_sid`); unset: a main account, its own owner. */
  ownerSid?: string;
}

export interface MockTwilioAccount {
  readonly sid: string;
  /** The Auth Token NOW; `rotateAuthToken` changes it. */
  authToken: string;
  friendlyName: string;
  status: 'active' | 'suspended' | 'closed';
  type: 'Full' | 'Trial';
  numbers: MockTwilioNumber[];
  readonly applications: Map<string, MockTwilioApplication>;
  callsPerSecond: number | null;
  /** `owner_account_sid`: the parent's SID for a subaccount, the account's own for a main account. */
  readonly ownerSid: string;
  /** When the queue next lets a call out (`Date.now()` time). */
  nextSlotAt: number;
}

export interface MockTwilioOptions {
  /** The accounts at start; default one active account. */
  accounts?: MockTwilioAccountOptions[];
  targetOrigin?: string | (() => string | null);
  scriptFor?: (dial: TwilioDialRequest, ctx: { index: number; callId: string; accountSid: string; callSid: string }) => TwilioCallScript | null;
  /** `owned`: a `From` that is not one of the account's numbers is refused (21210), as Twilio does. Default `any`. */
  callerIds?: 'any' | 'owned';
  /** Post each recording's callback when its call ends (default true). */
  autoRecordingCallbacks?: boolean;
  /** The bytes every recording's media answers with; default a short mono MP3 fixture. */
  recordingMedia?: Buffer;
  /** Answer media fetches with a 302 to `<origin>/recordings/<RE>.mp3` instead of the bytes. */
  recordingMediaRedirect?: string | null;
}

interface FaultRule { route: TwilioRoute; accountSid: string | null; fault: TwilioFault; remaining: number }

type Send = (status: number, payload: unknown, raw?: { headers: Record<string, string | number>; bytes: Buffer }) => void;

const E164 = /^\+[1-9]\d{6,14}$/;
const STATUS_EVENTS = new Set(['initiated', 'ringing', 'answered', 'completed']);
const RECORDING_EVENTS = new Set(['in-progress', 'completed', 'absent']);
const USUAL_CODE: Record<number, number> = { 400: 21200, 401: 20003, 403: 20403, 404: 20404, 429: 20429, 500: 20500, 502: 20502, 503: 20503 };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Twilio's error body. */
export function twilioError(status: number, code: number, message: string): Record<string, unknown> {
  return { code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status };
}

/** A deterministic 32-hex token for a generated account. */
function defaultToken(sid: string): string {
  return createHash('md5').update(`mock-twilio-token:${sid}`).digest('hex');
}

function isHttpUrl(s: string | undefined): boolean {
  if (!s) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Form params with repeats kept: a name seen twice is an array. */
function parseForm(raw: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of new URLSearchParams(raw)) {
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}

const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[v.length - 1] : v);
const many = (v: string | string[] | undefined): string[] =>
  (v === undefined ? [] : (Array.isArray(v) ? v : [v])).flatMap((s) => s.split(/\s+/)).filter(Boolean);

function intIn(raw: string | undefined, lo: number, hi: number): number | null | 'bad' {
  if (raw === undefined) return null;
  if (!/^\d+$/.test(raw)) return 'bad';
  const n = Number(raw);
  return n >= lo && n <= hi ? n : 'bad';
}

function routeOf(method: string, path: string): { route: TwilioRoute; accountSid: string | null; id: string | null } {
  const prefix = `/${TWILIO_API_VERSION}/Accounts/`;
  if (!path.startsWith(prefix)) return { route: 'unknown', accountSid: null, id: null };
  const tail = path.slice(prefix.length);
  const acct = /^([^/]+?)\.json$/.exec(tail);
  if (acct) return { route: method === 'GET' ? 'account' : 'unknown', accountSid: acct[1]!, id: null };
  const slash = tail.indexOf('/');
  if (slash < 0) return { route: 'unknown', accountSid: null, id: null };
  const accountSid = tail.slice(0, slash);
  const rest = tail.slice(slash + 1);
  const r = (route: TwilioRoute, id: string | null = null) => ({ route, accountSid, id });
  if (rest === 'Calls.json') return method === 'POST' ? r('create_call') : r('unknown');
  let m = /^Calls\/([^/]+)\.json$/.exec(rest);
  if (m) return method === 'GET' ? r('get_call', m[1]!) : method === 'POST' ? r('update_call', m[1]!) : r('unknown');
  m = /^Calls\/([^/]+)\/Recordings\.json$/.exec(rest);
  if (m) return method === 'POST' ? r('start_recording', m[1]!) : method === 'GET' ? r('list_call_recordings', m[1]!) : r('unknown');
  m = /^Recordings\/([^/.]+)\.json$/.exec(rest);
  if (m) return method === 'GET' ? r('get_recording', m[1]!) : r('unknown');
  m = /^Recordings\/([^/.]+)(?:\.mp3|\.wav)?$/.exec(rest);
  if (m) return method === 'GET' ? r('recording_media', m[1]!) : r('unknown');
  if (rest === 'IncomingPhoneNumbers.json') return method === 'GET' ? r('list_numbers') : r('unknown');
  m = /^IncomingPhoneNumbers\/([^/]+)\.json$/.exec(rest);
  if (m) return method === 'GET' ? r('get_number', m[1]!) : method === 'POST' ? r('update_number', m[1]!) : r('unknown');
  if (rest === 'Applications.json') return method === 'GET' ? r('list_applications') : method === 'POST' ? r('create_application') : r('unknown');
  m = /^Applications\/([^/]+)\.json$/.exec(rest);
  if (m) {
    if (method === 'GET') return r('get_application', m[1]!);
    if (method === 'POST') return r('update_application', m[1]!);
    if (method === 'DELETE') return r('delete_application', m[1]!);
  }
  return r('unknown');
}

let defaultMedia: Buffer | null = null;
function fixtureMp3(): Buffer {
  defaultMedia ??= readFileSync(new URL('../../fixtures/audio/mono-440-44100.mp3', import.meta.url));
  return defaultMedia;
}

export class MockTwilioCarrier {
  readonly accounts = new Map<string, MockTwilioAccount>();
  readonly requests: RecordedTwilioRequest[] = [];
  /** Requests the transport refused because they were not for Twilio's fixed host. */
  readonly offHost: string[] = [];
  /** Every outbound call placed, by OUR call id (from the answer URL). */
  readonly calls = new Map<string, TwilioCall>();
  /** Every call, outbound and inbound, in the order placed. */
  readonly callOrder: TwilioCall[] = [];
  /** Every recording on every account, by `RE…`. */
  readonly recordings = new Map<string, TwilioRecording>();
  /** Every authenticated media fetch, with the status it was answered (an unauthenticated one is a 401 in `requests`). */
  readonly mediaFetches: Array<{ recordingSid: string; accountSid: string; status: number }> = [];

  private server: http.Server | null = null;
  private port = 0;
  private readonly httpSockets = new Set<Socket>();
  private readonly mediaSockets = new Set<WebSocket>();
  private readonly faults: FaultRule[] = [];
  private readonly runs: Promise<unknown>[] = [];
  private readonly timers = new Set<NodeJS.Timeout>();
  private reqSeq = 0;
  private scriptFor: MockTwilioOptions['scriptFor'];
  private readonly opts: MockTwilioOptions;
  private readonly firstSid: string;
  private stopped = false;

  constructor(opts: MockTwilioOptions = {}) {
    this.opts = opts;
    this.scriptFor = opts.scriptFor;
    const accounts = opts.accounts && opts.accounts.length > 0 ? opts.accounts : [{}];
    this.firstSid = accounts.map((a) => this.addAccount(a))[0]!.sid;
  }

  // ── Accounts, numbers, Applications ───────────────────────────────────────

  /** Add an account (the service's, or a tenant's). Its SID and token are generated when not given. */
  addAccount(o: MockTwilioAccountOptions = {}): MockTwilioAccount {
    const sid = o.sid ?? `AC${createHash('md5').update(`mock-twilio-account:${this.accounts.size + 1}`).digest('hex')}`;
    if (this.accounts.has(sid)) throw new Error(`mock Twilio: account ${sid} exists`);
    const acct: MockTwilioAccount = {
      sid,
      authToken: o.authToken ?? defaultToken(sid),
      friendlyName: o.friendlyName ?? `Mock account ${this.accounts.size + 1}`,
      status: o.status ?? 'active',
      type: o.type ?? 'Full',
      numbers: [],
      applications: new Map(),
      callsPerSecond: o.callsPerSecond ?? null,
      ownerSid: o.ownerSid ?? sid,
      nextSlotAt: 0,
    };
    this.accounts.set(sid, acct);
    for (const n of o.numbers ?? []) this.addNumber(sid, n);
    return acct;
  }

  account(sid: string = this.firstSid): MockTwilioAccount {
    const a = this.accounts.get(sid);
    if (!a) throw new Error(`mock Twilio: no account ${sid}`);
    return a;
  }

  /** The first account's SID and token (the one made when no accounts were given). */
  get accountSid(): string { return this.firstSid; }
  get authToken(): string { return this.account().authToken; }

  /** The account's token changes (rotated in Twilio's console): the old one is refused from now on. */
  rotateAuthToken(next: string, sid: string = this.firstSid): void {
    this.account(sid).authToken = next;
  }

  /** The `Authorization` header value for an account's current pair. */
  basicAuth(sid: string = this.firstSid, token?: string): string {
    return `Basic ${Buffer.from(`${sid}:${token ?? this.account(sid).authToken}`).toString('base64')}`;
  }

  /** `https://api.twilio.com/2010-04-01/Accounts/{sid}{rest}`, for a test's own requests through {@link fetch}. */
  apiUrl(rest: string, sid: string = this.firstSid): string {
    return `${TWILIO_API_BASE}/${TWILIO_API_VERSION}/Accounts/${sid}${rest}`;
  }

  addNumber(sid: string, n: TwilioNumberEntry): MockTwilioNumber {
    const row: MockTwilioNumber = {
      sid: n.sid ?? twilioSid('PN'),
      accountSid: n.accountSid ?? sid,
      phoneNumber: n.phoneNumber,
      friendlyName: n.friendlyName ?? n.phoneNumber,
      voice: n.voice ?? true,
      voiceApplicationSid: n.voiceApplicationSid ?? null,
      voiceUrl: n.voiceUrl ?? null,
      voiceMethod: 'POST',
      trunkSid: n.trunkSid ?? null,
    };
    this.account(sid).numbers.push(row);
    return row;
  }

  /**
   * Attach a number to an Elastic SIP Trunk, as a tenant does in Twilio's console: its App is
   * cleared ("…and vice versa": a trunk deletes the `voice_application_sid`).
   */
  attachNumberToTrunk(phoneNumber: string, trunkSid: string, sid: string = this.firstSid): MockTwilioNumber {
    const n = this.number(phoneNumber, sid);
    if (!n) throw new Error(`mock Twilio: no number ${phoneNumber} on ${sid}`);
    n.trunkSid = trunkSid;
    n.voiceApplicationSid = null;
    return n;
  }

  /**
   * Take a number off its SIP trunk, as a tenant does in Twilio's console: its trunk cleared, and
   * its App NOT given back (attaching the trunk cleared it), so it is on no App until one is set.
   */
  detachNumberFromTrunk(phoneNumber: string, sid: string = this.firstSid): MockTwilioNumber {
    const n = this.number(phoneNumber, sid);
    if (!n) throw new Error(`mock Twilio: no number ${phoneNumber} on ${sid}`);
    n.trunkSid = null;
    return n;
  }

  /**
   * Point a number at a TwiML App of its account (null: none), as a tenant does in Twilio's
   * console, without a request through the REST API: setting an App clears the trunk, as the REST
   * update does.
   */
  pointNumberAt(phoneNumber: string, appSid: string | null, sid: string = this.firstSid): MockTwilioNumber {
    const n = this.number(phoneNumber, sid);
    if (!n) throw new Error(`mock Twilio: no number ${phoneNumber} on ${sid}`);
    if (appSid !== null && !this.account(sid).applications.has(appSid)) throw new Error(`mock Twilio: no App ${appSid} on ${sid}`);
    n.voiceApplicationSid = appSid;
    if (appSid !== null) n.trunkSid = null;
    return n;
  }

  /** A number on an account by its E.164. */
  number(phoneNumber: string, sid: string = this.firstSid): MockTwilioNumber | undefined {
    return this.account(sid).numbers.find((n) => n.phoneNumber === phoneNumber);
  }

  /** Add an Application directly (one made in Twilio's console, or an orphan). */
  addApplication(sid: string, app: Partial<Omit<MockTwilioApplication, 'accountSid'>>): MockTwilioApplication {
    const row: MockTwilioApplication = {
      sid: app.sid ?? twilioSid('AP'),
      accountSid: sid,
      friendlyName: app.friendlyName ?? '',
      voiceUrl: app.voiceUrl ?? '',
      voiceMethod: app.voiceMethod ?? 'POST',
      statusCallback: app.statusCallback ?? '',
      statusCallbackMethod: app.statusCallbackMethod ?? 'POST',
      voiceFallbackUrl: app.voiceFallbackUrl ?? '',
      voiceFallbackMethod: app.voiceFallbackMethod ?? 'POST',
      dateCreated: app.dateCreated ?? Date.now(),
    };
    this.account(sid).applications.set(row.sid, row);
    return row;
  }

  // ── Life cycle ────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    const server = http.createServer((req, res) => { void this.handle(req, res); });
    server.on('connection', (socket) => {
      this.httpSockets.add(socket);
      socket.on('close', () => this.httpSockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  /**
   * The transport: only `https://api.twilio.com/…` URLs, sent to this server. Method, headers
   * (Basic auth), body, `redirect` and the abort signal pass through unchanged.
   */
  readonly fetch = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    if (!url.startsWith(`${TWILIO_API_BASE}/`)) {
      this.offHost.push(url);
      throw new Error('mock Twilio: refused a request that is not for Twilio\'s API host');
    }
    if (!this.server) throw new Error('mock Twilio: not started');
    return fetch(`http://127.0.0.1:${this.port}${url.slice(TWILIO_API_BASE.length)}`, init);
  };

  setScript(scriptFor: MockTwilioOptions['scriptFor']): void {
    this.scriptFor = scriptFor;
  }

  /**
   * Whether calls placed or rung from now on post their recordings' callbacks when they end
   * (`autoRecordingCallbacks`): off, a recording callback is lost, as one Twilio never retries.
   */
  setAutoRecordingCallbacks(on: boolean): void {
    this.opts.autoRecordingCallbacks = on;
  }

  /** Apply `fault` to the next `times` requests on `route` (for one account only, when `accountSid` is given). */
  injectFault(route: TwilioRoute, fault: TwilioFault, opts: { times?: number; accountSid?: string } = {}): void {
    this.faults.push({ route, accountSid: opts.accountSid ?? null, fault, remaining: opts.times ?? 1 });
  }

  clearFaults(): void {
    this.faults.length = 0;
  }

  requestsTo(route: TwilioRoute, accountSid?: string): RecordedTwilioRequest[] {
    return this.requests.filter((r) => r.route === route && (accountSid === undefined || r.accountSid === accountSid));
  }

  /** A call by its `CA…`. */
  callBySid(sid: string): TwilioCall | undefined {
    return this.callOrder.find((c) => c.sid === sid);
  }

  openSocketCount(): { media: number; http: number } {
    return { media: this.mediaSockets.size, http: this.httpSockets.size };
  }

  /** Every script, queued start and callback in flight has finished (new ones started meanwhile included). */
  async settled(): Promise<void> {
    let n = -1;
    while (n !== this.runs.length) {
      n = this.runs.length;
      await Promise.all(this.runs);
    }
  }

  async waitForCalls(n: number, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.callOrder.length < n) {
      if (Date.now() > deadline) throw new Error(`mock Twilio: ${this.callOrder.length}/${n} calls placed before the deadline`);
      await sleep(10);
    }
  }

  /** Forget requests, calls, recordings and faults; accounts, numbers and Applications stay. */
  reset(): void {
    this.requests.length = 0;
    this.offHost.length = 0;
    this.calls.clear();
    this.callOrder.length = 0;
    this.recordings.clear();
    this.mediaFetches.length = 0;
    this.runs.length = 0;
    this.faults.length = 0;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const a of this.accounts.values()) a.nextSlotAt = 0;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const c of this.callOrder) if (c.queued) c.abandon();
    for (const ws of this.mediaSockets) ws.terminate();
    this.mediaSockets.clear();
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    for (const s of this.httpSockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  rewrite(url: string): string {
    const target = typeof this.opts.targetOrigin === 'function' ? this.opts.targetOrigin() : this.opts.targetOrigin;
    if (!target) return url;
    const u = new URL(url);
    const t = new URL(target);
    const ws = u.protocol === 'wss:' || u.protocol === 'ws:';
    return `${ws ? 'ws' : 'http'}://${t.host}${u.pathname}${u.search}`;
  }

  private callOptions(acct: MockTwilioAccount) {
    return {
      account: { sid: acct.sid, authToken: () => acct.authToken },
      rewrite: (u: string) => this.rewrite(u),
      sockets: this.mediaSockets,
      track: (p: Promise<unknown>) => { this.runs.push(p); },
      onRecording: (rec: TwilioRecording) => { this.recordings.set(rec.sid, rec); },
      autoRecordingCallbacks: this.opts.autoRecordingCallbacks ?? true,
    };
  }

  // ── Inbound ───────────────────────────────────────────────────────────────

  /**
   * A customer rings `to`, one of an account's numbers. Twilio runs what the number points at: its
   * TwiML App (`VoiceApplicationSid`: the app's `VoiceUrl`, `StatusCallback` for the end of the
   * call, and `VoiceFallbackUrl` when the answer fails), else its own `VoiceUrl`. The callbacks
   * carry `Direction=inbound`; the answer's `CallStatus` is `ringing` (the TwiML answers it). Each
   * is signed with that account's token over the URL stored on the app, query included. The
   * script typically is `answer`, `connect`, `start`, media, then a hangup by either side.
   */
  ringInbound(opts: { to: string; from: string; script: TwilioCallScript; accountSid?: string }): TwilioCall {
    const found = [...this.accounts.values()]
      .filter((a) => opts.accountSid === undefined || a.sid === opts.accountSid)
      .flatMap((a) => a.numbers.filter((n) => n.phoneNumber === opts.to).map((n) => ({ a, n })))[0];
    if (!found) throw new Error(`mock Twilio: ${opts.to} is not on any account`);
    const { a, n } = found;
    // Twilio routes a trunk number's calls by the trunk: never to its App or its own VoiceUrl.
    if (n.trunkSid) throw new Error(`mock Twilio: ${opts.to} is on a SIP trunk; its calls go to the trunk, not to us`);
    const app = n.voiceApplicationSid ? a.applications.get(n.voiceApplicationSid) : undefined;
    const url = app?.voiceUrl || n.voiceUrl;
    if (!url) throw new Error(`mock Twilio: ${opts.to} points at no Application and has no VoiceUrl`);
    const call = new TwilioCall({
      ...this.callOptions(a),
      direction: 'inbound',
      fallbackUrl: app?.voiceFallbackUrl || null,
      request: {
        To: opts.to,
        From: opts.from,
        Url: url,
        Method: 'POST',
        // As the App holds it, any fragment (connection overrides, `#rc=…&rp=…`) included: the call
        // reads it, posts and signs without it, and retries as it says (`carrier-call.ts`).
        StatusCallback: app?.statusCallback || null,
        StatusCallbackMethod: 'POST',
        StatusCallbackEvent: [],
        Timeout: null,
        TimeLimit: null,
        params: {},
      },
    });
    call.status = 'ringing';
    call.ringingAt = Date.now();
    this.callOrder.push(call);
    this.runs.push(call.run(opts.script));
    return call;
  }

  // ── Request handling ──────────────────────────────────────────────────────

  private takeFault(route: TwilioRoute, accountSid: string | null): TwilioFault | null {
    const i = this.faults.findIndex((f) => f.route === route && f.remaining > 0 && (f.accountSid === null || f.accountSid === accountSid));
    if (i < 0) return null;
    const rule = this.faults[i]!;
    rule.remaining -= 1;
    if (rule.remaining <= 0) this.faults.splice(i, 1);
    return rule.fault;
  }

  private authOf(header: string | undefined): { user: string | null; account: MockTwilioAccount | null } {
    const m = /^Basic (.+)$/i.exec(header ?? '');
    if (!m) return { user: null, account: null };
    const decoded = Buffer.from(m[1]!, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon < 0) return { user: decoded, account: null };
    const user = decoded.slice(0, colon);
    const acct = this.accounts.get(user);
    return { user, account: acct && acct.authToken === decoded.slice(colon + 1) ? acct : null };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://twilio.local');
    const method = req.method ?? 'GET';
    const { route, accountSid, id } = routeOf(method, url.pathname);
    const contentType = String(req.headers['content-type'] ?? '');
    const auth = this.authOf(req.headers['authorization']);
    const record: RecordedTwilioRequest = {
      seq: ++this.reqSeq, route, method, path: url.pathname, query: url.search.replace(/^\?/, ''), accountSid, id,
      authUser: auth.user, authorized: auth.account !== null, contentType,
      body: /application\/x-www-form-urlencoded/i.test(contentType) ? parseForm(raw) : {},
      status: 0, fault: null,
    };
    this.requests.push(record);

    let rewriteEdit: ((body: Record<string, unknown>) => unknown) | null = null;
    const send: Send = (status, payload, raw) => {
      record.status = status;
      if (res.writableEnded || res.destroyed) return;
      if (raw) {
        res.writeHead(status, raw.headers);
        res.end(raw.bytes);
        return;
      }
      if (status === 204) {
        res.writeHead(204);
        res.end();
        return;
      }
      const body = rewriteEdit && payload && typeof payload === 'object' ? rewriteEdit(payload as Record<string, unknown>) : payload;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };

    let fault = this.takeFault(route, accountSid);
    while (fault?.kind === 'latency') {
      record.fault = 'latency';
      await sleep(fault.ms);
      fault = this.takeFault(route, accountSid);
    }
    if (fault) record.fault = fault.kind;
    switch (fault?.kind) {
      case 'status':
        send(fault.status, fault.body ?? twilioError(fault.status, fault.code ?? USUAL_CODE[fault.status] ?? fault.status * 100, `injected ${fault.status}`));
        return;
      case 'hang':
        return;
      case 'malformed':
        send(route === 'create_call' || route === 'create_application' || route === 'start_recording' ? 201 : 200, '<html>502 Bad Gateway</html>{"sid":');
        return;
      case 'reset':
        req.socket.destroy();
        return;
      case 'rewrite':
        rewriteEdit = fault.edit;
        break;
      default:
        break;
    }

    if (!auth.account) {
      send(401, twilioError(401, 20003, 'Authenticate'));
      return;
    }
    if (route === 'unknown' || accountSid !== auth.account.sid) {
      send(404, twilioError(404, 20404, `The requested resource ${url.pathname} was not found`));
      return;
    }
    const acct = auth.account;
    if (route !== 'account' && acct.status !== 'active') {
      send(401, twilioError(401, 20005, 'Account is not active'));
      return;
    }
    const body = record.body;
    switch (route) {
      case 'account':
        send(200, this.accountResource(acct));
        return;
      case 'create_call':
        this.handleCreateCall(acct, body, send);
        return;
      case 'get_call':
      case 'update_call':
        this.handleCall(route, acct, id!, body, send);
        return;
      case 'start_recording':
        this.handleStartRecording(acct, id!, body, send);
        return;
      case 'list_call_recordings':
        this.handleListCallRecordings(acct, id!, send);
        return;
      case 'get_recording':
      case 'recording_media':
        this.handleRecording(route, acct, id!, url.pathname, send);
        return;
      case 'list_numbers':
        this.handleListNumbers(acct, url, send);
        return;
      case 'get_number':
      case 'update_number':
        this.handleNumber(route, acct, id!, body, send);
        return;
      case 'list_applications':
        this.handleListApplications(acct, url, send);
        return;
      case 'create_application':
        this.handleCreateApplication(acct, body, send);
        return;
      case 'get_application':
      case 'update_application':
      case 'delete_application':
        this.handleApplication(route, acct, id!, body, send);
        return;
    }
  }

  private accountResource(a: MockTwilioAccount): Record<string, unknown> {
    const uri = `/${TWILIO_API_VERSION}/Accounts/${a.sid}.json`;
    return {
      sid: a.sid,
      owner_account_sid: a.ownerSid,
      friendly_name: a.friendlyName,
      status: a.status,
      type: a.type,
      // Twilio really returns the Auth Token in this body: a client must never log it.
      auth_token: a.authToken,
      date_created: rfc2822(0),
      date_updated: rfc2822(0),
      uri,
      subresource_uris: {
        calls: uri.replace(/\.json$/, '/Calls.json'),
        recordings: uri.replace(/\.json$/, '/Recordings.json'),
        incoming_phone_numbers: uri.replace(/\.json$/, '/IncomingPhoneNumbers.json'),
        applications: uri.replace(/\.json$/, '/Applications.json'),
      },
    };
  }

  // ── Calls ─────────────────────────────────────────────────────────────────

  /** The first thing Twilio would refuse in a create-call, as `[code, message]`. */
  private dialProblem(acct: MockTwilioAccount, b: Record<string, string | string[]>): [number, string] | null {
    const to = one(b['To']);
    const from = one(b['From']);
    if (!to) return [21201, "No 'To' number is specified"];
    if (!from) return [21213, "No 'From' number is specified"];
    if (b['Twiml'] !== undefined || b['ApplicationSid'] !== undefined) {
      return [21205, 'mock Twilio: only a dial with Url is modelled (TW7: Twiml and ApplicationSid are never sent)'];
    }
    if (!E164.test(to)) return [21211, `Invalid 'To' Phone Number: ${to}`];
    if (!E164.test(from)) return [21212, `Invalid 'From' Phone Number: ${from}`];
    if (this.opts.callerIds === 'owned' && !acct.numbers.some((n) => n.phoneNumber === from && n.voice)) {
      return [21210, `'From' phone number not verified: ${from}`];
    }
    if (!isHttpUrl(one(b['Url']))) return [21205, `Url is not a valid URL: ${one(b['Url']) ?? ''}`];
    const m = one(b['Method']);
    if (m !== undefined && m !== 'POST') return [21205, `mock Twilio: only Method=POST callbacks are modelled, not ${m}`];
    const sc = one(b['StatusCallback']);
    if (sc !== undefined && !isHttpUrl(sc)) return [21609, `StatusCallback is not a valid URL: ${sc}`];
    const scm = one(b['StatusCallbackMethod']);
    if (scm !== undefined && scm !== 'POST') return [21609, `mock Twilio: only StatusCallbackMethod=POST is modelled, not ${scm}`];
    for (const e of many(b['StatusCallbackEvent'])) {
      if (!STATUS_EVENTS.has(e)) return [21626, `StatusCallbackEvent ${e} is not one of initiated, ringing, answered, completed`];
    }
    if (intIn(one(b['Timeout']), 1, 600) === 'bad') return [21216, `Timeout must be a whole number of seconds, 1 to 600: ${one(b['Timeout'])}`];
    if (intIn(one(b['TimeLimit']), 1, 86_400) === 'bad') return [21217, `TimeLimit must be a whole number of seconds, 1 to 86400: ${one(b['TimeLimit'])}`];
    return null;
  }

  private handleCreateCall(acct: MockTwilioAccount, b: Record<string, string | string[]>, send: Send): void {
    const problem = this.dialProblem(acct, b);
    if (problem) {
      send(400, twilioError(400, problem[0], problem[1]));
      return;
    }
    const request: TwilioDialRequest = {
      To: one(b['To'])!,
      From: one(b['From'])!,
      Url: one(b['Url'])!,
      Method: one(b['Method']) ?? 'POST',
      StatusCallback: one(b['StatusCallback']) ?? null,
      StatusCallbackMethod: one(b['StatusCallbackMethod']) ?? 'POST',
      StatusCallbackEvent: many(b['StatusCallbackEvent']),
      Timeout: intIn(one(b['Timeout']), 1, 600) as number | null,
      TimeLimit: intIn(one(b['TimeLimit']), 1, 86_400) as number | null,
      params: b,
    };
    const call = new TwilioCall({ ...this.callOptions(acct), direction: 'outbound-api', request });
    this.calls.set(call.callId, call);
    this.callOrder.push(call);
    const script = this.stopped ? null : this.scriptFor?.(request, {
      index: this.callOrder.length - 1, callId: call.callId, accountSid: acct.sid, callSid: call.sid,
    }) ?? null;
    if (script) {
      // The answer first, then the call, after the account's queue lets it out.
      const now = Date.now();
      let delay = 0;
      if (acct.callsPerSecond) {
        const slot = Math.max(now, acct.nextSlotAt);
        acct.nextSlotAt = slot + 1000 / acct.callsPerSecond;
        delay = slot - now;
      }
      this.runs.push(new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          if (call.ended || this.stopped) {
            call.abandon();
            resolve();
            return;
          }
          resolve(call.run(script));
        }, delay);
        this.timers.add(timer);
      }));
    }
    send(201, call.resource());
  }

  private findCall(acct: MockTwilioAccount, sid: string): TwilioCall | undefined {
    return this.callOrder.find((c) => c.sid === sid && c.accountSid === acct.sid);
  }

  private notFound(send: Send, what: string): void {
    send(404, twilioError(404, 20404, `The requested resource ${what} was not found`));
  }

  private handleCall(route: 'get_call' | 'update_call', acct: MockTwilioAccount, sid: string, b: Record<string, string | string[]>, send: Send): void {
    const call = this.findCall(acct, sid);
    if (!call) {
      this.notFound(send, `/Calls/${sid}.json`);
      return;
    }
    if (route === 'get_call') {
      send(200, call.resource());
      return;
    }
    const status = one(b['Status']);
    const timeLimit = one(b['TimeLimit']);
    if (status === undefined && timeLimit !== undefined) {
      const n = intIn(timeLimit, 1, 86_400);
      if (n === 'bad' || n === null) {
        send(400, twilioError(400, 21217, `TimeLimit must be a whole number of seconds, 1 to 86400: ${timeLimit}`));
        return;
      }
      if (call.applyApiTimeLimit(n) === 'ended') {
        send(400, twilioError(400, 21220, 'Call is not in-progress. Cannot update.'));
        return;
      }
      send(200, call.resource());
      return;
    }
    if (status === undefined) {
      send(400, twilioError(400, 21205, 'mock Twilio: only an update with Status or TimeLimit is modelled (no redirect)'));
      return;
    }
    if (status !== 'completed' && status !== 'canceled') {
      send(400, twilioError(400, 21218, `Status must be completed or canceled, not ${status}`));
      return;
    }
    if (call.applyApiStatus(status) === 'ended') {
      send(400, twilioError(400, 21220, 'Call is not in-progress. Cannot update.'));
      return;
    }
    send(200, call.resource());
  }

  // ── Recordings ────────────────────────────────────────────────────────────

  private recordingResource(rec: TwilioRecording): Record<string, unknown> {
    const uri = `/${TWILIO_API_VERSION}/Accounts/${rec.accountSid}/Recordings/${rec.sid}.json`;
    return {
      sid: rec.sid,
      account_sid: rec.accountSid,
      call_sid: rec.callSid,
      api_version: TWILIO_API_VERSION,
      conference_sid: null,
      date_created: rfc2822(rec.startedAt),
      date_updated: rfc2822(),
      start_time: rfc2822(rec.startedAt),
      duration: rec.durationSeconds === null ? '-1' : String(rec.durationSeconds),
      status: rec.status,
      channels: rec.channels,
      source: rec.source,
      error_code: null,
      price: null,
      price_unit: 'USD',
      track: 'both',
      encryption_details: null,
      uri,
      media_url: `${TWILIO_API_BASE}${uri.replace(/\.json$/, '')}`,
    };
  }

  private handleStartRecording(acct: MockTwilioAccount, callSid: string, b: Record<string, string | string[]>, send: Send): void {
    const call = this.findCall(acct, callSid);
    if (!call) {
      this.notFound(send, `/Calls/${callSid}/Recordings.json`);
      return;
    }
    if (call.ended || call.status !== 'in-progress') {
      send(400, twilioError(400, 21220, 'Requested resource is not eligible for recording'));
      return;
    }
    const cb = one(b['RecordingStatusCallback']);
    if (cb !== undefined && !isHttpUrl(cb)) {
      send(400, twilioError(400, 21609, `RecordingStatusCallback is not a valid URL: ${cb}`));
      return;
    }
    const events = many(b['RecordingStatusCallbackEvent']);
    const badEvent = events.find((e) => !RECORDING_EVENTS.has(e));
    if (badEvent) {
      send(400, twilioError(400, 21626, `RecordingStatusCallbackEvent ${badEvent} is not one of in-progress, completed, absent`));
      return;
    }
    const channels = one(b['RecordingChannels']) ?? 'mono';
    if (channels !== 'mono' && channels !== 'dual') {
      send(400, twilioError(400, 21200, `RecordingChannels must be mono or dual, not ${channels}`));
      return;
    }
    const asked = Object.fromEntries(Object.entries(b).map(([k, v]) => [k, Array.isArray(v) ? v.join(' ') : v]));
    const rec = call.startRecording('StartCallRecordingAPI', asked, cb ?? null, events, channels === 'dual' ? 2 : 1);
    send(201, { ...this.recordingResource(rec), uri: `/${TWILIO_API_VERSION}/Accounts/${acct.sid}/Calls/${call.sid}/Recordings/${rec.sid}.json` });
  }

  /** `GET …/Calls/{sid}/Recordings.json`: the call's recordings on this account, oldest first (a call not found is an empty page, as Twilio's list is). */
  private handleListCallRecordings(acct: MockTwilioAccount, callSid: string, send: Send): void {
    const recordings = [...this.recordings.values()]
      .filter((r) => r.accountSid === acct.sid && r.callSid === callSid)
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((r) => this.recordingResource(r));
    send(200, {
      recordings,
      first_page_uri: `/${TWILIO_API_VERSION}/Accounts/${acct.sid}/Calls/${callSid}/Recordings.json?PageSize=50&Page=0`,
      next_page_uri: null,
      page: 0,
      page_size: 50,
      uri: `/${TWILIO_API_VERSION}/Accounts/${acct.sid}/Calls/${callSid}/Recordings.json?PageSize=50&Page=0`,
    });
  }

  private handleRecording(route: 'get_recording' | 'recording_media', acct: MockTwilioAccount, sid: string, path: string, send: Send): void {
    const rec = this.recordings.get(sid);
    const mine = rec && rec.accountSid === acct.sid ? rec : undefined;
    if (route === 'get_recording') {
      if (!mine) this.notFound(send, path);
      else send(200, this.recordingResource(mine));
      return;
    }
    const answer = (status: number): void => {
      this.mediaFetches.push({ recordingSid: sid, accountSid: acct.sid, status });
    };
    if (!mine || mine.status !== 'completed') {
      answer(404);
      this.notFound(send, path);
      return;
    }
    if (this.opts.recordingMediaRedirect) {
      answer(302);
      send(302, null, { headers: { location: `${this.opts.recordingMediaRedirect}/recordings/${sid}.mp3`, 'content-length': 0 }, bytes: Buffer.alloc(0) });
      return;
    }
    answer(200);
    const bytes = this.opts.recordingMedia ?? fixtureMp3();
    send(200, null, {
      headers: { 'content-type': path.endsWith('.mp3') ? 'audio/mpeg' : 'audio/x-wav', 'content-length': bytes.length },
      bytes,
    });
  }

  // ── Numbers ───────────────────────────────────────────────────────────────

  private numberResource(n: MockTwilioNumber, acct: MockTwilioAccount): Record<string, unknown> {
    return {
      sid: n.sid,
      account_sid: n.accountSid,
      friendly_name: n.friendlyName,
      phone_number: n.phoneNumber,
      voice_url: n.voiceUrl ?? '',
      voice_method: n.voiceMethod,
      voice_fallback_url: '',
      voice_fallback_method: 'POST',
      voice_caller_id_lookup: false,
      voice_application_sid: n.voiceApplicationSid ?? '',
      voice_receive_mode: 'voice',
      status_callback: '',
      status_callback_method: 'POST',
      sms_url: '',
      sms_method: 'POST',
      sms_application_sid: '',
      trunk_sid: n.trunkSid,
      api_version: TWILIO_API_VERSION,
      date_created: rfc2822(0),
      date_updated: rfc2822(0),
      capabilities: { voice: n.voice, sms: true, mms: false, fax: false },
      address_requirements: 'none',
      beta: false,
      origin: 'twilio',
      status: 'in-use',
      emergency_status: 'Inactive',
      uri: `/${TWILIO_API_VERSION}/Accounts/${acct.sid}/IncomingPhoneNumbers/${n.sid}.json`,
    };
  }

  /**
   * Twilio's page envelope. `PageToken` is checked against the page before (`PA` + the last sid on
   * it), so a client that follows `next_page_uri` as given always passes.
   */
  private page<T extends { sid: string }>(
    url: URL, list: T[], listPath: string, key: string, filters: Record<string, string>, send: Send, render: (x: T) => unknown,
  ): void {
    const size = intIn(url.searchParams.get('PageSize') ?? undefined, 1, 1000);
    const page = intIn(url.searchParams.get('Page') ?? undefined, 0, 1_000_000);
    if (size === 'bad' || page === 'bad') {
      send(400, twilioError(400, 20001, 'PageSize must be 1 to 1000 and Page a whole number'));
      return;
    }
    const pageSize = size ?? 50;
    const pageNo = page ?? 0;
    const start = pageNo * pageSize;
    const token = url.searchParams.get('PageToken');
    if (pageNo > 0 && token !== null && token !== `PA${list[start - 1]?.sid ?? ''}`) {
      send(400, twilioError(400, 20001, `PageToken ${token} does not match Page ${pageNo}`));
      return;
    }
    const rows = list.slice(start, start + pageSize);
    const q = (p: number, extra: string = ''): string => {
      const s = new URLSearchParams({ ...filters, PageSize: String(pageSize), Page: String(p) });
      return `${listPath}?${s.toString()}${extra}`;
    };
    const more = start + pageSize < list.length;
    send(200, {
      [key]: rows.map(render),
      uri: q(pageNo, token ? `&PageToken=${token}` : ''),
      first_page_uri: q(0),
      next_page_uri: more ? q(pageNo + 1, `&PageToken=PA${rows[rows.length - 1]!.sid}`) : null,
      previous_page_uri: pageNo > 0 ? q(pageNo - 1) : null,
      page: pageNo,
      page_size: pageSize,
      start,
      end: start + Math.max(0, rows.length - 1),
    });
  }

  private handleListNumbers(acct: MockTwilioAccount, url: URL, send: Send): void {
    const filters: Record<string, string> = {};
    const phone = url.searchParams.get('PhoneNumber');
    const name = url.searchParams.get('FriendlyName');
    if (phone !== null) filters['PhoneNumber'] = phone;
    if (name !== null) filters['FriendlyName'] = name;
    const list = acct.numbers.filter((n) => (phone === null || n.phoneNumber === phone) && (name === null || n.friendlyName === name));
    this.page(url, list, `/${TWILIO_API_VERSION}/Accounts/${acct.sid}/IncomingPhoneNumbers.json`, 'incoming_phone_numbers', filters, send,
      (n) => this.numberResource(n, acct));
  }

  private handleNumber(route: 'get_number' | 'update_number', acct: MockTwilioAccount, sid: string, b: Record<string, string | string[]>, send: Send): void {
    const n = acct.numbers.find((x) => x.sid === sid);
    if (!n) {
      this.notFound(send, `/IncomingPhoneNumbers/${sid}.json`);
      return;
    }
    if (route === 'update_number') {
      const app = one(b['VoiceApplicationSid']);
      if (app !== undefined && app !== '' && !acct.applications.has(app)) {
        send(400, twilioError(400, 21606, `VoiceApplicationSid ${app} is not an Application of this account`));
        return;
      }
      const voiceUrl = one(b['VoiceUrl']);
      if (voiceUrl !== undefined && voiceUrl !== '' && !isHttpUrl(voiceUrl)) {
        send(400, twilioError(400, 21502, `VoiceUrl is not a valid URL: ${voiceUrl}`));
        return;
      }
      if (app !== undefined) n.voiceApplicationSid = app === '' ? null : app;
      // Twilio: "Setting a voice_application_sid will automatically delete your trunk_sid".
      if (app !== undefined && app !== '') n.trunkSid = null;
      if (voiceUrl !== undefined) n.voiceUrl = voiceUrl === '' ? null : voiceUrl;
      const fn = one(b['FriendlyName']);
      if (fn !== undefined) n.friendlyName = fn;
    }
    send(200, this.numberResource(n, acct));
  }

  // ── Applications ──────────────────────────────────────────────────────────

  private applicationResource(a: MockTwilioApplication): Record<string, unknown> {
    return {
      sid: a.sid,
      account_sid: a.accountSid,
      friendly_name: a.friendlyName,
      voice_url: a.voiceUrl,
      voice_method: a.voiceMethod,
      voice_fallback_url: a.voiceFallbackUrl,
      voice_fallback_method: a.voiceFallbackMethod,
      status_callback: a.statusCallback,
      status_callback_method: a.statusCallbackMethod,
      voice_caller_id_lookup: false,
      sms_url: '',
      sms_method: 'POST',
      sms_fallback_url: '',
      sms_status_callback: '',
      message_status_callback: '',
      public_application_connect_enabled: false,
      api_version: TWILIO_API_VERSION,
      date_created: rfc2822(a.dateCreated),
      date_updated: rfc2822(),
      uri: `/${TWILIO_API_VERSION}/Accounts/${a.accountSid}/Applications/${a.sid}.json`,
    };
  }

  private static readonly APP_PARAMS = [
    ['FriendlyName', 'friendlyName', false], ['VoiceUrl', 'voiceUrl', true], ['VoiceMethod', 'voiceMethod', false],
    ['StatusCallback', 'statusCallback', true], ['StatusCallbackMethod', 'statusCallbackMethod', false],
    ['VoiceFallbackUrl', 'voiceFallbackUrl', true], ['VoiceFallbackMethod', 'voiceFallbackMethod', false],
  ] as const;

  /** The Application fields a form sets, or the first bad one as `[code, message]`. */
  private appFields(b: Record<string, string | string[]>): Partial<MockTwilioApplication> | [number, string] {
    const out: Partial<Record<string, string>> = {};
    for (const [param, field, isUrl] of MockTwilioCarrier.APP_PARAMS) {
      const v = one(b[param]);
      if (v === undefined) continue;
      if (isUrl && v !== '' && !isHttpUrl(v)) return [21502, `${param} is not a valid URL: ${v}`];
      if (!isUrl && field.endsWith('ethod') && v !== 'GET' && v !== 'POST') return [21200, `${param} must be GET or POST`];
      if (param === 'FriendlyName' && v.length > 64) return [21200, 'FriendlyName is longer than 64 characters'];
      out[field] = v;
    }
    return out as Partial<MockTwilioApplication>;
  }

  private handleListApplications(acct: MockTwilioAccount, url: URL, send: Send): void {
    const name = url.searchParams.get('FriendlyName');
    const list = [...acct.applications.values()].filter((a) => name === null || a.friendlyName === name);
    this.page(url, list, `/${TWILIO_API_VERSION}/Accounts/${acct.sid}/Applications.json`, 'applications',
      name === null ? {} : { FriendlyName: name }, send, (a) => this.applicationResource(a));
  }

  private handleCreateApplication(acct: MockTwilioAccount, b: Record<string, string | string[]>, send: Send): void {
    const fields = this.appFields(b);
    if (Array.isArray(fields)) {
      send(400, twilioError(400, fields[0], fields[1]));
      return;
    }
    send(201, this.applicationResource(this.addApplication(acct.sid, fields)));
  }

  private handleApplication(route: 'get_application' | 'update_application' | 'delete_application', acct: MockTwilioAccount, sid: string, b: Record<string, string | string[]>, send: Send): void {
    const app = acct.applications.get(sid);
    if (!app) {
      this.notFound(send, `/Applications/${sid}.json`);
      return;
    }
    if (route === 'delete_application') {
      acct.applications.delete(sid);
      for (const n of acct.numbers) if (n.voiceApplicationSid === sid) n.voiceApplicationSid = null;
      send(204, null);
      return;
    }
    if (route === 'update_application') {
      const fields = this.appFields(b);
      if (Array.isArray(fields)) {
        send(400, twilioError(400, fields[0], fields[1]));
        return;
      }
      Object.assign(app, fields);
    }
    send(200, this.applicationResource(app));
  }
}

export { SID_PATTERN };
