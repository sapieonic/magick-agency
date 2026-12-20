import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { DEFAULTS, insertTenant, insertWebrtcCall } from '../../../../../packages/db/test/integration/setup/factories.js';
import { insertAttempt, insertCampaign, insertContact } from '../../../../../packages/db/test/integration/fixtures.js';

/*
 * Real Postgres 5436, against the agency slice of the purge
 * (`runRetentionPurge()` reads `AGENCY_RETENTION_DAYS` / `AGENCY_TRANSCRIPT_RETENTION_DAYS`).
 * The transcript (`conversation_log` AND `transcript_meta`)
 * is nulled at the transcript-retention day while the analysis (`call_analysis`,
 * `analysis_status`) survives to row expiry, and a LATER purge at the row window then
 * deletes the row and its job. Also covers the unset-window,
 * dry-run, and batch cases.
 */
const cfg = vi.hoisted(() => ({
  config: {
    server: { env: 'test' },
    retention: {
      minDays: 30, agencyRetentionDays: 3650, agencyTranscriptRetentionDays: undefined as number | undefined,
      agencyActionRunRetentionDays: 90,
    },
  },
}));
vi.mock('../../../src/config/index.js', () => cfg);
const bucket = vi.hoisted(() => ({ deleted: [] as string[] }));
vi.mock('../../../src/storage/s3.js', () => ({
  deleteFile: async (key: string) => { bucket.deleted.push(key); },
  isStorageConfigured: () => true,
  // The bucket holds no roster file no import names (SEC103a: customer-data-retention.test.ts).
  listObjectPages: async function* () { /* nothing listed */ },
}));
const { runRetentionPurge, DELETE_OLD_CALL_STYLES_SQL, CALL_STYLE_COUNT_SQL } = await import('../../../src/maintenance/retention-purge.js');

const analysis = () => JSON.stringify({ common: { overall_sentiment: { label: 'positive' }, summary: 'keep this summary' } });
const transcript = (c: string) => JSON.stringify([{ role: 'agent', content: c }]);
const meta = () => JSON.stringify({ provider: 'gemini', source_url: 'https://rec.example/x.mp3' });

describe('agency retention purge (integration)', () => {
  beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 }); });
  beforeEach(async () => {
    await truncateAll();
    // The longest period there is: a test that is about another step keeps every row (SEC100).
    cfg.config.retention.agencyRetentionDays = 3650;
    cfg.config.retention.agencyTranscriptRetentionDays = undefined;
    // The purge walks tenants from the tenants table: the factories' default tenant is one.
    await insertTenant({ id: DEFAULTS.tenantId });
  });
  afterEach(() => undefined);
  afterAll(async () => { await closePool(); await closeTestPool(); });

  async function age(id: string, days: number) {
    await getTestPool().query(`UPDATE agency_calls SET created_at = now() - make_interval(days => $2) WHERE id = $1`, [id, days]);
  }

  it('inbound voicemails on the row window: the old one`s object deleted and the call forgets it (its Missed row kept); a recent one kept', async () => {
    cfg.config.retention.agencyRetentionDays = 85;
    bucket.deleted = [];
    const pool = getTestPool();
    const insert = async (daysAgo: number) => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO agency_inbound_calls (tenant_id, account_id, provider_call_id, from_e164, to_e164, state, outcome, arrived_at,
                                           ended_at, settled_at, follow_up_status, follow_up_reason, voicemail_key, voicemail_seconds)
         VALUES ($1, $2, $3, '+447700900123', '+14155550100', 'ended', 'voicemail', now() - make_interval(days => $4),
                 now() - make_interval(days => $4), now() - make_interval(days => $4), 'open', 'closed', $5, 12)
         RETURNING id`,
        [DEFAULTS.tenantId, DEFAULTS.accountId, `CA-${daysAgo}-${Math.random()}`, daysAgo, `inbound-voicemail/vm-${daysAgo}.wav`]);
      return rows[0]!.id;
    };
    const old = await insert(90);
    const recent = await insert(10);

    const dry = await runRetentionPurge({ dryRun: true });
    expect(dry.inbound_voicemails_deleted).toBe(1);
    expect(bucket.deleted).toEqual([]);

    const report = await runRetentionPurge();
    expect(report.error).toBeUndefined();
    expect(report.inbound_voicemails_deleted).toBe(1);
    expect(bucket.deleted).toEqual(['inbound-voicemail/vm-90.wav']);
    const rows = (await pool.query(`SELECT id, voicemail_key, voicemail_seconds, follow_up_status FROM agency_inbound_calls ORDER BY arrived_at`)).rows;
    expect(rows).toEqual([
      { id: old, voicemail_key: null, voicemail_seconds: null, follow_up_status: 'open' },
      { id: recent, voicemail_key: 'inbound-voicemail/vm-10.wav', voicemail_seconds: 12, follow_up_status: 'open' },
    ]);
    // Once forgotten, never deleted again.
    expect((await runRetentionPurge()).inbound_voicemails_deleted).toBe(0);
    expect(bucket.deleted).toHaveLength(1);
  });

  it('talking style (TS26, D14): a reading goes with its call, a plan the window after it closed or its review date; never gated by a flag', async () => {
    cfg.config.retention.agencyRetentionDays = 85;
    const pool = getTestPool();
    const tenant = randomUUID();
    const campaign = randomUUID();
    await pool.query(`INSERT INTO tenants (id, name, slug, settings, status) VALUES ($1, 'T', $2, '{}', 'active')`, [tenant, `t-${tenant.slice(0, 8)}`]);
    await pool.query(`INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids, telephony_provider, status) VALUES ($1, $2, $3, 'C', ARRAY['+919000000001'], 'voicelink', 'running')`,
      [campaign, tenant, DEFAULTS.accountId]);
    const style = async (daysAgo: number) => {
      const call = await insertWebrtcCall();
      await age(call.id, daysAgo);
      await pool.query(
        `INSERT INTO agency_call_style (call_id, tenant_id, account_id, campaign_id, agent_user_id, call_kind, call_started_at, talk_seconds, status, rubric_version, measure_version)
         SELECT id, $2, account_id, $3, gen_random_uuid(), 'manual', created_at, 120, 'capped', 1, 1 FROM agency_calls WHERE id = $1`,
        [call.id, tenant, campaign]);
      return call.id as string;
    };
    const oldCall = await style(90);
    const recentCall = await style(10);
    const plan = async (status: string, closedDaysAgo: number | null, reviewDaysAgo: number) => (await pool.query<{ id: string }>(
      `INSERT INTO agency_coaching_plans (tenant_id, account_id, campaign_id, agent_user_id, created_by, status, focus_facets, baseline, shown, review_on, closed_at)
       VALUES ($1, $2, $3, gen_random_uuid(), gen_random_uuid(), $4, '{acknowledged}', '{}', '{}', (now() - make_interval(days => $6))::date,
               CASE WHEN $5::int IS NULL THEN NULL ELSE now() - make_interval(days => $5::int) END)
       RETURNING id`, [tenant, DEFAULTS.accountId, campaign, status, closedDaysAgo, reviewDaysAgo])).rows[0]!.id;
    const closedLongAgo = await plan('completed', 90, 100);
    const closedRecently = await plan('cancelled', 10, 100);
    const neverClosedPastReview = await plan('active', null, 90);
    const activeInReview = await plan('active', null, -5);

    const dry = await runRetentionPurge({ dryRun: true });
    expect(dry).toMatchObject({ call_styles_deleted: 1, coaching_plans_deleted: 2 });
    const report = await runRetentionPurge();
    expect(report.error).toBeUndefined();
    expect(report).toMatchObject({ call_styles_deleted: 1, coaching_plans_deleted: 2 });
    const styles = (await pool.query<{ call_id: string }>('SELECT call_id FROM agency_call_style')).rows.map((r) => r.call_id);
    expect(styles).toEqual([recentCall]);
    expect((await pool.query('SELECT id FROM agency_calls WHERE id = $1', [oldCall])).rows).toEqual([]);
    const plans = (await pool.query<{ id: string }>('SELECT id FROM agency_coaching_plans ORDER BY created_at')).rows.map((r) => r.id).sort();
    expect(plans).toEqual([closedRecently, activeInReview].sort());
    expect(plans).not.toContain(closedLongAgo);
    expect(plans).not.toContain(neverClosedPastReview);
  });

  it('the talking style step reads only the rows past the window, on idx_agency_call_style_started (its plan, sequential scans off)', async () => {
    const pool = getTestPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const cutoff = new Date(Date.now() - 85 * 86_400_000);
      for (const sql of [DELETE_OLD_CALL_STYLES_SQL, CALL_STYLE_COUNT_SQL]) {
        // The across-tenants parameters: the bound, no tenant with its own period, the deployment's cutoff.
        const base = [cutoff, [], [], cutoff];
        const { rows } = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`, sql === CALL_STYLE_COUNT_SQL ? base : [...base, 500]);
        const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
        expect(plan, sql).toContain('idx_agency_call_style_started');
        expect(plan, sql).not.toMatch(/Seq Scan on agency_call_style/);
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('purges old jobs before old calls while preserving recent rows', async () => {
    cfg.config.retention.agencyRetentionDays = 85;
    const old = await insertWebrtcCall();
    const recent = await insertWebrtcCall();
    const pool = getTestPool();
    await pool.query(`INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id) VALUES ($1, $2, $3)`, [old.id, DEFAULTS.tenantId, DEFAULTS.accountId]);
    await pool.query(`INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id) VALUES ($1, $2, $3)`, [recent.id, DEFAULTS.tenantId, DEFAULTS.accountId]);
    await age(old.id, 90);
    await pool.query(`UPDATE dialer_analysis_jobs SET created_at = now() - interval '90 days' WHERE call_id = $1`, [old.id]);

    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.tables['dialer_analysis_jobs']).toBe(1);
    expect(report.tables['agency_calls']).toBe(1);
    expect((await pool.query(`SELECT id FROM agency_calls WHERE id = $1`, [old.id])).rows).toEqual([]);
    expect((await pool.query(`SELECT id FROM agency_calls WHERE id = $1`, [recent.id])).rows).toHaveLength(1);
    expect((await pool.query(`SELECT 1 FROM dialer_analysis_jobs WHERE call_id = $1`, [recent.id])).rows).toHaveLength(1);
  });

  it('nulls only aged transcripts (and their provenance) while the analysis and the row survive', async () => {
    cfg.config.retention.agencyTranscriptRetentionDays = 30;
    const oldT = await insertWebrtcCall({ conversation_log: transcript('erase transcript'), transcript_meta: meta(), call_analysis: analysis(), analysis_status: 'completed' });
    const recentT = await insertWebrtcCall({ conversation_log: transcript('keep transcript'), transcript_meta: meta(), call_analysis: analysis(), analysis_status: 'completed' });
    await age(oldT.id, 31);

    const report = await runRetentionPurge();

    expect(report.agency_transcripts_nulled).toBe(1);
    const pool = getTestPool();
    const o = (await pool.query(`SELECT conversation_log, transcript_meta, call_analysis, analysis_status FROM agency_calls WHERE id = $1`, [oldT.id])).rows[0]!;
    expect(o).toMatchObject({ conversation_log: null, transcript_meta: null, analysis_status: 'completed' });
    expect(o.call_analysis).toMatchObject({ common: { overall_sentiment: { label: 'positive' }, summary: 'keep this summary' } });
    const r = (await pool.query(`SELECT conversation_log, transcript_meta FROM agency_calls WHERE id = $1`, [recentT.id])).rows[0]!;
    expect(r.conversation_log).not.toBeNull();
    expect(r.transcript_meta).not.toBeNull();
  });

  it('EXIT GATE: transcript nulled at the transcript day, analysis survives to row expiry, then the row goes', async () => {
    const call = await insertWebrtcCall({ conversation_log: transcript('t'), transcript_meta: meta(), call_analysis: analysis(), analysis_status: 'completed' });
    await getTestPool().query(`INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id, status, analysis_audio_seconds) VALUES ($1, $2, $3, 'completed', 80)`, [call.id, DEFAULTS.tenantId, DEFAULTS.accountId]);
    cfg.config.retention.agencyRetentionDays = 400;
    cfg.config.retention.agencyTranscriptRetentionDays = 30;
    const pool = getTestPool();

    // Day 29: nothing yet.
    await age(call.id, 29);
    await runRetentionPurge();
    expect((await pool.query(`SELECT conversation_log FROM agency_calls WHERE id = $1`, [call.id])).rows[0]!.conversation_log).not.toBeNull();

    // Day 31: transcript gone, analysis + row + job stay.
    await age(call.id, 31);
    await runRetentionPurge();
    let row = (await pool.query(`SELECT conversation_log, transcript_meta, call_analysis FROM agency_calls WHERE id = $1`, [call.id])).rows[0]!;
    expect(row.conversation_log).toBeNull();
    expect(row.transcript_meta).toBeNull();
    expect(row.call_analysis.common.summary).toBe('keep this summary');
    expect((await pool.query(`SELECT analysis_audio_seconds FROM dialer_analysis_jobs WHERE call_id = $1`, [call.id])).rows[0]!.analysis_audio_seconds).toBe(80);

    // Day 399: analysis still there.
    await age(call.id, 399);
    await runRetentionPurge();
    row = (await pool.query(`SELECT call_analysis FROM agency_calls WHERE id = $1`, [call.id])).rows[0]!;
    expect(row.call_analysis).not.toBeNull();

    // Day 401: row expiry takes the call and its job.
    await age(call.id, 401);
    await pool.query(`UPDATE dialer_analysis_jobs SET created_at = now() - interval '401 days' WHERE call_id = $1`, [call.id]);
    await runRetentionPurge();
    expect((await pool.query(`SELECT 1 FROM agency_calls WHERE id = $1`, [call.id])).rows).toEqual([]);
    expect((await pool.query(`SELECT 1 FROM dialer_analysis_jobs WHERE call_id = $1`, [call.id])).rows).toEqual([]);
  });

  it('a call inside the period is kept, and so is its transcript with no transcript window (SEC100)', async () => {
    // Was "with no window configured nothing is deleted": there is always a period now (180 days
    // by default); the longest, 3650 days, keeps a call 3000 days old.
    const call = await insertWebrtcCall({ conversation_log: transcript('t'), call_analysis: analysis() });
    await age(call.id, 3000);
    const report = await runRetentionPurge();
    expect(report.retention_days).toBe(3650);
    expect(report.tables).toEqual({});
    expect((await getTestPool().query(`SELECT conversation_log FROM agency_calls WHERE id = $1`, [call.id])).rows[0]!.conversation_log).not.toBeNull();
  });

  it('dry run counts but changes nothing', async () => {
    cfg.config.retention.agencyRetentionDays = 85;
    cfg.config.retention.agencyTranscriptRetentionDays = 30;
    const call = await insertWebrtcCall({ conversation_log: transcript('t'), transcript_meta: meta(), call_analysis: analysis() });
    await age(call.id, 90);
    const report = await runRetentionPurge({ dryRun: true });
    expect(report.tables['agency_calls']).toBe(1);
    expect(report.agency_transcripts_nulled).toBe(1);
    const row = (await getTestPool().query(`SELECT conversation_log FROM agency_calls WHERE id = $1`, [call.id])).rows[0]!;
    expect(row.conversation_log).not.toBeNull();
  });

  it('clears the recording link of every call that did not ask for one, any age, and nothing else (RC5)', async () => {
    // No window at all: the step runs whatever the windows say.
    const unasked = await insertWebrtcCall({});
    const asked = await insertWebrtcCall({});
    const unaskedNoLink = await insertWebrtcCall({});
    await getTestPool().query(
      `UPDATE agency_calls SET recording_requested = (id = $2), recording_url = CASE WHEN id = $3 THEN NULL ELSE 'https://recording.app.voicelink.co.in/r/' || id END,
              recording_duration_seconds = CASE WHEN id = $3 THEN NULL ELSE 61 END
        WHERE id IN ($1, $2, $3)`,
      [unasked.id, asked.id, unaskedNoLink.id]);
    await age(asked.id, 1);

    const report = await runRetentionPurge();
    expect(report.unrequested_recordings_cleared).toBe(1);
    const { rows } = await getTestPool().query(
      'SELECT id, recording_url, recording_duration_seconds FROM agency_calls WHERE id IN ($1, $2)', [unasked.id, asked.id]);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[unasked.id]).toMatchObject({ recording_url: null, recording_duration_seconds: null });
    expect(byId[asked.id]!.recording_url).toContain('/r/');
    expect(byId[asked.id]!.recording_duration_seconds).toBe(61);

    // A second run finds nothing left to clear.
    expect((await runRetentionPurge()).unrequested_recordings_cleared).toBe(0);
  });

  it('skips a call another transaction holds (never waits on it) and clears it next run; a cleared campaign call marks its Insights bucket (RC5)', async () => {
    const pool = getTestPool();
    const campaign = await insertCampaign();
    const contact = await insertContact(campaign.id);
    const held = await insertWebrtcCall({});
    const free = await insertWebrtcCall({});
    await pool.query(
      `UPDATE agency_calls SET recording_requested = false, recording_url = 'https://recording.app.voicelink.co.in/r/' || id,
              recording_duration_seconds = 30
        WHERE id IN ($1, $2)`, [held.id, free.id]);
    const dialedAt = new Date('2026-11-01T10:05:00Z');
    await insertAttempt(campaign.id, contact.id, { webrtc_call_id: free.id, dialed_at: dialedAt, state: 'ended', outcome: 'connected' });
    await pool.query('DELETE FROM agency_insights_rollup_dirty');

    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM agency_calls WHERE id = $1 FOR UPDATE', [held.id]);
      const report = await runRetentionPurge();
      expect(report.unrequested_recordings_error).toBeUndefined();
      expect(report.unrequested_recordings_cleared).toBe(1);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const url = async (id: string) =>
      (await pool.query<{ recording_url: string | null }>('SELECT recording_url FROM agency_calls WHERE id = $1', [id])).rows[0]!.recording_url;
    expect(await url(free.id)).toBeNull();
    expect(await url(held.id)).not.toBeNull();
    // 0012's row trigger: one mark for the cleared call's attempt bucket (the recompute counts as before).
    const marks = await pool.query<{ campaign_id: string; same_bucket: boolean }>(
      `SELECT campaign_id, bucket_start = agency_insights_bucket($1::timestamptz) AS same_bucket FROM agency_insights_rollup_dirty`, [dialedAt]);
    expect(marks.rows).toEqual([{ campaign_id: campaign.id, same_bucket: true }]);

    const next = await runRetentionPurge();
    expect(next.unrequested_recordings_cleared).toBe(1);
    expect(await url(held.id)).toBeNull();
  });

  it('a clean row (no transcript) is not touched by the transcript step', async () => {
    cfg.config.retention.agencyTranscriptRetentionDays = 30;
    const call = await insertWebrtcCall({ call_analysis: analysis() });
    await age(call.id, 100);
    expect((await runRetentionPurge()).agency_transcripts_nulled).toBe(0);
  });

  it('deletes automation runs finished over 90 days ago, never a pending or sending one, every run (MV39)', async () => {
    const pool = getTestPool();
    const { rows: [c] } = await pool.query(`INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids)
      VALUES (gen_random_uuid(), gen_random_uuid(), 'C', ARRAY['+919000000001']) RETURNING id, tenant_id, account_id`);
    const insert = (status: string, finishedDaysAgo: number | null) => pool.query(
      `INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind,
         attempt_id, payload, status, claimed_at, finished_at)
       VALUES ($1, $2, $3, 'r', '{}', 'call.dispositioned', 'campaign', 'run_automation', gen_random_uuid(), '{}', $4,
         now(), CASE WHEN $5::int IS NULL THEN NULL ELSE now() - make_interval(days => $5::int) END)`,
      [c.tenant_id, c.account_id, c.id, status, finishedDaysAgo]);
    for (const status of ['sent', 'failed', 'skipped', 'cancelled', 'delivered', 'read']) await insert(status, 91);
    await insert('sent', 89);
    await insert('pending', null);
    await insert('sending', null);
    // Made long ago and never finished: still never deleted (the status decides, not the age).
    await pool.query(`UPDATE agency_action_runs SET created_at = now() - interval '200 days', next_attempt_at = now() - interval '200 days'
                       WHERE status IN ('pending', 'sending')`);
    const dry = await runRetentionPurge({ dryRun: true });
    expect(dry.action_runs_deleted).toBe(6);
    expect((await pool.query('SELECT count(*)::int AS n FROM agency_action_runs')).rows[0]).toEqual({ n: 9 });
    const report = await runRetentionPurge();
    expect(report.action_runs_error).toBeUndefined();
    expect(report.action_runs_deleted).toBe(6);
    const { rows } = await pool.query<{ status: string }>('SELECT status FROM agency_action_runs ORDER BY status');
    expect(rows.map((r) => r.status)).toEqual(['pending', 'sending', 'sent']);
  });

  it('deletes finished runs on the call-data window when it is shorter, so no payload outlives its call (MV39)', async () => {
    const pool = getTestPool();
    cfg.config.retention.agencyRetentionDays = 40;
    const { rows: [c] } = await pool.query(`INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids)
      VALUES (gen_random_uuid(), gen_random_uuid(), 'C', ARRAY['+919000000001']) RETURNING id, tenant_id, account_id`);
    const insert = (finishedDaysAgo: number) => pool.query(
      `INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind,
         attempt_id, payload, status, claimed_at, finished_at)
       VALUES ($1, $2, $3, 'r', '{}', 'call.dispositioned', 'campaign', 'whatsapp_template', gen_random_uuid(),
         '{"to": "+919800000001"}', 'sent', now(), now() - make_interval(days => $4::int))`,
      [c.tenant_id, c.account_id, c.id, finishedDaysAgo]);
    await insert(41);
    await insert(60);
    await insert(39);
    const report = await runRetentionPurge();
    expect(report.action_run_retention_days).toBe(40);
    expect(report.action_runs_deleted).toBe(2);
    expect((await pool.query('SELECT count(*)::int AS n FROM agency_action_runs')).rows[0]).toEqual({ n: 1 });
  });

  it('deletes the webhook receiver\'s de-dup rows received over 30 days ago, every run whatever the windows, and keeps the rest (MV114)', async () => {
    const pool = getTestPool();
    const tenant = (await insertTenant()).id as string;
    const { rows: [link] } = await pool.query<{ id: string }>(
      `INSERT INTO agency_integration_links (tenant_id, account_id, provider, external_integration_id, external_integration_name,
         external_account_id, external_account_name, external_tenant_id, external_tenant_name, external_key_id, key_prefix,
         created_by, updated_by, key_ciphertext, key_wrapped_dek, key_kek_id)
       VALUES ($1, gen_random_uuid(), 'magickvoice', 'int_1', 'Agency link', 'acc_1', 'Collections', 'ten_1', 'Acme', 'key_1',
         'mvk_live_3fa9c1', gen_random_uuid(), gen_random_uuid(), '\\x6374', '\\x64656b', 'env:v1')
       RETURNING id`, [tenant]);
    const insert = (eventId: string, daysAgo: number) => pool.query(
      `INSERT INTO agency_integration_events (link_id, event_id, tenant_id, account_id, event_type, result, received_at)
       SELECT id, $2, tenant_id, account_id, 'message.delivered', 'applied', now() - make_interval(days => $3::int)
         FROM agency_integration_links WHERE id = $1`,
      [link!.id, eventId, daysAgo]);
    await insert('evt_old', 31);
    await insert('evt_older', 120);
    await insert('evt_inside', 29);
    await insert('evt_new', 0);
    // No window configured: the step runs all the same.
    const dry = await runRetentionPurge({ dryRun: true });
    expect(dry.integration_events_deleted).toBe(2);
    expect((await pool.query('SELECT count(*)::int AS n FROM agency_integration_events')).rows[0]).toEqual({ n: 4 });
    const report = await runRetentionPurge();
    expect(report.integration_events_error).toBeUndefined();
    expect(report.integration_events_deleted).toBe(2);
    const kept = (await pool.query<{ event_id: string }>('SELECT event_id FROM agency_integration_events ORDER BY received_at')).rows.map((r) => r.event_id);
    expect(kept).toEqual(['evt_inside', 'evt_new']);
    expect((await runRetentionPurge()).integration_events_deleted).toBe(0);
  });

  it('deletes supervisor messages sent over 90 days ago, every run whatever the windows, and keeps the rest (LF5)', async () => {
    const pool = getTestPool();
    const insert = async (daysAgo: number, text: string) => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO agency_supervisor_messages (tenant_id, account_id, session_id, agent_user_id, sender_user_id, text, sent_at, delivered)
         VALUES ($1, $2, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), $3, now() - make_interval(days => $4), true)
         RETURNING id`,
        [DEFAULTS.tenantId, DEFAULTS.accountId, text, daysAgo]);
      return rows[0]!.id;
    };
    await insert(91, 'old one');
    await insert(200, 'older one');
    const edge = await insert(89, 'inside the window');
    const recent = await insert(0, 'today');
    // No window configured: the step runs all the same.
    const dry = await runRetentionPurge({ dryRun: true });
    expect(dry.supervisor_messages_deleted).toBe(2);
    expect((await pool.query('SELECT count(*)::int AS n FROM agency_supervisor_messages')).rows[0]).toEqual({ n: 4 });
    const report = await runRetentionPurge();
    expect(report.error).toBeUndefined();
    expect(report.supervisor_messages_error).toBeUndefined();
    expect(report.supervisor_messages_deleted).toBe(2);
    const kept = (await pool.query<{ id: string }>('SELECT id FROM agency_supervisor_messages ORDER BY sent_at')).rows.map((r) => r.id);
    expect(kept).toEqual([edge, recent]);
    expect((await runRetentionPurge()).supervisor_messages_deleted).toBe(0);
  });
});
