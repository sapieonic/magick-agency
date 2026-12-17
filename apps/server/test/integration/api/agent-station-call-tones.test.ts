import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A campaign's call tones (AS24, `call_tones`, 0102) as a supervisor sets them and an agent is sent
 * them, through the REAL app (`buildApp` with a real context: the agency runtime, Redis, Postgres;
 * Firebase's token check is the one stub): the public `/proxy/agency/campaigns` routes, the retry
 * route and the session bootstrap (`POST /proxy/agency/sessions`), `callCore`, the internal
 * handlers and the repositories.
 *
 * Pinned here:
 *  - `true` by default; a create can set `false`; PATCH turns it off and on again on a running
 *    campaign, GET serves it, and the change is audited with its values.
 *  - anything but a boolean (`null` included) is a 400 naming the field, at the public layer and
 *    the internal handler alike, and nothing is written.
 *  - the bootstrap always carries it, a boolean, as the campaign has it.
 *  - a retry campaign copies its parent's.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'station-call-tones-secret-0123456789ab';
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
import { insertAgencyCampaign, insertAgencyContact } from '../agency/agency-factories.js';
import { config } from '../../../src/config/index.js';
import { buildApp } from '../../../src/app.js';
import type { AppContext } from '../../../src/app-context.js';
import { resetAgencyRuntimeForTests } from '../../../src/bootstrap/agency.js';
import { resetVoiceEngineForTests } from '../../../src/bootstrap/voice.js';
import { platformAuditLogger } from '../../../src/audit/platform/audit-logger.js';
import { callCore } from '../../../src/api/core-dispatch.js';

let app: FastifyInstance;
let w: { tenant: string; account: string; supervisor: string; agent: { id: string; tok: string } };

beforeAll(async () => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 6 });
  mocks.verifyIdToken.mockImplementation(async (token: string) => {
    if (!token.startsWith('tok:')) throw new Error('bad token');
    return { uid: token.slice(4), email: `${token.slice(4)}@example.com`, email_verified: true };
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
  const tenant = (await insertTenant()).id as string;
  const account = (await insertAccount({ tenant_id: tenant })).id as string;
  await getTestPool().query(
    `INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value) VALUES ('agency_dialer_enabled', 'tenant', $1, 'true'::jsonb)`,
    [tenant],
  );
  const sup = await insertUser({ display_name: 'Sam Supervisor' });
  await insertMembership({ user_id: sup.id, tenant_id: tenant, account_id: account, role: 'account_admin' });
  const agent = await insertUser();
  await insertMembership({ user_id: agent.id, tenant_id: tenant, account_id: account, role: 'agent' });
  w = { tenant, account, supervisor: `tok:${sup.firebase_uid as string}`, agent: { id: agent.id as string, tok: `tok:${agent.firebase_uid as string}` } };
});

afterAll(async () => {
  await app?.close();
  await resetAgencyRuntimeForTests();
  resetVoiceEngineForTests();
  await closePool();
  await closeTestPool();
  await closeTestRedis();
});

const headers = (tok = w.supervisor) => ({
  authorization: `Bearer ${tok}`, 'x-tenant-id': w.tenant, 'x-account-id': w.account, 'content-type': 'application/json',
});
const patch = (id: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/proxy/agency/campaigns/${id}`, headers: headers(), payload: JSON.stringify(payload) });
const read = (id: string) => app.inject({ method: 'GET', url: `/proxy/agency/campaigns/${id}`, headers: headers() });

async function campaign(extra: Record<string, unknown> = {}): Promise<string> {
  return (await insertAgencyCampaign({ tenant_id: w.tenant, account_id: w.account, status: 'running', ...extra })).id as string;
}

async function stored(id: string): Promise<boolean> {
  const { rows } = await getTestPool().query<{ call_tones: boolean }>('SELECT call_tones FROM agency_campaigns WHERE id = $1', [id]);
  return rows[0]!.call_tones;
}

async function configChanges(campaignId: string): Promise<unknown[]> {
  await platformAuditLogger.flush();
  const { rows } = await getTestPool().query<{ details: unknown }>(
    `SELECT details FROM platform_audit_log WHERE action = 'agency_campaign.config_changed' AND campaign_id = $1 ORDER BY created_at`,
    [campaignId]);
  return rows.map((r) => r.details);
}

describe('call_tones (AS24)', () => {
  it('true by default; PATCH turns it off and on again on a running campaign, GET serves it, and each change is audited', async () => {
    const id = await campaign();
    expect((await read(id)).json().call_tones).toBe(true);
    const off = await patch(id, { call_tones: false });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toMatchObject({ call_tones: false, status: 'running' });
    expect(await stored(id)).toBe(false);
    expect((await read(id)).json().call_tones).toBe(false);
    const on = await patch(id, { call_tones: true });
    expect(on.statusCode, on.body).toBe(200);
    expect(await stored(id)).toBe(true);
    expect(await configChanges(id)).toEqual([
      expect.objectContaining({ fields: ['call_tones'], changes: { call_tones: { from: true, to: false } } }),
      expect.objectContaining({ fields: ['call_tones'], changes: { call_tones: { from: false, to: true } } }),
    ]);
  });

  it('a create sets it; omitted, it is true', async () => {
    for (const [sent, want] of [[false, false], [true, true], [undefined, true]] as const) {
      const res = await app.inject({
        method: 'POST', url: '/proxy/agency/campaigns', headers: headers(),
        payload: JSON.stringify({ name: `Dues ${String(sent)}`, caller_ids: ['+919000000001'], ...(sent !== undefined ? { call_tones: sent } : {}) }),
      });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().call_tones, String(sent)).toBe(want);
      expect(await stored(res.json().id), String(sent)).toBe(want);
    }
  });

  it('anything but a boolean is a 400 naming the field, at the public layer and the internal handler; nothing written', async () => {
    // FALSIFIED: with `callTonesIssues` out of both validators, a string reaches the column
    // (Postgres reads 'off' as false: a 200 that silences the campaign) and null breaks NOT NULL.
    const id = await campaign();
    for (const value of ['off', 'false', null, 0, 1]) {
      const res = await patch(id, { call_tones: value });
      expect([res.statusCode, res.json().details], JSON.stringify(value))
        .toEqual([400, { call_tones: 'Choose whether call tones play for this campaign’s agents: on or off.' }]);
      const internal = await callCore({
        method: 'PATCH', path: `/agency-campaigns/${id}`, tenantId: w.tenant, accountId: w.account, body: { call_tones: value },
      });
      expect([internal.status, Object.keys((internal.body as { details?: object }).details ?? {})], `internal ${JSON.stringify(value)}`)
        .toEqual([400, ['call_tones']]);
    }
    const create = await app.inject({
      method: 'POST', url: '/proxy/agency/campaigns', headers: headers(),
      payload: JSON.stringify({ name: 'Dues', caller_ids: ['+919000000001'], call_tones: 'off' }),
    });
    expect([create.statusCode, Object.keys(create.json().details ?? {})]).toEqual([400, ['call_tones']]);
    expect(await stored(id)).toBe(true);
  });

  it('a retry campaign copies its parent\'s', async () => {
    const parent = await campaign({ status: 'completed', call_tones: false });
    await insertAgencyContact(parent, {
      tenant_id: w.tenant, account_id: w.account, phone_e164: '+919000000011', state: 'completed', last_outcome: 'no_answer', attempt_count: 1,
    });
    const res = await app.inject({
      method: 'POST', url: `/proxy/agency/campaigns/${parent}/retry`, headers: headers(),
      payload: JSON.stringify({ selector: { last_outcome: ['no_answer'] } }),
    });
    expect(res.statusCode, res.body).toBe(201);
    const child = (res.json() as { campaign: { id: string; call_tones: boolean } }).campaign;
    expect(child.call_tones).toBe(false);
    expect(await stored(child.id)).toBe(false);
  });
});

describe('the session bootstrap', () => {
  async function join(campaignId: string) {
    await getTestPool().query(
      'INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id) VALUES ($1, $2, $3, $4)',
      [w.tenant, w.account, campaignId, w.agent.id]);
    const res = await app.inject({
      method: 'POST', url: '/proxy/agency/sessions', headers: headers(w.agent.tok), payload: JSON.stringify({ campaign_id: campaignId }),
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json();
  }

  it('carries call_tones false when the campaign turned them off', async () => {
    // FALSIFIED: with `call_tones` left off the bootstrap, the field is absent and this reds.
    const body = await join(await campaign({ call_tones: false }));
    expect(body.call_tones).toBe(false);
  });

  it('a campaign that never set it: true, sent rather than left absent', async () => {
    const body = await join(await campaign());
    expect(body).toHaveProperty('call_tones', true);
  });
});
