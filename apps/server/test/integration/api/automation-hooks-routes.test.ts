import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The automation hooks at the station's outcome-save routes (docs/integrations.md §9, MV42, MV43,
 * MV47), through the REAL app: `buildApp` with the agency runtime, real Redis and Postgres, the
 * session → tenant → RBAC chain (Firebase's token check is the one stub), the public routes and the
 * internal handlers behind `callCore`. Each case saves an outcome and reads `agency_action_runs`:
 *
 *  - the agent's own outcome (`POST /proxy/agency/attempts/:id/disposition`): a pending run with the
 *    flag on, none with it off; a same-code replay writes no second run; a suppress outcome (the
 *    route's other write path, one transaction with its DNC entry) writes its run `skipped`;
 *  - a supervisor saving on the agent's behalf (the same route, `on_behalf`): the same run;
 *  - an outcome saved with a DNC mark (`POST …/dnc` with `disposition_code`): the run is written in
 *    that transaction, after the mark, so the enqueue's DNC check sees it (`skipped`, `dnc_listed`);
 *    a mark with no outcome writes none;
 *  - an enqueue that throws: the outcome is still saved (the savepoint), no run.
 *
 * Mutation-checked: removing the hook from either of the disposition route's two write paths (the
 * plain one, the suppress one) or from the DNC route turns its "flag on" case red; dropping the
 * savepoint turns the throwing enqueue red.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'automation-hooks-routes-0123456789';
  return { verifyIdToken: vi.fn() };
});

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(),
  verifyIdToken: mocks.verifyIdToken,
}));

import type { FastifyInstance } from 'fastify';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import pg from 'pg';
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
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { actionRunRepository } from '../../../src/db/repositories/agency.repository.js';
import { FakeIntegrationTransport, setIntegrationTransportForTests } from '../../../src/agency/integrations/index.js';
import { dncRepository } from '../../../src/dnc/dnc.repository.js';
import { FLAGS } from '../../../src/feature-flags/index.js';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';

const CATALOG = JSON.stringify([
  { code: 'will_pay', label: 'Will pay', is_success: true },
  { code: 'not_interested', label: 'Not interested' },
  { code: 'do_not_call', label: 'Do not call', suppress: true },
]);
const RULES: AgencyAutomationRule[] = [{
  id: 'thanks', enabled: true, call_types: ['campaign'],
  trigger: { kind: 'call.dispositioned', codes: ['will_pay', 'not_interested', 'do_not_call'] },
  action: {
    kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'payment_thanks', language: 'en',
    variables: { '1': { source: 'fact', fact: 'disposition_code' } },
  },
}];
const PHONE = '+919812300777';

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

async function setFlag(on: boolean) {
  const q = getTestPool();
  await q.query(`DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_automations_enabled' AND tenant_id = $1`, [tenant]);
  await q.query(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value) VALUES ('agency_automations_enabled', 'tenant', $1, $2::jsonb)`,
    [tenant, JSON.stringify(on)]);
  await getFeatureFlagService().invalidate({ tenantId: tenant });
}

/** A campaign with the rule (or `rules`), a contact on {@link PHONE} and an ended, bridged attempt parked in the agent's wrap-up. */
async function parked(o: { rules?: unknown[]; attempt?: Record<string, unknown> } = {}) {
  const campaign = (await insertAgencyCampaign({
    status: 'running', disposition_catalog: CATALOG, automation_rules: JSON.stringify(o.rules ?? RULES), tenant_id: tenant, account_id: account,
  })).id as string;
  const contact = (await insertAgencyContact(campaign, {
    tenant_id: tenant, account_id: account, phone_e164: PHONE, state: 'connected', attempt_count: 1, last_outcome: 'connected',
  })).id as string;
  const session = (await insertAgentSession(campaign, {
    tenant_id: tenant, account_id: account, agent_user_id: agent.id, state: 'wrapup',
  })).id as string;
  const attempt = (await insertAgencyAttempt(campaign, contact, {
    tenant_id: tenant, account_id: account, state: 'ended', outcome: 'connected', attempt_number: 1,
    reserved_agent_id: session, bridged_at: new Date(Date.now() - 60_000), ended_at: new Date(), ...o.attempt,
  })).id as string;
  return { campaign, contact, attempt };
}

async function runs() {
  const { rows } = await getTestPool().query(
    `SELECT rule_id, trigger, status, reason, attempt_id::text, payload FROM agency_action_runs WHERE tenant_id = $1 ORDER BY created_at`, [tenant]);
  return rows;
}

async function codeOf(attempt: string) {
  const { rows } = await getTestPool().query('SELECT disposition_code, dispositioned_on_behalf FROM agency_call_attempts WHERE id = $1', [attempt]);
  return rows[0];
}

beforeAll(async () => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 6 });
  mocks.verifyIdToken.mockImplementation(async (token: string) => {
    if (!token.startsWith('tok:')) throw new Error('bad token');
    return { uid: token.slice(4), email: 'hooks@example.com', email_verified: true };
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
  await getFeatureFlagService().invalidate({ tenantId: tenant });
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

describe('the agent\'s outcome (MV42)', () => {
  it('flag on: one pending run for the call, rendered from the saved outcome; a replay writes no second', async () => {
    await setFlag(true);
    const c = await parked();
    const res = await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await runs()).toEqual([expect.objectContaining({
      rule_id: 'thanks', trigger: 'call.dispositioned', status: 'pending', attempt_id: c.attempt,
      payload: expect.objectContaining({ to: PHONE, templateName: 'payment_thanks', variables: { '1': 'will_pay' } }),
    })]);
    expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' })).statusCode).toBe(200);
    expect(await runs()).toHaveLength(1);
  });

  it('flag on, a suppress outcome (its DNC entry in the same transaction): the run is written skipped', async () => {
    await setFlag(true);
    const c = await parked();
    const res = await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'do_not_call' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await runs()).toEqual([expect.objectContaining({ status: 'skipped', reason: 'outcome_suppressed', attempt_id: c.attempt })]);
  });

  it('flag off: the outcome is saved, no run', async () => {
    await setFlag(false);
    const c = await parked();
    expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' })).statusCode).toBe(200);
    expect(await codeOf(c.attempt)).toMatchObject({ disposition_code: 'will_pay' });
    expect(await runs()).toEqual([]);
  });

  it('an enqueue that throws: the outcome is saved all the same, no run (the savepoint, MV47)', async () => {
    await setFlag(true);
    const c = await parked();
    const spy = vi.spyOn(actionRunRepository, 'insertMany').mockRejectedValueOnce(new Error('boom'));
    try {
      const res = await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' });
      expect(res.statusCode, res.body).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(await codeOf(c.attempt)).toMatchObject({ disposition_code: 'will_pay' });
    expect(await runs()).toEqual([]);
  });
});

describe('any call finishes (MV160)', () => {
  const FINISHED = [{ ...RULES[0]!, id: 'done', trigger: { kind: 'call.finished' } }];

  it('an outcome saved while the call is still live: no call.finished run yet', async () => {
    await setFlag(true);
    const c = await parked({
      rules: FINISHED,
      attempt: { state: 'bridged', outcome: null, ended_at: null, talk_seconds: null },
    });
    expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'not_interested' })).statusCode).toBe(200);
    expect(await codeOf(c.attempt)).toMatchObject({ disposition_code: 'not_interested' });
    expect(await runs()).toEqual([]);
  });

  it('an outcome the agent saves: one run whatever the outcome, and none more on a replay', async () => {
    await setFlag(true);
    const c = await parked({ rules: FINISHED });
    for (let i = 0; i < 2; i++) {
      expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'not_interested' })).statusCode).toBe(200);
    }
    expect(await runs()).toEqual([expect.objectContaining({
      rule_id: 'done', trigger: 'call.finished', status: 'pending', attempt_id: c.attempt, payload: expect.objectContaining({ variables: { '1': 'not_interested' } }),
    })]);
  });

  it('the save asks MagickVoice nothing, whatever the agent\'s rules: its run is left for the worker', async () => {
    await setFlag(true);
    const fake = new FakeIntegrationTransport();
    const fetched = vi.spyOn(globalThis, 'fetch');
    setIntegrationTransportForTests(fake);
    try {
      const c = await parked({ rules: [{
        ...FINISHED[0]!, frequency: { mode: 'once_per_contact' },
        action: { kind: 'run_automation', automation_id: 'auto_1', variables: { customer_number: { source: 'fact', fact: 'customer_number' } }, missing_values: 'leave_out' },
      }] });
      expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' })).statusCode).toBe(200);
      expect(await runs()).toEqual([expect.objectContaining({ status: 'pending', trigger: 'call.finished' })]);
      expect(fake.calls).toEqual([]);
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      setIntegrationTransportForTests(null);
      fetched.mockRestore();
    }
  });

  it('an outcome saved with a DNC mark: one run, skipped as listed', async () => {
    await setFlag(true);
    const c = await parked({ rules: FINISHED });
    expect((await post(`/proxy/agency/attempts/${c.attempt}/dnc`, agent, { disposition_code: 'will_pay' })).statusCode).toBe(200);
    expect(await runs()).toEqual([expect.objectContaining({ trigger: 'call.finished', status: 'skipped', reason: 'dnc_listed' })]);
  });
});

describe('a supervisor saving on the agent\'s behalf (MV42)', () => {
  it('flag on: the same run, the outcome recorded as on behalf', async () => {
    await setFlag(true);
    const c = await parked();
    const res = await post(`/proxy/agency/attempts/${c.attempt}/disposition`, supervisor, { disposition_code: 'not_interested', agent_user_id: agent.id });
    expect(res.statusCode, res.body).toBe(200);
    expect(await codeOf(c.attempt)).toMatchObject({ disposition_code: 'not_interested', dispositioned_on_behalf: true });
    expect(await runs()).toEqual([expect.objectContaining({ status: 'pending', attempt_id: c.attempt, payload: expect.objectContaining({ variables: { '1': 'not_interested' } }) })]);
  });

  it('flag off: no run', async () => {
    await setFlag(false);
    const c = await parked();
    expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, supervisor, { disposition_code: 'not_interested', agent_user_id: agent.id })).statusCode).toBe(200);
    expect(await runs()).toEqual([]);
  });
});

describe('an outcome saved with a DNC mark (MV43)', () => {
  it('flag on: the run is written in the mark\'s transaction, after it, and so skipped as listed', async () => {
    await setFlag(true);
    const c = await parked();
    const res = await post(`/proxy/agency/attempts/${c.attempt}/dnc`, agent, { disposition_code: 'not_interested' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await codeOf(c.attempt)).toMatchObject({ disposition_code: 'not_interested' });
    expect(await runs()).toEqual([expect.objectContaining({ status: 'skipped', reason: 'dnc_listed', attempt_id: c.attempt })]);
  });

  it('flag off: no run', async () => {
    await setFlag(false);
    const c = await parked();
    expect((await post(`/proxy/agency/attempts/${c.attempt}/dnc`, agent, { disposition_code: 'not_interested' })).statusCode).toBe(200);
    expect(await runs()).toEqual([]);
  });

  it('flag on, a mark on a call whose outcome was saved before without a run: the outcome\'s run is written, skipped as listed', async () => {
    await setFlag(false);
    const c = await parked();
    expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' })).statusCode).toBe(200);
    expect(await runs()).toEqual([]);
    await setFlag(true);
    // A different outcome is refused on the mark (the call keeps will_pay); the mark itself stands.
    expect((await post(`/proxy/agency/attempts/${c.attempt}/dnc`, agent, { disposition_code: 'not_interested' })).statusCode).toBe(200);
    expect(await codeOf(c.attempt)).toMatchObject({ disposition_code: 'will_pay' });
    expect(await runs()).toEqual([expect.objectContaining({ status: 'skipped', reason: 'dnc_listed', attempt_id: c.attempt })]);
    // A replay writes no second.
    expect((await post(`/proxy/agency/attempts/${c.attempt}/dnc`, agent, { disposition_code: 'will_pay' })).statusCode).toBe(200);
    expect(await runs()).toHaveLength(1);
  });

  it('flag on, a mark with no outcome: no run (nothing was saved to fire on)', async () => {
    await setFlag(true);
    const c = await parked();
    expect((await post(`/proxy/agency/attempts/${c.attempt}/dnc`, agent, {})).statusCode).toBe(200);
    expect(await runs()).toEqual([]);
  });
});

describe('the DNC read inside the outcome\'s transaction (MV50)', () => {
  it('a real Postgres error on that read: the outcome is saved and the run written skipped dnc_unavailable', async () => {
    await setFlag(true);
    const c = await parked();
    // The read fails in Postgres, on the save's own client: that aborts the transaction, as a
    // statement timeout or a lost index would.
    const spy = vi.spyOn(dncRepository, 'findSuppressed').mockImplementationOnce(async (_scope, _phones, opts) => {
      await opts!.client!.query('SELECT 1 / 0');
      return new Set();
    });
    try {
      const res = await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' });
      expect(res.statusCode, res.body).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(await codeOf(c.attempt)).toMatchObject({ disposition_code: 'will_pay' });
    expect(await runs()).toEqual([expect.objectContaining({ status: 'skipped', reason: 'dnc_unavailable', attempt_id: c.attempt })]);
  });
});

describe('the runs commit only with the outcome (MV42)', () => {
  // A deferred constraint trigger that fails the COMMIT of a transaction that updated a marked
  // attempt: the outcome's transaction rolls back after the hook has run inside it.
  async function failAtCommit() {
    await getTestPool().query(`CREATE OR REPLACE FUNCTION test_fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'failed at commit (test)'; END $$`);
    await getTestPool().query(`DROP TRIGGER IF EXISTS test_fail_at_commit ON agency_call_attempts`);
    await getTestPool().query(`CREATE CONSTRAINT TRIGGER test_fail_at_commit AFTER UPDATE ON agency_call_attempts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.notes = 'fail-at-commit') EXECUTE FUNCTION test_fail_at_commit()`);
  }

  it('an outcome whose transaction fails at COMMIT, after the hook, leaves no run', async () => {
    await setFlag(true);
    await failAtCommit();
    try {
      // A same-code replay of an outcome already committed, so an enqueue made OUTSIDE the
      // transaction would see the outcome and write a run that outlives the rollback.
      const c = await parked({ attempt: { disposition_code: 'will_pay', dispositioned_at: new Date(), notes: 'fail-at-commit' } });
      const res = await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' });
      expect(res.statusCode).toBe(500);
      expect(await runs()).toEqual([]);
    } finally {
      await getTestPool().query(`DROP TRIGGER IF EXISTS test_fail_at_commit ON agency_call_attempts`);
    }
  });
});

describe('a campaign whose rules cannot fire on the outcome keeps its old path (rulesMayFire)', () => {
  it('a rule on will_pay: an outcome of refused reads no flag and opens no transaction', async () => {
    await setFlag(true);
    const onlyWillPay = [{ ...RULES[0]!, trigger: { kind: 'call.dispositioned', codes: ['will_pay'] } }];
    const flags = vi.spyOn(getFeatureFlagService(), 'isEnabled');
    // A transaction is a BEGIN on a client of the pool; a plain write is one pooled query.
    const statements = vi.spyOn(pg.Client.prototype, 'query');
    const begins = () => statements.mock.calls.filter(([sql]) => typeof sql === 'string' && sql.trim().toUpperCase() === 'BEGIN').length;
    try {
      const c = await parked({ rules: onlyWillPay });
      expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'not_interested' })).statusCode).toBe(200);
      expect(flags.mock.calls.filter(([flag]) => flag === FLAGS.agency_automations_enabled)).toEqual([]);
      // What the save opened besides the hook (the request's own work, if any).
      const plain = begins();
      // The same call, its outcome cleared, saved will_pay: the hook's one transaction more.
      await getTestPool().query(`UPDATE agency_call_attempts SET disposition_code = NULL WHERE id = $1`, [c.attempt]);
      await getTestPool().query(`UPDATE agency_agent_sessions SET state = 'wrapup' WHERE agent_user_id = $1`, [agent.id]);
      expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' })).statusCode).toBe(200);
      expect(begins() - plain).toBe(plain + 1);
    } finally {
      flags.mockRestore();
      statements.mockRestore();
    }
    expect(await runs()).toEqual([expect.objectContaining({ rule_id: 'thanks', status: 'pending' })]);
  });
});

describe('a campaign with no rules keeps its old path (MV42, MV43)', () => {
  it('no flag read for the automations on the disposition or the DNC route', async () => {
    await setFlag(true);
    const spy = vi.spyOn(getFeatureFlagService(), 'isEnabled');
    try {
      const c = await parked({ rules: [] });
      expect((await post(`/proxy/agency/attempts/${c.attempt}/disposition`, agent, { disposition_code: 'will_pay' })).statusCode).toBe(200);
      await getTestPool().query(`UPDATE agency_call_attempts SET disposition_code = NULL WHERE id = $1`, [c.attempt]);
      expect((await post(`/proxy/agency/attempts/${c.attempt}/dnc`, agent, { disposition_code: 'not_interested' })).statusCode).toBe(200);
      expect(spy.mock.calls.filter(([flag]) => flag === FLAGS.agency_automations_enabled)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(await runs()).toEqual([]);
  });
});
