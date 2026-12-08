import { describe, expect, it } from 'vitest';
import { buildCampaignFigures } from '@magick-agency/domain/predictive/estimates';
import {
  parseArgs, simulatedLine, subjectsFromHistograms, timingOf, withMachineDetection, type AttemptRow,
} from '../../../scripts/predictive-go-no-go.js';

const T0 = 1_765_000_000_000;
const row = (over: Partial<AttemptRow>): AttemptRow => ({
  campaign_id: 'c1', dialed: T0, answered: null, bridged: null, ended: T0 + 30_000, outcome: 'no_answer',
  wrapup_started: null, wrapup_ended: null, wrapup_resolution: null, paced: true, agent: 'u1', ...over,
});

describe('the go/no-go: a campaign\'s dials read as the domain reads them (PD11)', () => {
  it('maps every column to its AttemptTiming field', () => {
    expect(timingOf(row({
      answered: T0 + 1, bridged: T0 + 2, ended: T0 + 3, outcome: 'connected',
      wrapup_started: T0 + 4, wrapup_ended: T0 + 5, wrapup_resolution: 'disposition_submitted', agent: 'u9',
      paced: false,
    }))).toEqual({
      dialedAtMs: T0, answeredAtMs: T0 + 1, bridgedAtMs: T0 + 2, endedAtMs: T0 + 3, outcome: 'connected',
      wrapupStartedAtMs: T0 + 4, wrapupEndedAtMs: T0 + 5, wrapupResolution: 'disposition_submitted', agent: 'u9',
      paced: false,
    });
  });

  it('talk is the agent leg and wrap-up the time it took, through the domain builder', () => {
    const f = buildCampaignFigures([
      row({
        answered: T0 + 12_000, bridged: T0 + 12_500, ended: T0 + 72_500, outcome: 'connected',
        wrapup_started: T0 + 72_500, wrapup_ended: T0 + 92_500, wrapup_resolution: 'disposition_submitted',
      }),
      row({ ended: T0 + 25_000 }),
    ].map(timingOf));
    expect(f.dials).toBe(2);
    expect(f.answerProbability).toBe(0.5);
    expect(f.timeToAnswerSec).toEqual([12]);
    expect(f.noAnswerSec).toEqual([25]);
    expect(f.connected).toEqual([{ talkSec: 60, wrapupSec: 20 }]);
  });
});

describe('the go/no-go: the command line is checked before anything runs', () => {
  const ID = '0eeb0e8b-13c2-46b7-96a8-0e7b8ddfe445';

  it('takes the defaults and every option', () => {
    expect(parseArgs(['--database'])).toMatchObject({
      source: 'database', days: 30, seeds: 10, hours: 8, ceiling: 2, target: 2, minAnswered: 200,
      maxDialsPerCampaign: 200_000, statementTimeoutMs: 60_000, campaigns: [], answerWaitMs: 0, machineDetectionMs: 0,
    });
    expect(parseArgs([
      '--database', '--campaign', ID, '--days', '14', '--seeds', '20', '--hours', '4', '--ceiling', '3', '--target', '1.5',
      '--min-answered', '0', '--max-dials-per-campaign', '5000', '--statement-timeout-ms', '30000', '--agents', '10,20',
      '--answer-wait-ms', '3000', '--machine-detection-ms', '4000',
    ])).toMatchObject({
      campaigns: [ID], days: 14, seeds: 20, hours: 4, ceiling: 3, target: 1.5, minAnswered: 0,
      maxDialsPerCampaign: 5000, statementTimeoutMs: 30_000, agents: [10, 20], answerWaitMs: 3000, machineDetectionMs: 4000,
    });
  });

  it.each([
    ['--seeds', '0'], ['--seeds', '2.5'], ['--seeds', 'abc'], ['--seeds', ''],
    ['--days', '0'], ['--days', 'abc'], ['--days', '-3'], ['--days', '1.5'],
    ['--min-answered', '-1'], ['--min-answered', 'many'],
    ['--max-dials-per-campaign', '0'], ['--statement-timeout-ms', '0'], ['--statement-timeout-ms', '1e-3'],
  ])('refuses %s %j: a whole number of at least its floor', (option, value) => {
    expect(() => parseArgs(['--database', option, value])).toThrow(`${option} takes a whole number of at least`);
  });

  it.each([
    ['--answer-wait-ms', '-1', 3000], ['--answer-wait-ms', '3001', 3000], ['--answer-wait-ms', '1.5', 3000],
    ['--answer-wait-ms', 'x', 3000], ['--answer-wait-ms', '', 3000],
    ['--machine-detection-ms', '-1', 4000], ['--machine-detection-ms', '4001', 4000], ['--machine-detection-ms', '2.5', 4000],
    ['--machine-detection-ms', 'abc', 4000],
  ])('refuses %s %j: a whole number from 0 to %i', (option, value, max) => {
    expect(() => parseArgs(['--database', option, value])).toThrow(`${option} takes a whole number from 0 to ${max}, got "${value}"`);
  });

  it('allows the bounds of --answer-wait-ms and --machine-detection-ms', () => {
    expect(parseArgs(['--database', '--answer-wait-ms', '0', '--machine-detection-ms', '0']))
      .toMatchObject({ answerWaitMs: 0, machineDetectionMs: 0 });
    expect(parseArgs(['--database', '--answer-wait-ms', '3000', '--machine-detection-ms', '4000']))
      .toMatchObject({ answerWaitMs: 3000, machineDetectionMs: 4000 });
  });

  it('says what was simulated: the live pick by default, a wait as a what-if, the detection silence', () => {
    expect(simulatedLine(parseArgs(['--database']))).toBe(
      'Simulated: answer wait 0 ms (the live system: the pick at the answer, the no-agent action at once when nobody is free, PR17); '
      + 'no answering-machine detection; ceiling 2, target 2%, 8 h a day, 10 seeds',
    );
    const what = simulatedLine(parseArgs(['--database', '--answer-wait-ms', '3000', '--machine-detection-ms', '4000', '--ceiling', '3']));
    expect(what).toContain('answer wait 3000 ms (a what-if: the live system does not let a customer wait, PR17)');
    expect(what).toContain('answering-machine detection: 4000 ms of silence before every answer (PR44)');
    expect(what).toContain('ceiling 3');
  });

  it('allows --min-answered 0 (no floor beyond something to draw from)', () => {
    expect(parseArgs(['--database', '--min-answered', '0']).minAnswered).toBe(0);
  });

  it.each([
    [['--ceiling', '0.5'], '--ceiling'], [['--ceiling', 'x'], '--ceiling'], [['--ceiling', '4'], '--ceiling'],
    [['--target', '-1'], '--target'], [['--target', 'x'], '--target'],
    [['--hours', '0'], '--hours'], [['--hours', '9'], '--hours'],
    [['--agents', '10,0'], '--agents'],
    [['--campaign', 'not-a-uuid'], '--campaign'],
  ])('refuses %j', (args, option) => {
    expect(() => parseArgs(['--database', ...args])).toThrow(option);
  });

  it('needs a source, a value after an option, and no unknown option', () => {
    expect(() => parseArgs([])).toThrow('--database or --histograms');
    expect(() => parseArgs(['--database', '--days'])).toThrow('--days needs a value');
    expect(() => parseArgs(['--database', '--nope'])).toThrow('unknown option --nope');
  });
});

describe('the go/no-go: answering-machine detection as silence before each answer (PR44)', () => {
  const figures = {
    dials: 3, answerProbability: 2 / 3, timeToAnswerSec: [10, 14.5], noAnswerSec: [30],
    connected: [{ talkSec: 60, wrapupSec: 20 }], agents: 10, periodSec: 1, talkSec: 60,
  };

  it('adds the silence to every answered dial, and nothing else', () => {
    expect(withMachineDetection(figures, 4000)).toEqual({ ...figures, timeToAnswerSec: [14, 18.5] });
  });

  it('leaves the figures as they are with no detection', () => {
    expect(withMachineDetection(figures, 0)).toBe(figures);
  });
});

describe('the go/no-go: a saved histograms file with outcomes missing', () => {
  const LE = [5, 15, 30, 60, '+Inf'] as const;
  const tenant = (hold: Record<string, number[]>) => ({
    attempt_hold: { le: [...LE], ...hold },
    other_outcomes: { abandoned: 2 },
    answer_latency: { le: [5, 10, 20, '+Inf'], count: [10, 40, 90, 100] },
    wrapup: { le: [10, 30, 60, '+Inf'], count: [20, 70, 95, 100] },
    live_attempts: { median_when_active: 12 },
  });
  const full = {
    connected: [0, 10, 40, 90, 100], no_answer: [20, 100, 300, 390, 400], busy: [0, 0, 0, 0, 0], failed: [0, 0, 0, 0, 0],
  };

  it('reads a missing busy or failed as empty, the same as zero counts', () => {
    const { connected, no_answer } = full;
    const missing = subjectsFromHistograms({ tenants: { A: tenant({ connected, no_answer }) } });
    const zeros = subjectsFromHistograms({ tenants: { A: tenant(full) } });
    expect(missing.skipped).toEqual([]);
    expect(missing.subjects).toHaveLength(1);
    expect(missing.subjects[0]!.figures).toEqual(zeros.subjects[0]!.figures);
    expect(missing.subjects[0]!.figures.dials).toBe(502);
    expect(missing.subjects[0]!.figures.noAnswerSec).toHaveLength(400);
  });

  it('skips a tenant with nothing to draw from (no connected call), naming it', () => {
    const { no_answer } = full;
    const r = subjectsFromHistograms({ tenants: { A: tenant({ no_answer }), B: tenant(full) } });
    expect(r.subjects.map((s) => s.label)).toEqual(['tenant B']);
    expect(r.skipped).toEqual(['skipped tenant A: 0 connected, 400 unanswered (nothing to draw from)']);
  });

  it.each([
    [{}, 'expected { "tenants"'],
    [{ tenants: {} }, 'at least one tenant'],
    [{ tenants: { A: { ...tenant(full), attempt_hold: { connected: full.connected } } } }, 'tenant A: attempt_hold.le'],
    [{ tenants: { A: tenant({ ...full, busy: [0, 1] }) } }, 'tenant A: attempt_hold.busy must be 5 cumulative counts'],
    [{ tenants: { A: { ...tenant(full), wrapup: undefined } } }, 'tenant A: wrapup must be { le, count }'],
    [{ tenants: { A: { ...tenant(full), live_attempts: {} } } }, 'tenant A: live_attempts.median_when_active'],
    [{ tenants: { A: { ...tenant(full), answer_latency: { le: [5, '+Inf'], count: [1, 2, 3] } } } }, 'tenant A: histogram: le and count'],
  ])('refuses a malformed file with a message naming what is wrong (%#)', (file, message) => {
    expect(() => subjectsFromHistograms(file)).toThrow(message);
  });
});
