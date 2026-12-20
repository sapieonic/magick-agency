import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A station outcome that `suppress`es writes the account's Do Not Call entry (decision DS8; the
 * account's, not the campaign's, since SEC5 in docs/security.md §1.1),
 * through the REAL app: `buildApp` with the agency runtime, real Redis and Postgres, the real
 * session → tenant → RBAC chain (Firebase's token check is the one stub), the public
 * disposition route and the internal handler behind `callCore`, then the real dial-time check
 * (`DncRegistry.check`, B8) on the rows that landed.
 *
 * Before DS8 the outcome suppressed the one contact and wrote no `dnc_entries` row, so another
 * contact on the same number stayed dialable and a re-upload brought the number back, while
 * the agent app told the agent the number was on the list. The soft phone and inbound already
 * wrote a campaign entry for the same outcome; the station now does too.
 *
 * The entry is written with the outcome's FIRST write, in one transaction with it: a replay
 * never puts back a number an admin removed, and a failed entry records no outcome, so the
 * agent's retry writes both.
 *
 * Like every other surface that lists a number, it writes the entry's `dnc_entry.created` audit
 * row (once, on the new row) and takes the campaign's other rows on that number off the roster.
 *
 * Mutation-checked: never writing the entry reds the first, replay-free cases; writing it on
 * every write (replays too) reds "a replay after an admin removed the entry"; dropping the
 * audit row or the sweep reds their cases; not passing the entry's `recorded` on as
 * `dnc_recorded` reds the first and the not-usable-number cases.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'station-suppress-dnc-0123456789';
  return { verifyIdToken: vi.fn() };
});

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(),
  verifyIdToken: mocks.verifyIdToken,
}));

import type { FastifyInstance } from 'fastify';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  insertAccount,
  insertMembership,
  insertTenant,
  insertUser,
} from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact, insertAgentSession } from '../agency/agency-factories.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';
import type { AppContext } from '../../../src/app-context.js';
import { resetAgencyRuntimeForTests } from '../../../src/bootstrap/agency.js';
import { resetVoiceEngineForTests } from '../../../src/bootstrap/voice.js';
import { DncRegistry } from '../../../src/agency/dnc-registry.js';
import { platformAuditLogger } from '../../../src/audit/platform/audit-logger.js';

const CATALOG = JSON.stringify([
  { code: 'do_not_call', label: 'Do not call', suppress: true },
  { code: 'reached', label: 'Reached', terminal: true },
]);
const PHONE = '+919812300231';
const registry = new DncRegistry();

let app: FastifyInstance;
let tenant: string;
let account: string;
let agent: { id: string; tok: string };
let supervisor: { id: string; tok: string };

async function user(role: string) {
  const u = await insertUser();
  await insertMembership({ user_id: u.id, tenant_id: tenant, account_id: account, role });
  return { id: u.id as string, tok: `tok:${u.firebase_uid as string}` };
}

const post = (url: string, who: { tok: string }, body: unknown) => app.inject({
  method: 'POST',
  url,
  headers: {
    authorization: `Bearer ${who.tok}`, 'x-tenant-id': tenant, 'x-account-id': account, 'content-type': 'application/json',
  },
  payload: JSON.stringify(body),
});

interface Call { campaign: string; contact: string; attempt: string }

/** A campaign, a contact on {@link PHONE} and an ended, bridged attempt parked in the agent's wrap-up. */
async function parked(campaignId?: string, phone = PHONE): Promise<Call> {
  const campaign = campaignId ?? (await insertAgencyCampaign({
    status: 'running', disposition_catalog: CATALOG, tenant_id: tenant, account_id: account,
  })).id as string;
  const contact = (await insertAgencyContact(campaign, {
    tenant_id: tenant, account_id: account, phone_e164: phone, state: 'connected', attempt_count: 1, last_outcome: 'connected',
  })).id as string;
  const session = (await insertAgentSession(campaign, {
    tenant_id: tenant, account_id: account, agent_user_id: agent.id, state: 'wrapup',
  })).id as string;
  const attempt = (await insertAgencyAttempt(campaign, contact, {
    tenant_id: tenant, account_id: account, state: 'ended', outcome: 'connected', attempt_number: 1,
    reserved_agent_id: session, bridged_at: new Date(Date.now() - 60_000), ended_at: new Date(),
  })).id as string;
  return { campaign, contact, attempt };
}

const dispose = (c: Call, body: Record<string, unknown>, who = agent) =>
  post(`/proxy/agency/attempts/${c.attempt}/disposition`, who, body);

async function dncAudits() {
  await platformAuditLogger.shutdown();
  const { rows } = await getTestPool().query(
    `SELECT resource_id, user_id, campaign_id, details FROM platform_audit_log
      WHERE tenant_id = $1 AND action = 'dnc_entry.created'`, [tenant]);
  return rows;
}

async function dncRows() {
  const { rows } = await getTestPool().query(
    `SELECT account_id, campaign_id, origin_campaign_id, source, reason, added_by, phone_e164 FROM dnc_entries WHERE tenant_id = $1`, [tenant]);
  return rows;
}

beforeAll(async () => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 6 });
  mocks.verifyIdToken.mockImplementation(async (token: string) => {
    if (!token.startsWith('tok:')) throw new Error('bad token');
    return { uid: token.slice(4), email: 'ds8@example.com', email_verified: true };
  });
  await flushTestRedis();
  resetVoiceEngineForTests();
  await resetAgencyRuntimeForTests();
  const ctx: AppContext = { config, pool: getPool(), redis: getTestRedis() };
  app = await buildApp({ ctx });
  await app.ready();
});

beforeEach(async () => {
  await truncateAll();
  tenant = (await insertTenant()).id as string;
  account = (await insertAccount({ tenant_id: tenant })).id as string;
  await getTestPool().query(
    `INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value)
     VALUES ('agency_dialer_enabled', 'tenant', $1, 'true'::jsonb)`, [tenant]);
  agent = await user('agent');
  supervisor = await user('account_admin');
});

afterAll(async () => {
  await app?.close();
  await resetAgencyRuntimeForTests();
  resetVoiceEngineForTests();
  await closePool();
  await closeTestPool();
  await closeTestRedis();
});

describe('a station outcome that suppresses puts the number on the account\'s Do Not Call list (DS8, SEC5)', () => {
  it('SEC5: writes one account-scoped entry by the agent, and the dial-time check blocks every campaign of the account, no other account', async () => {
    const c = await parked();
    const sibling = (await insertAgencyCampaign({
      status: 'running', disposition_catalog: CATALOG, tenant_id: tenant, account_id: account,
    })).id as string;

    const res = await dispose(c, { disposition_code: 'do_not_call' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ contact_state: 'suppressed' });

    // The campaign is the mark's origin (0106): Insights still counts it there.
    expect(await dncRows()).toEqual([{
      account_id: account, campaign_id: null, origin_campaign_id: c.campaign, source: 'agent', reason: 'disposition:do_not_call',
      added_by: agent.id, phone_e164: PHONE,
    }]);
    expect(await registry.check(tenant, PHONE, { accountId: account, campaignId: c.campaign })).toBe('suppressed');
    // The internal answer's audit facts stay on the server; the client is told the entry is listed.
    expect(res.json()).not.toHaveProperty('dnc_entry');
    expect(res.json()).toMatchObject({ dnc_recorded: true });
    // Account scope (SEC5): another campaign of the account may not call either…
    expect(await registry.check(tenant, PHONE, { accountId: account, campaignId: sibling })).toBe('suppressed');
    // …but never the escalation: another account of the tenant still may.
    const otherAccount = (await insertAccount({ tenant_id: tenant })).id as string;
    expect(await registry.check(tenant, PHONE, { accountId: otherAccount, campaignId: null })).not.toBe('suppressed');
  });

  it('a same-code replay writes nothing more', async () => {
    const c = await parked();
    expect((await dispose(c, { disposition_code: 'do_not_call' })).statusCode).toBe(200);
    const replay = await dispose(c, { disposition_code: 'do_not_call' });
    expect(replay.statusCode).toBe(200);
    // The replay attempted no entry, so it claims nothing about the list.
    expect(replay.json()).not.toHaveProperty('dnc_recorded');
    expect(await dncRows()).toHaveLength(1);
    // One audit row, on the new entry, naming the outcome; none for the replay.
    const { rows: [row] } = await getTestPool().query('SELECT id FROM dnc_entries WHERE tenant_id = $1', [tenant]);
    expect(await dncAudits()).toEqual([{
      resource_id: row!.id, user_id: agent.id, campaign_id: c.campaign,
      details: { attempt_id: c.attempt, scope: 'account', disposition_code: 'do_not_call', campaign_id: c.campaign },
    }]);
  });

  it('takes the campaign\'s other rows on the number off the roster, and no other campaign\'s', async () => {
    const c = await parked();
    const housemate = (await insertAgencyContact(c.campaign, {
      tenant_id: tenant, account_id: account, phone_e164: PHONE, state: 'pending',
    })).id as string;
    const elsewhereCampaign = (await insertAgencyCampaign({
      status: 'running', disposition_catalog: CATALOG, tenant_id: tenant, account_id: account,
    })).id as string;
    const elsewhere = (await insertAgencyContact(elsewhereCampaign, {
      tenant_id: tenant, account_id: account, phone_e164: PHONE, state: 'pending',
    })).id as string;

    expect((await dispose(c, { disposition_code: 'do_not_call' })).statusCode).toBe(200);
    const { rows } = await getTestPool().query<{ id: string; state: string; suppressed_reason: string | null }>(
      'SELECT id, state, suppressed_reason FROM agency_contacts WHERE id = ANY($1::uuid[])', [[c.contact, housemate, elsewhere]]);
    const by = new Map(rows.map((r) => [r.id, r]));
    expect(by.get(c.contact)).toMatchObject({ state: 'suppressed', suppressed_reason: 'dnc' });
    expect(by.get(housemate)).toMatchObject({ state: 'suppressed', suppressed_reason: 'dnc' });
    expect(by.get(elsewhere)).toMatchObject({ state: 'pending' });
  });

  it('a replay after an admin removed the entry does not put the number back', async () => {
    const c = await parked();
    expect((await dispose(c, { disposition_code: 'do_not_call' })).statusCode).toBe(200);
    // The customer later consented and an admin removed the entry from the list.
    await getTestPool().query('DELETE FROM dnc_entries WHERE tenant_id = $1', [tenant]);
    // A queued retry, or a supervisor re-filing the same code from the history, lands.
    const replay = await dispose(c, { disposition_code: 'do_not_call' });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(await dncRows()).toEqual([]);
    expect(await dncAudits()).toHaveLength(1);
  });

  it('"first write" is decided on the locked row: a submission that read no code but lands second writes no entry', async () => {
    const c = await parked();
    // Another submission of the same outcome holds the attempt row, mid-transaction, and has
    // written its code (here without an entry, so a second entry would be visible).
    const other = await getTestPool().connect();
    try {
      await other.query('BEGIN');
      await other.query(`UPDATE agency_call_attempts SET disposition_code = 'do_not_call' WHERE id = $1`, [c.attempt]);
      // This one reads the attempt before that commits (no code yet), then waits on the row.
      const pending = dispose(c, { disposition_code: 'do_not_call' });
      for (let i = 0; i < 200; i += 1) {
        const { rows } = await getTestPool().query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE 'SELECT disposition_code FROM agency_call_attempts%'`);
        if (rows[0]!.n > 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      await other.query('COMMIT');
      const res = await pending;
      expect(res.statusCode, res.body).toBe(200);
    } finally {
      other.release();
    }
    expect(await dncRows()).toEqual([]);
  });

  it('the outcome and its entry land together: a failed entry records no outcome, and the retry writes both', async () => {
    const c = await parked();
    await getTestPool().query('ALTER TABLE dnc_entries RENAME TO dnc_entries_away');
    try {
      const failed = await dispose(c, { disposition_code: 'do_not_call' });
      expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    } finally {
      await getTestPool().query('ALTER TABLE dnc_entries_away RENAME TO dnc_entries');
    }
    const { rows } = await getTestPool().query('SELECT disposition_code FROM agency_call_attempts WHERE id = $1', [c.attempt]);
    expect(rows[0]!.disposition_code).toBeNull();
    // The retry is a first write again, so it writes the entry as well as the outcome.
    const retried = await dispose(c, { disposition_code: 'do_not_call' });
    expect(retried.statusCode, retried.body).toBe(200);
    expect(await dncRows()).toHaveLength(1);
  });

  it('a supervisor filing on the agent\'s behalf is the entry\'s author', async () => {
    const c = await parked();
    const res = await dispose(c, { disposition_code: 'do_not_call', agent_user_id: agent.id }, supervisor);
    expect(res.statusCode, res.body).toBe(200);
    expect(await dncRows()).toEqual([expect.objectContaining({ account_id: account, campaign_id: null, added_by: supervisor.id })]);
  });

  it('an outcome that does not suppress writes no entry, and says nothing about the list', async () => {
    const c = await parked();
    const res = await dispose(c, { disposition_code: 'reached' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('dnc_recorded');
    expect(await dncRows()).toEqual([]);
  });

  it('a number the list cannot hold: the outcome is saved, no entry or audit row, and the agent is told (dnc_recorded false)', async () => {
    const c = await parked(undefined, '0981230');
    const res = await dispose(c, { disposition_code: 'do_not_call' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ contact_state: 'suppressed', dnc_recorded: false });
    expect(res.json()).not.toHaveProperty('dnc_entry');
    expect(await dncRows()).toEqual([]);
    expect(await dncAudits()).toEqual([]);
  });
});

describe('the DNC trail row is written in the entry’s transaction (SEC104)', () => {
  async function refusingAudit<T>(run: () => Promise<T>): Promise<T> {
    // The audit insert refused by the database, for this action only (this worker's own copy).
    await getTestPool().query(`
      CREATE FUNCTION refuse_dnc_audit() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF NEW.action = 'dnc_entry.created' THEN RAISE EXCEPTION 'audit refused'; END IF;
        RETURN NEW;
      END $f$;
      CREATE TRIGGER refuse_dnc_audit BEFORE INSERT ON platform_audit_log
        FOR EACH ROW EXECUTE FUNCTION refuse_dnc_audit();`);
    try {
      return await run();
    } finally {
      await getTestPool().query(`DROP TRIGGER refuse_dnc_audit ON platform_audit_log; DROP FUNCTION refuse_dnc_audit();`);
    }
  }

  it('a suppress outcome whose row cannot be written saves neither the outcome nor the entry', async () => {
    const c = await parked();
    const failed = await refusingAudit(() => dispose(c, { disposition_code: 'do_not_call' }));
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    expect(await dncRows()).toEqual([]);
    const { rows } = await getTestPool().query('SELECT disposition_code FROM agency_call_attempts WHERE id = $1', [c.attempt]);
    expect(rows[0]!.disposition_code).toBeNull();
  });

  it('Mark DNC: the row names the entry and its scope, never the number; one that cannot be written lists nothing', async () => {
    const c = await parked();
    const failed = await refusingAudit(() => post(`/proxy/agency/attempts/${c.attempt}/dnc`, agent, { reason: 'asked' }));
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    expect(await dncRows()).toEqual([]);

    const marked = await post(`/proxy/agency/attempts/${c.attempt}/dnc`, agent, { reason: 'asked' });
    expect(marked.statusCode, marked.body).toBe(200);
    const { rows: [entry] } = await getTestPool().query('SELECT id FROM dnc_entries WHERE tenant_id = $1', [tenant]);
    const audits = await dncAudits();
    expect(audits).toEqual([{
      resource_id: entry!.id, user_id: agent.id, campaign_id: c.campaign,
      details: { attempt_id: c.attempt, scope: 'account', campaign_id: c.campaign },
    }]);
    expect(JSON.stringify(audits)).not.toContain(PHONE);
  });
});
