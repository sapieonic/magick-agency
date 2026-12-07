import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { closePool, initDbPool } from '@magick-agency/db';
import { dialerAnalysisJobRepository as jobs } from '@magick-agency/db/repositories/dialer-analysis-job.repository';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertWebrtcCall } from '../../../../../packages/db/test/integration/setup/factories.js';

/*
 * A checklist version bump between a job's enqueue and its reading (docs/talking-style.md TS34,
 * §10.3): THIS build is version 2 (the contract's `STYLE_RUBRIC_VERSION`, mocked), the job was
 * enqueued with version 1 in its snapshot and its row inserted `queued` at version 1. The runner
 * asks with version 1, and the reading is validated and stored as version 1, never as the build's 2,
 * so a read never counts it among version 2's calls. Mutation-checked: writing the build's version
 * in `recordReading` turns it red.
 */
vi.mock('@magick-agency/contracts/api/agency/coaching', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/contracts/api/agency/coaching')>()),
  STYLE_RUBRIC_VERSION: 2,
}));
// This build "has" both checklists; the analysis service below is a fake, so their text is never sent.
vi.mock('../../../src/analysis/style-rubric.js', () => ({
  STYLE_V1_CITED_ITEMS: [],
  styleRubric: (version: number) => (version === 1 || version === 2 ? { version, prompt: '', schema: {} } : null),
}));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));

const { STYLE_RUBRIC_VERSION } = await import('@magick-agency/contracts/api/agency/coaching');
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

const ENTRIES = Array.from({ length: 40 }, (_, i) => ({
  role: i % 2 === 0 ? 'agent' as const : 'customer' as const,
  content: i % 2 === 0 ? `Agent line ${i} with some words` : `Customer line ${i}`,
  start_seconds: i * 5, end_seconds: i * 5 + 4,
}));
const ANALYSIS = {
  common: { overall_sentiment: { label: 'neutral', score: 0 }, turn_sentiments: [], key_topics: [], summary: 's' },
  custom: {},
  _meta: { model: 'fake', provider: 'openai', latency_ms: 1, prompt_tokens: 10, completion_tokens: 5, analyzed_at: new Date().toISOString() },
};
const yes = (turn: number) => ({ answer: true, turn_index: turn });
const STYLE = {
  greeted: yes(0), gave_name: yes(0), gave_company: yes(0), gave_reason: yes(0), right_party: yes(2),
  open_questions: 1, closed_questions: 0, open_question_early: yes(2), acknowledged: yes(4),
  hardship: { answer: false, turn_index: null }, empathy_shown: { answer: null, turn_index: null },
  objections: { raised: 0, answered: 0, turn_index: null }, language_match: yes(2),
  commitment_asked: yes(6), next_step_confirmed: yes(10),
};

describe('a checklist version bump between enqueue and reading (TS34)', () => {
  beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 6 }); });
  beforeEach(async () => {
    await truncateAll();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } })));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => { await closePool(); await closeTestPool(); });

  it('a job enqueued at version 1 and read after the build moved to 2 is asked, validated and stored as version 1', async () => {
    expect(STYLE_RUBRIC_VERSION).toBe(2);
    const call = await insertWebrtcCall({ recording_requested: true, recording_url: URL_OK, recording_duration_seconds: 200, talk_time_seconds: 200 });
    await getTestPool().query(
      `INSERT INTO agency_call_style (call_id, tenant_id, account_id, campaign_id, agent_user_id, call_kind, attempt_id, attempt_number,
                                      call_started_at, talk_seconds, status, rubric_version, measure_version)
       VALUES ($1, $2, $3, $4, $5, 'campaign', $6, 1, now(), 200, 'queued', 1, 1)`,
      [call.id, call.tenant_id, call.account_id, randomUUID(), randomUUID(), randomUUID()],
    );
    const job = (await jobs.enqueueFromCall({ call_id: call.id, profile_snapshot: { custom_dimensions: [], style_rubric_version: 1 } }))!;
    const svc = {
      needsAudio: false,
      maxTurns: 200,
      analyze: vi.fn().mockResolvedValue(ANALYSIS),
      analyzeCall: vi.fn(async (_id: string, _e: unknown, _c: unknown, opts: { styleRubricVersion: number }) =>
        ({ result: ANALYSIS, style: { version: opts.styleRubricVersion, raw: STYLE } })),
    };
    const transcriber = {
      provider: 'gemini' as const,
      transcribe: vi.fn().mockResolvedValue({ entries: ENTRIES, detectedLanguage: 'hi', durationSeconds: 200, model: 'fake', diarizationFailed: false }),
    };
    const w = new DialerAnalysisWorker({ transcriber: transcriber as never, analysisService: svc as never, config: CFG, recordingHosts: [HOST], styleMaxMoments: 16 });
    await w.sweepOnce();
    await w.idle();

    expect(svc.analyzeCall.mock.calls[0]![3]).toMatchObject({ styleRubricVersion: 1 });
    expect(await jobs.findById(job.id)).toMatchObject({ status: 'completed' });
    const row = (await getTestPool().query(`SELECT status, rubric_version, greeted, commitment_asked FROM agency_call_style WHERE call_id = $1`, [call.id])).rows[0];
    expect(row).toEqual({ status: 'scored', rubric_version: 1, greeted: true, commitment_asked: true });
    await w.gracefulShutdown();
  });
});
