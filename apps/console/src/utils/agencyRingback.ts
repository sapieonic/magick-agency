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
 *    `reserved`) → connect. A `bridged` inside the hold cancels both. Only while this page has
 *    never been told of a hidden dial (see `lateBound`): the console has no other word on how a
 *    campaign binds.
 *
 * ── Never on ─────────────────────────────────────────────────────────────────
 * A predictive campaign (its dials ring for the team, and the agent is picked at the answer, so
 * no ringing phone is theirs), a rehydrate (`ready` with an `active_attempt`: a reconnect is not
 * a dial), an inbound or soft-phone call (the soft phone has its own ringback), a campaign whose
 * call tones are off (AS24), a cue volume of 0, or a context that is not `running`.
 *
 * ── A ring the agent has, and a ring that sounds: two things ────────────────
 * `want` is the controller's intent: a dial is ringing for this agent now (a hidden dial's ring,
 * or an early-bound attempt's ring after the knocks). `playing` is whether sound is being made.
 * The first three of the list above are ENDS: they forget the dial, and nothing short of that
 * dial's own next frame brings it back. The last three are GATES (the agent's volume, the
 * campaign's tones, the context's state): they silence the ring and keep `want`, so when one opens
 * again ({@link StationRingback.recheck}) while that dial still rings, the ring resumes at once at
 * the new volume. Before AS25's fix the two were one flag, and a volume set to 0 and raised again
 * mid-ring left the agent in silence until the next dial (QA, 21 Dec 2026).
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

/**
 * The stop's fade: long enough not to click, and over before the connect cue's first tone begins
 * (`CUE_LEAD_S`, 5 ms after the `bridged` that stops the ring), so the two never overlap.
 */
export const RINGBACK_STOP_FADE_S = 0.004;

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
 * breath. A `bridged`, or a `released` for that attempt, before then cancels it.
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
  /** `ready.dial_activity` is present: this station's dials bind late. */
  dialActivity: boolean;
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
  /** Sound is being made now. Only ever true while {@link want} is set and every gate is open. */
  private playing = false;
  /**
   * The ring this agent has now, sounding or silenced by a gate; `null` when none. `attemptId` is
   * the early-bound attempt it rings for, `null` for a hidden dial's ring. `logged`: its one
   * diagnostics line has been written (at its first sound, not at each resume).
   */
  private want: { attemptId: string | null; what: string; logged: boolean } | null = null;
  /** Early binding's ring, held until the knocks are over. */
  private pending: { attemptId: string; handle: unknown } | null = null;
  /**
   * This station has been told of a hidden dial (any `dial_activity`, or a `ready` carrying one):
   * its account binds late. Neither the bootstrap, `ready` nor `campaign_state` says how a campaign
   * binds, and the server does not always announce a late-bound dial (not when the answer lands
   * before the carrier has taken it, or once the panel is out), so such a dial's `reserved` would
   * read as early binding and ring for a customer already on the line. So once one is seen, no
   * `reserved` arms the ring after the knocks for as long as the console page is open: this
   * controller is built once per page and outlives every socket reconnect and `ready`, and nothing
   * clears the flag. The cost: a wrap-up redial on a late-binding account (always early-bound)
   * rings no ring after its knocks.
   */
  private lateBound = false;
  private predictive = false;
  /** An inbound or soft-phone call is live on this station: neither is a dial of theirs. */
  private otherCall = false;

  constructor(options: StationRingbackOptions) {
    this.opts = options;
    this.timer = options.timer ?? DEFAULT_TIMER;
  }

  /** Sound is being made now (a ring silenced by a gate is not ringing). */
  get ringing(): boolean {
    return this.playing;
  }

  /** `dial_activity` for this station's campaign. `available`: the agent is waiting for a call. */
  onDialActivity(ringing: boolean, available: boolean): void {
    this.lateBound = true;
    if (ringing && available) this.start('dial', null);
    else this.stop();
  }

  /**
   * `ready`. A rehydrate onto an attempt never rings, early-bound and ringing or not: a reconnect
   * is not a dial, and an attempt already bridged must not ring at all. Nor does a predictive
   * campaign, whose dials are the team's: both end a ring the agent had. Otherwise a hidden dial
   * the server says is ringing now may ring (it carries on if it already was); anything else
   * stops.
   */
  onReady(state: RingbackReadyState): void {
    this.predictive = state.predictive;
    if (state.dialActivity) this.lateBound = true;
    this.cancelPending();
    if (state.activeAttempt || state.predictive) {
      this.stop();
      return;
    }
    if (state.dialRinging && state.available) this.start('dial', null);
    else this.stop();
  }

  /**
   * `reserved`. On a late-binding station this is a hidden dial's answer: stop, ring no more.
   * Else the dial is placed now (early binding, a wrap-up redial): ring once the knocks are over.
   */
  onReserved(attemptId: string): void {
    this.stop();
    if (this.lateBound || this.predictive) return;
    const handle = this.timer.set(() => {
      if (this.pending?.attemptId !== attemptId) return;
      this.pending = null;
      this.start(`attempt=${attemptId}`, attemptId);
    }, RINGBACK_AFTER_RESERVED_MS);
    this.pending = { attemptId, handle };
  }

  /**
   * `bridged`: called BEFORE the connect cue, so the ring can never overlap it. Whatever the
   * attempt: any bridge to this agent means audio is starting.
   */
  onBridged(): void {
    this.stop();
  }

  /**
   * `released`, only for the attempt the ring is for (sounding or held for the knocks). A stale
   * one for another attempt, or any during a hidden dial's ring (which has no attempt), stops
   * nothing; the hidden dial's own end is `dial_activity{ringing: false}`.
   */
  onReleased(attemptId: string): void {
    if (this.pending?.attemptId === attemptId) this.cancelPending();
    if (this.want !== null && this.want.attemptId === attemptId) this.stop();
  }

  /**
   * An `agent_state` outside the pool (a break, offline, wrap-up). It ends a hidden dial's ring,
   * which is the agent's for as long as they wait for a call. It does not end an attempt's ring
   * or one held for the knocks: the server sends no `agent_state` for `reserved` or `on_call` on
   * the dial path, so a wrap-up redial rings while the agent's stated state is still `wrapup`,
   * and that attempt's own `bridged` or `released` ends it.
   */
  onLeftPool(): void {
    if ((this.want === null || this.want.attemptId === null) && this.pending === null) this.stop();
  }

  /** The campaign's dialling mode, from `campaign_state` or a `team_dial_activity`. */
  setPredictive(predictive: boolean): void {
    this.predictive = predictive;
    if (predictive) this.stop();
  }

  /** An inbound or soft-phone call is live (or no longer is). While one is, nothing rings. */
  setOtherCall(live: boolean): void {
    this.otherCall = live;
    if (live) this.stop();
  }

  /** An end: forget the ring (sounding or silenced), and drop a ring held for the knocks. */
  stop(): void {
    this.cancelPending();
    this.want = null;
    this.silence();
  }

  /**
   * A gate may have moved (the volume, the campaign's tones, the context's state): a ring it no
   * longer allows is silenced now, and a ring this agent still has that it allows again sounds
   * now, at the volume read now. Cheap and idempotent: call it on any such change.
   */
  recheck(): void {
    if (this.want === null) return;
    if (this.blocked()) this.stop();
    else if (!this.allowed()) this.silence();
    else if (!this.playing) this.tick();
  }

  /**
   * The owner's effect is cleaned up (the page unmounts, or StrictMode's rehearsal of it): stop
   * and drop what is held. No latch, as `CueDispatcher.dispose` has none: StrictMode runs the
   * cleanup and then the effect again on the same instance, and a latch would silence the station
   * for the rest of the shift in development.
   */
  dispose(): void {
    this.stop();
  }

  /**
   * Predictive or another call: ENDS, not gates. Their setters stop the ring; a ring is never
   * started while one holds; and should one come to hold by another way (a `ready` that states
   * predictive), {@link recheck} and {@link tick} forget the ring rather than silence it, so it
   * cannot come back when the mode or the call changes again.
   */
  private blocked(): boolean {
    return this.predictive || this.otherCall;
  }

  /** Whether a ring may sound now: no end holds, and every gate (tones, volume, context) is open. */
  private allowed(): boolean {
    return (
      !this.blocked()
      && this.opts.campaignTones() !== false
      && this.opts.volume() > 0
      && this.opts.sink.audible()
    );
  }

  /**
   * A dial rings for this agent now. Idempotent: while the agent has a ring, sounding or silenced,
   * a second start is nothing (never two tones at once). Behind a gate it is remembered silent,
   * for {@link recheck}; on predictive or during another call it is not a ring of theirs at all.
   */
  private start(what: string, attemptId: string | null): void {
    if (this.want !== null) return;
    if (this.blocked()) return;
    this.want = { attemptId, what, logged: false };
    if (this.allowed()) this.tick();
  }

  /** One cycle, after the gates are read again: a gate shut mid-ring silences it (and keeps it). */
  private tick(): void {
    this.cycle = null;
    const want = this.want;
    if (want === null || this.blocked()) {
      this.stop();
      return;
    }
    if (!this.allowed()) {
      this.silence();
      return;
    }
    this.playing = true;
    // One line per early-bound call, beside its connect line, at its first sound. A hidden dial's
    // ring is not logged: one per dial would push everything else out of the diagnostics ring
    // within a shift, as the `dial_activity` frame itself is not logged.
    if (want.attemptId !== null && !want.logged) {
      want.logged = true;
      this.opts.log?.('ringback:start', want.what);
    }
    this.opts.sink.ring((STATION_RINGBACK_PEAK * this.opts.volume()) / 100);
    this.cycle = this.timer.set(() => this.tick(), RINGBACK_CYCLE_MS);
  }

  /** A gate: no sound and no cycle, the ring itself kept in {@link want}. */
  private silence(): void {
    if (this.cycle !== null) this.timer.clear(this.cycle);
    this.cycle = null;
    if (!this.playing) return;
    this.playing = false;
    this.opts.sink.stop();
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
      // Every burst still scheduled goes, each gain held where it is now (a bare cancel inside a
      // falling ramp would jump the envelope back to its last set point, which clicks), then a
      // short ramp down on the master.
      holdAt(graph.envelope.gain, now);
      holdAt(graph.master.gain, now);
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

/**
 * Cancel what is scheduled on `param` from `at` and hold its value there: `cancelAndHoldAtTime`
 * where the browser has it (not Firefox), else the value read now, set at `at`.
 */
function holdAt(param: AudioParam, at: number): void {
  const hold = (param as Partial<Pick<AudioParam, 'cancelAndHoldAtTime'>>).cancelAndHoldAtTime;
  if (typeof hold === 'function') {
    hold.call(param, at);
    return;
  }
  const value = param.value;
  param.cancelScheduledValues(at);
  param.setValueAtTime(value, at);
}

/**
 * The ring's graph: two oscillators → envelope → master → `destination`. Each node is kept as it
 * is made, so a throw part way (a context closed under us) takes apart what was already started
 * or connected instead of leaving it sounding or attached.
 */
function openGraph(ctx: RingbackAudioContextLike): RingGraph {
  const made: AudioNode[] = [];
  const started: OscillatorNode[] = [];
  try {
    const now = ctx.currentTime;
    const master = ctx.createGain();
    made.push(master);
    master.gain.setValueAtTime(1, now);
    master.connect(ctx.destination);
    const envelope = ctx.createGain();
    made.push(envelope);
    envelope.gain.setValueAtTime(0, now);
    envelope.connect(master);
    const oscillators = RINGBACK_FREQUENCIES_HZ.map((hz) => {
      const osc = ctx.createOscillator();
      made.push(osc);
      osc.type = 'sine';
      osc.frequency.setValueAtTime(hz, now);
      osc.connect(envelope);
      osc.start(now);
      started.push(osc);
      return osc;
    });
    return { oscillators, envelope, master };
  } catch (err) {
    for (const osc of started) {
      try {
        osc.stop();
      } catch {
        // Already stopped.
      }
    }
    for (const node of made) {
      try {
        node.disconnect();
      } catch {
        // Never connected.
      }
    }
    throw err;
  }
}
