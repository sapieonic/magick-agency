/**
 * The simulated VoiceLink carrier: the server's own test mock (`apps/server/test/mocks/voicelink`),
 * driven by personas instead of fixed scripts, so a browser spec controls what the "customer"
 * does. The personas (`./personas.ts`) are the same on every simulated carrier; the pieces both
 * carriers share (the call record, the ring, the spec's cues) are here.
 *
 * An answered call streams paced A-law frames until the agent hangs up (the bridge closes the
 * media socket), the spec hangs up for the customer (`POST /_sim/calls/:number/hangup`), or the
 * persona's own talk time runs out. Then the terminal webhooks carry the real talk time.
 */
import { MockVoicelinkCarrier, CarrierCall, type LeadRequest } from '../../../server/test/mocks/voicelink/index.js';
import { hasSound } from './audio.js';
import { RECORDING_HOST } from '../env.js';
import { normaliseNumber, personaFor, planFor, type Persona, type PersonaName } from './personas.js';

export { normaliseNumber, personaFor, PERSONA_BY_SUFFIX, type Persona, type PersonaName } from './personas.js';

/** An answered call's ceiling, so a forgotten call cannot stream forever. */
export const MAX_TALK_MS = 10 * 60_000;

export interface SimCall {
  callId: string;
  /** Which simulated carrier placed it. */
  carrier: 'voicelink' | 'plivo' | 'twilio';
  /** `inbound`: the customer rang one of our numbers (`sim.ringInbound`); `number` is the customer's either way. */
  direction: 'outbound' | 'inbound';
  number: string;
  persona: PersonaName;
  /** What the persona resolved to for this call (`random` draws it from the run's seed). */
  plan: { outcome: string; ringMs: number };
  state: 'ringing' | 'answered' | 'ended';
  placedAt: number;
  answeredAt: number | null;
  endedAt: number | null;
  /** Who ended an answered call. */
  endedBy: 'agent' | 'customer' | null;
  /** The server called it off while it rang (Plivo: a surplus cancel, or a teardown before the answer). */
  cancelled: boolean;
  /** Frames the bridge sent us (the agent's voice, or a clip), and how many carried sound. */
  framesFromServer: number;
  nonSilentFramesFromServer: number;
  framesToServer: number;
  recordingUrl: string | null;
  /** The words the carrier itself spoke, on a call answered with no audio stream (Plivo's `<Speak>`, Twilio's `<Say>`). */
  spoken?: string;
  /**
   * What the carrier could not make sense of: a callback it could not post, a frame it would refuse.
   * Any fails the test ({@link problemsOf}).
   */
  readonly problems: string[];
}

/** The text of an answer XML's `<Speak>` or `<Say>`; undefined when it speaks none. */
export function spokenWords(xml: string | null): string | undefined {
  return /<(?:Speak|Say)\b[^>]*>([^<]*)</.exec(xml ?? '')?.[1]?.trim() || undefined;
}

/** A mock call's errors but for the one every hangup may cause: the customer still talking as the server closes the stream. */
export const problemsOf = (errors: readonly string[]): string[] => errors.filter((e) => !e.includes('send on a socket that is not open'));

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
/**
 * From a call's end to its recording's URL. Posted together, the two callbacks now and then meet a
 * product bug (docs/e2e.md §4): the call's analysis job is written as "awaiting recording" just
 * after the URL was saved, and nobody wakes it. It is a race, so no spec can expect it; this gap
 * keeps the suite clear of it.
 */
const RECORDING_READY_MS = 300;

/**
 * Waits out a ring: `'cue'` once the spec answers the call, `'stop'` once `stop()` is true (the
 * call ended at the carrier), `'timeout'` after `ms`.
 */
export async function ringFor(ms: number, cue: Promise<boolean> | null, stop: () => boolean): Promise<'cue' | 'stop' | 'timeout'> {
  let cued: boolean | null = null;
  void cue?.then((answered) => { cued = answered; });
  const deadline = Date.now() + ms;
  for (;;) {
    if (cued === true) return 'cue';
    if (cued === false) return 'timeout';
    if (stop()) return 'stop';
    if (Date.now() >= deadline) return 'timeout';
    await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
  }
}

/**
 * The spec's cues for `on_cue` customers still ringing, by national number, oldest call first. A
 * cue resolves true (the customer answers) or false (gives up: a no answer, after a test).
 */
export class Cues {
  private readonly waiting = new Map<string, Array<{ id: string; resolve: (answered: boolean) => void }>>();

  /** A promise the spec's answer resolves, for the ringing call `id` to `number`. */
  wait(number: string, id: string): Promise<boolean> {
    const key = normaliseNumber(number);
    return new Promise<boolean>((resolve) => {
      const list = this.waiting.get(key) ?? [];
      list.push({ id, resolve });
      this.waiting.set(key, list);
    });
  }

  /** Answer the oldest ringing `on_cue` call to `number`. False when none is waiting. */
  answer(number: string): boolean {
    const key = normaliseNumber(number);
    const next = this.waiting.get(key)?.shift();
    if (!next) return false;
    this.forget(number, next.id);
    next.resolve(true);
    return true;
  }

  /** Every `on_cue` customer still ringing gives up (each call ends as a no answer). */
  giveUpAll(): number {
    const all = [...this.waiting.values()].flat();
    this.waiting.clear();
    for (const w of all) w.resolve(false);
    return all.length;
  }

  /** The call `id` no longer rings. */
  forget(number: string, id: string): void {
    const key = normaliseNumber(number);
    const list = (this.waiting.get(key) ?? []).filter((w) => w.id !== id);
    if (list.length === 0) this.waiting.delete(key);
    else this.waiting.set(key, list);
  }

  clear(): void {
    this.giveUpAll();
  }
}

export class VoicelinkSim {
  readonly carrier: MockVoicelinkCarrier;
  readonly calls: SimCall[] = [];
  private readonly live = new Map<string, { call: CarrierCall; sim: SimCall; hangup: () => void }>();
  private readonly overrides: Map<string, Persona>;
  private readonly cues: Cues;
  private readonly seed: number;

  constructor(opts: {
    username: string;
    password: string;
    serverOrigin: () => string;
    overrides: Map<string, Persona>;
    cues: Cues;
    seed: number;
  }) {
    this.overrides = opts.overrides;
    this.cues = opts.cues;
    this.seed = opts.seed;
    this.carrier = new MockVoicelinkCarrier({
      username: opts.username,
      password: opts.password,
      targetOrigin: opts.serverOrigin,
      // We drive every call ourselves (persona-based, open-ended talk), so the mock only places
      // it and registers it; returning null keeps the mock from running a script of its own.
      scriptFor: (_lead, ctx) => {
        const call = this.carrier.calls.get(ctx.callId);
        if (call) void this.drive(call);
        return null;
      },
    });
  }

  async start(): Promise<void> {
    await this.carrier.start();
  }

  async stop(): Promise<void> {
    for (const l of this.live.values()) l.hangup();
    await this.carrier.stop();
  }

  get baseUrl(): string {
    return this.carrier.baseUrl;
  }

  reset(): void {
    for (const l of this.live.values()) l.hangup();
    this.calls.length = 0;
    this.carrier.reset();
  }

  get liveCount(): number {
    return this.live.size;
  }

  hangupEveryone(): void {
    for (const l of this.live.values()) l.hangup();
  }

  /** The next `times` dials (`add_lead`) are answered `status` instead of placed. */
  failDials(status: number, times: number): void {
    this.carrier.injectFault('add_lead', { kind: 'status', status }, times);
  }

  clearFaults(): void {
    this.carrier.clearFaults();
  }

  /** The customer hangs up the newest live call to `number`. False when there is none. */
  hangup(number: string): boolean {
    const key = normaliseNumber(number);
    const live = [...this.live.values()].reverse().find((l) => l.sim.number === key);
    if (!live) return false;
    live.hangup();
    return true;
  }

  private async drive(call: CarrierCall): Promise<void> {
    const lead: LeadRequest = call.lead;
    const persona = personaFor(lead.customer_number, this.overrides);
    const plan = planFor(persona, lead.customer_number, this.seed);
    const sim: SimCall = {
      callId: call.callId,
      carrier: 'voicelink',
      direction: 'outbound',
      number: normaliseNumber(lead.customer_number),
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

    await call.run({ name: 'ring', steps: [{ do: 'webhook', spec: { event: 'call.initiated', call: { status: 'initiated' } } }] });
    await call.run({ name: 'ring', steps: [{ do: 'webhook', spec: { event: 'call.ringing', call: { status: 'ringing', ringingAt: nowIso() } } }] });
    let outcome = plan.outcome;
    if (outcome === 'cue') {
      // Rings until the spec answers it; never answered in time, it is a no answer.
      const rang = await ringFor(plan.ringMs, this.cues.wait(sim.number, sim.callId), () => false);
      this.cues.forget(sim.number, sim.callId);
      outcome = rang === 'cue' ? 'answer' : 'no_answer';
    } else {
      await sleep(plan.ringMs);
    }

    switch (outcome) {
      case 'busy':
        await call.run({ name: 'busy', steps: [{ do: 'webhook', spec: { event: 'call.ended', call: { status: 'ended', hangupCause: '17 - User busy', hangupReason: 'User busy', sipStatus: '486' } } }] });
        end();
        return;
      case 'no_answer':
        await call.run({ name: 'no_answer', steps: [{ do: 'webhook', spec: { event: 'call.completed', call: { status: 'ended', callStatus: 'NO ANSWER', hangupCause: '19 - User alerting, no answer', hangupReason: 'User alerting, no answer', sipStatus: '480', answeredAt: null } } }] });
        end();
        return;
      case 'switched_off':
        // The phone is off and the carrier names it: SIP 480 with Q.850 cause 20 (docs/decisions.md
        // SO1). The leading "NN - Text" form is VoiceLink's own for other causes (16, 19); whether
        // VoiceLink sends cause 20 this way is not confirmed by a capture yet.
        await call.run({ name: 'switched_off', steps: [{ do: 'webhook', spec: { event: 'call.failed', call: { status: 'failed', callStatus: 'NO ANSWER', hangupCause: '20 - Subscriber absent', hangupReason: '480 Temporarily unavailable', sipStatus: '480', answeredAt: null } } }] });
        end();
        return;
      case 'failed':
        await call.run({ name: 'failed', steps: [{ do: 'webhook', spec: { event: 'call.failed', call: { status: 'failed', hangupCause: '38 - Network out of order', hangupReason: 'Network out of order', sipStatus: '503' } } }] });
        end();
        return;
      default:
        break;
    }

    // Answered: open the media socket, answer, stream until someone hangs up.
    const answeredAt = nowIso();
    await call.run({
      name: 'answer',
      steps: [
        { do: 'connect' },
        { do: 'webhook', spec: { event: 'call.answered', call: { status: 'answered', answeredAt } } },
        { do: 'start' },
      ],
    });
    sim.state = 'answered';
    sim.answeredAt = Date.now();

    let customerHungUp = false;
    let stopStreaming = false;
    const hangup = () => {
      if (stopStreaming) return;
      customerHungUp = true;
      stopStreaming = true;
    };
    this.live.set(call.callId, { call, sim, hangup });

    const ceiling = plan.talkMs ?? MAX_TALK_MS;
    // Stream in 1 s chunks of 20 ms frames so a hangup is noticed promptly.
    const t0 = Date.now();
    // Frames are judged once each, as they arrive: a long call never re-decodes its history.
    let judged = 0;
    const countReceived = () => {
      const received = call.mediaReceived;
      for (; judged < received.length; judged++) if (hasSound(received[judged]!)) sim.nonSilentFramesFromServer += 1;
      sim.framesFromServer = received.length;
    };
    while (!stopStreaming && call.ws && call.ws.readyState === 1 && Date.now() - t0 < ceiling) {
      const pattern = Array.from({ length: 50 }, (_, i) => plan.loud && i % 10 < 7);
      await call.run({ name: 'talk', steps: [{ do: 'media', pattern, frameMs: 20 }] });
      sim.framesToServer = call.mediaSentPattern.length;
      countReceived();
    }
    if (!customerHungUp && Date.now() - t0 >= ceiling) customerHungUp = true;
    const serverClosed = !call.ws || call.ws.readyState !== 1;
    sim.endedBy = serverClosed && !customerHungUp ? 'agent' : 'customer';
    countReceived();

    const durationSec = Math.max(1, Math.round((Date.now() - (sim.answeredAt ?? Date.now())) / 1000));
    const recordingUrl = `https://${RECORDING_HOST}/client_e2e/${call.callId}.wav`;
    sim.recordingUrl = recordingUrl;
    await call.run({
      name: 'end',
      steps: [
        { do: 'webhook', spec: { event: 'call.ended', call: { status: 'ended', hangupCause: '16', sipStatus: '200', answeredAt, endedAt: nowIso(), durationSec } } },
        { do: 'wait', ms: RECORDING_READY_MS },
        {
          do: 'webhook',
          spec: {
            event: 'call.completed',
            call: {
              status: 'ended', callStatus: 'ANSWERED', hangupCause: '16', hangupReason: 'Normal Clearing',
              sipStatus: '200', answeredAt, endedAt: nowIso(), durationSec, recordingUrl,
            },
          },
        },
        { do: 'close', code: 1000 },
      ],
    });
    this.live.delete(call.callId);
    end();
  }
}
