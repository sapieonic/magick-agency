import { describe, it, expect, vi } from 'vitest';
import {
  RingbackTone,
  RINGBACK_CYCLE_MS,
  RINGBACK_FREQUENCIES_HZ,
  RINGBACK_PEAK,
  type RingbackAudioContext,
} from '../../utils/softphone/ringback';

/** A Web Audio stand-in that records what was scheduled. */
function fakeContext({ hold = false }: { hold?: boolean } = {}) {
  const oscillators: Array<{ hz: number; started: boolean; stopped: boolean }> = [];
  const gains: Array<{ calls: Array<[string, number, number]> }> = [];
  const ctx = {
    state: 'running' as AudioContextState,
    currentTime: 10,
    destination: {} as AudioNode,
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    createOscillator: () => {
      const rec = { hz: 0, started: false, stopped: false };
      oscillators.push(rec);
      return {
        type: 'sine',
        frequency: { setValueAtTime: (v: number) => { rec.hz = v; } },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: () => { rec.started = true; },
        stop: () => { rec.stopped = true; },
      } as unknown as OscillatorNode;
    },
    createGain: () => {
      const rec = { calls: [] as Array<[string, number, number]> };
      gains.push(rec);
      const param: Record<string, unknown> = {
        setValueAtTime: (v: number, t: number) => rec.calls.push(['set', v, t]),
        linearRampToValueAtTime: (v: number, t: number) => rec.calls.push(['ramp', v, t]),
        cancelScheduledValues: (t: number) => rec.calls.push(['cancel', 0, t]),
        // The value now: the double has no clock, so the last value scheduled (every change in
        // these tests lands after the one before it has played).
        get value() {
          const last = rec.calls.filter((c) => c[0] !== 'cancel' && c[0] !== 'hold').at(-1);
          return last ? last[1] : 1;
        },
      };
      if (hold) param.cancelAndHoldAtTime = (t: number) => rec.calls.push(['hold', 0, t]);
      return { gain: param, connect: vi.fn(), disconnect: vi.fn() } as unknown as GainNode;
    },
  };
  return { ctx: ctx as unknown as RingbackAudioContext, oscillators, gains };
}

function timers() {
  const fns: Array<() => void> = [];
  return {
    fns,
    impl: {
      setInterval: (fn: () => void) => { fns.push(fn); return 1 as unknown as ReturnType<typeof setInterval>; },
      clearInterval: vi.fn(),
    },
  };
}

describe('RingbackTone', () => {
  it('rings 400 + 450 Hz, ring-ring, and keeps the cadence on the audio clock', () => {
    const { ctx, oscillators, gains } = fakeContext();
    const t = timers();
    const tone = new RingbackTone(() => ctx, t.impl);
    tone.unlock();
    tone.start();
    expect(tone.playing).toBe(true);
    expect(oscillators.map((o) => o.hz)).toEqual([...RINGBACK_FREQUENCIES_HZ]);
    expect(oscillators.every((o) => o.started)).toBe(true);
    // The envelope: two rings scheduled in the first cycle, each up and down.
    const envelope = gains[1]!;
    const peaks = envelope.calls.filter(([kind, v]) => kind === 'ramp' && v > 0);
    expect(peaks).toHaveLength(2);
    expect(RINGBACK_CYCLE_MS).toBe(3000);
    t.fns[0]!();
    expect(envelope.calls.filter(([kind, v]) => kind === 'ramp' && v > 0)).toHaveLength(4);
  });

  it('is silent when muted, and stops everything on stop', () => {
    const { ctx, oscillators, gains } = fakeContext();
    const t = timers();
    const tone = new RingbackTone(() => ctx, t.impl);
    tone.setMuted(true);
    tone.start();
    const master = gains[0]!;
    expect(master.calls[0]).toEqual(['set', 0, 10]);
    tone.setMuted(false);
    expect(level(master)).toBeCloseTo(0.7);
    tone.stop();
    expect(tone.playing).toBe(false);
    expect(oscillators.every((o) => o.stopped)).toBe(true);
    expect(t.impl.clearInterval).toHaveBeenCalled();
  });

  it('close stops the ring and releases its context; a later ring makes a new one', () => {
    const first = fakeContext();
    const second = fakeContext();
    const contexts = [first.ctx, second.ctx];
    const t = timers();
    const tone = new RingbackTone(() => contexts.shift() ?? null, t.impl);
    tone.unlock();
    tone.start();
    tone.close();
    expect(tone.playing).toBe(false);
    expect(first.oscillators.every((o) => o.stopped)).toBe(true);
    expect(first.ctx.close).toHaveBeenCalledTimes(1);
    tone.start();
    expect(tone.playing).toBe(true);
    expect(second.oscillators).toHaveLength(2);
  });

  it('does nothing without Web Audio', () => {
    const silent = new RingbackTone(() => null, timers().impl);
    silent.start();
    expect(silent.playing).toBe(false);
  });
});

/** The level a gain param is left at: its last scheduled value. */
function level(rec: { calls: Array<[string, number, number]> }): number {
  const last = [...rec.calls].reverse().find(([kind]) => kind !== 'cancel');
  return last ? last[1] : NaN;
}

/** The envelope's highest scheduled value. */
function envelopePeak(rec: { calls: Array<[string, number, number]> }): number {
  return Math.max(...rec.calls.map(([, v]) => v));
}

describe('RingbackTone volume', () => {
  it('a volume set before the ring applies when it starts, on the master gain', () => {
    const { ctx, gains } = fakeContext();
    const tone = new RingbackTone(() => ctx, timers().impl);
    tone.setVolume(40);
    tone.start();
    expect(level(gains[0]!)).toBeCloseTo(0.4);
    // The cadence keeps its full shape whatever the volume.
    expect(envelopePeak(gains[1]!)).toBeCloseTo(RINGBACK_PEAK);
  });

  it('volume 0 is silent, and raising it mid-ring is heard at once at the new level', () => {
    const { ctx, gains } = fakeContext();
    const t = timers();
    const tone = new RingbackTone(() => ctx, t.impl);
    tone.setVolume(0);
    tone.start();
    const master = gains[0]!;
    expect(level(master)).toBe(0);
    // Mid-cycle: no new cycle has been scheduled.
    tone.setVolume(80);
    expect(level(master)).toBeCloseTo(0.8);
    // Held where it is (0), then ramped, not stepped, so the change makes no click; and soon
    // (≤ 20 ms), not at the next cycle.
    expect(master.calls.slice(-3)).toEqual([
      ['cancel', 0, 10],
      ['set', 0, 10],
      ['ramp', 0.8, expect.any(Number)],
    ]);
    const last = master.calls[master.calls.length - 1]!;
    expect(last[2]).toBeGreaterThan(10);
    expect(last[2]).toBeLessThanOrEqual(10.02);
    expect(t.fns).toHaveLength(1);
  });

  it('a change holds the gain where it is with cancelAndHoldAtTime where the browser has it', () => {
    const { ctx, gains } = fakeContext({ hold: true });
    const tone = new RingbackTone(() => ctx, timers().impl);
    tone.setVolume(50);
    tone.start();
    tone.setVolume(20);
    expect(gains[0]!.calls.slice(-2)).toEqual([
      ['hold', 0, 10],
      ['ramp', 0.2, expect.any(Number)],
    ]);
  });

  it('lowering to 0 mid-ring is silent at once', () => {
    const { ctx, gains } = fakeContext();
    const tone = new RingbackTone(() => ctx, timers().impl);
    tone.start();
    expect(level(gains[0]!)).toBeCloseTo(0.7);
    tone.setVolume(0);
    expect(level(gains[0]!)).toBe(0);
    const last = gains[0]!.calls[gains[0]!.calls.length - 1]!;
    expect(last[2]).toBeLessThanOrEqual(10.02);
  });

  it('mute and volume combine: muted stays silent whatever the volume, unmuting restores it', () => {
    const { ctx, gains } = fakeContext();
    const tone = new RingbackTone(() => ctx, timers().impl);
    tone.setVolume(50);
    tone.start();
    const master = gains[0]!;
    tone.setMuted(true);
    expect(level(master)).toBe(0);
    tone.setVolume(90);
    expect(level(master)).toBe(0);
    tone.setMuted(false);
    expect(level(master)).toBeCloseTo(0.9);
  });
});
