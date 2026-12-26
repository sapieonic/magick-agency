/**
 * The simulated Plivo carrier: the server's own Plivo test mock (`apps/server/test/mocks/plivo`),
 * one mock account per tenant's Plivo account, driven by the same personas as VoiceLink
 * (`./personas.ts`). Plivo declares `cancelsRinging`, so this is the carrier predictive dialling
 * runs on in the suite (docs/predictive.md PD3, PR2).
 *
 * ── How the server reaches it ────────────────────────────────────────────────
 * Plivo's REST host is fixed in the server's code, so `server-preload.mjs` sends
 * `https://api.plivo.com/<path>` to the simulator's `/plivo/<path>`. {@link PlivoSim.handle} picks
 * the account by the auth id in the path (`/v1/Account/{auth_id}/…`; an unknown one is a 401, as
 * Plivo answers) and hands the request to that account's mock unchanged (Basic auth included), so
 * the mock checks the credential, the dial's shape and the cancel and hangup rules exactly as it
 * does in the server's own suites.
 *
 * ── What the mock does back ──────────────────────────────────────────────────
 * Every callback is V3-signed with the account's auth token over the public URL the dial named
 * (`PLIVO_WEBHOOK_BASE_URL`, `https://e2e.invalid/…`) and posted to the server's loopback origin;
 * the media stream is opened the same way. A call:
 *  1. posts the ring callback, then rings for the persona's ring time (or, `on_cue`, until the
 *     spec answers it). The server may call it off while it rings: a cancel by request id
 *     (`DELETE …/Request/{uuid}/`) or a hangup by call id (`DELETE …/Call/{uuid}/`), each 204 and
 *     followed by the `cancel` hangup callback. That is the surplus cancel of a predictive campaign
 *     (`SimCall.cancelled`).
 *  2. ends unanswered (`busy`, `no-answer`, `failed`), or answers: the answer callback fetches the
 *     XML, the `<Stream>` socket is opened and `start` sent, and the customer talks in paced 20 ms
 *     μ-law frames. Each `playAudio` frame the server sends back is counted, and those with sound:
 *     the agent's voice, or the campaign's clip when no agent was free.
 *  3. ends when the server hangs it up (REST; the mock closes the stream and posts the hangup
 *     callback), when the customer hangs up (the spec, or the persona's talk time: the stream is
 *     closed and the `completed` hangup posted), or at the ceiling.
 *
 * ── A customer ringing in ────────────────────────────────────────────────────
 * {@link PlivoSim.ringInbound} rings one of an account's numbers that is linked to an Application
 * (super-admin: Enable inbound, then link the number): the answer callback is fetched from the
 * URL the Application holds (its token included), the stream opened, and the caller talks until
 * they hang up (`talkMs`, or the spec) or the server ends the call.
 */
import type http from 'node:http';
import { randomBytes } from 'node:crypto';
import { MockPlivoCarrier, type PlivoCall } from '../../../server/test/mocks/plivo/index.js';
import { PLIVO_API_BASE } from '../../../server/src/telephony/credentials/credential-specs.js';
import { hasSoundMulaw } from './audio.js';
import { normaliseNumber, personaFor, planFor, type Persona } from './personas.js';
import { problemsOf, MAX_TALK_MS, ringFor, sleep, spokenWords, type Cues, type SimCall } from './voicelink.js';

/** Where `server-preload.mjs` sends Plivo's REST host on the simulator. */
export const PLIVO_PREFIX = '/plivo';

/** A Plivo account a spec made: what a super-admin types into the credential, and its numbers. */
export interface SimPlivoAccount {
  authId: string;
  authToken: string;
  /** The account's numbers, E.164 (`+91…`), as the server's number sync will list them. */
  numbers: string[];
}

/** One request a Plivo account received, for a spec to read (never the token). */
export interface SimPlivoRequest {
  seq: number;
  route: string;
  method: string;
  status: number;
  /** The id in the path: a cancel's request id, a hangup's call id. */
  id: string | null;
  /** A create-call's destination and caller ID (digits with the country code). */
  to?: string;
  from?: string;
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const authId = () => `MA${Array.from(randomBytes(18), (b) => ALNUM[b % ALNUM.length]).join('')}`;
const uniqueIndianNumber = () => `919${String(Math.floor(Math.random() * 1_000_000_000)).padStart(9, '0')}`;

export class PlivoSim {
  readonly calls: SimCall[] = [];
  private readonly accounts = new Map<string, MockPlivoCarrier>();
  private readonly live = new Map<string, { sim: SimCall; hangup: () => void }>();
  private readonly overrides: Map<string, Persona>;
  private readonly cues: Cues;
  private readonly seed: number;
  private readonly serverOrigin: () => string;

  constructor(opts: { serverOrigin: () => string; overrides: Map<string, Persona>; cues: Cues; seed: number }) {
    this.serverOrigin = opts.serverOrigin;
    this.overrides = opts.overrides;
    this.cues = opts.cues;
    this.seed = opts.seed;
  }

  /** A new Plivo account with `numbers` numbers of its own, listening on a port of its own. */
  async createAccount(opts: { numbers?: number } = {}): Promise<SimPlivoAccount> {
    const count = Math.max(1, Math.min(20, opts.numbers ?? 2));
    const numbers = Array.from({ length: count }, uniqueIndianNumber);
    const carrier: MockPlivoCarrier = new MockPlivoCarrier({
      authId: authId(),
      authToken: `e2eToken-${randomBytes(12).toString('hex')}`,
      targetOrigin: this.serverOrigin,
      numbers: numbers.map((n, i) => ({ number: n, alias: `E2E line ${i + 1}` })),
      // We drive every call ourselves (personas), so the mock only places it.
      scriptFor: (_dial, ctx) => {
        const call = carrier.calls.get(ctx.callId);
        if (call) void this.drive(call);
        return null;
      },
    });
    await carrier.start();
    this.accounts.set(carrier.authId, carrier);
    return { authId: carrier.authId, authToken: carrier.authToken, numbers: numbers.map((n) => `+${n}`) };
  }

  /** Every request an account received (`authId`), or every account's. */
  requests(authIdFilter?: string | null): SimPlivoRequest[] {
    const out: SimPlivoRequest[] = [];
    for (const [id, carrier] of this.accounts) {
      if (authIdFilter && id !== authIdFilter) continue;
      for (const r of carrier.requests) {
        const body = r.route === 'create_call' && r.body && typeof r.body === 'object' ? r.body as Record<string, unknown> : null;
        out.push({
          seq: r.seq, route: r.route, method: r.method, status: r.status, id: r.id,
          ...(body ? { to: String(body['to']), from: String(body['from']) } : {}),
        });
      }
    }
    return out;
  }

  /** The REST API, as `api.plivo.com` answers it: `path` is what follows {@link PLIVO_PREFIX}. */
  async handle(req: { method: string; path: string; search: string; headers: http.IncomingHttpHeaders; body: Buffer }, res: http.ServerResponse): Promise<void> {
    const m = /^\/v1\/Account\/([^/]+)\//.exec(req.path);
    const carrier = m ? this.accounts.get(m[1]!) : undefined;
    if (!carrier) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ api_id: 'e2e', error: 'Authentication credentials invalid' }));
      return;
    }
    const headers: Record<string, string> = {};
    for (const h of ['authorization', 'content-type', 'accept']) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    const answer = await carrier.fetch(`${PLIVO_API_BASE}${req.path}${req.search}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' || req.body.length === 0 ? undefined : req.body,
    });
    const text = await answer.text();
    const type = answer.headers.get('content-type');
    res.writeHead(answer.status, type ? { 'content-type': type } : {});
    res.end(answer.status === 204 ? undefined : text);
  }

  get liveCount(): number {
    return this.live.size;
  }

  hangupEveryone(): void {
    for (const l of this.live.values()) l.hangup();
  }

  /** The customer hangs up the newest live call to `number`. False when there is none. */
  hangup(number: string): boolean {
    const key = normaliseNumber(number);
    const live = [...this.live.values()].reverse().find((l) => l.sim.number === key);
    if (!live) return false;
    live.hangup();
    return true;
  }

  /** Forget the calls (the accounts stay: their credentials outlive a test in the database). */
  reset(): void {
    for (const l of this.live.values()) l.hangup();
    this.calls.length = 0;
    for (const carrier of this.accounts.values()) carrier.reset();
  }

  async stop(): Promise<void> {
    for (const l of this.live.values()) l.hangup();
    for (const carrier of this.accounts.values()) await carrier.stop();
  }

  /** The next `times` dials on an account are answered `status` instead of placed. */
  failDials(authIdOf: string, status: number, times: number): void {
    const carrier = this.accounts.get(authIdOf);
    if (!carrier) throw new Error(`no simulated Plivo account ${authIdOf}`);
    carrier.injectFault('create_call', { kind: 'status', status }, times);
  }

  clearFaults(): void {
    for (const carrier of this.accounts.values()) carrier.clearFaults();
  }

  /** The URL Plivo rings for a call to `number`: its Application's, token included. */
  answerUrl(number: string): string | null {
    const carrier = this.carrierOf(number);
    const appId = carrier?.numbers.find((n) => n.number === number.replace(/\D/g, ''))?.app_id;
    return (appId && carrier?.applications.get(appId)?.answer_url) || null;
  }

  private carrierOf(number: string): MockPlivoCarrier | undefined {
    const digits = number.replace(/\D/g, '');
    return [...this.accounts.values()].find((c) => c.numbers.some((n) => n.number === digits));
  }

  /** A customer rings `to`; answers the call's record at once, the call running on. */
  ringInbound(opts: { from: string; to: string; talkMs?: number }): SimCall {
    const carrier = this.carrierOf(opts.to);
    if (!carrier) throw new Error(`${opts.to} is on no simulated Plivo account`);
    const to = opts.to.replace(/\D/g, '');
    const appId = carrier.numbers.find((n) => n.number === to)?.app_id;
    const app = appId ? carrier.applications.get(appId) : undefined;
    if (!app) throw new Error(`${opts.to} is linked to no Application: enable inbound and link it first`);
    const call = carrier.ringInbound({
      from: opts.from.replace(/\D/g, ''),
      to,
      answerUrl: app.answer_url,
      hangupUrl: app.hangup_url,
      script: { name: 'inbound_answer', steps: [{ do: 'answer' }] },
    });
    const sim: SimCall = {
      callId: call.callUuid,
      carrier: 'plivo',
      direction: 'inbound',
      number: normaliseNumber(opts.from),
      persona: 'answer',
      plan: { outcome: 'answer', ringMs: 0 },
      state: 'ringing',
      placedAt: Date.now(),
      answeredAt: null,
      endedAt: null,
      endedBy: null,
      cancelled: false,
      framesFromServer: 0,
      nonSilentFramesFromServer: 0,
      framesToServer: 0,
      recordingUrl: null,
      get problems() { return problemsOf(call.errors); },
    };
    this.calls.push(sim);
    void (async () => {
      const answered = Date.now() + 15_000;
      // `answered` is set before the server has replied: what it said is in when the XML is.
      while (call.answerXml === null && !call.ended && Date.now() < answered) await sleep(25);
      if (!call.streamUrl) {
        // Spoken words or a plain hangup: nothing to stream, the carrier ends the call.
        sim.spoken = spokenWords(call.answerXml);
        if (!call.ended) await call.run({ name: 'no_stream', steps: [{ do: 'hangup', status: 'completed' }] });
        sim.state = 'ended';
        sim.endedAt = Date.now();
        sim.endedBy = 'agent';
        return;
      }
      await this.talk(call, sim, { talkMs: opts.talkMs ?? null, loud: true, hangupSource: 'Caller' });
    })();
    return sim;
  }

  private async drive(call: PlivoCall): Promise<void> {
    const persona = personaFor(call.request.to, this.overrides);
    const plan = planFor(persona, call.request.to, this.seed);
    const sim: SimCall = {
      callId: call.callId,
      carrier: 'plivo',
      direction: 'outbound',
      number: normaliseNumber(call.request.to),
      persona: persona.name,
      plan: { outcome: plan.outcome, ringMs: plan.ringMs },
      state: 'ringing',
      placedAt: Date.now(),
      answeredAt: null,
      endedAt: null,
      endedBy: null,
      cancelled: false,
      framesFromServer: 0,
      nonSilentFramesFromServer: 0,
      framesToServer: 0,
      recordingUrl: null,
      get problems() { return problemsOf(call.errors); },
    };
    this.calls.push(sim);
    const end = () => { sim.state = 'ended'; sim.endedAt = Date.now(); };
    // Ended at the carrier by our REST cancel or hangup: the mock has posted the `cancel` callback.
    const calledOff = () => {
      sim.cancelled = true;
      end();
    };

    await call.run({ name: 'ring', steps: [{ do: 'ring' }] });
    if (call.ended) return calledOff();
    let outcome = plan.outcome;
    if (outcome === 'cue') {
      const rang = await ringFor(plan.ringMs, this.cues.wait(sim.number, sim.callId), () => call.ended);
      this.cues.forget(sim.number, sim.callId);
      outcome = rang === 'cue' ? 'answer' : 'no_answer';
    } else {
      await ringFor(plan.ringMs, null, () => call.ended);
    }
    if (call.ended) return calledOff();

    if (outcome !== 'answer') {
      // `switched_off` ends as a no answer here: what Plivo sends for an off phone is not known
      // (docs/carriers.md, "Outcome mapping"), and the server reads only its `CallStatus`.
      const status = outcome === 'busy' ? 'busy' : outcome === 'failed' ? 'failed' : 'no-answer';
      await call.run({ name: outcome, steps: [{ do: 'hangup', status }] });
      return end();
    }

    // Answered: fetch the XML, open the stream, then talk until someone hangs up.
    await call.run({ name: 'answer', steps: [{ do: 'answer' }] });
    if (call.ended) return calledOff();
    if (!call.streamUrl) {
      // The answer XML named no stream (the server refused the call): Plivo ends it.
      await call.run({ name: 'no_stream', steps: [{ do: 'hangup', status: 'completed' }] });
      return end();
    }
    await this.talk(call, sim, { talkMs: plan.talkMs, loud: plan.loud, hangupSource: 'Callee' });
  }

  /** Opens the stream and talks until the customer or the server ends the call. */
  private async talk(call: PlivoCall, sim: SimCall, opts: { talkMs: number | null; loud: boolean; hangupSource: string }): Promise<void> {
    await call.run({ name: 'connect', steps: [{ do: 'connect' }, { do: 'start' }] });
    sim.state = 'answered';
    sim.answeredAt = Date.now();

    let customerHungUp = false;
    const hangup = () => { customerHungUp = true; };
    const key = sim.callId;
    this.live.set(key, { sim, hangup });

    const ceiling = opts.talkMs ?? MAX_TALK_MS;
    const t0 = Date.now();
    let judged = 0;
    const countReceived = () => {
      for (; judged < call.playAudio.length; judged++) if (hasSoundMulaw(call.playAudio[judged]!)) sim.nonSilentFramesFromServer += 1;
      sim.framesFromServer = call.playAudio.length;
    };
    const streaming = () => !customerHungUp && !call.ended && call.ws !== null && call.ws.readyState === 1;
    while (streaming() && Date.now() - t0 < ceiling) {
      // 1 s of 20 ms frames at a time, so a hangup is noticed promptly.
      const pattern = Array.from({ length: 50 }, (_, i) => opts.loud && i % 10 < 7);
      await call.run({ name: 'talk', steps: [{ do: 'media', pattern, frameMs: 20 }] });
      sim.framesToServer = call.mediaSentPattern.length;
      countReceived();
    }
    if (!call.ended && Date.now() - t0 >= ceiling) customerHungUp = true;
    if (!customerHungUp && !call.ended) {
      // The server closed the stream: its REST hangup follows; give it a moment to land.
      const deadline = Date.now() + 5_000;
      while (!call.ended && Date.now() < deadline) await sleep(50);
    }
    if (call.ended) {
      sim.endedBy = 'agent';
    } else {
      sim.endedBy = 'customer';
      call.closeMedia();
      await call.run({ name: 'customer_hangup', steps: [{ do: 'hangup', status: 'completed', source: opts.hangupSource }] });
    }
    countReceived();
    // The answer XML asked for a recording: Plivo posts it once the call is over.
    if (call.recordCallbackUrl) await call.run({ name: 'recording', steps: [{ do: 'recording' }] });
    this.live.delete(key);
    sim.state = 'ended';
    sim.endedAt = Date.now();
  }
}
