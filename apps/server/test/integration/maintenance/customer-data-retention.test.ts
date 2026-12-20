import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertRow, insertTenant } from '../../../../../packages/db/test/integration/fixtures.js';

/*
 * Real Postgres: the retention purge's customer data (docs/security.md §6, SEC100, SEC103, SEC107).
 * Each tenant's period (its own, or the deployment's) takes the ended calls with their jobs and
 * readings, the attempts, the soft-phone and inbound calls, the contacts nothing waits on, the
 * settled outbox rows, the removed DNC entries and the roster uploads (files first); keeps every
 * row inside the period, everything a running campaign may still dial, the DNC list itself and the
 * Insights rollup; walks a backlog larger than a batch; and a dry run changes nothing.
 */
const cfg = vi.hoisted(() => ({
  config: {
    server: { env: 'test' },
    retention: {
      minDays: 30, agencyRetentionDays: 180, agencyTranscriptRetentionDays: undefined as number | undefined,
      agencyActionRunRetentionDays: 90,
    },
  },
}));
vi.mock('../../../src/config/index.js', () => cfg);
const bucket = vi.hoisted(() => ({
  deleted: [] as string[],
  failOn: null as string | null,
  /** The objects the bucket lists, by key: what the abandoned-uploads step reads (SEC103a). */
  objects: new Map<string, Date>(),
  listedPrefixes: [] as string[],
}));
vi.mock('../../../src/storage/s3.js', () => ({
  deleteFile: async (key: string) => {
    if (key === bucket.failOn) throw new Error('AccessDenied');
    bucket.deleted.push(key);
    bucket.objects.delete(key);
  },
  isStorageConfigured: () => true,
  // Pages of two, so the step reads more than one page.
  listObjectPages: async function* (prefix: string) {
    bucket.listedPrefixes.push(prefix);
    const all = [...bucket.objects].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, lastModified]) => ({ key, lastModified }));
    for (let i = 0; i < all.length; i += 2) yield all.slice(i, i + 2);
  },
}));
const { runRetentionPurge } = await import('../../../src/maintenance/retention-purge.js');
const { CONTACT_BATCH_SIZE } = await import('../../../src/maintenance/retention-tenant-rows.js');
const { agencyContactRepository } = await import('../../../src/db/repositories/agency.repository.js');

const pool = () => getTestPool();
const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
const count = async (sql: string, params: unknown[] = []) => (await pool().query<{ n: number }>(sql, params)).rows[0]!.n;

interface World { tenant: string; account: string; running: string; finished: string }

async function world(): Promise<World> {
  const tenant = (await insertTenant()).id as string;
  const account = (await insertRow('accounts', { tenant_id: tenant, name: 'North', slug: `a-${randomUUID()}` })).id as string;
  const campaign = async (status: string, updatedDaysAgo: number) => (await insertRow('agency_campaigns', {
    tenant_id: tenant, account_id: account, name: `C ${status}`, caller_ids: ['+14155550100'], status,
    updated_at: ago(updatedDaysAgo),
  })).id as string;
  return { tenant, account, running: await campaign('running', 1), finished: await campaign('completed', 200) };
}

async function contact(w: World, campaignId: string, state: string, daysAgo: number, phone = '+919800000001'): Promise<string> {
  return (await insertRow('agency_contacts', {
    campaign_id: campaignId, tenant_id: w.tenant, account_id: w.account, phone_e164: phone, state,
    created_at: ago(daysAgo + 1), updated_at: ago(daysAgo),
  })).id as string;
}

async function attempt(w: World, campaignId: string, contactId: string, daysAgo: number, o: Record<string, unknown> = {}): Promise<string> {
  return (await insertRow('agency_call_attempts', {
    campaign_id: campaignId, contact_id: contactId, tenant_id: w.tenant, account_id: w.account,
    attempt_number: Math.floor(Math.random() * 1e9), caller_id: '+14155550100', state: 'ended',
    dialed_at: ago(daysAgo), created_at: ago(daysAgo), ...o,
  })).id as string;
}

async function call(w: World, daysAgo: number, status = 'completed'): Promise<string> {
  return (await insertRow('agency_calls', {
    tenant_id: w.tenant, account_id: w.account, caller_id: '+14155550100', destination_phone: '+919800000001',
    provider: 'voicelink', status, metadata: '{}', created_at: ago(daysAgo),
  })).id as string;
}

async function session(w: World): Promise<string> {
  return (await insertRow('agency_agent_sessions', { tenant_id: w.tenant, account_id: w.account, agent_user_id: randomUUID(), campaign_id: w.running })).id as string;
}

async function manualCall(w: World, daysAgo: number, settled: boolean): Promise<string> {
  return (await insertRow('agency_manual_calls', {
    tenant_id: w.tenant, account_id: w.account, session_id: await session(w), agent_user_id: randomUUID(),
    destination_e164: '+919800000001', caller_id: '+14155550100', state: 'ended', ended_at: ago(daysAgo),
    settled_at: settled ? ago(daysAgo) : null, created_at: ago(daysAgo),
  })).id as string;
}

async function inboundCall(w: World, daysAgo: number, o: Record<string, unknown> = {}): Promise<string> {
  return (await insertRow('agency_inbound_calls', {
    tenant_id: w.tenant, account_id: w.account, provider_call_id: `CA-${randomUUID()}`, from_e164: '+919800000001',
    to_e164: '+14155550100', state: 'ended', outcome: 'closed', arrived_at: ago(daysAgo), ended_at: ago(daysAgo), ...o,
  })).id as string;
}

beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 }); });
beforeEach(async () => {
  await truncateAll();
  cfg.config.retention.agencyRetentionDays = 180;
  cfg.config.retention.minDays = 30;
  bucket.deleted = [];
  bucket.failOn = null;
  bucket.objects = new Map();
  bucket.listedPrefixes = [];
});
afterAll(async () => { await closePool(); await closeTestPool(); });

describe('customer data past the retention period (SEC103)', () => {
  it('deletes every kind of customer row past the period and keeps every row inside it', async () => {
    const w = await world();
    const oldCall = await call(w, 200);
    const newCall = await call(w, 10);
    await pool().query(`INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id, status) VALUES ($1, $2, $3, 'completed'), ($4, $2, $3, 'completed')`,
      [oldCall, w.tenant, w.account, newCall]);
    const done = await contact(w, w.running, 'completed', 200);
    const oldAttempt = await attempt(w, w.running, done, 200, { disposition_code: 'promise', promise_date: '2026-01-01', promise_amount: 5000 });
    const keepContact = await contact(w, w.running, 'completed', 10);
    const newAttempt = await attempt(w, w.running, keepContact, 10);
    const oldManual = await manualCall(w, 200, true);
    const newManual = await manualCall(w, 10, true);
    const oldInbound = await inboundCall(w, 200);
    const newInbound = await inboundCall(w, 10);
    await insertRow('agency_dnc_outbox', { tenant_id: w.tenant, phone_e164: '+919800000001', status: 'landed', updated_at: ago(200) });
    await insertRow('agency_dnc_outbox', { tenant_id: w.tenant, phone_e164: '+919800000002', status: 'landed', updated_at: ago(10) });
    await insertRow('dnc_entry_removals', { id: randomUUID(), tenant_id: w.tenant, phone_e164: '+919800000001', source: 'agent', created_at: ago(300), deleted_at: ago(200), deleted_via: 'dnc_page' });
    const keptRemoval = (await insertRow('dnc_entry_removals', { id: randomUUID(), tenant_id: w.tenant, phone_e164: '+919800000002', source: 'agent', created_at: ago(300), deleted_at: ago(10), deleted_via: 'dnc_page' })).id;
    const dnc = (await insertRow('dnc_entries', { tenant_id: w.tenant, phone_e164: '+919800000001', source: 'agent', created_at: ago(400) })).id;
    await insertRow('agency_ingest_jobs', { tenant_id: w.tenant, account_id: w.account, campaign_id: w.running, file_name: 'old.csv', phone_column: 'phone',
      s3_key: 'uploads/old.csv', rejected_s3_key: 'uploads/old-rejected.csv', status: 'completed', created_at: ago(201), finished_at: ago(200),
      rejected_sample: JSON.stringify([{ phone: '+919800000009' }]) });
    await insertRow('agency_ingest_jobs', { tenant_id: w.tenant, account_id: w.account, campaign_id: w.running, file_name: 'new.csv', phone_column: 'phone',
      s3_key: 'uploads/new.csv', status: 'completed', created_at: ago(11), finished_at: ago(10) });

    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.tenants_failed).toBe(0);
    expect(report.tables).toMatchObject({
      agency_calls: 1, dialer_analysis_jobs: 1, agency_call_attempts: 1, agency_manual_calls: 1, agency_inbound_calls: 1,
      agency_contacts: 1, agency_dnc_outbox: 1, dnc_entry_removals: 1, agency_ingest_jobs: 1,
    });
    expect((await pool().query('SELECT id FROM agency_calls')).rows).toEqual([{ id: newCall }]);
    expect(await count('SELECT count(*)::int AS n FROM dialer_analysis_jobs WHERE call_id = $1', [oldCall])).toBe(0);
    expect((await pool().query('SELECT id FROM agency_call_attempts')).rows).toEqual([{ id: newAttempt }]);
    expect(oldAttempt).not.toBe(newAttempt);
    expect((await pool().query('SELECT id FROM agency_contacts')).rows).toEqual([{ id: keepContact }]);
    expect((await pool().query('SELECT id FROM agency_manual_calls')).rows).toEqual([{ id: newManual }]);
    expect(oldManual).not.toBe(newManual);
    expect((await pool().query('SELECT id FROM agency_inbound_calls')).rows).toEqual([{ id: newInbound }]);
    expect(oldInbound).not.toBe(newInbound);
    expect(await count('SELECT count(*)::int AS n FROM agency_dnc_outbox')).toBe(1);
    expect((await pool().query('SELECT id FROM dnc_entry_removals')).rows).toEqual([{ id: keptRemoval }]);
    // The DNC list itself is never purged: it is what keeps the number from being called.
    expect((await pool().query('SELECT id FROM dnc_entries')).rows).toEqual([{ id: dnc }]);
    expect(bucket.deleted.sort()).toEqual(['uploads/old-rejected.csv', 'uploads/old.csv']);
    expect(report.roster_files_deleted).toBe(2);
    expect((await pool().query('SELECT file_name FROM agency_ingest_jobs')).rows).toEqual([{ file_name: 'new.csv' }]);
  });

  it('a running campaign keeps every contact it may still dial; a finished one long untouched does not', async () => {
    const w = await world();
    const pending = await contact(w, w.running, 'pending', 200);
    const exhausted = await contact(w, w.running, 'exhausted', 200);
    const withLiveAttempt = await contact(w, w.running, 'suppressed', 200);
    await attempt(w, w.running, withLiveAttempt, 1, { state: 'dialing', dialed_at: null });
    const heldBySoftphone = await contact(w, w.running, 'completed', 200);
    await insertRow('agency_manual_calls', {
      tenant_id: w.tenant, account_id: w.account, session_id: await session(w), agent_user_id: randomUUID(),
      destination_e164: '+919800000001', caller_id: '+14155550100', contact_id: heldBySoftphone, campaign_id: w.running,
      state: 'ended', ended_at: ago(1), created_at: ago(1),
    });
    const inFlight = await contact(w, w.finished, 'in_flight', 200);
    const finishedPending = await contact(w, w.finished, 'pending', 200);

    await runRetentionPurge();

    const left = (await pool().query<{ id: string }>('SELECT id FROM agency_contacts')).rows.map((r) => r.id).sort();
    expect(left).toEqual([pending, withLiveAttempt, heldBySoftphone, inFlight].sort());
    expect(left).not.toContain(exhausted);
    expect(left).not.toContain(finishedPending);
  });

  it('never deletes a call in progress, an attempt not ended, a soft-phone call not settled or an inbound call with its voicemail', async () => {
    const w = await world();
    const ringing = await call(w, 0.5, 'ringing');
    const stuck = await call(w, 200, 'initiating');
    const transcribing = await call(w, 200);
    await pool().query(`INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id, status) VALUES ($1, $2, $3, 'transcribing')`,
      [transcribing, w.tenant, w.account]);
    const k = await contact(w, w.running, 'pending', 1);
    const live = await attempt(w, w.running, k, 200, { state: 'bridged' });
    const unsettled = await manualCall(w, 200, false);
    const voicemail = await inboundCall(w, 200, { voicemail_key: 'inbound-voicemail/x.wav' });
    cfg.config.retention.agencyRetentionDays = 30;

    // The voicemail step deletes the object; the call row goes on the run after.
    const first = await runRetentionPurge();
    expect(first.inbound_voicemails_deleted).toBe(1);

    const calls = (await pool().query<{ id: string }>('SELECT id FROM agency_calls')).rows.map((r) => r.id).sort();
    expect(calls).toEqual([ringing, transcribing].sort());
    expect(calls).not.toContain(stuck);
    expect((await pool().query('SELECT id FROM agency_call_attempts')).rows).toEqual([{ id: live }]);
    expect((await pool().query('SELECT id FROM agency_manual_calls')).rows).toEqual([{ id: unsettled }]);
    expect((await pool().query('SELECT id FROM agency_inbound_calls')).rows).toEqual([{ id: voicemail }]);

    await runRetentionPurge();
    expect(await count('SELECT count(*)::int AS n FROM agency_inbound_calls')).toBe(0);
  });

  it('keeps a contact an inbound call matched while the call is live or owes its outcome, so a callback lands on it (SEC103b)', async () => {
    const w = await world();
    // Exhausted and untouched for 200 days: matching a caller to it changes neither.
    const talking = await contact(w, w.running, 'exhausted', 200, '+919800000011');
    const wrapUp = await contact(w, w.running, 'exhausted', 200, '+919800000012');
    const settled = await contact(w, w.running, 'exhausted', 200, '+919800000013');
    const agent = randomUUID();
    const match = (contactId: string) => ({ matched_contact_id: contactId, matched_campaign_id: w.running });
    // The agent is talking to the caller.
    await inboundCall(w, 0, {
      ...match(talking), state: 'connected', outcome: null, ended_at: null, session_id: await session(w),
      offered_at: ago(0), offer_count: 1, answered_at: ago(0), bridged_at: ago(0), answered_by_user_id: agent,
    });
    // The call ended; the agent is in wrap-up, the outcome still owed.
    const owed = await inboundCall(w, 0, {
      ...match(wrapUp), outcome: 'answered', answered_at: ago(0), bridged_at: ago(0), answered_by_user_id: agent, settled_at: null,
    });
    // Settled long ago: it holds nothing.
    await inboundCall(w, 0, {
      ...match(settled), outcome: 'answered', answered_at: ago(0), bridged_at: ago(0), answered_by_user_id: agent, settled_at: ago(0),
    });

    const report = await runRetentionPurge();

    expect(report.tenants_failed).toBe(0);
    const left = (await pool().query<{ id: string }>('SELECT id FROM agency_contacts')).rows.map((r) => r.id).sort();
    expect(left).toEqual([talking, wrapUp].sort());

    // The agent files "call back tomorrow": the contact it matched is still there to reopen.
    const at = new Date(Date.now() + 86_400_000);
    const landed = await agencyContactRepository.settleFromInbound({
      inboundCallId: owed, settlement: { kind: 'callback', at }, lastDisposition: 'callback',
    });
    expect(landed).toMatchObject({ contactId: wrapUp, state: 'pending', applied: 'settled' });
    expect(landed!.nextAttemptAt!.getTime()).toBe(at.getTime());
  });

  it('a tenant\'s own period wins for it, and only it (SEC100)', async () => {
    const long = await world();
    const short = await world();
    const def = await world();
    await insertRow('tenant_data_retention', { tenant_id: long.tenant, retention_days: 400 });
    await insertRow('tenant_data_retention', { tenant_id: short.tenant, retention_days: 60 });
    const keptLong = await call(long, 200);
    const goneShort = await call(short, 90);
    const keptDefault = await call(def, 90);
    const goneDefault = await call(def, 200);

    const report = await runRetentionPurge();

    expect(report.tenant_periods).toEqual({ [long.tenant]: 400, [short.tenant]: 60 });
    const left = (await pool().query<{ id: string }>('SELECT id FROM agency_calls')).rows.map((r) => r.id).sort();
    expect(left).toEqual([keptLong, keptDefault].sort());
    expect(left).not.toContain(goneShort);
    expect(left).not.toContain(goneDefault);
  });

  it('a period saved before the floor was raised is held to the floor, on every cutoff (SEC100a)', async () => {
    const w = await world();
    // Saved at 30 days while the floor was 30; the operator then raised RETENTION_MIN_DAYS to 90.
    await insertRow('tenant_data_retention', { tenant_id: w.tenant, retention_days: 30 });
    cfg.config.retention.minDays = 90;
    const keptCall = await call(w, 60);
    const goneCall = await call(w, 100);
    const keptContact = await contact(w, w.running, 'completed', 60);
    await insertRow('agency_ingest_jobs', { tenant_id: w.tenant, account_id: w.account, campaign_id: w.running, file_name: 'kept.csv', phone_column: 'phone',
      s3_key: 'uploads/kept.csv', status: 'completed', created_at: ago(61), finished_at: ago(60) });

    const report = await runRetentionPurge();

    expect(report.error).toBeUndefined();
    expect(report.tenant_periods).toEqual({ [w.tenant]: 90 });
    expect(report.tenant_periods_raised).toEqual([w.tenant]);
    expect((await pool().query('SELECT id FROM agency_calls')).rows).toEqual([{ id: keptCall }]);
    expect(goneCall).not.toBe(keptCall);
    expect((await pool().query('SELECT id FROM agency_contacts')).rows).toEqual([{ id: keptContact }]);
    expect(await count('SELECT count(*)::int AS n FROM agency_ingest_jobs')).toBe(1);
    expect(bucket.deleted).toEqual([]);
  });

  it('keeps the Insights rollup: deleting attempts marks no bucket for a rebuild (SEC107)', async () => {
    const w = await world();
    const k = await contact(w, w.finished, 'completed', 200);
    await attempt(w, w.finished, k, 200);
    await attempt(w, w.finished, k, 201);
    await pool().query('DELETE FROM agency_insights_rollup_dirty');
    await insertRow('agency_insights_rollup_buckets', { campaign_id: w.finished, bucket_start: new Date(Math.floor(ago(200).getTime() / 900_000) * 900_000) });

    await runRetentionPurge();

    expect(await count('SELECT count(*)::int AS n FROM agency_call_attempts')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM agency_insights_rollup_dirty')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM agency_insights_rollup_buckets WHERE campaign_id = $1', [w.finished])).toBe(1);
  });

  it('walks a backlog larger than a batch, in batches, to the end', async () => {
    const w = await world();
    const n = CONTACT_BATCH_SIZE * 2 + 37;
    await pool().query(
      `INSERT INTO agency_contacts (campaign_id, tenant_id, account_id, phone_e164, state, created_at, updated_at)
       SELECT $1, $2, $3, '+9198' || lpad(g::text, 8, '0'), 'completed', now() - interval '300 days', now() - interval '300 days'
         FROM generate_series(1, $4) g`,
      [w.running, w.tenant, w.account, n]);
    await contact(w, w.running, 'completed', 10);

    const report = await runRetentionPurge();

    expect(report.tables['agency_contacts']).toBe(n);
    expect(await count('SELECT count(*)::int AS n FROM agency_contacts')).toBe(1);
  });

  it('a roster file that cannot be deleted keeps its import row for the next run', async () => {
    const w = await world();
    await insertRow('agency_ingest_jobs', { tenant_id: w.tenant, account_id: w.account, file_name: 'old.csv', phone_column: 'phone',
      s3_key: 'uploads/denied.csv', status: 'failed', created_at: ago(201), finished_at: ago(200) });
    bucket.failOn = 'uploads/denied.csv';

    const report = await runRetentionPurge();

    expect(report.roster_files_failed).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM agency_ingest_jobs')).toBe(1);
    bucket.failOn = null;
    await runRetentionPurge();
    expect(await count('SELECT count(*)::int AS n FROM agency_ingest_jobs')).toBe(0);
  });

  it('deletes a roster file no import names once past its grace, and keeps every file an import names (SEC103a)', async () => {
    const w = await world();
    const other = await world();
    const key = (tenant: string, name: string) => `agency-ingest/${tenant}/${randomUUID()}/${name}`;
    // Uploaded, then the wizard was closed on the mapping screen: no import was ever started.
    const abandoned = key(w.tenant, 'customers.csv');
    const abandonedWorkbook = key(other.tenant, 'customers.xlsx.csv');
    // Uploaded a day ago: the wizard may still be open.
    const fresh = key(w.tenant, 'today.csv');
    // Checked (a dry run names it), never imported: the check's row keeps it until its period.
    const checked = key(w.tenant, 'checked.csv');
    // Imported: the upload and its rejected and skipped rows are the import's.
    const imported = key(w.tenant, 'imported.csv');
    const jobFolder = `agency-ingest/${w.tenant}/${randomUUID()}`;
    const rejected = `${jobFolder}/rejected-rows.csv`;
    const skipped = `${jobFolder}/skipped-rows.csv`;
    // A job's export it never named (it stopped part way): no row names it.
    const strayExport = `agency-ingest/${w.tenant}/${randomUUID()}/rejected-rows.csv`;
    // Another tenant's row naming the same key does not claim it for this tenant.
    const claimedElsewhere = key(w.tenant, 'elsewhere.csv');
    // Not in the shape the upload route mints: never touched.
    const foreign = 'agency-ingest/legacy/customers.csv';
    for (const k of [abandoned, abandonedWorkbook, checked, imported, rejected, skipped, strayExport, claimedElsewhere, foreign]) {
      bucket.objects.set(k, ago(8));
    }
    bucket.objects.set(fresh, ago(1));
    await insertRow('agency_ingest_jobs', { tenant_id: w.tenant, account_id: w.account, campaign_id: null, file_name: 'checked.csv',
      phone_column: 'phone', s3_key: checked, status: 'completed', created_at: ago(8), finished_at: ago(8) });
    await insertRow('agency_ingest_jobs', { tenant_id: w.tenant, account_id: w.account, campaign_id: w.running, file_name: 'imported.csv',
      phone_column: 'phone', s3_key: imported, rejected_s3_key: rejected, skipped_s3_key: skipped, status: 'completed',
      created_at: ago(8), finished_at: ago(8) });
    await insertRow('agency_ingest_jobs', { tenant_id: other.tenant, account_id: other.account, campaign_id: other.running,
      file_name: 'elsewhere.csv', phone_column: 'phone', s3_key: claimedElsewhere, status: 'completed', created_at: ago(8), finished_at: ago(8) });

    const dry = await runRetentionPurge({ dryRun: true });
    expect(dry.abandoned_uploads_deleted).toBe(4);
    expect(bucket.deleted).toEqual([]);

    const report = await runRetentionPurge();

    expect(report.abandoned_uploads_error).toBeUndefined();
    expect(report.abandoned_uploads_deleted).toBe(4);
    expect(report.abandoned_uploads_failed).toBe(0);
    expect(bucket.listedPrefixes.at(-1)).toBe('agency-ingest/');
    expect([...bucket.deleted].sort()).toEqual([abandoned, abandonedWorkbook, strayExport, claimedElsewhere].sort());
    expect(await count('SELECT count(*)::int AS n FROM agency_ingest_jobs')).toBe(3);
  });

  it('a tenant period shorter than the grace wins for its files; a file the bucket refuses is retried next run (SEC103a)', async () => {
    cfg.config.retention.minDays = 1;
    const w = await world();
    await insertRow('tenant_data_retention', { tenant_id: w.tenant, retention_days: 2 });
    const old = `agency-ingest/${w.tenant}/${randomUUID()}/customers.csv`;
    const refused = `agency-ingest/${w.tenant}/${randomUUID()}/refused.csv`;
    const inside = `agency-ingest/${w.tenant}/${randomUUID()}/inside.csv`;
    bucket.objects.set(old, ago(3));
    bucket.objects.set(refused, ago(3));
    bucket.objects.set(inside, ago(1));
    bucket.failOn = refused;

    const report = await runRetentionPurge();

    expect(report.abandoned_uploads_deleted).toBe(1);
    expect(report.abandoned_uploads_failed).toBe(1);
    expect(bucket.deleted).toEqual([old]);
    expect([...bucket.objects.keys()].sort()).toEqual([inside, refused].sort());

    bucket.failOn = null;
    expect((await runRetentionPurge()).abandoned_uploads_deleted).toBe(1);
    expect([...bucket.objects.keys()]).toEqual([inside]);
  });

  it('a dry run counts what a run would delete and changes nothing', async () => {
    const w = await world();
    await call(w, 200);
    const k = await contact(w, w.running, 'exhausted', 200);
    await attempt(w, w.running, k, 200);

    const dry = await runRetentionPurge({ dryRun: true });

    expect(dry.tables).toMatchObject({ agency_calls: 1, agency_call_attempts: 1, agency_contacts: 1 });
    expect(await count('SELECT count(*)::int AS n FROM agency_calls')).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM agency_contacts')).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM agency_call_attempts')).toBe(1);
  });
});
