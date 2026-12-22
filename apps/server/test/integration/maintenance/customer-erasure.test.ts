import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolClient } from 'pg';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertRow, insertTenant } from '../../../../../packages/db/test/integration/fixtures.js';

/*
 * Real Postgres: "Erase this number" (docs/security.md §6, SEC111–SEC116), the service the console
 * and super-admin routes share. One number's every row, in every table that holds it: the roster
 * rows, their attempts (and assignment history), the soft-phone and inbound calls, every call record
 * of those calls and every record to the number nothing names, their analysis jobs, talking style
 * readings and coaching-plan evidence (0093's trigger), the automation runs, the settled DNC
 * messages, the removed DNC entries, the rows of a roster import's review sample, the stored
 * voicemails (after the commit). The number then stays on the Do Not Call list (`source: 'erasure'`),
 * unless the caller chose not to block it: then the list is not touched (SEC113, mutation-checked).
 *
 * Pinned besides: another number's rows, another account's (an account-scoped erasure) and another
 * tenant's are untouched; a live call refuses the whole erasure with nothing changed; the audit row
 * is in the same transaction (a failed audit write erases nothing) and holds a keyed hash, never the
 * number; a second erasure finds nothing; the Insights rollup keeps its counts; a file the bucket
 * refuses is counted, not hidden; the call records' statement reads the 0117 index.
 */
const bucket = vi.hoisted(() => ({ deleted: [] as string[], failOn: null as string | null }));
vi.mock('../../../src/storage/s3.js', () => ({
  deleteAllVersions: async (key: string) => {
    if (key === bucket.failOn) throw new Error('AccessDenied');
    bucket.deleted.push(key);
  },
  isStorageConfigured: () => true,
}));

const {
  eraseCustomerNumber, tenantErasureScope, ErasureInProgressError, ERASURE_CALLS_SQL,
} = await import('../../../src/agency/customer-erasure.js');
const { platformAuditLogger } = await import('../../../src/audit/platform/audit-logger.js');
const { SYSTEM_AUDIT_ACTOR } = await import('../../../src/audit/platform/audit-actor.js');
const { auditNumberHash } = await import('../../../src/audit/number-hash.js');
const { auditManualCallOverrides } = await import('../../../src/agency/softphone/softphone-audit.js');
const { agencyManualCallRepository } = await import('../../../src/db/repositories/agency.repository.js');
const { withTransaction } = await import('@magick-agency/db/utils/transaction');
const { dncRepository, DncEntryLockedError } = await import('../../../src/dnc/dnc.repository.js');
type ErasureScope = import('../../../src/agency/customer-erasure.js').ErasureScope;
type ErasureOutcome = import('../../../src/agency/customer-erasure.js').ErasureOutcome;

const NUMBER = '+919876500001';
const OTHER = '+919876500002';
const pool = () => getTestPool();
const count = async (sql: string, params: unknown[] = []) => (await pool().query<{ n: number }>(sql, params)).rows[0]!.n;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

interface Place { tenant: string; account: string; campaign: string }
interface World { a: Place; b: Place; foreign: Place }

async function place(tenant: string): Promise<Place> {
  const account = (await insertRow('accounts', { tenant_id: tenant, name: 'North', slug: `a-${randomUUID()}` })).id as string;
  const campaign = (await insertRow('agency_campaigns', {
    tenant_id: tenant, account_id: account, name: 'Renewals', caller_ids: ['+14155550100'], status: 'running',
  })).id as string;
  return { tenant, account, campaign };
}

async function world(): Promise<World> {
  const tenant = (await insertTenant()).id as string;
  const foreignTenant = (await insertTenant()).id as string;
  return { a: await place(tenant), b: await place(tenant), foreign: await place(foreignTenant) };
}

async function callRecord(p: Place, phone: string, o: Record<string, unknown> = {}): Promise<string> {
  return (await insertRow('agency_calls', {
    tenant_id: p.tenant, account_id: p.account, caller_id: '+14155550100', destination_phone: phone,
    provider: 'voicelink', status: 'completed', metadata: '{}', analysis_status: 'completed', ...o,
  })).id as string;
}

async function reading(p: Place, callId: string): Promise<void> {
  await insertRow('agency_call_style', {
    call_id: callId, tenant_id: p.tenant, account_id: p.account, campaign_id: p.campaign, agent_user_id: randomUUID(),
    call_kind: 'campaign', attempt_id: randomUUID(), attempt_number: 1, call_started_at: new Date(), talk_seconds: 120,
    status: 'scored', rubric_version: 1, measure_version: 1, timing_ok: true, agent_words: 10, customer_words: 8, scored_at: new Date(),
  });
  await insertRow('agency_style_moment_feedback', {
    tenant_id: p.tenant, account_id: p.account, call_id: callId, facet: 'acknowledged', turn_index: 1, verdict: 'wrong_line',
    rubric_version: 1, created_by: randomUUID(),
  });
}

const evidence = (callId: string) => ({ call_id: callId, call_kind: 'campaign', facet: 'acknowledged', turn_index: 3, start_seconds: 12.5, kind: 'missed' });

async function session(p: Place): Promise<string> {
  return (await insertRow('agency_agent_sessions', { tenant_id: p.tenant, account_id: p.account, agent_user_id: randomUUID(), campaign_id: p.campaign })).id as string;
}

const run = (p: Place, o: Record<string, unknown>) => insertRow('agency_action_runs', {
  tenant_id: p.tenant, account_id: p.account, campaign_id: p.campaign, rule_id: 'r1', rule: '{}', call_type: 'campaign',
  action_kind: 'whatsapp_template', status: 'sent', ...o,
});

interface Seeded {
  contact: string; attempt: string; attemptCall: string; manual: string; manualCall: string;
  inbound: string; inboundCall: string; orphanCall: string; plan: string; keptCall: string; voicemail: string;
  attemptRun: string; whatsappRun: string; landed: string; pending: string; removal: string; ingest: string;
}

/** Every kind of row the number can be in, in one place. */
async function seed(p: Place, phone: string): Promise<Seeded> {
  const contact = (await insertRow('agency_contacts', {
    campaign_id: p.campaign, tenant_id: p.tenant, account_id: p.account, phone_e164: phone, state: 'completed',
    context: JSON.stringify({ name: 'Asha' }),
  })).id as string;
  const attemptCall = await callRecord(p, phone);
  const attempt = (await insertRow('agency_call_attempts', {
    campaign_id: p.campaign, contact_id: contact, tenant_id: p.tenant, account_id: p.account,
    attempt_number: 1, caller_id: '+14155550100', state: 'ended', dialed_at: ago(2), webrtc_call_id: attemptCall,
    disposition_code: 'promise', promise_date: '2026-01-01', promise_amount: 5000,
  })).id as string;
  await pool().query(`INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id, status) VALUES ($1, $2, $3, 'completed')`,
    [attemptCall, p.tenant, p.account]);
  await reading(p, attemptCall);
  const keptCall = await callRecord(p, '+919000000000');
  const plan = (await insertRow('agency_coaching_plans', {
    tenant_id: p.tenant, account_id: p.account, campaign_id: p.campaign, agent_user_id: randomUUID(), created_by: randomUUID(),
    focus_facets: '{acknowledged}', baseline: '{}', shown: '{}', review_on: '2026-12-12',
    evidence: JSON.stringify([evidence(attemptCall), evidence(keptCall)]),
  })).id as string;

  const manualCall = await callRecord(p, phone);
  const manual = (await insertRow('agency_manual_calls', {
    tenant_id: p.tenant, account_id: p.account, session_id: await session(p), agent_user_id: randomUUID(),
    destination_e164: phone, caller_id: '+14155550100', state: 'ended', ended_at: ago(1), settled_at: ago(1),
    webrtc_call_id: manualCall,
  })).id as string;

  const inboundCall = await callRecord(p, '+14155550100');
  const voicemail = `inbound-voicemail/${randomUUID()}.wav`;
  const inbound = (await insertRow('agency_inbound_calls', {
    tenant_id: p.tenant, account_id: p.account, provider_call_id: `CA-${randomUUID()}`, from_e164: phone,
    to_e164: '+14155550100', state: 'ended', outcome: 'closed', arrived_at: ago(1), ended_at: ago(1),
    webrtc_call_id: inboundCall, voicemail_key: voicemail,
  })).id as string;

  // A call record nothing names: a process stopped between writing it and stamping its attempt.
  const orphanCall = await callRecord(p, phone);

  const attemptRun = (await run(p, { trigger: 'call.dispositioned', attempt_id: attempt, payload: JSON.stringify({ to: phone }) })).id as string;
  const whatsappRun = (await run(p, { trigger: 'campaign.paused', transition_at: ago(1), payload: JSON.stringify({ to: phone }) })).id as string;

  const landed = (await insertRow('agency_dnc_outbox', { tenant_id: p.tenant, campaign_id: p.campaign, phone_e164: phone, status: 'landed' })).id as string;
  const pending = (await insertRow('agency_dnc_outbox', { tenant_id: p.tenant, campaign_id: p.campaign, phone_e164: phone, status: 'pending' })).id as string;
  const removal = (await insertRow('dnc_entry_removals', {
    id: randomUUID(), tenant_id: p.tenant, account_id: p.account, phone_e164: phone, source: 'agent',
    created_at: ago(30), deleted_at: ago(20), deleted_via: 'dnc_page',
  })).id as string;
  const ingest = (await insertRow('agency_ingest_jobs', {
    tenant_id: p.tenant, account_id: p.account, campaign_id: p.campaign, file_name: 'roster.csv', phone_column: 'phone',
    s3_key: `uploads/${randomUUID()}.csv`, status: 'completed',
    // As uploaded: spaced, with its 0, beside a row with another number.
    rejected_sample: JSON.stringify([
      sample(4, `0${phone.slice(3, 8)} ${phone.slice(8)}`, 'duplicate_phone'),
      sample(9, '98111 22233', 'dnc_suppressed'),
    ]),
  })).id as string;
  return { contact, attempt, attemptCall, manual, manualCall, inbound, inboundCall, orphanCall, plan, keptCall, voicemail, attemptRun, whatsappRun, landed, pending, removal, ingest };
}

/** Which of `seeded`'s rows are still there, by table. */
async function present(s: Seeded): Promise<Record<string, boolean>> {
  const has = async (table: string, id: string) => (await count(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])) === 1;
  return {
    contact: await has('agency_contacts', s.contact),
    attempt: await has('agency_call_attempts', s.attempt),
    attemptCall: await has('agency_calls', s.attemptCall),
    manual: await has('agency_manual_calls', s.manual),
    manualCall: await has('agency_calls', s.manualCall),
    inbound: await has('agency_inbound_calls', s.inbound),
    inboundCall: await has('agency_calls', s.inboundCall),
    orphanCall: await has('agency_calls', s.orphanCall),
    attemptRun: await has('agency_action_runs', s.attemptRun),
    whatsappRun: await has('agency_action_runs', s.whatsappRun),
    landed: await has('agency_dnc_outbox', s.landed),
    removal: await has('dnc_entry_removals', s.removal),
  };
}
const ALL_THERE = {
  contact: true, attempt: true, attemptCall: true, manual: true, manualCall: true, inbound: true, inboundCall: true,
  orphanCall: true, attemptRun: true, whatsappRun: true, landed: true, removal: true,
};
const ALL_GONE = Object.fromEntries(Object.keys(ALL_THERE).map((k) => [k, false]));

/** One row of a review sample, in the shape `sampleOf` stores (`IngestRowSample`). */
const sample = (row: number, raw: string, code: string) => ({ row_number: row, column: 'phone', raw_value: raw, reason_code: code, reason: 'As uploaded' });

/** The row numbers left in a job's review sample. */
const sampleRows = async (ingest: string) => (await pool().query<{ rows: number[] }>(
  `SELECT COALESCE(array_agg((e->>'row_number')::int ORDER BY n), '{}') AS rows
     FROM agency_ingest_jobs j, jsonb_array_elements(j.rejected_sample) WITH ORDINALITY AS r(e, n) WHERE j.id = $1`, [ingest])).rows[0]!.rows;

/** The routes' audit, as `platform_audit_log` gets it: in the erasure's transaction. */
const audit = (tenant: string, phone: string) => async (client: PoolClient, outcome: ErasureOutcome) => {
  await platformAuditLogger.logInTransaction(client, {
    tenant_id: tenant, ...SYSTEM_AUDIT_ACTOR, action: 'customer_data.erased', resource_type: 'customer_data',
    details: { number_hash: auditNumberHash(phone), counts: outcome.counts, dnc: outcome.dnc },
  });
};

const accountScope = (p: Place): ErasureScope => ({ tenantId: p.tenant, accountIds: [p.account], tenantWide: false });

beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 }); });
beforeEach(async () => {
  await truncateAll();
  bucket.deleted = [];
  bucket.failOn = null;
});
afterAll(async () => { await closePool(); await closeTestPool(); });

describe('erasing a number across the organisation (SEC112)', () => {
  it('deletes every row with the number in every account, keeps every other number\'s and tenant\'s, and lists the number', async () => {
    const w = await world();
    const inA = await seed(w.a, NUMBER);
    const inB = await seed(w.b, NUMBER);
    const other = await seed(w.a, OTHER);
    const foreign = await seed(w.foreign, NUMBER);
    // An inbound call refused before it had an account: only an organisation-wide erasure reaches it.
    const noAccount = (await insertRow('agency_inbound_calls', {
      tenant_id: w.a.tenant, account_id: null, provider_call_id: `CA-${randomUUID()}`, from_e164: NUMBER,
      to_e164: '+14155550100', state: 'ended', outcome: 'closed', arrived_at: ago(1), ended_at: ago(1),
    })).id as string;
    await pool().query('DELETE FROM agency_insights_rollup_dirty');

    const scope = await tenantErasureScope(w.a.tenant);
    expect(scope).toEqual({ tenantId: w.a.tenant, accountIds: [w.a.account, w.b.account].sort(), tenantWide: true });
    const answer = await eraseCustomerNumber(scope, NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));

    expect(answer).toEqual({
      erased: {
        contacts: 2, attempts: 2, softphone_calls: 2, inbound_calls: 3, call_records: 8, call_readings: 2,
        voicemails: 2, automation_runs: 4, dnc_messages: 2, dnc_removals: 2, import_samples: 2,
      },
      dnc: 'added',
      files_not_deleted: 0,
    });
    expect(await present(inA)).toEqual(ALL_GONE);
    expect(await present(inB)).toEqual(ALL_GONE);
    expect(await present(other)).toEqual(ALL_THERE);
    expect(await present(foreign)).toEqual(ALL_THERE);
    expect(await count('SELECT count(*)::int AS n FROM agency_inbound_calls WHERE id = $1', [noAccount])).toBe(0);

    // The jobs went with their calls; the readings and their answers by 0093's trigger.
    expect(await count('SELECT count(*)::int AS n FROM dialer_analysis_jobs WHERE call_id = ANY($1::uuid[])', [[inA.attemptCall, inB.attemptCall]])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM agency_call_style WHERE call_id = ANY($1::uuid[])', [[inA.attemptCall, inB.attemptCall]])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM agency_style_moment_feedback WHERE call_id = ANY($1::uuid[])', [[inA.attemptCall, inB.attemptCall]])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM agency_call_style WHERE call_id = $1', [other.attemptCall])).toBe(1);
    // The plan keeps the rest of its evidence.
    const plan = (await pool().query('SELECT evidence FROM agency_coaching_plans WHERE id = $1', [inA.plan])).rows[0]!.evidence;
    expect(plan).toEqual([evidence(inA.keptCall)]);
    expect(await count('SELECT count(*)::int AS n FROM agency_calls WHERE id = $1', [inA.keptCall])).toBe(1);

    // A pending DNC message stays, to land the block at MagickVoice.
    expect(await count('SELECT count(*)::int AS n FROM agency_dnc_outbox WHERE id = ANY($1::uuid[])', [[inA.pending, inB.pending]])).toBe(2);
    // The sample keeps the other number's row.
    expect(await sampleRows(inA.ingest)).toEqual([9]);
    expect(await sampleRows(other.ingest)).toEqual([4, 9]);
    expect(await sampleRows(foreign.ingest)).toEqual([4, 9]);

    // Once, for every campaign of the organisation.
    expect((await pool().query('SELECT tenant_id, account_id, campaign_id, source, phone_e164 FROM dnc_entries')).rows).toEqual([
      { tenant_id: w.a.tenant, account_id: null, campaign_id: null, source: 'erasure', phone_e164: NUMBER },
    ]);
    expect(bucket.deleted.sort()).toEqual([inA.voicemail, inB.voicemail].sort());

    // The Insights rollup keeps the counts of the attempts deleted (SEC107).
    expect(await count('SELECT count(*)::int AS n FROM agency_insights_rollup_dirty')).toBe(0);

    // The audit row: a keyed hash, never the number, in any spelling.
    const rows = (await pool().query<{ details: Record<string, unknown> }>(
      `SELECT details FROM platform_audit_log WHERE action = 'customer_data.erased'`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details['number_hash']).toBe(auditNumberHash(NUMBER));
    expect(JSON.stringify(rows[0]!.details)).not.toContain('9876500001');
  });

  it('a second erasure finds nothing and leaves the entry as it was (idempotent)', async () => {
    const w = await world();
    await seed(w.a, NUMBER);
    const scope = await tenantErasureScope(w.a.tenant);
    await eraseCustomerNumber(scope, NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));
    const entry = (await pool().query('SELECT * FROM dnc_entries')).rows;

    const again = await eraseCustomerNumber(scope, NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));

    expect(again).toEqual({
      erased: {
        contacts: 0, attempts: 0, softphone_calls: 0, inbound_calls: 0, call_records: 0, call_readings: 0,
        voicemails: 0, automation_runs: 0, dnc_messages: 0, dnc_removals: 0, import_samples: 0,
      },
      dnc: 'already_listed',
      files_not_deleted: 0,
    });
    expect((await pool().query('SELECT * FROM dnc_entries')).rows).toEqual(entry);
  });
});

describe('erasing a number in the caller\'s accounts (SEC111)', () => {
  it('deletes only the accounts\' rows and lists the number in each of them', async () => {
    const w = await world();
    const inA = await seed(w.a, NUMBER);
    const inB = await seed(w.b, NUMBER);

    const answer = await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));

    expect(answer.erased).toMatchObject({ contacts: 1, attempts: 1, softphone_calls: 1, inbound_calls: 1, call_records: 4, dnc_messages: 1, dnc_removals: 1, import_samples: 1 });
    expect(await present(inA)).toEqual(ALL_GONE);
    expect(await present(inB)).toEqual(ALL_THERE);
    expect(await sampleRows(inB.ingest)).toEqual([4, 9]);
    expect((await pool().query('SELECT account_id, campaign_id, source FROM dnc_entries')).rows).toEqual([
      { account_id: w.a.account, campaign_id: null, source: 'erasure' },
    ]);
    expect(bucket.deleted).toEqual([inA.voicemail]);
  });

  it('reaches a check run before its campaign existed by its account, and only the erased account\'s (SEC112)', async () => {
    const w = await world();
    // New campaign's check: a dry run with the account and no campaign (proxy-agency-campaigns/ingest.ts).
    const check = async (account: string | null) => (await insertRow('agency_ingest_jobs', {
      tenant_id: w.a.tenant, account_id: account, campaign_id: null, dry_run: true, file_name: 'roster.csv', phone_column: 'phone',
      s3_key: `uploads/${randomUUID()}.csv`, status: 'completed',
      rejected_sample: JSON.stringify([
        sample(2, `0${NUMBER.slice(3, 8)} ${NUMBER.slice(8)}`, 'dnc_suppressed'),
        sample(5, '98111 22233', 'duplicate_phone'),
      ]),
    })).id as string;
    const inA = await check(w.a.account);
    const inB = await check(w.b.account);
    const noAccount = await check(null);

    const answer = await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));

    expect(answer.erased.import_samples).toBe(1);
    expect(await sampleRows(inA)).toEqual([5]);
    expect(await sampleRows(inB)).toEqual([2, 5]);
    // A check with neither belongs to the whole organisation: only its erasure reaches it.
    expect(await sampleRows(noAccount)).toEqual([2, 5]);
    await eraseCustomerNumber(await tenantErasureScope(w.a.tenant), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));
    expect(await sampleRows(inB)).toEqual([5]);
    expect(await sampleRows(noAccount)).toEqual([5]);
  });

  it('takes out the rows whose phone cell is the number as the import read it, never one that only shares its digits (SEC112)', async () => {
    const w = await world();
    const job = async (country: string | null, rows: Array<ReturnType<typeof sample>>) => (await insertRow('agency_ingest_jobs', {
      tenant_id: w.a.tenant, account_id: w.a.account, campaign_id: w.a.campaign, file_name: 'roster.csv', phone_column: 'phone',
      s3_key: `uploads/${randomUUID()}.csv`, status: 'completed', default_country_code: country, rejected_sample: JSON.stringify(rows),
    })).id as string;
    // NUMBER is +91 98765 00001.
    const indian = await job('91', [
      sample(1, '+91 98765 00001', 'dnc_suppressed'),
      sample(2, '+44 98765 00001', 'destination_not_allowed'), // another country, the same national digits
      sample(3, '(98765) 00001', 'duplicate_phone'), // national, read with the job's 91
      sample(9, '876500001', 'invalid_phone'), // its digits follow the row number's: no match
      sample(12, '+919876500001 ext 2', 'invalid_phone'), // the import never read it as a number
    ]);
    // The same national digits typed in a job whose country is 44: the import read them as a UK number.
    const british = await job('44', [sample(1, '98765 00001', 'dnc_suppressed')]);

    const answer = await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));

    expect(answer.erased.import_samples).toBe(1);
    expect(await sampleRows(indian)).toEqual([2, 9, 12]);
    expect(await sampleRows(british)).toEqual([1]);

    // Erasing the UK number takes out its rows in both jobs.
    await eraseCustomerNumber(accountScope(w.a), '+449876500001', { userId: null }, audit(w.a.tenant, '+449876500001'));
    expect(await sampleRows(indian)).toEqual([9, 12]);
    expect(await sampleRows(british)).toEqual([]);
  });

  it('beside an ordinary entry across the organisation, writes its own: removing that entry leaves the number blocked (SEC113)', async () => {
    const w = await world();
    await seed(w.a, NUMBER);
    const listed = (await insertRow('dnc_entries', { tenant_id: w.a.tenant, phone_e164: NUMBER, source: 'agent' })).id as string;

    const answer = await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));

    expect(answer.dnc).toBe('added');
    expect((await pool().query('SELECT account_id, source, erasure_held_at FROM dnc_entries ORDER BY account_id NULLS FIRST')).rows).toEqual([
      { account_id: null, source: 'agent', erasure_held_at: null },
      { account_id: w.a.account, source: 'erasure', erasure_held_at: null },
    ]);

    // The organisation's entry is an ordinary one: it can go. The account's erasure entry stays.
    expect(await dncRepository.deleteById(listed, w.a.tenant)).not.toBeNull();
    expect(await dncRepository.findSuppressed({ tenantId: w.a.tenant, accountId: w.a.account, campaignId: w.a.campaign }, [NUMBER]))
      .toEqual(new Set([NUMBER]));
  });

  it('an ordinary entry already on the account is kept as it was and held: it cannot be removed (SEC9a, SEC113)', async () => {
    const w = await world();
    await seed(w.a, NUMBER);
    const listed = (await insertRow('dnc_entries', {
      tenant_id: w.a.tenant, account_id: w.a.account, phone_e164: NUMBER, source: 'agent', reason: 'Asked not to be called', added_by: 'agent-1',
    })).id as string;

    const answer = await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));

    expect(answer.dnc).toBe('already_listed');
    const rows = (await pool().query('SELECT id, source, reason, added_by, erasure_held_at FROM dnc_entries')).rows;
    expect(rows).toEqual([{ id: listed, source: 'agent', reason: 'Asked not to be called', added_by: 'agent-1', erasure_held_at: expect.any(Date) }]);
    expect((await dncRepository.findById(listed, w.a.tenant))!.erasure_locked).toBe(true);

    // Neither the account's nor the organisation's remove takes it away, nor copies the number out.
    await expect(dncRepository.deleteById(listed, w.a.tenant, w.a.account)).rejects.toBeInstanceOf(DncEntryLockedError);
    await expect(dncRepository.deleteById(listed, w.a.tenant)).rejects.toBeInstanceOf(DncEntryLockedError);
    expect(await count('SELECT count(*)::int AS n FROM dnc_entries WHERE id = $1', [listed])).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM dnc_entry_removals WHERE phone_e164 = $1', [NUMBER])).toBe(0);
    expect(await dncRepository.findSuppressed({ tenantId: w.a.tenant, accountId: w.a.account, campaignId: w.a.campaign }, [NUMBER]))
      .toEqual(new Set([NUMBER]));

    // A second erasure finds it kept and changes nothing.
    const again = await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));
    expect(again.dnc).toBe('already_listed');
    expect((await pool().query('SELECT id, source, reason, added_by, erasure_held_at FROM dnc_entries')).rows).toEqual(rows);
  });

  it('across the organisation, an ordinary organisation entry is held the same way; another account\'s entry is left removable', async () => {
    const w = await world();
    await seed(w.a, NUMBER);
    const listed = (await insertRow('dnc_entries', { tenant_id: w.a.tenant, phone_e164: NUMBER, source: 'import' })).id as string;
    const otherNumber = (await insertRow('dnc_entries', { tenant_id: w.a.tenant, phone_e164: OTHER, source: 'import' })).id as string;

    const answer = await eraseCustomerNumber(await tenantErasureScope(w.a.tenant), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));

    expect(answer.dnc).toBe('already_listed');
    await expect(dncRepository.deleteById(listed, w.a.tenant)).rejects.toBeInstanceOf(DncEntryLockedError);
    expect((await pool().query('SELECT source FROM dnc_entries WHERE id = $1', [listed])).rows).toEqual([{ source: 'import' }]);
    // Only the erased number's entry is held.
    expect(await dncRepository.deleteById(otherNumber, w.a.tenant)).not.toBeNull();
  });

  it('an erasure in one account holds nothing of a sibling account\'s', async () => {
    const w = await world();
    await seed(w.a, NUMBER);
    const theirs = (await insertRow('dnc_entries', { tenant_id: w.a.tenant, account_id: w.b.account, phone_e164: NUMBER, source: 'agent' })).id as string;

    expect((await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER))).dnc).toBe('added');

    expect(await dncRepository.deleteById(theirs, w.a.tenant, w.b.account)).not.toBeNull();
  });
});

describe('erasing without blocking the number (SEC113, `addToDnc: false`)', () => {
  const unblocked = { userId: null, addToDnc: false };
  const entries = async () => (await pool().query('SELECT * FROM dnc_entries ORDER BY id')).rows;
  const suppressed = async (p: Place) => (await dncRepository.findSuppressed(
    { tenantId: p.tenant, accountId: p.account, campaignId: p.campaign }, [NUMBER])).has(NUMBER);

  it.each([
    ['across the organisation', async (w: World) => tenantErasureScope(w.a.tenant)],
    ['in one account', async (w: World) => accountScope(w.a)],
  ])('%s: the data goes, no entry is written, and the number can be called again', async (_name, scopeOf) => {
    const w = await world();
    const s = await seed(w.a, NUMBER);
    const outbox = () => count(`SELECT count(*)::int AS n FROM agency_dnc_outbox WHERE status NOT IN ('landed', 'abandoned')`);
    const pendingBefore = await outbox();

    const answer = await eraseCustomerNumber(await scopeOf(w), NUMBER, unblocked, audit(w.a.tenant, NUMBER));

    expect(answer).toMatchObject({ erased: { contacts: 1, attempts: 1, softphone_calls: 1, inbound_calls: 1 }, dnc: 'not_added' });
    expect(await present(s)).toEqual(ALL_GONE);
    expect(await entries()).toEqual([]);
    expect(await suppressed(w.a)).toBe(false);
    // No Do Not Call message to MagickVoice is queued.
    expect(await outbox()).toBe(pendingBefore);
  });

  it.each([
    ['across the organisation', async (w: World) => tenantErasureScope(w.a.tenant), (_w: World) => null],
    ['in one account', async (w: World) => accountScope(w.a), (w: World) => w.a.account],
  ])('%s: an ordinary entry at that scope is not held; it still blocks, and can be removed as before', async (_name, scopeOf, accountOf) => {
    const w = await world();
    await seed(w.a, NUMBER);
    const listed = (await insertRow('dnc_entries', {
      tenant_id: w.a.tenant, account_id: accountOf(w), phone_e164: NUMBER, source: 'agent', reason: 'Asked not to be called', added_by: 'agent-1',
    })).id as string;
    const before = await entries();

    expect((await eraseCustomerNumber(await scopeOf(w), NUMBER, unblocked, audit(w.a.tenant, NUMBER))).dnc).toBe('not_added');

    expect(await entries()).toEqual(before);
    expect(before[0]!['erasure_held_at']).toBeNull();
    expect((await dncRepository.findById(listed, w.a.tenant))!.erasure_locked).toBe(false);
    expect(await suppressed(w.a)).toBe(true);
    expect(await dncRepository.deleteById(listed, w.a.tenant)).not.toBeNull();
    expect(await suppressed(w.a)).toBe(false);
  });

  it('an entry an earlier erasure wrote stays locked (SEC9a)', async () => {
    const w = await world();
    await seed(w.a, NUMBER);
    await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null, addToDnc: true }, audit(w.a.tenant, NUMBER));
    const before = await entries();
    expect(before).toHaveLength(1);

    expect((await eraseCustomerNumber(accountScope(w.a), NUMBER, unblocked, audit(w.a.tenant, NUMBER))).dnc).toBe('not_added');

    expect(await entries()).toEqual(before);
    await expect(dncRepository.deleteById(before[0]!['id'] as string, w.a.tenant)).rejects.toBeInstanceOf(DncEntryLockedError);
  });
});

describe('what stops an erasure', () => {
  const live: Array<[string, (w: World, s: Seeded) => Promise<unknown>]> = [
    ['a roster row in flight', (_w, s) => pool().query(`UPDATE agency_contacts SET state = 'in_flight' WHERE id = $1`, [s.contact])],
    ['an attempt on the line', (_w, s) => pool().query(`UPDATE agency_call_attempts SET state = 'bridged' WHERE id = $1`, [s.attempt])],
    ['an attempt in wrap-up', (_w, s) => pool().query(`UPDATE agency_call_attempts SET wrapup_started_at = now(), wrapup_ended_at = NULL WHERE id = $1`, [s.attempt])],
    ['a soft-phone call not settled', (_w, s) => pool().query(`UPDATE agency_manual_calls SET settled_at = NULL WHERE id = $1`, [s.manual])],
    ['an inbound call in the queue', (_w, s) => pool().query(`UPDATE agency_inbound_calls SET state = 'queued', ended_at = NULL, outcome = NULL WHERE id = $1`, [s.inbound])],
    ['an automation run being sent', (_w, s) => pool().query(`UPDATE agency_action_runs SET status = 'sending', claimed_at = now() WHERE id = $1`, [s.whatsappRun])],
  ];

  it.each(live)('%s: 409, and nothing is erased, listed or audited', async (_name, makeLive) => {
    const w = await world();
    const s = await seed(w.a, NUMBER);
    await makeLive(w, s);

    await expect(eraseCustomerNumber(await tenantErasureScope(w.a.tenant), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER)))
      .rejects.toBeInstanceOf(ErasureInProgressError);

    expect(await present(s)).toEqual(ALL_THERE);
    expect(await count('SELECT count(*)::int AS n FROM dnc_entries')).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM platform_audit_log WHERE action = 'customer_data.erased'`)).toBe(0);
    expect(bucket.deleted).toEqual([]);
  });

  it('a failed audit write erases nothing (SEC104)', async () => {
    const w = await world();
    const s = await seed(w.a, NUMBER);

    await expect(eraseCustomerNumber(await tenantErasureScope(w.a.tenant), NUMBER, { userId: null }, async () => {
      throw new Error('audit insert failed');
    })).rejects.toThrow('audit insert failed');

    expect(await present(s)).toEqual(ALL_THERE);
    expect(await count('SELECT count(*)::int AS n FROM dnc_entries')).toBe(0);
    expect(bucket.deleted).toEqual([]);
  });
});

describe('what an erasure leaves (SEC3)', () => {
  it('a person\'s DNC overrides still count toward their cap after the customers they called are erased', async () => {
    const w = await world();
    const agent = randomUUID();
    const sess = await session(w.a);
    const entry = (await insertRow('dnc_entries', {
      tenant_id: w.a.tenant, account_id: w.a.account, phone_e164: NUMBER, source: 'agent',
    })).id as string;
    // Two overrides an hour ago, placed as `placeCall` places one: the call row and its
    // `dnc_overridden` audit row in one transaction.
    for (let i = 0; i < 2; i++) {
      await withTransaction(async (client) => {
        const { rows: [call] } = await client.query<{ id: string }>(
          `INSERT INTO agency_manual_calls (tenant_id, account_id, session_id, agent_user_id, destination_e164, caller_id,
             state, ended_at, settled_at, dnc_override_entry_id, dnc_override_note, created_at)
           VALUES ($1, $2, $3, $4, $5, '+14155550100', 'ended', $6, $6, $7, 'The customer asked us to call.', $6) RETURNING id`,
          [w.a.tenant, w.a.account, sess, agent, NUMBER, ago(1 / 24), entry]);
        await auditManualCallOverrides(client, {
          tenantId: w.a.tenant, accountId: w.a.account, userId: agent, callId: call!.id, campaignId: null,
          dncOverride: { note: 'The customer asked us to call.', entryId: entry, by: 'supervisor' }, hoursOverrideNote: null,
        });
      }, { pool: pool() });
    }
    const used = () => withTransaction((client) => agencyManualCallRepository.lockAndCountDncOverrides(
      { tenantId: w.a.tenant, accountId: w.a.account, agentUserId: agent, since: ago(1) }, { client }), { pool: pool() });
    expect(await used()).toBe(2);

    const answer = await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));
    expect(answer.erased.softphone_calls).toBe(2);
    expect(await count('SELECT count(*)::int AS n FROM agency_manual_calls WHERE agent_user_id = $1', [agent])).toBe(0);
    // The calls are gone; the overrides they spent are not given back.
    expect(await used()).toBe(2);
  });
});

describe('the stored files (SEC114)', () => {
  it('a voicemail the bucket refuses is counted: the rows are gone, the operator deletes it by hand', async () => {
    const w = await world();
    const s = await seed(w.a, NUMBER);
    bucket.failOn = s.voicemail;

    const answer = await eraseCustomerNumber(accountScope(w.a), NUMBER, { userId: null }, audit(w.a.tenant, NUMBER));

    expect(answer.files_not_deleted).toBe(1);
    expect(answer.erased.voicemails).toBe(0);
    expect(await present(s)).toEqual(ALL_GONE);
  });
});

describe('the call records\' statement reads the destination index (0117)', () => {
  it('EXPLAIN on an analysed table with many records', async () => {
    const w = await world();
    await pool().query(
      `INSERT INTO agency_calls (tenant_id, account_id, caller_id, destination_phone, provider, status, metadata)
       SELECT $1, $2, '+14155550100', '+9198' || lpad(g::text, 8, '0'), 'voicelink', 'completed', '{}'
         FROM generate_series(1, 20000) g`,
      [w.a.tenant, w.a.account]);
    await pool().query('ANALYZE agency_calls');

    const plan = (await pool().query<{ 'QUERY PLAN': string }>(`EXPLAIN ${ERASURE_CALLS_SQL}`,
      [w.a.tenant, [w.a.account], false, NUMBER, [randomUUID()], [randomUUID()]])).rows.map((r) => r['QUERY PLAN']).join('\n');

    expect(plan).toContain('idx_agency_calls_destination');
    expect(plan).not.toMatch(/Seq Scan on agency_calls/);
  });
});
