import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ESTIMATE_SETTLE_SEC,
  ESTIMATE_WINDOW_SEC,
  FREE_WITHIN_SEC,
  HANDLE_LOOKBACK_SEC,
  MIN_ESTIMATE_SAMPLES,
  buildCampaignFigures,
  estimateCampaign,
  expectedSecondsLeft,
  quantile,
  windowSamples,
  type AttemptTiming,
  type WindowSamples,
} from '../../../src/predictive/estimates';
import { seededRandom } from '../../../src/predictive/seeded-random';

/*
 * Stage 1 of predictive dialling (docs/predictive.md §6): the rolling estimates a running
 * campaign publishes, and the figures builder the go/no-go reads. Pure and deterministic.
 */

const NOW = 1_800_000_000_000;
const SEC = 1000;

/** An attempt dialled `agoSec` before NOW; every other field unset unless given. */
function attempt(agoSec: number, over: Partial<AttemptTiming> = {}): AttemptTiming {
  return {
    dialedAtMs: NOW - agoSec * SEC,
    answeredAtMs: null,
    bridgedAtMs: null,
    endedAtMs: null,
    outcome: null,
    paced: true,
    wrapupStartedAtMs: null,
    wrapupEndedAtMs: null,
    wrapupResolution: null,
    agent: null,
    ...over,
  };
}

/** A dial answered after `ringSec`, never bridged, ended at answer + 1 s. */
function answered(agoSec: number, ringSec: number): AttemptTiming {
  const dialed = NOW - agoSec * SEC;
  return attempt(agoSec, { answeredAtMs: dialed + ringSec * SEC, endedAtMs: dialed + (ringSec + 1) * SEC });
}

/** A dial that rang out after `ringSec`. */
function noAnswer(agoSec: number, ringSec = 30): AttemptTiming {
  return attempt(agoSec, { endedAtMs: NOW - agoSec * SEC + ringSec * SEC, outcome: 'no_answer' });
}

/**
 * A handled call: dialled, answered after 5 s, bridged at once, `talkSec` of talk, then
 * `wrapSec` of wrap-up (null: no wrap-up), freed `freedAgoSec` before NOW.
 */
function handledCall(
  freedAgoSec: number, talkSec: number, wrapSec: number | null,
  over: Partial<AttemptTiming> = {},
): AttemptTiming {
  const freed = NOW - freedAgoSec * SEC;
  const ended = freed - (wrapSec ?? 0) * SEC;
  const bridged = ended - talkSec * SEC;
  const dialed = bridged - 5 * SEC;
  return {
    dialedAtMs: dialed,
    answeredAtMs: bridged,
    bridgedAtMs: bridged,
    endedAtMs: ended,
    outcome: 'connected',
    wrapupStartedAtMs: wrapSec === null ? null : ended,
    wrapupEndedAtMs: wrapSec === null ? null : freed,
    wrapupResolution: wrapSec === null ? null : 'disposition_submitted',
    agent: null,
    paced: true,
    ...over,
  };
}

function samples(over: Partial<WindowSamples> = {}): WindowSamples {
  return {
    resolvedDials: 0, answeredDials: 0, unresolvedDials: 0,
    timeToAnswerSec: [], handleSec: [], wrapupSec: [], ...over,
  };
}

describe('estimates.ts is a leaf', () => {
  it('imports only the figures types, and reads no clock', () => {
    const file = join(dirname(fileURLToPath(import.meta.url)), '../../../src/predictive/estimates.ts');
    const source = readFileSync(file, 'utf8');
    const specifiers = [...source.matchAll(/^\s*(?:import|export)[^'"]*from\s+'([^']+)'/gm)].map((m) => m[1]);
    expect(specifiers).toEqual(['./figures']);
    expect(source).not.toMatch(/\bDate\.now\(|new Date\(|process\.|fetch\(/);
  });
});

describe('windowSamples: the dial half', () => {
  it('is empty for no rows', () => {
    expect(windowSamples([], NOW)).toEqual(samples());
  });

  it('counts answered and rang-out dials, with the seconds from dial to answer', () => {
    const w = windowSamples([answered(200, 7), answered(300, 12), noAnswer(400)], NOW);
    expect(w.resolvedDials).toBe(3);
    expect(w.answeredDials).toBe(2);
    expect(w.unresolvedDials).toBe(0);
    expect(w.timeToAnswerSec).toEqual([7, 12]);
  });

  it('leaves out every dial younger than the settle, answered or not', () => {
    // A ringing dial is not yet a non-answer, and an answered one this young would bias the
    // probability up (answers resolve fast, no-answers ring out): both are left out.
    const young = ESTIMATE_SETTLE_SEC - 1;
    const w = windowSamples([answered(young, 3), attempt(young), noAnswer(ESTIMATE_SETTLE_SEC, 1)], NOW);
    expect(w).toMatchObject({ resolvedDials: 1, answeredDials: 0, unresolvedDials: 0 });
  });

  it('counts a dial older than the settle and still ringing as unresolved, in neither term', () => {
    const w = windowSamples([attempt(ESTIMATE_SETTLE_SEC + 10, { outcome: null }), answered(200, 5)], NOW);
    expect(w).toMatchObject({ resolvedDials: 1, answeredDials: 1, unresolvedDials: 1 });
  });

  it('leaves out dials older than the window, and rows never dialled', () => {
    const w = windowSamples([
      answered(ESTIMATE_WINDOW_SEC, 5), // on the boundary: out
      answered(ESTIMATE_WINDOW_SEC - 1, 5), // in
      attempt(0, { dialedAtMs: null }),
    ], NOW);
    expect(w.resolvedDials).toBe(1);
  });

  it('never yields a negative time to answer (a clock step)', () => {
    const row = attempt(200, { answeredAtMs: NOW - 201 * SEC, endedAtMs: NOW - 100 * SEC });
    expect(windowSamples([row], NOW).timeToAnswerSec).toEqual([0]);
  });
});

describe('windowSamples: the handle half', () => {
  it('takes talk (end − bridge) plus measured wrap-up, by when the agent was freed', () => {
    const w = windowSamples([handledCall(30, 120, 20), handledCall(ESTIMATE_WINDOW_SEC - 1, 60, 10)], NOW);
    expect(w.handleSec).toEqual([140, 70]);
    expect(w.wrapupSec).toEqual([20, 10]);
  });

  it('counts a call with no wrap-up as wrap-up 0', () => {
    const w = windowSamples([handledCall(30, 90, null)], NOW);
    expect(w.handleSec).toEqual([90]);
    expect(w.wrapupSec).toEqual([0]);
  });

  it('takes a long call dialled before the window when it was freed inside it', () => {
    // Dialled ~25 minutes ago, freed a minute ago: by dial time it would be missing.
    const w = windowSamples([handledCall(60, 1400, 30)], NOW);
    expect(w.handleSec).toEqual([1430]);
    // ...and is not in the dial half.
    expect(w.resolvedDials).toBe(0);
  });

  it('leaves out a call still in wrap-up, still live, freed before the window, or dialled past the lookback', () => {
    const inWrapup = handledCall(30, 60, 10, { wrapupEndedAtMs: null, wrapupResolution: null });
    const live = handledCall(30, 60, null, { endedAtMs: null });
    const old = handledCall(ESTIMATE_WINDOW_SEC, 60, 10);
    const pastLookback = handledCall(30, HANDLE_LOOKBACK_SEC, 0);
    expect(windowSamples([inWrapup, live, old, pastLookback], NOW).handleSec).toEqual([]);
  });

  it('leaves out a wrap-up that does not measure the work, and an orphaned call', () => {
    const forced = handledCall(30, 60, 10, { wrapupResolution: 'forced' });
    const agentLeft = handledCall(30, 60, 10, { wrapupResolution: 'agent_left' });
    const orphaned = handledCall(30, 60, null, { outcome: 'orphaned' });
    const autoReturn = handledCall(30, 60, 10, { wrapupResolution: 'auto_return' });
    const agentReturned = handledCall(30, 60, 10, { wrapupResolution: 'agent_returned' });
    expect(windowSamples([forced, agentLeft, orphaned, autoReturn, agentReturned], NOW).handleSec).toEqual([70, 70]);
  });

  it('leaves out an abandoned call (never bridged)', () => {
    expect(windowSamples([answered(200, 5)], NOW).handleSec).toEqual([]);
  });
});

describe('quantile (nearest rank)', () => {
  it('is null for no samples, and always one of the samples', () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([5], 0.9)).toBe(5);
    expect(quantile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.91)).toBe(10);
  });
});

const ANSWERS = Array.from({ length: MIN_ESTIMATE_SAMPLES }, (_, i) => i + 1); // 1..20
const HANDLES = Array.from({ length: MIN_ESTIMATE_SAMPLES }, (_, i) => (i + 1) * 10); // 10..200

describe('estimateCampaign: answer and ring', () => {
  it('is null below the minimum sample, never 0', () => {
    const e = estimateCampaign(samples({
      resolvedDials: MIN_ESTIMATE_SAMPLES - 1, answeredDials: 0,
      timeToAnswerSec: ANSWERS.slice(1),
    }), []);
    expect(e.answerProbability).toBeNull();
    expect(e.timeToAnswerP50Sec).toBeNull();
    expect(e.timeToAnswerP90Sec).toBeNull();
    expect(e.resolvedDials).toBe(MIN_ESTIMATE_SAMPLES - 1);
  });

  it('is answered over resolved at the minimum, and 0 when truly nobody answered', () => {
    const none = estimateCampaign(samples({ resolvedDials: MIN_ESTIMATE_SAMPLES }), []);
    expect(none.answerProbability).toBe(0);
    const some = estimateCampaign(samples({ resolvedDials: 80, answeredDials: 20, timeToAnswerSec: ANSWERS }), []);
    expect(some.answerProbability).toBe(0.25);
    expect(some.timeToAnswerP50Sec).toBe(10);
    expect(some.timeToAnswerP90Sec).toBe(18);
  });

  it('does not count unresolved dials in the probability', () => {
    const e = estimateCampaign(samples({ resolvedDials: 40, answeredDials: 10, unresolvedDials: 40 }), []);
    expect(e.answerProbability).toBe(0.25);
  });
});

describe('estimateCampaign: handle time', () => {
  it('is mean and p50 at the minimum, null below it', () => {
    const e = estimateCampaign(samples({ handleSec: HANDLES, wrapupSec: HANDLES.map(() => 0) }), []);
    expect(e.handleMeanSec).toBe(105);
    expect(e.handleP50Sec).toBe(100);
    expect(e.handledCalls).toBe(20);
    const few = estimateCampaign(samples({ handleSec: HANDLES.slice(1), wrapupSec: HANDLES.slice(1) }), []);
    expect(few.handleMeanSec).toBeNull();
    expect(few.handleP50Sec).toBeNull();
    expect(few.handledCalls).toBe(19);
  });
});

describe('estimateCampaign: when busy agents become free', () => {
  const window = samples({ handleSec: HANDLES, wrapupSec: HANDLES.map(() => 10) });

  it('with nobody busy: 0 free within the interval (a real 0) and no next-free time', () => {
    const e = estimateCampaign(samples(), []);
    expect(e.busyAgents).toBe(0);
    expect(e.agentsFreeWithinSec).toBe(0);
    expect(e.nextFreeSec).toBeNull();
  });

  it('with busy agents and too few handled calls: null, never 0', () => {
    const e = estimateCampaign(samples({ handleSec: [60], wrapupSec: [0] }), [{ phase: 'call', elapsedSec: 0 }]);
    expect(e.busyAgents).toBe(1);
    expect(e.agentsFreeWithinSec).toBeNull();
    expect(e.nextFreeSec).toBeNull();
  });

  it('conditions an agent on a call on its TALK being longer than e, not its talk + wrap-up', () => {
    // Ten calls of 10 s talk + 100 s wrap-up and ten of 200 s talk + no wrap-up. 50 s into a call,
    // the agent cannot be one of the first ten (it would be in wrap-up), so the time left is 150 s;
    // conditioning on talk + wrap-up > 50 would mix in the first ten and read 105 s.
    const handles = [...Array(10).fill(110), ...Array(10).fill(200)];
    const wraps = [...Array(10).fill(100), ...Array(10).fill(0)];
    expect(expectedSecondsLeft({ phase: 'call', elapsedSec: 50 }, handles, wraps)).toBe(150);
    // 5 s in, both kinds are still possible: (105 + 195) / 2.
    expect(expectedSecondsLeft({ phase: 'call', elapsedSec: 5 }, handles, wraps)).toBe(150);
    // In wrap-up 50 s: only the 100 s wrap-ups are still running.
    expect(expectedSecondsLeft({ phase: 'wrapup', elapsedSec: 50 }, handles, wraps)).toBe(50);
  });

  it('draws an agent on a call from the residual E[H − e | talk > e]', () => {
    // No wrap-ups: talk is the handle. e = 150: the samples above are 160..200, residuals 10..50, mean 30.
    expect(expectedSecondsLeft({ phase: 'call', elapsedSec: 150 }, HANDLES, [])).toBe(30);
    // e = 0: every sample, mean 105.
    expect(expectedSecondsLeft({ phase: 'call', elapsedSec: 0 }, HANDLES, [])).toBe(105);
    // With a 10 s wrap-up on every call (`window`), talk is 0..190: at e = 150 the calls still
    // possible are those with talk 160..190 (handles 170..200), residuals {20, 30, 40, 50}.
    const e = estimateCampaign(window, [{ phase: 'call', elapsedSec: 150 }]);
    expect(e.agentsFreeWithinSec).toBe(0);
    expect(e.nextFreeSec).toBeCloseTo(35, 10);
  });

  it('draws an agent in wrap-up from the wrap-up samples, from the start of its wrap-up', () => {
    const wraps = [5, 10, 15, 20];
    expect(expectedSecondsLeft({ phase: 'wrapup', elapsedSec: 8 }, HANDLES, wraps)).toBe((2 + 7 + 12) / 3);
    const e = estimateCampaign(samples({ handleSec: HANDLES, wrapupSec: [...HANDLES.map(() => 30)] }), [
      { phase: 'wrapup', elapsedSec: 20 },
    ]);
    // Every wrap-up sample is 30: 10 s left, certainly free within 15 s.
    expect(e.agentsFreeWithinSec).toBe(1);
    expect(e.nextFreeSec).toBe(10);
  });

  it('falls back to a memoryless time left with the samples\' mean when no sample exceeds the elapsed time', () => {
    // 500 s into a call longer than every sample: the mean handle (105 s), not "any moment now".
    expect(expectedSecondsLeft({ phase: 'call', elapsedSec: 500 }, HANDLES, [])).toBe(105);
    const e = estimateCampaign(window, [{ phase: 'call', elapsedSec: 500 }]);
    expect(e.agentsFreeWithinSec).toBeCloseTo(1 - Math.exp(-FREE_WITHIN_SEC / 105), 10);
    expect(e.nextFreeSec).toBeCloseTo(105, 10);
    // Two such agents: the first of two exponentials, mean 105 / 2.
    const two = estimateCampaign(window, [{ phase: 'call', elapsedSec: 500 }, { phase: 'call', elapsedSec: 900 }]);
    expect(two.nextFreeSec).toBeCloseTo(52.5, 10);
  });

  it('sums the chances over agents, and takes the expected first-free across them', () => {
    // No wrap-ups, so talk is the handle. Agent A: residuals {10, 20, 30, 40, 50} (e = 150).
    // Agent B: residual {10} only (e = 190).
    const e = estimateCampaign(samples({ handleSec: HANDLES, wrapupSec: HANDLES.map(() => 0) }), [
      { phase: 'call', elapsedSec: 150 },
      { phase: 'call', elapsedSec: 190 },
    ]);
    expect(e.busyAgents).toBe(2);
    expect(e.agentsFreeWithinSec).toBeCloseTo(0.2 + 1, 10);
    // B is free at exactly 10 s, A no sooner: the first is free at 10.
    expect(e.nextFreeSec).toBeCloseTo(10, 10);
  });

  it('integrates the first-free time exactly across empirical and memoryless agents', () => {
    // Every call has a 20 s wrap-up. A, 30 s into a call: talk over 30 leaves the handles 60 and 80
    // (talk 40, 60), residuals {30, 50} (each ½). M, in a wrap-up longer than every sample:
    // exponential, mean 20 (λ = 1/20).
    // E[min] = ∫₀^30 e^{−t/20} dt + ½ ∫₃₀^50 e^{−t/20} dt = 20(1 − e^{−3/2}) + 10(e^{−3/2} − e^{−5/2}).
    const e = estimateCampaign(
      samples({ handleSec: [...Array(18).fill(21), 60, 80], wrapupSec: Array(20).fill(20) }),
      [{ phase: 'call', elapsedSec: 30 }, { phase: 'wrapup', elapsedSec: 100 }],
      { minSamples: 20 },
    );
    const expected = 20 * (1 - Math.exp(-1.5)) + 10 * (Math.exp(-1.5) - Math.exp(-2.5));
    expect(e.nextFreeSec).toBeCloseTo(expected, 10);
  });

  it('reads a missing or negative elapsed time as 0', () => {
    expect(expectedSecondsLeft({ phase: 'call', elapsedSec: -40 }, HANDLES, [])).toBe(105);
    expect(expectedSecondsLeft({ phase: 'call', elapsedSec: Number.NaN }, HANDLES, [])).toBe(105);
    expect(expectedSecondsLeft({ phase: 'call', elapsedSec: 0 }, [], [])).toBeNull();
  });
});

describe('estimateCampaign end to end over windowSamples', () => {
  it('is deterministic: the same rows, the same now, the same estimates', () => {
    const rows = [
      ...Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? answered(100 + i * 10, 4 + (i % 7)) : noAnswer(100 + i * 10))),
      ...Array.from({ length: 25 }, (_, i) => handledCall(10 + i * 20, 60 + i * 4, i % 2 === 0 ? 15 : null)),
    ];
    const busy = [{ phase: 'call' as const, elapsedSec: 45 }, { phase: 'wrapup' as const, elapsedSec: 3 }];
    const a = estimateCampaign(windowSamples(rows, NOW), busy);
    const b = estimateCampaign(windowSamples([...rows].reverse(), NOW), busy);
    expect(a).toEqual(b);
    expect(a.answerProbability).not.toBeNull();
    expect(a.handleMeanSec).not.toBeNull();
    expect(a.agentsFreeWithinSec).not.toBeNull();
  });
});

describe('buildCampaignFigures (the go/no-go and the simulator)', () => {
  it('is empty with answer probability 0 for no resolved dial', () => {
    expect(buildCampaignFigures([attempt(10)])).toEqual({
      dials: 0, answerProbability: 0, timeToAnswerSec: [], noAnswerSec: [], connected: [],
      agents: 0, periodSec: 0, talkSec: 0,
    });
  });

  it('reads every resolved dial of the period, with no window or settle', () => {
    const rows: AttemptTiming[] = [
      noAnswer(5000, 30), // older than any live window: still counted
      answered(4000, 8), // answered, abandoned (never bridged)
      handledCall(100, 120, 20, { agent: 'u1' }),
      handledCall(50, 60, null, { agent: 'u2' }),
      handledCall(40, 90, 30, { agent: 'u1', wrapupResolution: 'forced' }), // talk counted, not a handle sample
      handledCall(30, 45, 10, { agent: 'u3', outcome: 'orphaned' }), // neither
      attempt(5, { agent: 'u4' }), // still ringing: left out, agent too
    ];
    const f = buildCampaignFigures(rows);
    expect(f.dials).toBe(6);
    expect(f.answerProbability).toBeCloseTo(5 / 6, 10);
    expect(f.timeToAnswerSec).toEqual([8, 5, 5, 5, 5]);
    expect(f.noAnswerSec).toEqual([30]);
    expect(f.connected).toEqual([{ talkSec: 120, wrapupSec: 20 }, { talkSec: 60, wrapupSec: 0 }]);
    expect(f.talkSec).toBe(120 + 60 + 90);
    expect(f.agents).toBe(3);
    // First dial 5000 s ago; last end the latest of every end (the call freed 30 s ago).
    expect(f.periodSec).toBe(5000 - 30);
  });
});

describe('paced dials only in the dial figures (an agent\'s own dial and a wrap-up redial are not)', () => {
  const NOW = 10_000_000;
  const call = (over: Partial<AttemptTiming>): AttemptTiming => ({
    dialedAtMs: NOW - 200_000, answeredAtMs: NOW - 190_000, bridgedAtMs: NOW - 189_000, endedAtMs: NOW - 129_000,
    outcome: 'connected', wrapupStartedAtMs: null, wrapupEndedAtMs: null, wrapupResolution: null, agent: 'u1', paced: true, ...over,
  });

  it('windowSamples: out of the dial half, in the handle half', () => {
    const w = windowSamples([call({}), call({ paced: false }), call({ paced: true })], NOW);
    expect(w).toMatchObject({ resolvedDials: 2, answeredDials: 2 });
    expect(w.timeToAnswerSec).toHaveLength(2);
    expect(w.handleSec).toEqual([60, 60, 60]);
  });

  it('buildCampaignFigures: out of the dials, answers and unanswered dials, in the handled calls', () => {
    const f = buildCampaignFigures([
      call({}),
      call({ paced: false }),
      call({ paced: false, answeredAtMs: null, bridgedAtMs: null, endedAtMs: NOW - 170_000, outcome: 'no_answer' }),
    ]);
    expect(f.dials).toBe(1);
    expect(f.answerProbability).toBe(1);
    expect(f.noAnswerSec).toEqual([]);
    expect(f.connected).toHaveLength(2);
  });
});

describe('the expected first-free time: one sweep, equal to the plain integral', () => {
  /** The definition, integrated breakpoint by breakpoint: slow, obviously right. */
  function reference(lefts: readonly (readonly number[])[], lambda: number): number {
    const points = [...new Set(lefts.flat())].sort((a, b) => a - b);
    let total = 0;
    let from = 0;
    for (const to of points) {
      let c = 1;
      for (const l of lefts) c *= l.filter((x) => x > from).length / l.length;
      if (c === 0) break;
      total += lambda === 0 ? c * (to - from) : (c / lambda) * (Math.exp(-lambda * from) - Math.exp(-lambda * to));
      from = to;
    }
    return total;
  }

  it('agrees over seeded random floors, ties and a memoryless agent included', () => {
    const rnd = seededRandom(20261206);
    for (let run = 0; run < 300; run += 1) {
      const agents = 1 + Math.floor(rnd() * 6);
      const n = 20 + Math.floor(rnd() * 30);
      // Whole seconds, so residuals tie across agents and within one.
      const handleSec = Array.from({ length: n }, () => 1 + Math.floor(rnd() * 120));
      const wrapupSec = handleSec.map(() => 0);
      const busy = Array.from({ length: agents }, () => ({ phase: 'call' as const, elapsedSec: Math.floor(rnd() * 100) }));
      const withMemoryless = rnd() < 0.3;
      if (withMemoryless) busy.push({ phase: 'call', elapsedSec: 1000 }); // past every sample: mean handle
      const e = estimateCampaign(samples({ handleSec, wrapupSec }), busy, { minSamples: 20 });
      const lefts = busy
        .filter((b) => handleSec.some((h) => h > b.elapsedSec))
        .map((b) => handleSec.filter((h) => h > b.elapsedSec).map((h) => h - b.elapsedSec));
      const meanHandle = handleSec.reduce((a, b) => a + b, 0) / n;
      const memorylessCount = busy.length - lefts.length;
      const lambda = memorylessCount / meanHandle;
      const expected = lefts.length === 0 ? meanHandle / memorylessCount : reference(lefts, lambda);
      expect(e.nextFreeSec, `run ${run}`).toBeCloseTo(expected, 9);
    }
  });

  it('stays fast on a large floor (it runs on the main process every 15 s)', () => {
    const handleSec = Array.from({ length: 600 }, (_, i) => 40 + (i * 7919) % 400);
    const wrapupSec = handleSec.map((h, i) => Math.min(h - 30, 5 + (i % 40)));
    const busy = Array.from({ length: 200 }, (_, i) => ({ phase: (i % 5 === 0 ? 'wrapup' : 'call') as 'call' | 'wrapup', elapsedSec: i % 150 }));
    const started = performance.now();
    estimateCampaign(samples({ handleSec, wrapupSec }), busy);
    // 7 s before the sweep, about 60 ms after it; a loose bound so a loaded runner does not flake.
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe('the memoryless fallback never says "free now"', () => {
  it('an agent in a wrap-up when every measured call had none: the mean is the time already spent', () => {
    const handleSec = Array.from({ length: 20 }, (_, i) => 60 + i);
    const e = estimateCampaign(samples({ handleSec, wrapupSec: handleSec.map(() => 0) }), [{ phase: 'wrapup', elapsedSec: 30 }]);
    expect(e.nextFreeSec).toBeCloseTo(30, 10);
    expect(e.agentsFreeWithinSec).toBeCloseTo(1 - Math.exp(-FREE_WITHIN_SEC / 30), 10);
  });

  it('and at least a second when the wrap-up has only just started', () => {
    const handleSec = Array.from({ length: 20 }, (_, i) => 60 + i);
    const e = estimateCampaign(samples({ handleSec, wrapupSec: handleSec.map(() => 0) }), [{ phase: 'wrapup', elapsedSec: 0 }]);
    expect(e.nextFreeSec).toBeCloseTo(1, 10);
  });
});
