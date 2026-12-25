/**
 * The simulated Twilio carrier: the server's own Twilio test mock (`apps/server/test/mocks/twilio`),
 * one mock account per tenant's Twilio account, driven by the same personas as the other carriers
 * (`./personas.ts`). Twilio's REST host is fixed in the server's code, so `server-preload.mjs`
 * sends `https://api.twilio.com/<path>` to the simulator's `/twilio/<path>`; {@link TwilioSim.handle}
 * hands the request to the mock unchanged, which checks the Basic auth and the dial's shape.
 *
 * The mock signs every callback (`X-Twilio-Signature`, over the public URL the dial named) and
 * opens the media stream at the path-token URL the TwiML named. A call goes as on Plivo
 * (`./plivo.ts`): ring, then unanswered (busy, no answer, failed) or answered, talking in paced
 * μ-law frames until someone hangs up. A recording asked for is posted when the call ends, by the mock.
 *
 * {@link TwilioSim.ringInbound}: a customer rings a number whose Application (super-admin: Enable
 * inbound, then link the number) names our answer URL.
 */
import type http from 'node:http';
import { randomBytes } from 'node:crypto';
import { MockTwilioCarrier, TWILIO_API_BASE, type TwilioCall } from '../../../server/test/mocks/twilio/index.js';
import { hasSoundMulaw } from './audio.js';
import { normaliseNumber, personaFor, planFor, type Persona } from './personas.js';
import { recordingWav } from './vendors.js';
import { MAX_TALK_MS, ringFor, sleep, spokenWords, type Cues, type SimCall } from './voicelink.js';

/** Where `server-preload.mjs` sends Twilio's REST host on the simulator. */
export const TWILIO_PREFIX = '/twilio';

/** A Twilio account a spec made: what a super-admin types into the credential, and its numbers. */
export interface SimTwilioAccount {
  accountSid: string;
  authToken: string;
  /** E.164. */
  numbers: string[];
}

/** One request a Twilio account received, for a spec to read (never the token). */
export interface SimTwilioRequest {
  seq: number;
  route: string;
  method: string;
  status: number;
  to?: string;
  from?: string;
}

const uniqueIndianNumber = () => `+919${String(Math.floor(Math.random() * 1_000_000_000)).padStart(9, '0')}`;

export class TwilioSim {
  readonly calls: SimCall[] = [];
  private readonly carrier: MockTwilioCarrier;
  private readonly live = new Map<string, { sim: SimCall; hangup: () => void }>();
  private readonly overrides: Map<string, Persona>;
  private readonly cues: Cues;
  private readonly seed: number;

  constructor(opts: { serverOrigin: () => string; overrides: Map<string, Persona>; cues: Cues; seed: number }) {
    this.overrides = opts.overrides;
    this.cues = opts.cues;
    this.seed = opts.seed;
    this.carrier = new MockTwilioCarrier({
      accounts: [],
      targetOrigin: opts.serverOrigin,
      recordingMedia: recordingWav(),
      // We drive every call ourselves (personas), so the mock only places it.
      scriptFor: (_dial, ctx) => {
        // After the 201 that names the call, as Twilio does.
        setTimeout(() => {
          const call = this.carrier.callBySid(ctx.callSid);
          if (call) void this.drive(call);
        }, 10);
        return null;
      },
    });
  }

  async start(): Promise<void> {
    await this.carrier.start();
  }

  async stop(): Promise<void> {
    this.hangupEveryone();
    await this.carrier.stop();
  }

  reset(): void {
    this.hangupEveryone();
    this.calls.length = 0;
    this.carrier.clearFaults();
  }

  /** A new Twilio account with `numbers` numbers of its own. */
  createAccount(opts: { numbers?: number } = {}): SimTwilioAccount {
    const count = Math.max(1, Math.min(20, opts.numbers ?? 2));
    const numbers = Array.from({ length: count }, uniqueIndianNumber);
    const account = this.carrier.addAccount({
      sid: `AC${randomBytes(16).toString('hex')}`,
      authToken: randomBytes(16).toString('hex'),
      callsPerSecond: 20,
      numbers: numbers.map((phoneNumber, i) => ({ phoneNumber, friendlyName: `E2E line ${i + 1}` })),
    });
    return { accountSid: account.sid, authToken: account.authToken, numbers };
  }

  requests(accountSid: string): SimTwilioRequest[] {
    return this.carrier.requests.filter((r) => r.accountSid === accountSid).map((r) => ({
      seq: r.seq, route: r.route, method: r.method, status: r.status,
      ...(r.route === 'create_call' ? { to: String(r.body['To']), from: String(r.body['From']) } : {}),
    }));
  }

  /** The next `times` dials on an account are answered `status` instead of placed. */
  failDials(accountSid: string, status: number, times: number): void {
    this.carrier.injectFault('create_call', { kind: 'status', status }, { times, accountSid });
  }

  owns(number: string): boolean {
    return [...this.carrier.accounts.values()].some((a) => a.numbers.some((n) => n.phoneNumber === number));
  }

  /** The REST API, as `api.twilio.com` answers it: `path` is what follows {@link TWILIO_PREFIX}. */
  async handle(req: { method: string; path: string; search: string; headers: http.IncomingHttpHeaders; body: Buffer }, res: http.ServerResponse): Promise<void> {
    const headers: Record<string, string> = {};
    for (const h of ['authorization', 'content-type', 'accept', 'range']) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    const answer = await this.carrier.fetch(`${TWILIO_API_BASE}${req.path}${req.search}`, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' || req.body.length === 0 ? undefined : req.body,
      redirect: 'manual',
    });
    const body = Buffer.from(await answer.arrayBuffer());
    const type = answer.headers.get('content-type');
    res.writeHead(answer.status, type ? { 'content-type': type } : {});
    res.end(answer.status === 204 ? undefined : body);
  }

  get liveCount(): number {
    return this.live.size;
  }

  hangupEveryone(): void {
    for (const l of this.live.values()) l.hangup();
  }

  /** The customer hangs up the newest live call with `number`. False when there is none. */
  hangup(number: string): boolean {
    const key = normaliseNumber(number);
    const live = [...this.live.values()].reverse().find((l) => l.sim.number === key);
    if (!live) return false;
    live.hangup();
    return true;
  }

  private record(call: TwilioCall, direction: SimCall['direction'], number: string, plan: { outcome: string; ringMs: number }, persona: SimCall['persona']): SimCall {
    const sim: SimCall = {
      callId: call.sid,
      carrier: 'twilio',
      direction,
      number: normaliseNumber(number),
      persona,
      plan,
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
    };
    this.calls.push(sim);
    return sim;
  }

  /** A customer rings `to`; answers the call's record at once, the call running on. */
  ringInbound(opts: { from: string; to: string; talkMs?: number }): SimCall {
    const call = this.carrier.ringInbound({ from: opts.from, to: opts.to, script: { name: 'inbound', steps: [] } });
    const sim = this.record(call, 'inbound', opts.from, { outcome: 'answer', ringMs: 0 }, 'answer');
    void this.answered(call, sim, { talkMs: opts.talkMs ?? null, loud: true });
    return sim;
  }

  private async drive(call: TwilioCall): Promise<void> {
    const persona = personaFor(call.request.To, this.overrides);
    const plan = planFor(persona, call.request.To, this.seed);
    const sim = this.record(call, 'outbound', call.request.To, { outcome: plan.outcome, ringMs: plan.ringMs }, persona.name);
    const over = () => call.endedAt !== null;
    // Ended at the carrier by our REST cancel or hangup: the mock has posted the terminal callback.
    const calledOff = () => {
      sim.cancelled = true;
      sim.state = 'ended';
      sim.endedAt = Date.now();
    };

    await call.run({ name: 'ring', steps: [{ do: 'ring' }] });
    if (over()) return calledOff();
    let outcome = plan.outcome;
    if (outcome === 'cue') {
      const rang = await ringFor(plan.ringMs, this.cues.wait(sim.number, sim.callId), over);
      this.cues.forget(sim.number, sim.callId);
      outcome = rang === 'cue' ? 'answer' : 'no_answer';
    } else {
      await ringFor(plan.ringMs, null, over);
    }
    if (over()) return calledOff();

    if (outcome !== 'answer') {
      const status = outcome === 'busy' ? 'busy' : outcome === 'failed' ? 'failed' : 'no-answer';
      await call.run({ name: outcome, steps: [{ do: 'hangup', status }] });
      sim.state = 'ended';
      sim.endedAt = Date.now();
      return;
    }
    await this.answered(call, sim, { talkMs: plan.talkMs, loud: plan.loud });
  }

  /** Answered: the TwiML fetched, the stream opened, then talk until the customer or the server ends the call. */
  private async answered(call: TwilioCall, sim: SimCall, opts: { talkMs: number | null; loud: boolean }): Promise<void> {
    const over = () => call.endedAt !== null;
    const end = () => { sim.state = 'ended'; sim.endedAt = Date.now(); };
    await call.run({ name: 'answer', steps: [{ do: 'answer' }] });
    if (over() || !call.streamUrl) {
      // The TwiML named no stream (spoken words, or a refusal): Twilio ends the call after it.
      sim.spoken = spokenWords(call.twiml);
      if (!over()) await call.run({ name: 'no_stream', steps: [{ do: 'hangup', status: 'completed' }] });
      sim.endedBy = 'agent';
      return end();
    }
    await call.run({ name: 'connect', steps: [{ do: 'connect' }, { do: 'start' }] });
    sim.state = 'answered';
    sim.answeredAt = Date.now();

    let customerHungUp = false;
    this.live.set(sim.callId, { sim, hangup: () => { customerHungUp = true; } });
    const ceiling = opts.talkMs ?? MAX_TALK_MS;
    const t0 = Date.now();
    let judged = 0;
    const countReceived = () => {
      for (; judged < call.receivedMedia.length; judged++) if (hasSoundMulaw(call.receivedMedia[judged]!)) sim.nonSilentFramesFromServer += 1;
      sim.framesFromServer = call.receivedMedia.length;
    };
    const streaming = () => !customerHungUp && !over() && call.ws !== null && call.ws.readyState === 1;
    while (streaming() && Date.now() - t0 < ceiling) {
      // 1 s of 20 ms frames at a time, so a hangup is noticed promptly.
      const pattern = Array.from({ length: 50 }, (_, i) => opts.loud && i % 10 < 7);
      await call.run({ name: 'talk', steps: [{ do: 'media', pattern, frameMs: 20 }] });
      sim.framesToServer = call.mediaSentPattern.length;
      countReceived();
    }
    if (!over() && Date.now() - t0 >= ceiling) customerHungUp = true;
    if (!customerHungUp && !over()) {
      // The server closed the stream: its REST hangup follows; give it a moment to land.
      const deadline = Date.now() + 5_000;
      while (!over() && Date.now() < deadline) await sleep(50);
    }
    if (over()) {
      sim.endedBy = 'agent';
    } else {
      sim.endedBy = 'customer';
      await call.run({ name: 'customer_hangup', steps: [{ do: 'hangup', status: 'completed' }] });
    }
    countReceived();
    this.live.delete(sim.callId);
    end();
  }
}
