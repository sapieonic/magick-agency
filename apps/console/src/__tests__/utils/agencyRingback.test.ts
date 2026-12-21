import { describe, it, expect, beforeEach } from 'vitest';
import {
  RINGBACK_AFTER_RESERVED_MS,
  RINGBACK_STOP_FADE_S,
  STATION_RINGBACK_PEAK,
  StationRingback,
  WebAudioRingbackSink,
  cueLengthMs,
  type RingbackReadyState,
} from '../../utils/agencyRingback';
import { CUE_LEAD_S, CUE_SPECS, CueDispatcher, GET_READY_HOLD_MS, type CueTimer } from '../../utils/agencyCues';
import {
  RINGBACK_CADENCE_S,
  RINGBACK_CYCLE_MS,
  RINGBACK_FREQUENCIES_HZ,
  RINGBACK_PEAK,
} from '../../utils/softphone/ringback';

/**
 * The station's ringback (AS25): which frames start it and stop it, and that it never sounds two
 * at once, never on predictive, a rehydrate, tones off or volume 0, and never under connect. The
 * sink and the timer are fakes driven by hand, so every rule is a call log, not an audio capture.
 */

/** A timer moved by hand: `advance(ms)` runs what is due, in order, including what that schedules. */
class ManualTimer implements CueTimer {
  now = 0;
  private seq = 0;
  private readonly due = new Map<number, { at: number; fn: () => void }>();
  set = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.due.set(id, { at: this.now + ms, fn });
    return id;
  };
  clear = (handle: unknown): void => {
    this.due.delete(handle as number);
  };
  get pending(): number {
    return this.due.size;
  }
  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.due) if (entry[1].at <= until && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      this.due.delete(next[0]);
      this.now = next[1].at;
      next[1].fn();
    }
    this.now = until;
  }
}

interface Rig {
  ringback: StationRingback;
  timer: ManualTimer;
  /** Everything the sinks were asked, in order: `ring@peak`, `stop`, and the cues' `cue:<name>`. */
  calls: string[];
  set: (s: Partial<{ volume: number; tones: boolean; audible: boolean }>) => void;
  logs: string[];
}

function rig(): Rig {
  const state = { volume: 100, tones: true, audible: true };
  const calls: string[] = [];
  const logs: string[] = [];
  const timer = new ManualTimer();
  const ringback = new StationRingback({
    sink: {
      audible: () => state.audible,
      ring: (peak) => calls.push(`ring@${peak.toFixed(3)}`),
      stop: () => calls.push('stop'),
    },
    volume: () => state.volume,
    campaignTones: () => state.tones,
    log: (event, detail) => logs.push(`${event} ${detail}`),
    timer,
  });
  return { ringback, timer, calls, logs, set: (s) => Object.assign(state, s) };
}

const READY: RingbackReadyState = { activeAttempt: false, dialActivity: false, dialRinging: false, predictive: false, available: true };
const rings = (calls: string[]) => calls.filter((c) => c.startsWith('ring')).length;
const FULL = `ring@${STATION_RINGBACK_PEAK.toFixed(3)}`;

describe('StationRingback — the tone', () => {
  it('is the soft phone’s pair and cadence, a little softer', () => {
    expect(RINGBACK_FREQUENCIES_HZ).toEqual([400, 450]);
    expect(RINGBACK_CADENCE_S).toEqual([0.4, 0.2, 0.4, 2.0]);
    expect(STATION_RINGBACK_PEAK).toBeLessThan(RINGBACK_PEAK);
    // Two sines at this peak sit under connect's one (≈0.1 RMS), so connect is the louder.
    expect(STATION_RINGBACK_PEAK).toBeLessThanOrEqual(0.08 + 1e-9);
  });

  it('fades out before the connect cue’s first tone begins: never under connect', () => {
    // `bridged` stops the ring and schedules connect in one task: connect starts CUE_LEAD_S later.
    expect(RINGBACK_STOP_FADE_S).toBeGreaterThan(0);
    expect(RINGBACK_STOP_FADE_S).toBeLessThan(CUE_LEAD_S);
  });

  it('starts after the hold and the knocks, as the cue sink schedules them', () => {
    // 5 ms lead, three knocks of 8 + 55 + 25 ms, two gaps of 60 ms.
    expect(cueLengthMs(CUE_SPECS.get_ready)).toBe(389);
    expect(RINGBACK_AFTER_RESERVED_MS).toBeGreaterThan(GET_READY_HOLD_MS + cueLengthMs(CUE_SPECS.get_ready));
  });
});

describe('StationRingback — late binding (dial_activity)', () => {
  let r: Rig;
  beforeEach(() => {
    r = rig();
    r.ringback.onReady(READY);
  });

  it('rings on ringing:true and stops on ringing:false', () => {
    r.ringback.onDialActivity(true, true);
    expect(r.calls).toEqual([FULL]);
    expect(r.ringback.ringing).toBe(true);
    r.ringback.onDialActivity(false, true);
    expect(r.calls).toEqual([FULL, 'stop']);
    expect(r.ringback.ringing).toBe(false);
    // The cycle is gone with it.
    r.timer.advance(RINGBACK_CYCLE_MS * 3);
    expect(rings(r.calls)).toBe(1);
  });

  it('rings once per cycle while the dial rings, and logs nothing per dial', () => {
    r.ringback.onDialActivity(true, true);
    r.timer.advance(RINGBACK_CYCLE_MS * 3);
    expect(rings(r.calls)).toBe(4);
    // A hidden dial's ring is not logged: one per dial would flood the 200-entry diagnostics ring.
    expect(r.logs).toEqual([]);
  });

  it('a repeated ringing:true is nothing: never two tones at once', () => {
    r.ringback.onDialActivity(true, true);
    r.ringback.onDialActivity(true, true);
    r.ringback.onReady({ ...READY, dialRinging: true });
    expect(r.calls).toEqual([FULL]);
    r.timer.advance(RINGBACK_CYCLE_MS);
    expect(r.calls).toEqual([FULL, FULL]);
    expect(r.timer.pending).toBe(1);
  });

  it('consecutive dials: stop, then a fresh cycle 0.3–2 s later, one tone at a time', () => {
    for (const gap of [300, 2000]) {
      r.calls.length = 0;
      r.ringback.onDialActivity(true, true);
      r.timer.advance(1000);
      r.ringback.onDialActivity(false, true);
      r.timer.advance(gap);
      r.ringback.onDialActivity(true, true);
      expect(r.calls).toEqual([FULL, 'stop', FULL]);
      expect(r.timer.pending).toBe(1);
      r.ringback.onDialActivity(false, true);
    }
  });

  it('rings only for an agent waiting for a call', () => {
    r.ringback.onDialActivity(true, false);
    expect(r.calls).toEqual([]);
  });

  it('reserved after the hidden dial is its answer: stops, and rings no more', () => {
    r.ringback.onDialActivity(true, true);
    r.ringback.onReserved('att-1');
    expect(r.calls).toEqual([FULL, 'stop']);
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS * 2);
    expect(r.calls).toEqual([FULL, 'stop']);
  });

  it('reserved after a hidden dial the agent could not hear is still its answer', () => {
    r.set({ volume: 0 });
    r.ringback.onDialActivity(true, true);
    r.set({ volume: 100 });
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 10);
    expect(r.calls).toEqual([]);
  });

  it('any bridged stops it: audio to this agent is starting', () => {
    r.ringback.onDialActivity(true, true);
    r.ringback.onBridged();
    expect(r.calls).toEqual([FULL, 'stop']);
  });

  it('a released for some attempt does not stop a hidden dial’s ring (it has no attempt)', () => {
    r.ringback.onDialActivity(true, true);
    r.ringback.onReleased('att-old');
    expect(r.calls).toEqual([FULL]);
    expect(r.ringback.ringing).toBe(true);
  });

  it('a late-bound dial never announced: once any dial_activity was seen, reserved arms no ring', () => {
    // The hidden dial before ended unanswered; this one was answered before the server announced it.
    r.ringback.onDialActivity(true, true);
    r.ringback.onDialActivity(false, true);
    r.ringback.onReserved('att-2');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS);
    expect(r.calls).toEqual([FULL, 'stop']);
  });
});

describe('StationRingback — never', () => {
  it('on a predictive campaign, from ready or from the mode', () => {
    const r = rig();
    r.ringback.onReady({ ...READY, predictive: true, dialRinging: true });
    r.ringback.onDialActivity(true, true);
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 10);
    expect(r.calls).toEqual([]);

    // Power again (campaign_state): it may ring; predictive again stops it.
    r.ringback.setPredictive(false);
    r.ringback.onDialActivity(true, true);
    expect(r.calls).toEqual([FULL]);
    r.ringback.setPredictive(true);
    expect(r.calls).toEqual([FULL, 'stop']);
    r.ringback.onDialActivity(true, true);
    expect(r.calls).toEqual([FULL, 'stop']);
  });

  it('on a rehydrate: ready with an active attempt stops it and never starts one', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.ringback.onReady({ ...READY, activeAttempt: true, dialRinging: true });
    expect(r.calls).toEqual([FULL, 'stop']);
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS);
    expect(r.calls).toEqual([FULL, 'stop']);
  });

  it('a rehydrate inside the early-binding hold drops the ring waiting for the knocks', () => {
    const r = rig();
    r.ringback.onReady(READY);
    r.ringback.onReserved('att-1');
    r.ringback.onReady({ ...READY, activeAttempt: true });
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 10);
    expect(r.calls).toEqual([]);
  });

  it('with the campaign’s call tones off (AS24)', () => {
    const r = rig();
    r.set({ tones: false });
    r.ringback.onDialActivity(true, true);
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 10);
    expect(r.calls).toEqual([]);
  });

  it('at volume 0', () => {
    const r = rig();
    r.set({ volume: 0 });
    r.ringback.onDialActivity(true, true);
    expect(r.calls).toEqual([]);
  });

  it('into a context that is not running', () => {
    const r = rig();
    r.set({ audible: false });
    r.ringback.onDialActivity(true, true);
    expect(r.calls).toEqual([]);
  });

  it('a ring held for the knocks after dispose', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.ringback.dispose();
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 10);
    expect(r.calls).toEqual([]);
  });

  it('while an inbound or soft-phone call is live, and stops one sounding', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.ringback.setOtherCall(true);
    expect(r.calls).toEqual([FULL, 'stop']);
    r.ringback.onDialActivity(true, true);
    r.ringback.onReady({ ...READY, dialActivity: true, dialRinging: true });
    expect(r.calls).toEqual([FULL, 'stop']);
    r.ringback.setOtherCall(false);
    r.ringback.onDialActivity(true, true);
    expect(r.calls).toEqual([FULL, 'stop', FULL]);
  });

  it('an early-binding ring held for the knocks stays silent if a call went live meanwhile', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.ringback.setOtherCall(true);
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 10);
    expect(r.calls).toEqual([]);
  });

  it('a ready carrying dial_activity marks the station late-bound', () => {
    const r = rig();
    r.ringback.onReady({ ...READY, dialActivity: true });
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 10);
    expect(r.calls).toEqual([]);
  });
});

describe('StationRingback — the agent out of the pool (onLeftPool)', () => {
  it('ends a hidden dial’s ring', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.ringback.onLeftPool();
    expect(r.calls).toEqual([FULL, 'stop']);
  });

  it('does not end an attempt’s ring, nor one held for the knocks: a wrap-up redial rings under a stated wrap-up', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.ringback.onLeftPool();
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
    expect(r.calls).toEqual([FULL]);
    r.ringback.onLeftPool();
    expect(r.calls).toEqual([FULL]);
    r.ringback.onBridged();
    expect(r.calls).toEqual([FULL, 'stop']);
  });
});

describe('StationRingback — a setting changed mid-ring', () => {
  it('volume 0 or tones off stops it on recheck, at once', () => {
    for (const change of [{ volume: 0 }, { tones: false }]) {
      const r = rig();
      r.ringback.onDialActivity(true, true);
      r.set(change);
      r.ringback.recheck();
      expect(r.calls).toEqual([FULL, 'stop']);
      expect(r.timer.pending).toBe(0);
    }
  });

  it('and with no recheck, the next cycle does not sound', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.set({ tones: false });
    r.timer.advance(RINGBACK_CYCLE_MS);
    expect(r.calls).toEqual([FULL, 'stop']);
  });

  it('the volume is read at each cycle', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.set({ volume: 50 });
    r.timer.advance(RINGBACK_CYCLE_MS);
    expect(r.calls).toEqual([FULL, `ring@${(STATION_RINGBACK_PEAK / 2).toFixed(3)}`]);
  });

  it('dispose stops a ring that is sounding', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.ringback.dispose();
    expect(r.calls).toEqual([FULL, 'stop']);
    expect(r.timer.pending).toBe(0);
  });

  it('dispose latches nothing: StrictMode cleans up and re-runs the effect on the same instance', () => {
    const r = rig();
    r.ringback.dispose();
    r.ringback.onDialActivity(true, true);
    expect(r.calls).toEqual([FULL]);
  });
});

/**
 * QA, 21 Dec 2026: "when the call volume is set to 0, the sound stops. Even after increasing the
 * volume again, the sound is not coming back." A gate (volume, the campaign's tones, a context not
 * running) silences the ring and keeps the dial it rings for; the gate opening while that dial
 * still rings resumes it at once. An end (the dial's own, or the agent's) still forgets it.
 */
describe('StationRingback — a gate opened again while the dial still rings', () => {
  const HALF = `ring@${(STATION_RINGBACK_PEAK / 2).toFixed(3)}`;

  it('late binding: volume 0 then raised mid-ring rings again at once, at the new volume', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.set({ volume: 0 });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL, 'stop']);
    expect(r.ringback.ringing).toBe(false);
    r.set({ volume: 50 });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL, 'stop', HALF]);
    expect(r.ringback.ringing).toBe(true);
    // And keeps its cadence from there.
    r.timer.advance(RINGBACK_CYCLE_MS);
    expect(r.calls).toEqual([FULL, 'stop', HALF, HALF]);
    // The dial's own end still ends it.
    r.ringback.onDialActivity(false, true);
    expect(r.calls).toEqual([FULL, 'stop', HALF, HALF, 'stop']);
    expect(r.timer.pending).toBe(0);
  });

  it('late binding: a dial that began ringing at volume 0 rings once the volume is raised', () => {
    const r = rig();
    r.set({ volume: 0 });
    r.ringback.onDialActivity(true, true);
    expect(r.calls).toEqual([]);
    r.set({ volume: 100 });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL]);
  });

  it('a cycle that found the gate shut keeps the dial too', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.set({ volume: 0 });
    r.timer.advance(RINGBACK_CYCLE_MS);
    expect(r.calls).toEqual([FULL, 'stop']);
    expect(r.timer.pending).toBe(0);
    r.set({ volume: 100 });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL, 'stop', FULL]);
  });

  it('early binding: volume 0 then raised mid-ring rings again for that attempt, until its bridged', () => {
    const r = rig();
    r.ringback.onReady(READY);
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
    r.set({ volume: 0 });
    r.ringback.recheck();
    r.set({ volume: 50 });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL, 'stop', HALF]);
    // One diagnostics line per call, not one per resume.
    r.set({ volume: 0 });
    r.ringback.recheck();
    r.set({ volume: 50 });
    r.ringback.recheck();
    expect(r.logs).toEqual(['ringback:start attempt=att-1']);
    expect(r.calls).toEqual([FULL, 'stop', HALF, 'stop', HALF]);
    r.ringback.onBridged();
    expect(r.calls).toEqual([FULL, 'stop', HALF, 'stop', HALF, 'stop']);
    r.ringback.recheck();
    r.timer.advance(RINGBACK_CYCLE_MS * 2);
    expect(r.calls).toEqual([FULL, 'stop', HALF, 'stop', HALF, 'stop']);
  });

  it('early binding: muted through the knocks, the ring sounds once the volume is raised', () => {
    const r = rig();
    r.set({ volume: 0 });
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 500);
    expect(r.calls).toEqual([]);
    r.set({ volume: 100 });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL]);
    expect(r.logs).toEqual(['ringback:start attempt=att-1']);
    r.ringback.onReleased('att-1');
    expect(r.calls).toEqual([FULL, 'stop']);
  });

  it('the campaign’s call tones off then on mid-ring', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.set({ tones: false });
    r.ringback.recheck();
    r.set({ tones: true });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL, 'stop', FULL]);
  });

  it('a context suspended then running again mid-ring', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.set({ audible: false });
    r.ringback.recheck();
    r.set({ audible: true });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL, 'stop', FULL]);
  });

  it('a recheck with the gate open while ringing is nothing: never two tones at once', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.ringback.recheck();
    r.ringback.recheck();
    r.ringback.onDialActivity(true, true);
    expect(r.calls).toEqual([FULL]);
    expect(r.timer.pending).toBe(1);
  });

  it('a stale released for another attempt does not forget a silenced attempt’s ring', () => {
    const r = rig();
    r.ringback.onReserved('att-2');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
    r.set({ volume: 0 });
    r.ringback.recheck();
    r.ringback.onReleased('att-1');
    r.set({ volume: 100 });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL, 'stop', FULL]);
  });

  it('a wrap-up redial’s silenced ring survives onLeftPool, as a sounding one does', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
    r.set({ volume: 0 });
    r.ringback.recheck();
    r.ringback.onLeftPool();
    r.set({ volume: 100 });
    r.ringback.recheck();
    expect(r.calls).toEqual([FULL, 'stop', FULL]);
  });

  describe('every end still ends it for good: silenced, then the end, then the gate opens', () => {
    const lateEnds: Array<[string, (rb: StationRingback) => void]> = [
      ['dial_activity ringing:false', (rb) => rb.onDialActivity(false, true)],
      ['dial_activity while not available', (rb) => rb.onDialActivity(true, false)],
      ['reserved on a late-bound station', (rb) => rb.onReserved('att-9')],
      ['bridged', (rb) => rb.onBridged()],
      ['leaving the pool', (rb) => rb.onLeftPool()],
      ['an inbound or soft-phone call', (rb) => rb.setOtherCall(true)],
      ['predictive', (rb) => rb.setPredictive(true)],
      ['ready with an active attempt', (rb) => rb.onReady({ ...READY, activeAttempt: true, dialActivity: true })],
      ['ready stating no ringing dial', (rb) => rb.onReady({ ...READY, dialActivity: true })],
      ['stop (socket closed, off duty)', (rb) => rb.stop()],
      ['dispose', (rb) => rb.dispose()],
    ];
    for (const [name, end] of lateEnds) {
      it(`late binding: ${name}`, () => {
        const r = rig();
        r.ringback.onDialActivity(true, true);
        r.set({ volume: 0 });
        r.ringback.recheck();
        end(r.ringback);
        r.set({ volume: 100 });
        r.ringback.recheck();
        r.ringback.setOtherCall(false);
        r.ringback.recheck();
        r.timer.advance(RINGBACK_CYCLE_MS * 2);
        expect(r.calls).toEqual([FULL, 'stop']);
        expect(r.ringback.ringing).toBe(false);
      });
    }

    const earlyEnds: Array<[string, (rb: StationRingback) => void]> = [
      ['bridged', (rb) => rb.onBridged()],
      ['released for that attempt', (rb) => rb.onReleased('att-1')],
      ['an inbound or soft-phone call', (rb) => rb.setOtherCall(true)],
      ['predictive', (rb) => rb.setPredictive(true)],
      ['ready with an active attempt', (rb) => rb.onReady({ ...READY, activeAttempt: true })],
      ['stop', (rb) => rb.stop()],
      ['dispose', (rb) => rb.dispose()],
    ];
    for (const [name, end] of earlyEnds) {
      it(`early binding: ${name}`, () => {
        const r = rig();
        r.ringback.onReserved('att-1');
        r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
        r.set({ volume: 0 });
        r.ringback.recheck();
        end(r.ringback);
        r.set({ volume: 100 });
        r.ringback.recheck();
        r.timer.advance(RINGBACK_CYCLE_MS * 2);
        expect(r.calls).toEqual([FULL, 'stop']);
      });
    }

    it('early binding: an end inside the knocks while muted', () => {
      const r = rig();
      r.set({ volume: 0 });
      r.ringback.onReserved('att-1');
      r.timer.advance(RINGBACK_AFTER_RESERVED_MS - 50);
      r.ringback.onBridged();
      r.timer.advance(100);
      r.set({ volume: 100 });
      r.ringback.recheck();
      r.timer.advance(RINGBACK_CYCLE_MS);
      expect(r.calls).toEqual([]);
      expect(r.timer.pending).toBe(0);
    });

    it('early binding: muted through the knocks, then the ring silenced by its end', () => {
      const r = rig();
      r.set({ volume: 0 });
      r.ringback.onReserved('att-1');
      r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 10);
      r.ringback.onBridged();
      r.set({ volume: 100 });
      r.ringback.recheck();
      expect(r.calls).toEqual([]);
    });
  });

  it('a ready that states predictive ends a ring the agent had: switched back to power, nothing rings', () => {
    const r = rig();
    r.ringback.onDialActivity(true, true);
    r.ringback.onReady({ ...READY, dialActivity: true, dialRinging: true, predictive: true });
    expect(r.calls).toEqual([FULL, 'stop']);
    r.ringback.recheck();
    r.ringback.setPredictive(false);
    r.set({ volume: 50 });
    r.ringback.recheck();
    r.timer.advance(RINGBACK_CYCLE_MS * 2);
    expect(r.calls).toEqual([FULL, 'stop']);
    expect(r.ringback.ringing).toBe(false);
  });

  it('a dial that began ringing during another call does not ring when that call ends', () => {
    const r = rig();
    r.ringback.setOtherCall(true);
    r.ringback.onDialActivity(true, true);
    r.ringback.setOtherCall(false);
    r.ringback.recheck();
    expect(r.calls).toEqual([]);
  });
});

describe('StationRingback — early binding (reserved seconds before bridged)', () => {
  it('rings after the knocks, until bridged', () => {
    const r = rig();
    r.ringback.onReady(READY);
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS - 1);
    expect(r.calls).toEqual([]);
    r.timer.advance(1);
    expect(r.calls).toEqual([FULL]);
    expect(r.logs).toEqual(['ringback:start attempt=att-1']);
    r.timer.advance(RINGBACK_CYCLE_MS);
    r.ringback.onBridged();
    expect(r.calls).toEqual([FULL, FULL, 'stop']);
  });

  it('released (no answer) stops it', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
    r.ringback.onReleased('att-1');
    expect(r.calls).toEqual([FULL, 'stop']);
  });

  it('a stale released for another attempt stops neither the ring nor the ring held for the knocks', () => {
    const r = rig();
    r.ringback.onReserved('att-2');
    r.ringback.onReleased('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
    expect(r.calls).toEqual([FULL]);
    r.ringback.onReleased('att-1');
    expect(r.calls).toEqual([FULL]);
    r.ringback.onReleased('att-2');
    expect(r.calls).toEqual([FULL, 'stop']);
  });

  it('released for the attempt inside the hold drops the ring held for the knocks', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.timer.advance(100);
    r.ringback.onReleased('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
    expect(r.calls).toEqual([]);
  });

  it('a bridged inside the hold cancels the ring with the knocks', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.timer.advance(GET_READY_HOLD_MS - 1);
    r.ringback.onBridged();
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + RINGBACK_CYCLE_MS);
    expect(r.calls).toEqual([]);
    expect(r.timer.pending).toBe(0);
  });

  it('a bridged after the knocks but before the ring also cancels it', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS - 50);
    r.ringback.onBridged();
    r.timer.advance(100);
    expect(r.calls).toEqual([]);
  });

  it('a stop (a break, the socket gone, an inbound offer) drops the held ring', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.ringback.stop();
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS + 10);
    expect(r.calls).toEqual([]);
  });

  it('a second reserved replaces the first: one ring, for the newer attempt', () => {
    const r = rig();
    r.ringback.onReserved('att-1');
    r.timer.advance(100);
    r.ringback.onReserved('att-2');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
    expect(r.calls).toEqual([FULL]);
    expect(r.logs).toEqual(['ringback:start attempt=att-2']);
  });
});

describe('StationRingback beside the cues: bridged stops the ring before connect plays', () => {
  it('in the order the station hook calls them', () => {
    const r = rig();
    const dispatcher = new CueDispatcher({
      sink: { audible: () => true, play: (cue) => r.calls.push(`cue:${cue}`) },
      volume: () => 100,
      escalated: () => false,
      now: () => 0,
      log: () => undefined,
      timer: r.timer,
    });
    r.ringback.onReserved('att-1');
    dispatcher.onReserved('att-1');
    r.timer.advance(RINGBACK_AFTER_RESERVED_MS);
    expect(r.calls).toEqual(['cue:get_ready', FULL]);
    r.ringback.onBridged();
    dispatcher.onBridged('att-1', 0);
    expect(r.calls).toEqual(['cue:get_ready', FULL, 'stop', 'cue:connect']);
  });
});

describe('WebAudioRingbackSink', () => {
  interface Param {
    events: string[];
    value: number;
    setValueAtTime: (v: number, t: number) => void;
    linearRampToValueAtTime: (v: number, t: number) => void;
    cancelScheduledValues: (t: number) => void;
    cancelAndHoldAtTime?: (t: number) => void;
  }
  const param = (hold: boolean): Param => {
    const p: Param = {
      events: [],
      value: 0,
      setValueAtTime: (v, t) => p.events.push(`set ${v}@${t}`),
      linearRampToValueAtTime: (v, t) => p.events.push(`ramp ${v}@${t}`),
      cancelScheduledValues: (t) => p.events.push(`cancel@${t}`),
    };
    if (hold) p.cancelAndHoldAtTime = (t) => p.events.push(`hold@${t}`);
    return p;
  };
  function fakeContext(
    state: AudioContextState = 'running',
    { hold = false, failOscillator = 0 }: { hold?: boolean; failOscillator?: number } = {},
  ) {
    const started: number[] = [];
    const destination = { name: 'destination' } as unknown as AudioNode;
    const oscillators: Array<{ hz: number; stoppedAt: number | null; to: unknown; node: OscillatorNode }> = [];
    const gains: Array<{ gain: Param; to: unknown }> = [];
    const disconnected: string[] = [];
    const ctx = {
      state,
      currentTime: 10,
      destination,
      createOscillator: () => {
        if (failOscillator > 0 && oscillators.length + 1 === failOscillator) throw new Error('context closed');
        const rec = { hz: 0, stoppedAt: null as number | null, to: null as unknown, node: null as unknown as OscillatorNode };
        oscillators.push(rec);
        rec.node = {
          type: 'sine',
          frequency: { setValueAtTime: (hz: number) => { rec.hz = hz; } },
          connect: (node: unknown) => { rec.to = node; },
          disconnect: () => disconnected.push(`osc ${rec.hz}`),
          start: () => { started.push(rec.hz); },
          stop: (t?: number) => { rec.stoppedAt = t ?? -1; },
          onended: null,
        } as unknown as OscillatorNode;
        return rec.node;
      },
      createGain: () => {
        const rec = { gain: param(hold), to: null as unknown };
        const index = gains.length;
        gains.push(rec);
        return {
          gain: rec.gain,
          connect: (node: unknown) => { rec.to = node; },
          disconnect: () => disconnected.push(`gain ${index}`),
        } as unknown as GainNode;
      },
    };
    return { ctx, oscillators, gains, destination, disconnected, started };
  }

  it('plays the pair into the cue context’s destination, and stops with a short fade', () => {
    const { ctx, oscillators, gains, destination } = fakeContext();
    const sink = new WebAudioRingbackSink(() => ctx);
    sink.ring(0.08);
    expect(oscillators.map((o) => o.hz)).toEqual([400, 450]);
    const [master, envelope] = gains;
    expect(master!.to).toBe(destination);
    expect(envelope!.to).not.toBe(destination);
    // A second cycle reuses the tone: never two pairs at once.
    sink.ring(0.08);
    expect(oscillators).toHaveLength(2);
    sink.stop();
    expect(oscillators.every((o) => o.stoppedAt !== null && o.stoppedAt - 10 <= 0.015)).toBe(true);
    // No `cancelAndHoldAtTime` (Firefox): cancel, then hold the value read now.
    expect(envelope!.gain.events.slice(-2)).toEqual(['cancel@10', 'set 0@10']);
    expect(master!.gain.events.at(-1)).toBe(`ramp 0@${10 + RINGBACK_STOP_FADE_S}`);
    // A new ring after the stop is a fresh pair.
    sink.ring(0.08);
    expect(oscillators).toHaveLength(4);
  });

  it('holds the envelope where it is with cancelAndHoldAtTime: no jump back to full mid-ramp', () => {
    const { ctx, gains } = fakeContext('running', { hold: true });
    const sink = new WebAudioRingbackSink(() => ctx);
    sink.ring(0.08);
    sink.stop();
    const [master, envelope] = gains;
    expect(envelope!.gain.events.at(-1)).toBe('hold@10');
    expect(envelope!.gain.events).not.toContain('cancel@10');
    expect(master!.gain.events.slice(-2)).toEqual(['hold@10', `ramp 0@${10 + RINGBACK_STOP_FADE_S}`]);
  });

  it('a graph that fails part way is taken apart, and the ring does not throw', () => {
    const made = fakeContext('running', { failOscillator: 2 });
    const sink = new WebAudioRingbackSink(() => made.ctx);
    expect(() => sink.ring(0.08)).not.toThrow();
    // The first oscillator was started and connected, the second never made: both gains and it go.
    expect(made.started).toEqual([400]);
    expect(made.oscillators[0]!.stoppedAt).not.toBeNull();
    expect(new Set(made.disconnected)).toEqual(new Set(['osc 400', 'gain 0', 'gain 1']));
    // Nothing is held: a stop has nothing to fade.
    sink.stop();
    expect(made.gains.every((g) => g.gain.events.every((e) => !e.startsWith('ramp')))).toBe(true);
  });

  it('takes the stopped graph apart once its fade has played', () => {
    const { ctx, oscillators, disconnected } = fakeContext();
    const sink = new WebAudioRingbackSink(() => ctx);
    sink.ring(0.08);
    sink.stop();
    expect(disconnected).toEqual([]);
    // The browser fires `ended` when the oscillator stops at the end of the fade.
    for (const o of oscillators) o.node.onended?.(new Event('ended'));
    expect(new Set(disconnected)).toEqual(new Set(['osc 400', 'osc 450', 'gain 0', 'gain 1']));
  });

  it('plays nothing into a context that is not running, or none at all', () => {
    const { ctx, oscillators } = fakeContext('suspended');
    const sink = new WebAudioRingbackSink(() => ctx);
    expect(sink.audible()).toBe(false);
    sink.ring(0.08);
    expect(oscillators).toHaveLength(0);
    const none = new WebAudioRingbackSink(() => null);
    expect(none.audible()).toBe(false);
    expect(() => {
      none.ring(0.08);
      none.stop();
    }).not.toThrow();
  });
});
