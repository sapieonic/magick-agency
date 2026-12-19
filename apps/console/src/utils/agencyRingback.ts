import {
  CUE_ATTACK_S,
  CUE_LEAD_S,
  CUE_RELEASE_S,
  CUE_SPECS,
  GET_READY_HOLD_MS,
  type CueSpec,
  type CueTimer,
} from './agencyCues';
import {
  RINGBACK_CYCLE_MS,
  RINGBACK_FREQUENCIES_HZ,
  RINGBACK_LEAD_S,
  RINGBACK_PEAK,
  scheduleRingbackCycle,
} from './softphone/ringback';

/**
 * The station's ringback (AS25): a soft ring-ring while a customer's phone rings for this agent
 * on a power campaign.
 *
 * ── Why the station needs one ────────────────────────────────────────────────
 * No carrier sends the agent any audio before the answer: the bridge relays carrier media only
 * once the stream is negotiated, which is the answer itself (VoiceLink's `start`, the stream
 * Plivo and Twilio open from our answer XML), so the agent's line is silent while the customer's
 * phone rings. With late binding the dial is hidden (`dial_activity`), and `reserved` + `bridged`
 * arrive milliseconds apart at the answer, so the get-ready hold (AS23) cancels the knocks and
 * the agent heard nothing until connect. With early binding the knocks play at `reserved` and
 * then the line is silent for the whole ring. So the tone is made here, in the browser, as the
 * soft phone makes its own (`utils/softphone/ringback.ts`), with the same pair and cadence:
 *
 *  - late binding: ring (`dial_activity{ringing}`) → connect;
 *  - early binding: knock-knock-knock → ring (from {@link RINGBACK_AFTER_RESERVED_MS} after
 *    `reserved`) → connect. A `bridged` inside the hold cancels both.
 *
 * ── Never on ─────────────────────────────────────────────────────────────────
 * A predictive campaign (its dials ring for the team, and the agent is picked at the answer, so
 * no ringing phone is theirs), a rehydrate (`ready` with an `active_attempt`: a reconnect is not
 * a dial), an inbound or soft-phone call (the soft phone has its own ringback), a campaign whose
 * call tones are off (AS24), a cue volume of 0, or a context that is not `running`.
 *
 * ── Why this is a class with an injected sink and timer ─────────────────────
 * The cue rule again (`CueDispatcher`): every decision here (start, stop, never two tones at
 * once, the early-binding delay) is made synchronously in the frame handler, so it is tested here
 * without a browser. The sink makes the sound and the timer runs the cycle.
 *
 * Not stopped when the page is hidden, as no cue is: an agent with the station in a background
 * tab still hears a call coming. A page that is making sound is exempt from the browser's
 * intensive timer throttling, so the cycle's timer keeps its cadence there.
 */

/**
 * Peak at volume 100, two thirds of the soft phone's ({@link RINGBACK_PEAK}, about −3.5 dB).
 *
 * The soft phone rings for a call the agent dialled by hand, a few times a shift. The station
 * rings for every dial of a power campaign, hundreds of times a shift and for most of the
 * working day, so it sits under the cues it leads into: two sines at 0.08 make about 0.08 RMS,
 * below connect's single sine at 0.14 peak (about 0.1 RMS), so the connect that ends a ring is
 * always the louder of the two.
 */
export const STATION_RINGBACK_PEAK = (RINGBACK_PEAK * 2) / 3;

/** The stop's fade: long enough not to click, short enough to be "now" (at most 15 ms). */
export const RINGBACK_STOP_FADE_S = 0.012;

/** A cue's length on the audio clock, as `playCueTones` schedules it. */
export function cueLengthMs(spec: CueSpec): number {
  const s = spec.tones.reduce(
    (sum, tone) => sum + CUE_ATTACK_S + tone.holdS + CUE_RELEASE_S + tone.gapS,
    CUE_LEAD_S,
  );
  return Math.ceil(s * 1000);
}

/** A breath between the last knock and the first ring, so the two read as two signals. */
export const RINGBACK_AFTER_KNOCKS_MS = 150;

/**
 * Early binding: how long after `reserved` the ring starts. The get-ready hold, the knocks, a
 * breath. A `bridged` or `released` before then cancels it.
 */
export const RINGBACK_AFTER_RESERVED_MS =
  GET_READY_HOLD_MS + cueLengthMs(CUE_SPECS.get_ready) + RINGBACK_AFTER_KNOCKS_MS;

/** Where the ring is played. Injectable so the rules are unit tests. */
export interface RingbackSink {
  /** Whether sound can be made right now (the cue context is `running`). */
  audible: () => boolean;
  /**
   * Schedule one ring-ring cycle now at `peak` (fraction of full scale), opening the tone if it
   * is not open. Called once per {@link RINGBACK_CYCLE_MS} while ringing.
   */
  ring: (peak: number) => void;
  /** Silence now: a fade of {@link RINGBACK_STOP_FADE_S}, every scheduled burst cancelled. */
  stop: () => void;
}

export interface StationRingbackOptions {
  sink: RingbackSink;
  /** The agent's cue volume, 0–100, read at start and at each cycle. */
  volume: () => number;
  /** The campaign's `call_tones` (AS24), read at start and at each cycle. */
  campaignTones: () => boolean;
  /** The diagnostics ring: one line per ring started, never per burst. */
  log?: (event: string, detail: string) => void;
  /** Defaults to `setTimeout`. */
  timer?: CueTimer;
}

const DEFAULT_TIMER: CueTimer = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** What a `ready` frame says, as the ringback needs it. */
export interface RingbackReadyState {
  /** `ready.active_attempt` is present: a rehydrate, which never rings. */
  activeAttempt: boolean;
  /** `ready.dial_activity.ringing`: a hidden dial ringing for this agent now. */
  dialRinging: boolean;
  /** `ready.team_dial_activity` is present: the campaign is predictive (AS21). */
  predictive: boolean;
  /** `ready.state === 'available'`. */
  available: boolean;
}

export class StationRingback {
  private readonly opts: StationRingbackOptions;
  private readonly timer: CueTimer;
  /** The next cycle's timer while ringing; `null` when silent. */
  private cycle: unknown = null;
  private playing = false;
  /** Early binding's ring, held until the knocks are over. */
  private pending: { attemptId: string; handle: unknown } | null = null;
  /**
   * The server's word on the hidden dial (late binding), whether or not it is audible. What tells
   * a late-bound `reserved` (the answer: no ring after it) from an early-bound one.
   */
  private hiddenDialRinging = false;
  private predictive = false;
  private disposed = false;

  constructor(options: StationRingbackOptions) {
    this.opts = options;
    this.timer = options.timer ?? DEFAULT_TIMER;
  }

  get ringing(): boolean {
    return this.playing;
  }

  /** `dial_activity` for this station's campaign. `available`: the agent is waiting for a call. */
  onDialActivity(ringing: boolean, available: boolean): void {
    this.hiddenDialRinging = ringing;
    if (ringing && available) this.start('dial');
    else this.stop();
  }

  /**
   * `ready`. A rehydrate onto an attempt never rings, early-bound and ringing or not: a reconnect
   * is not a dial, and an attempt already bridged must not ring at all. Otherwise a hidden dial
   * the server says is ringing now may ring (it carries on if it already was); anything else
   * stops.
   */
  onReady(state: RingbackReadyState): void {
    this.predictive = state.predictive;
    this.cancelPending();
    if (state.activeAttempt) {
      this.hiddenDialRinging = false;
      this.stop();
      return;
    }
    this.hiddenDialRinging = state.dialRinging;
    if (state.dialRinging && state.available) this.start('dial');
    else this.stop();
  }

  /**
   * `reserved`. After a hidden dial (late binding) this is the answer: stop, ring no more. Else
   * the dial is placed now (early binding, a wrap-up redial): ring once the knocks are over.
   */
  onReserved(attemptId: string): void {
    const lateBound = this.hiddenDialRinging;
    this.hiddenDialRinging = false;
    this.stop();
    if (lateBound || this.predictive || this.disposed) return;
    const handle = this.timer.set(() => {
      if (this.pending?.attemptId !== attemptId) return;
      this.pending = null;
      this.start(`attempt=${attemptId}`);
    }, RINGBACK_AFTER_RESERVED_MS);
    this.pending = { attemptId, handle };
  }

  /** `bridged`: called BEFORE the connect cue, so the ring can never overlap it. */
  onBridged(): void {
    this.hiddenDialRinging = false;
    this.stop();
  }

  /** `released`. */
  onReleased(): void {
    this.hiddenDialRinging = false;
    this.stop();
  }

  /** The campaign's dialling mode, from `campaign_state` or a `team_dial_activity`. */
  setPredictive(predictive: boolean): void {
    this.predictive = predictive;
    if (predictive) this.stop();
  }

  /**
   * Silence, and drop a ring held for the knocks. The hidden dial's state is kept: a `reserved`
   * after a stop for, say, a break queued mid-ring is still that dial's answer.
   */
  stop(): void {
    this.cancelPending();
    if (this.cycle !== null) this.timer.clear(this.cycle);
    this.cycle = null;
    if (!this.playing) return;
    this.playing = false;
    this.opts.sink.stop();
  }

  /** A preference or the campaign's tones changed: a ring they no longer allow stops now. */
  recheck(): void {
    if (this.playing && !this.allowed()) this.stop();
  }

  /** The owner went away (the page unmounts). Nothing rings after this. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private allowed(): boolean {
    return (
      !this.disposed
      && !this.predictive
      && this.opts.campaignTones() !== false
      && this.opts.volume() > 0
      && this.opts.sink.audible()
    );
  }

  /** Idempotent: while ringing, a second start is nothing (never two tones at once). */
  private start(what: string): void {
    if (this.playing) return;
    if (!this.allowed()) return;
    this.playing = true;
    this.opts.log?.('ringback:start', what);
    this.tick();
  }

  /** One cycle, after the gates are read again: a pref turned off mid-ring rings no further. */
  private tick(): void {
    this.cycle = null;
    if (!this.allowed()) {
      this.stop();
      return;
    }
    this.opts.sink.ring((STATION_RINGBACK_PEAK * this.opts.volume()) / 100);
    this.cycle = this.timer.set(() => this.tick(), RINGBACK_CYCLE_MS);
  }

  private cancelPending(): void {
    if (this.pending === null) return;
    this.timer.clear(this.pending.handle);
    this.pending = null;
  }
}

/** The subset of `AudioContext` the sink uses, so a test can supply a double. */
export interface RingbackAudioContextLike {
  readonly state: AudioContextState;
  readonly currentTime: number;
  readonly destination: AudioNode;
  createOscillator: () => OscillatorNode;
  createGain: () => GainNode;
}

interface RingGraph {
  oscillators: OscillatorNode[];
  envelope: GainNode;
  master: GainNode;
}

/**
 * The Web Audio sink: the soft phone's pair and cadence (`scheduleRingbackCycle`) into the cue
 * context's `destination` only, never the playback context and never the uplink, so the customer
 * cannot hear it except through open speakers. The context is read at each call (`context()`),
 * as the cue sink reads it, because it is created on "Go available", after the sink exists.
 *
 * Never throws: a ring is not worth the frame handler that asked for it.
 */
export class WebAudioRingbackSink implements RingbackSink {
  private graph: RingGraph | null = null;
  private graphCtx: RingbackAudioContextLike | null = null;

  constructor(private readonly context: () => RingbackAudioContextLike | null) {}

  audible(): boolean {
    return this.context()?.state === 'running';
  }

  ring(peak: number): void {
    const ctx = this.context();
    if (!ctx || ctx.state !== 'running') return;
    try {
      if (this.graph === null || this.graphCtx !== ctx) {
        this.stop();
        this.graph = openGraph(ctx);
        this.graphCtx = ctx;
      }
      scheduleRingbackCycle(this.graph.envelope.gain, ctx.currentTime + RINGBACK_LEAD_S, peak);
    } catch {
      this.stop();
    }
  }

  stop(): void {
    const graph = this.graph;
    const ctx = this.graphCtx;
    this.graph = null;
    this.graphCtx = null;
    if (!graph || !ctx) return;
    try {
      const now = ctx.currentTime;
      const end = now + RINGBACK_STOP_FADE_S;
      // Every burst still scheduled goes, then a short ramp down from wherever the envelope is.
      graph.envelope.gain.cancelScheduledValues(now);
      graph.master.gain.cancelScheduledValues(now);
      graph.master.gain.setValueAtTime(graph.master.gain.value, now);
      graph.master.gain.linearRampToValueAtTime(0, end);
      for (const osc of graph.oscillators) osc.stop(end);
      // Taken apart once the fade has played, so the graph does not outlive the ring.
      const first = graph.oscillators[0];
      if (first) {
        first.onended = () => {
          for (const osc of graph.oscillators) osc.disconnect();
          graph.envelope.disconnect();
          graph.master.disconnect();
        };
      }
    } catch {
      // A context closed under us: it makes no sound either way.
    }
  }
}

function openGraph(ctx: RingbackAudioContextLike): RingGraph {
  const now = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.setValueAtTime(1, now);
  master.connect(ctx.destination);
  const envelope = ctx.createGain();
  envelope.gain.setValueAtTime(0, now);
  envelope.connect(master);
  const oscillators = RINGBACK_FREQUENCIES_HZ.map((hz) => {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(hz, now);
    osc.connect(envelope);
    osc.start(now);
    return osc;
  });
  return { oscillators, envelope, master };
}
