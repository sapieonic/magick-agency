import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS, OTHER_ACCOUNT, OTHER_TENANT, insertWebrtcCall } from '../setup/factories.js';

/*
 * Real Postgres. A supervisor's bulk retry of an account's failed analyses
 * (`countRetryableFailed`, `requeueFailedForRetry`): which jobs it reaches (failed; expired
 * only on a call that has a recording it asked for, RC1; under the lifetime ceiling; ended
 * since the window's start; never an erased call; the tenant and account on both the job and
 * the call; one campaign when asked), that the count and the requeue agree, the least-tried
 * then the newest failure first under the limit, what a requeued row looks like (queued,
 * headroom, the call mirrored to pending, `attempts_total` kept, `bulk_retry_at` stamped), and
 * that the worker's claim takes a bulk-retried job only after every other due job (CL56).
 */
vi.mock('../../../src/connection.js', () => ({ getPool: () => getTestPool() }));
const { dialerAnalysisJobRepository: repo } = await import('../../../src/repositories/dialer-analysis-job.repository.js');

const OTHER_CAMPAIGN = '66666666-6666-4666-8666-666666666666';
const SCOPE = { tenantId: DEFAULTS.tenantId, accountId: DEFAULTS.accountId, attemptsTotalCeiling: 8 };
const OPTS = { extraAttempts: 3, settleSeconds: 0, limit: 100 };

/** A call with its job set to `status`, `attempts` and an `updated_at` `ageHours` ago. */
async function jobIn(
  status: string,
  opts: { call?: Record<string, unknown>; ageHours?: number; attemptsTotal?: number } = {},
) {
  const call = await insertWebrtcCall({
    recording_requested: true, recording_url: 'https://recording.example/call.wav', ...opts.call,
  });
  const job = (await repo.enqueueFromCall({ call_id: call.id, profile_snapshot: { custom_dimensions: [] } }))!;
  const pool = getTestPool();
  await pool.query(
    `UPDATE dialer_analysis_jobs SET status = $2, attempts = 3, attempts_total = $3, error_code = 'ANALYSIS_FAILED', error_message = 'boom' WHERE id = $1`,
    [job.id, status, opts.attemptsTotal ?? 3],
  );
  // After the status write: the trigger stamps updated_at = now() on every UPDATE, so the age
  // has to be set with the trigger off for this one statement.
  await pool.query(`ALTER TABLE dialer_analysis_jobs DISABLE TRIGGER trg_dialer_analysis_jobs_updated_at`);
  try {
    await pool.query(
      `UPDATE dialer_analysis_jobs SET updated_at = now() - ($2::int * interval '1 hour') WHERE id = $1`,
      [job.id, opts.ageHours ?? 1],
    );
  } finally {
    await pool.query(`ALTER TABLE dialer_analysis_jobs ENABLE TRIGGER trg_dialer_analysis_jobs_updated_at`);
  }
  // The call mirrors the job; its column has no in-flight states of its own (`pending`).
  const mirrored = ['queued', 'transcribing', 'analyzing'].includes(status) ? 'pending' : status;
  await pool.query(`UPDATE agency_calls SET analysis_status = $2 WHERE id = $1 AND analysis_status IS DISTINCT FROM 'deleted'`, [call.id, mirrored]);
  return { call, job };
}
const since = (hours: number) => new Date(Date.now() - hours * 3_600_000);
async function row(id: string) {
  return (await getTestPool().query(`SELECT * FROM dialer_analysis_jobs WHERE id = $1`, [id])).rows[0];
}
async function callStatus(id: string) {
  return (await getTestPool().query(`SELECT analysis_status FROM agency_calls WHERE id = $1`, [id])).rows[0]!.analysis_status as string | null;
}

describe('dialerAnalysisJobRepository bulk retry (integration)', () => {
  beforeEach(truncateAll);
  afterAll(closeTestPool);

  it('reaches failed jobs and expired ones with a recording, and nothing else', async () => {
    const failed = await jobIn('failed');
    const expiredRecorded = await jobIn('expired');
    // Expired with no recording: a retry cannot help.
    await jobIn('expired', { call: { recording_url: null } });
    // A link the call did not ask for is no recording (RC1).
    await jobIn('expired', { call: { recording_requested: false } });
    for (const s of ['completed', 'skipped', 'queued', 'transcribing', 'analyzing', 'awaiting_recording']) await jobIn(s);
    // At the lifetime ceiling.
    await jobIn('failed', { attemptsTotal: 8 });
    // Ended before the window.
    await jobIn('failed', { ageHours: 48 });
    // Erased (DSAR).
    const erased = await jobIn('failed');
    await getTestPool().query(`UPDATE agency_calls SET analysis_status = 'deleted' WHERE id = $1`, [erased.call.id]);
    // Another tenant's and another account's.
    await jobIn('failed', { call: { tenant_id: OTHER_TENANT } });
    await jobIn('failed', { call: { account_id: OTHER_ACCOUNT } });

    const scope = { ...SCOPE, since: since(24) };
    expect(await repo.countRetryableFailed(scope)).toBe(2);
    const requeued = await repo.requeueFailedForRetry(scope, OPTS);
    expect(requeued.sort()).toEqual([failed.call.id, expiredRecorded.call.id].sort());
    expect(await repo.countRetryableFailed(scope)).toBe(0);
    expect(await callStatus(erased.call.id)).toBe('deleted');
  });

  it('a requeued job is queued with headroom, its error cleared, attempts_total kept, the call pending', async () => {
    const { call, job } = await jobIn('failed', { attemptsTotal: 5 });
    await getTestPool().query(`UPDATE dialer_analysis_jobs SET vendor_refused_at = now() WHERE id = $1`, [job.id]);
    expect(await repo.requeueFailedForRetry({ ...SCOPE, since: since(24) }, OPTS)).toEqual([call.id]);
    expect(await row(job.id)).toMatchObject({
      status: 'queued', attempts: 0, attempts_total: 5, error_code: null, error_message: null, vendor_refused_at: null,
    });
    expect((await row(job.id)).bulk_retry_at).toBeInstanceOf(Date);
    expect(await callStatus(call.id)).toBe('pending');
    // The worker can claim it at once (settleSeconds 0).
    const [claimed] = await repo.claimRunnable(5);
    expect(claimed!.id).toBe(job.id);
  });

  it('one campaign only, when asked', async () => {
    const here = await jobIn('failed');
    const there = await jobIn('failed', { call: { campaign_id: OTHER_CAMPAIGN } });
    const noCampaign = await jobIn('failed', { call: { campaign_id: null } });
    const scope = { ...SCOPE, since: since(24) };
    expect(await repo.countRetryableFailed({ ...scope, campaignId: OTHER_CAMPAIGN })).toBe(1);
    expect(await repo.requeueFailedForRetry({ ...scope, campaignId: OTHER_CAMPAIGN }, OPTS)).toEqual([there.call.id]);
    expect((await repo.requeueFailedForRetry(scope, OPTS)).sort()).toEqual([here.call.id, noCampaign.call.id].sort());
  });

  it('takes at most the limit, newest failure first', async () => {
    const oldest = await jobIn('failed', { ageHours: 3 });
    const middle = await jobIn('failed', { ageHours: 2 });
    const newest = await jobIn('failed', { ageHours: 1 });
    const scope = { ...SCOPE, since: since(24) };
    expect(await repo.requeueFailedForRetry(scope, { ...OPTS, limit: 2 })).toEqual([newest.call.id, middle.call.id]);
    expect((await row(oldest.job.id)).status).toBe('failed');
    expect(await repo.countRetryableFailed(scope)).toBe(1);
  });

  it('takes the least-tried first, so a second press reaches the older backlog before re-paying for the last one', async () => {
    // The last press's jobs, failed again: the newest, with more lifetime attempts.
    const retriedAgain = await jobIn('failed', { ageHours: 1, attemptsTotal: 6 });
    const backlog = await jobIn('failed', { ageHours: 5, attemptsTotal: 3 });
    expect(await repo.requeueFailedForRetry({ ...SCOPE, since: since(24) }, { ...OPTS, limit: 1 })).toEqual([backlog.call.id]);
    expect((await row(retriedAgain.job.id)).status).toBe('failed');
  });

  it('the claim takes a live job first, even one due after the bulk retry; a one-call retry is not held back', async () => {
    const bulk = await jobIn('failed');
    expect(await repo.requeueFailedForRetry({ ...SCOPE, since: since(24) }, OPTS)).toEqual([bulk.call.id]);
    // A live call's job, promoted after the press: its next_attempt_at is later than the bulk job's.
    const live = await jobIn('queued');
    await getTestPool().query(`UPDATE dialer_analysis_jobs SET attempts = 0, attempts_total = 0, next_attempt_at = now() WHERE id = $1`, [live.job.id]);
    expect((await repo.claimRunnable(1)).map((j) => j.id)).toEqual([live.job.id]);
    expect((await repo.claimRunnable(1)).map((j) => j.id)).toEqual([bulk.job.id]);

    // One call a supervisor retries by hand runs at the ordinary priority, its bulk mark cleared:
    // it is claimed ahead of a live job that became due after it. Were the mark kept, the live
    // job would go first.
    const again = await jobIn('failed');
    await getTestPool().query(`UPDATE dialer_analysis_jobs SET bulk_retry_at = now() - interval '1 hour' WHERE id = $1`, [again.job.id]);
    const manual = await repo.requeueForManualRetry(again.call.id, { extraAttempts: 3, attemptsTotalCeiling: 8, settleSeconds: 0 });
    expect(manual!.bulk_retry_at).toBeNull();
    const later = await jobIn('queued');
    await getTestPool().query(`UPDATE dialer_analysis_jobs SET next_attempt_at = now() WHERE id = $1`, [later.job.id]);
    expect((await repo.claimRunnable(1)).map((j) => j.id)).toEqual([again.job.id]);
    expect((await repo.claimRunnable(1)).map((j) => j.id)).toEqual([later.job.id]);
  });

  it('skips a job another transaction holds rather than waiting on it', async () => {
    const held = await jobIn('failed');
    const free = await jobIn('failed');
    const client = await getTestPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT 1 FROM dialer_analysis_jobs WHERE id = $1 FOR UPDATE`, [held.job.id]);
      expect(await repo.requeueFailedForRetry({ ...SCOPE, since: since(24) }, OPTS)).toEqual([free.call.id]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
