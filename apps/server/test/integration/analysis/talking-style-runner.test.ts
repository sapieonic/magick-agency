import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { closePool, initDbPool } from '@magick-agency/db';
import { dialerAnalysisJobRepository as jobs } from '@magick-agency/db/repositories/dialer-analysis-job.repository';
import { STYLE_RUBRIC_VERSION } from '@magick-agency/contracts/api/agency/coaching';
import * as analysisMetrics from '@magick-agency/observability/metrics/analysis';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertWebrtcCall } from '../../../../../packages/db/test/integration/setup/factories.js';
import { agencyCallStyleRepository } from '../../../src/db/repositories/agency.repository.js';

/*
 * The talking style reading through the real worker and runner over real Postgres
 * (docs/talking-style.md §10.3, TS18, TS22, TS27): a job taken into the sample (its snapshot carries
 * `style_rubric_version`, its `agency_call_style` row `queued`) is analysed with the checklist, and
 * the analysis and the reading are written in ONE completion transaction. A style part that is
 * unusable is stored `failed` and the analysis still completes, and so does one whose write fails
 * inside the completion transaction (the savepoint: `failed`, or `queued` when even that write
 * fails); a cited turn that is not in the
 * transcript is dropped and counted; an erased call (its row gone) completes with no reading written
 * back; a job without a checklist asks for none and writes no reading. The transcriber and the
 * analysis service are fakes (no vendor is called).
 */
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));

const { DialerAnalysisWorker } = await import('../../../src/core/dialer-analysis-worker.js');
type Cfg = ConstructorParameters<typeof DialerAnalysisWorker>[0]['config'];

const HOST = 'recordings.voicelink.test';
const URL_OK = `https://${HOST}/r/a.mp3`;
const CFG = {
  enabled: true, transcriber: 'gemini', geminiModel: 'g', geminiApiKey: 'k',
  transcribeTimeoutMs: 5000, recordingFetchTimeoutMs: 5000, transcribeWindowSeconds: 600, transcribeMaxOutputTokens: 16384, maxRecordingBytes: 1_000_000,
  minTalkTimeSeconds: 10, recordingWaitMinutes: 30, maxAttempts: 3, maxAttemptsTotal: 8, concurrency: 2,
  pollIntervalMs: 60000, settleSeconds: 0, recordingFetchRetries: 0, recordingFetchRetryDelaySeconds: 1,
} as unknown as Cfg;

/** A 40-turn call, agent first, timed. */
const ENTRIES = Array.from({ length: 40 }, (_, i) => ({
  role: i % 2 === 0 ? 'agent' as const : 'customer' as const,
  content: i % 2 === 0 ? `Agent line ${i} with some words` : `Customer line ${i}`,
  start_seconds: i * 5, end_seconds: i * 5 + 4,
}));

const ANALYSIS = {
  common: {
    overall_sentiment: { label: 'neutral', score: 0 },
    turn_sentiments: [{ turn_index: 1, role: 'user', sentiment: { label: 'negative', score: -0.5 } }, { turn_index: 3, role: 'user', sentiment: { label: 'neutral', score: 0 } }, { turn_index: 5, role: 'user', sentiment: { label: 'positive', score: 0.5 } }],
    key_topics: ['emi'], conversation_quality: { coherence: 7, resolution_achieved: true, effectiveness_score: 6 }, summary: 'the summary',
  },
  custom: {},
  _meta: { model: 'fake', provider: 'openai', latency_ms: 1, prompt_tokens: 1800, completion_tokens: 420, analyzed_at: new Date().toISOString() },
};
const yes = (turn: number) => ({ answer: true, turn_index: turn });
const STYLE = {
  greeted: yes(0), gave_name: yes(0), gave_company: yes(0), gave_reason: yes(0), right_party: yes(2),
  open_questions: 1, closed_questions: 3, open_question_early: yes(4), acknowledged: yes(6),
  hardship: { answer: false, turn_index: 7 }, empathy_shown: { answer: null, turn_index: null },
  objections: { raised: 1, answered: 0, turn_index: 8 }, language_match: yes(2), commitment_asked: { answer: false, turn_index: 10 },
  next_step_confirmed: yes(38),
};

function makeTranscriber() {
  return {
    provider: 'gemini' as const,
    transcribe: vi.fn().mockResolvedValue({ entries: ENTRIES, detectedLanguage: 'hi', durationSeconds: 200, model: 'fake', diarizationFailed: false }),
  };
}
function analysisService(style: unknown) {
  return {
    needsAudio: false,
    maxTurns: 200,
    analyze: vi.fn().mockResolvedValue(ANALYSIS),
    analyzeCall: vi.fn().mockResolvedValue({ result: ANALYSIS, style: { version: STYLE_RUBRIC_VERSION, raw: style } }),
  };
}
const worker = (svc: ReturnType<typeof analysisService>) =>
  new DialerAnalysisWorker({ transcriber: makeTranscriber() as never, analysisService: svc as never, config: CFG, recordingHosts: [HOST], styleMaxMoments: 16 });
async function sweep(w: InstanceType<typeof DialerAnalysisWorker>): Promise<void> {
  await w.sweepOnce();
  await w.idle();
}

/** A call taken into the sample: its style row `queued`, its job carrying the checklist version. */
async function takenCall(withStyle = true) {
  const call = await insertWebrtcCall({ recording_requested: true, recording_url: URL_OK, recording_duration_seconds: 200, talk_time_seconds: 200 });
  await getTestPool().query(
    `INSERT INTO agency_call_style (call_id, tenant_id, account_id, campaign_id, agent_user_id, call_kind, attempt_id, attempt_number,
                                    call_started_at, talk_seconds, status, rubric_version, measure_version)
     VALUES ($1, $2, $3, $4, $5, 'campaign', $6, 1, now(), 200, 'queued', 1, 1)`,
    [call.id, call.tenant_id, call.account_id, randomUUID(), randomUUID(), randomUUID()],
  );
  const job = (await jobs.enqueueFromCall({
    call_id: call.id,
    profile_snapshot: { custom_dimensions: [], ...(withStyle ? { style_rubric_version: STYLE_RUBRIC_VERSION } : {}) },
  }))!;
  return { call, job };
}
const styleRow = async (id: string) => (await getTestPool().query(`SELECT * FROM agency_call_style WHERE call_id = $1`, [id])).rows[0];
const callRow = async (id: string) => (await getTestPool().query(`SELECT * FROM agency_calls WHERE id = $1`, [id])).rows[0]!;

describe('the talking style reading through the analysis worker', () => {
  beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 6 }); });
  beforeEach(async () => {
    await truncateAll();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } })));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => { await closePool(); await closeTestPool(); });

  it('a taken job is analysed WITH the checklist, and the analysis and the reading complete together', async () => {
    const { call, job } = await takenCall();
    const svc = analysisService(STYLE);
    const w = worker(svc);
    await sweep(w);
    expect(svc.analyze).not.toHaveBeenCalled();
    expect(svc.analyzeCall.mock.calls[0]![3]).toMatchObject({ styleRubricVersion: STYLE_RUBRIC_VERSION });
    expect(await jobs.findById(job.id)).toMatchObject({ status: 'completed' });
    const row = await callRow(call.id);
    expect(row.analysis_status).toBe('completed');
    // The stored analysis keeps its shape: no style inside it (TS22).
    expect(Object.keys(row.call_analysis).sort()).toEqual(['_meta', 'common', 'custom']);
    const style = await styleRow(call.id);
    expect(style).toMatchObject({
      status: 'scored', detected_language: 'hi', timing_ok: true, greeted: true, right_party: 1, open_question_early: true,
      acknowledged: true, hardship: false, empathy_shown: null, objections_raised: 1, objections_answered: 0,
      commitment_asked: false, next_step_confirmed: true, prompt_tokens: 1800, completion_tokens: 420,
    });
    expect(style.mood_shift).toBeCloseTo(1, 6);
    expect(style.moments.map((m: { facet: string; kind: string; turn_index: number }) => [m.facet, m.kind, m.turn_index])).toEqual([
      ['opening_complete', 'done', 0], ['right_party', 'done', 2], ['open_question_early', 'done', 4], ['acknowledged', 'done', 6],
      ['objections_answered', 'missed', 8], ['language_match', 'done', 2], ['commitment_asked', 'missed', 10], ['next_step_confirmed', 'done', 38],
    ]);
    await w.gracefulShutdown();
  });

  it('a moment citing turn 99 of a 40-turn call is dropped and counted; the facet reads as not read', async () => {
    const dropped = vi.spyOn(analysisMetrics.agencyStyleMomentsDroppedTotal, 'inc');
    const { call } = await takenCall();
    const w = worker(analysisService({ ...STYLE, acknowledged: yes(99), right_party: yes(1) }));
    await sweep(w);
    const style = await styleRow(call.id);
    expect(style).toMatchObject({ status: 'scored', acknowledged: null, right_party: null });
    expect(style.moments.some((m: { facet: string }) => m.facet === 'acknowledged' || m.facet === 'right_party')).toBe(false);
    expect(dropped).toHaveBeenCalledWith({ reason: 'out_of_range' }, 1);
    expect(dropped).toHaveBeenCalledWith({ reason: 'wrong_speaker' }, 1);
    await w.gracefulShutdown();
  });

  it('an unusable style part is stored failed, and the analysis still completes', async () => {
    const { call, job } = await takenCall();
    const w = worker(analysisService('not an object'));
    await sweep(w);
    expect(await jobs.findById(job.id)).toMatchObject({ status: 'completed' });
    expect((await callRow(call.id)).analysis_status).toBe('completed');
    expect(await styleRow(call.id)).toMatchObject({ status: 'failed', moments: [], timing_ok: null });
    await w.gracefulShutdown();
  });

  it('the reading\'s write fails inside the completion transaction: the analysis commits, the row is written failed', async () => {
    const { call, job } = await takenCall();
    const real = agencyCallStyleRepository.recordReading.bind(agencyCallStyleRepository);
    // The scored reading's statement errors on the completion's own client (the transaction is
    // aborted up to the savepoint); the `failed` row is then written for real.
    const write = vi.spyOn(agencyCallStyleRepository, 'recordReading').mockImplementation(async (client, callId, reading, tokens, rubricVersion) => {
      if (reading.status === 'scored') {
        await client.query('SELECT 1 / 0');
        throw new Error('unreachable');
      }
      return real(client, callId, reading, tokens, rubricVersion);
    });
    const w = worker(analysisService(STYLE));
    await sweep(w);
    expect(write.mock.calls.map((c) => c[2].status)).toEqual(['scored', 'failed']);
    expect(await jobs.findById(job.id)).toMatchObject({ status: 'completed' });
    const row = await callRow(call.id);
    expect(row.analysis_status).toBe('completed');
    expect(row.call_analysis.common.summary).toBe('the summary');
    expect(await styleRow(call.id)).toMatchObject({ status: 'failed', moments: [], timing_ok: null, greeted: null });
    await w.gracefulShutdown();
  });

  it('even the failed row cannot be written: the analysis still commits and the row stays queued (unreadable, not lost)', async () => {
    const { call, job } = await takenCall();
    const write = vi.spyOn(agencyCallStyleRepository, 'recordReading').mockImplementation(async (client) => {
      await client.query('SELECT 1 / 0');
      throw new Error('unreachable');
    });
    const w = worker(analysisService(STYLE));
    await sweep(w);
    expect(write).toHaveBeenCalledTimes(2);
    expect(await jobs.findById(job.id)).toMatchObject({ status: 'completed' });
    expect((await callRow(call.id)).analysis_status).toBe('completed');
    expect(await styleRow(call.id)).toMatchObject({ status: 'queued', scored_at: null });
    await w.gracefulShutdown();
  });

  it('a call erased before the job completes: the analysis completes as before, no reading is written back', async () => {
    const { call, job } = await takenCall();
    await getTestPool().query(`UPDATE agency_calls SET analysis_status = 'deleted' WHERE id = $1`, [call.id]);
    // The erasure trigger (0093) took the row.
    expect(await styleRow(call.id)).toBeUndefined();
    const w = worker(analysisService(STYLE));
    await sweep(w);
    expect((await jobs.findById(job.id))?.status).toMatch(/completed|skipped/);
    expect(await styleRow(call.id)).toBeUndefined();
    await w.gracefulShutdown();
  });

  it('a job without a checklist asks for none and writes no reading (the flag-off path)', async () => {
    const { call } = await takenCall(false);
    const svc = analysisService(STYLE);
    const w = worker(svc);
    await sweep(w);
    expect(svc.analyzeCall).not.toHaveBeenCalled();
    expect(svc.analyze).toHaveBeenCalledOnce();
    expect(await styleRow(call.id)).toMatchObject({ status: 'queued' });
    await w.gracefulShutdown();
  });
});
