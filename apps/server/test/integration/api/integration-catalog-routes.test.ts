import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The rule editor's reads of the linked MagickVoice account (docs/integrations.md MV77–MV80):
 * `GET /proxy/agency/integrations/magickvoice/connections` and `…/templates` through the whole
 * stack, the link's key sealed on real Postgres and MagickVoice the fake transport.
 *
 * What it pins: the gates in order (`agency.campaigns.write`: an agent and an operator refused; the
 * account scope; the flag), `Cache-Control: no-store`, the answers' shapes (only WhatsApp Business
 * numbers; each template parameter's variable key and label; whether a rule can send it; the
 * variable catalogue), the query's refusals, the minute's cache, MagickVoice's refusals in the link
 * routes' codes and words, the key never in a body, and another tenant's link never read.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'integration-catalog-routes-secret-0123456789';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));

import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  headersFor, seedFloor, startLoadApp, stopLoadApp, verifyTestToken,
  type Actor, type LoadApp, type TenantFloor,
} from '../load/load-harness.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { CredentialSealer, EnvKeyringWrapper } from '../../../src/telephony/credentials/credential-sealer.js';
import {
  FakeIntegrationTransport,
  fakeConnection,
  fakeTemplate,
  setIntegrationSealerForTests,
  setIntegrationTransportForTests,
} from '../../../src/agency/integrations/index.js';

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

const KEY_A = `mvk_live_${'a1'.repeat(20)}`;
const KEY_OTHER = `mvk_live_${'c3'.repeat(20)}`;
const PATH = '/integrations/magickvoice';
const ROUTES = [`${PATH}/connections`, `${PATH}/templates`] as const;

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
let operator: Actor;
const fake = new FakeIntegrationTransport();
const sealer = new CredentialSealer(new EnvKeyringWrapper(`t1:${randomBytes(32).toString('base64')}`, 't1'));
const admin = () => floor.supervisors[0]!;
const agent = () => floor.agents[0]!;

function get(url: string, actor: Actor = admin(), on: TenantFloor = floor) {
  return loaded.app.inject({ method: 'GET', url: `/proxy/agency${url}`, headers: headersFor(actor, on) });
}

function connect(key: string, actor: Actor, on: TenantFloor) {
  return loaded.app.inject({
    method: 'POST', url: `/proxy/agency${PATH}`, headers: headersFor(actor, on, { 'content-type': 'application/json' }),
    payload: JSON.stringify({ api_key: key }),
  });
}

async function setFlag(on: TenantFloor, value: boolean) {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_automations_enabled' AND tenant_id = $1`, [on.tenant]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value) VALUES ('agency_automations_enabled', 'tenant', $1, NULL, $2::jsonb)`,
    [on.tenant, JSON.stringify(value)]);
  await getFeatureFlagService().invalidate({ tenantId: on.tenant });
}

const reads = () => fake.calls.filter((c) => c.method === 'listConnections' || c.method === 'listTemplates');

const TEMPLATES = [
  fakeTemplate({
    id: 'tpl_1', name: 'payment_thanks', language: 'en',
    parameters: [
      { component: 'header', type: 'text', position: null, name: 'name', example: 'Ravi', variable: 'header.name', button_index: null, button_sub_type: null },
      { component: 'body', type: 'text', position: 1, name: null, example: '12,500', variable: '1', button_index: null, button_sub_type: null },
      { component: 'button', type: 'text', position: null, name: 'code', example: 'X1', variable: 'button.0.code', button_index: 0, button_sub_type: 'copy_code' },
    ],
  }),
  fakeTemplate({ id: 'tpl_2', name: 'reminder', language: 'hi', status: 'pending' }),
  fakeTemplate({
    id: 'tpl_3', name: 'with_image', language: 'en',
    parameters: [{ component: 'header', type: 'image', position: null, name: null, example: null, variable: null, button_index: null, button_sub_type: null }],
  }),
];

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  setIntegrationTransportForTests(fake);
  setIntegrationSealerForTests(sealer);
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = (await seedFloor({ tenants: 2, agentsPerTenant: 1, supervisorsPerTenant: 1, campaignsPerTenant: 1 })) as [TenantFloor, TenantFloor];
  const id = randomUUID();
  const uid = `load-operator-${id.slice(0, 8)}`;
  await q(`INSERT INTO users (id, firebase_uid, email, display_name, status) VALUES ($1, $2, $3, 'Operator', 'active')`, [id, uid, `${uid}@load.example.com`]);
  await q(`INSERT INTO memberships (id, user_id, tenant_id, account_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')`,
    [randomUUID(), id, floor.tenant, floor.account]);
  operator = { id, uid, tok: `tok:${uid}`, role: 'agent', ip: '10.9.9.8' };
});

beforeEach(async () => {
  // A fresh catalogue cache for each test (the swap clears it).
  setIntegrationTransportForTests(fake);
  fake.reset();
  fake.setIdentity(KEY_A, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' } });
  fake.setIdentity(KEY_OTHER, { integration: { id: 'int_9', name: 'Other link' }, account: { id: 'acc_9', name: 'Elsewhere' } });
  fake.setConnections(KEY_A, [fakeConnection(), fakeConnection({ id: 'c_personal', channel: 'whatsapp_personal', name: 'Personal' }),
    fakeConnection({ id: 'c_off', status: 'inactive', name: 'Old number' })]);
  fake.setTemplates(KEY_A, TEMPLATES);
  fake.setConnections(KEY_OTHER, [fakeConnection({ id: 'c_other', name: 'Other tenant number' })]);
  fake.setTemplates(KEY_OTHER, [fakeTemplate({ id: 'tpl_other', name: 'other_tenant' })]);
  await q('DELETE FROM agency_integration_links');
  await setFlag(floor, true);
  await setFlag(other, true);
  expect((await connect(KEY_A, admin(), floor)).statusCode).toBe(201);
  fake.calls.length = 0;
});

afterAll(async () => {
  setIntegrationTransportForTests(null);
  setIntegrationSealerForTests(undefined);
  await stopLoadApp(loaded);
});

describe('the gates (MV77)', () => {
  it.each(ROUTES)('%s refuses an agent and an operator (RBAC 403) before anything is asked', async (url) => {
    for (const actor of [agent(), operator]) {
      const res = await get(url, actor);
      expect(res.statusCode, actor.uid).toBe(403);
      expect(res.json().code).not.toBe('feature_disabled');
    }
    expect(fake.calls).toEqual([]);
  });

  it.each(ROUTES)('%s needs an account context', async (url) => {
    const res = await loaded.app.inject({
      method: 'GET', url: `/proxy/agency${url}`,
      headers: { authorization: `Bearer ${admin().tok}`, 'x-tenant-id': floor.tenant, 'x-forwarded-for': admin().ip },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('account_scope_required');
  });

  it.each(ROUTES)('%s is 403 feature_disabled with the automations off, nothing asked', async (url) => {
    await setFlag(floor, false);
    const res = await get(url);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('feature_disabled');
    expect(fake.calls).toEqual([]);
  });

  it.each(ROUTES)('%s is no-store, and never carries the key', async (url) => {
    const res = await get(url);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).not.toContain(KEY_A);
    expect(res.body).not.toContain('mvk_live_');
  });

  it.each(ROUTES)('%s with no live link: 404 integration_not_found, nothing asked', async (url) => {
    await q('DELETE FROM agency_integration_links');
    setIntegrationTransportForTests(fake);
    const res = await get(url);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'integration_not_found' });
    expect(fake.calls).toEqual([]);
  });
});

describe('the answers (MV78, MV79)', () => {
  it('connections: the account\'s WhatsApp Business numbers, active or not, read with the account\'s key', async () => {
    const res = await get(`${PATH}/connections`);
    expect(res.json()).toEqual({
      connections: [
        { id: fakeConnection().id, name: 'Collections WhatsApp', channel: 'whatsapp', status: 'active', active: true, phone_number: '+919800000099' },
        { id: 'c_off', name: 'Old number', channel: 'whatsapp', status: 'inactive', active: false, phone_number: '+919800000099' },
      ],
      truncated: false,
    });
    expect(reads()).toEqual([expect.objectContaining({ method: 'listConnections', keyPrefix: KEY_A.slice(0, 15), query: expect.objectContaining({ channel: 'whatsapp' }) })]);
  });

  it('templates: each parameter\'s variable key and label, whether a rule can send it, and the catalogue', async () => {
    const body = (await get(`${PATH}/templates`)).json();
    expect(body.templates[0]).toEqual({
      id: 'tpl_1', name: 'payment_thanks', language: 'en', category: 'utility', status: 'approved', sendable: true, unsendable_reason: null,
      parameters: [
        { variable: 'header.name', label: 'Header {{name}}', component: 'header', type: 'text', example: 'Ravi' },
        { variable: '1', label: 'Body {{1}}', component: 'body', type: 'text', example: '12,500' },
        { variable: 'button.0.code', label: 'Button 1 {{code}}', component: 'button', type: 'text', example: 'X1' },
      ],
    });
    expect(body.templates.map((t: { id: string; sendable: boolean; unsendable_reason: string | null }) => [t.id, t.sendable, t.unsendable_reason]))
      .toEqual([['tpl_1', true, null], ['tpl_2', false, 'not_approved'], ['tpl_3', false, 'media_required']]);
    expect(body.templates[2].parameters[0]).toMatchObject({ variable: null, label: 'Header image' });
    expect(body.variables.map((v: { key: string }) => v.key)).toContain('call.promise_amount');
    expect(body.variables.find((v: { key: string }) => v.key === 'call.notes')).toEqual({
      key: 'call.notes', label: 'Agent’s notes', source: 'fact', fact: 'notes', example: 'Will pay after salary', triggers: ['call.dispositioned', 'call.finished'],
    });
    expect(body.variables.some((v: { key: string }) => v.key.includes('recording'))).toBe(false);
  });

  it('templates ?language: asked of MagickVoice; an unknown key or a bad code is a 400, nothing asked', async () => {
    const res = await get(`${PATH}/templates?language=hi`);
    expect(res.json().templates.map((t: { id: string }) => t.id)).toEqual(['tpl_2']);
    expect(reads()[0]!.query).toMatchObject({ language: 'hi' });
    fake.calls.length = 0;
    expect((await get(`${PATH}/templates?status=approved`)).statusCode).toBe(400);
    expect((await get(`${PATH}/templates?language=English`)).statusCode).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it('a minute\'s cache per account and read: asked once, then answered from it', async () => {
    await get(`${PATH}/templates`);
    await get(`${PATH}/templates`);
    await get(`${PATH}/templates?language=en`);
    expect(reads().map((c) => c.method)).toEqual(['listTemplates', 'listTemplates']);
  });

  it('the cache is the link\'s: after Disconnect and a connect to another MagickVoice account, the old account\'s templates are never served (MV80)', async () => {
    expect((await get(`${PATH}/templates`)).json().templates.map((t: { id: string }) => t.id)).toContain('tpl_1');
    const off = await loaded.app.inject({ method: 'DELETE', url: `/proxy/agency${PATH}`, headers: headersFor(admin(), floor) });
    expect(off.statusCode).toBe(204);
    expect((await get(`${PATH}/templates`)).statusCode).toBe(404);
    expect((await connect(KEY_OTHER, admin(), floor)).statusCode).toBe(201);
    const after = (await get(`${PATH}/templates`)).json();
    expect(after.templates.map((t: { id: string }) => t.id)).toEqual(['tpl_other']);
    expect(reads().map((c) => c.keyPrefix)).toEqual([KEY_A.slice(0, 15), KEY_OTHER.slice(0, 15)]);
  });
});

describe('MagickVoice\'s refusals, in the link routes\' words (MV80)', () => {
  it('a final refusal is 422 integration_key_refused with its reason; MagickVoice\'s text never sent', async () => {
    fake.failNext('unauthenticated', 'listTemplates');
    const res = await get(`${PATH}/templates`);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'integration_key_refused', reason: 'unauthenticated', retryable: false });
    expect(res.json().message).toContain('MagickVoice did not accept this key');
    expect(res.body).not.toContain('fake unauthenticated');
  });

  it('unreachable, slow or busy is 503 integration_unavailable, retryable, with its words', async () => {
    fake.failNext('timeout', 'listConnections');
    const res = await get(`${PATH}/connections`);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'integration_unavailable', reason: 'timeout', retryable: true, message: 'Could not reach MagickVoice. Try again in a minute.' });
  });

  it('a link whose last check failed: 422, re-check it, nothing asked', async () => {
    await q(`UPDATE agency_integration_links SET status = 'failed'`);
    const res = await get(`${PATH}/connections`);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'integration_key_refused' });
    expect(res.json().message).toContain('Settings › Integrations');
    expect(fake.calls).toEqual([]);
  });
});

describe('tenant isolation', () => {
  it('another tenant with no link is 404; with its own link it reads its own account, never this one\'s', async () => {
    expect((await get(`${PATH}/templates`, other.supervisors[0]!, other)).statusCode).toBe(404);
    expect((await connect(KEY_OTHER, other.supervisors[0]!, other)).statusCode).toBe(201);
    const theirs = (await get(`${PATH}/templates`, other.supervisors[0]!, other)).json();
    expect(theirs.templates.map((t: { id: string }) => t.id)).toEqual(['tpl_other']);
    const ours = (await get(`${PATH}/connections`)).json();
    expect(JSON.stringify(ours)).not.toContain('c_other');
    expect(reads().map((c) => c.keyPrefix)).toEqual([KEY_OTHER.slice(0, 15), KEY_A.slice(0, 15)]);
  });
});
