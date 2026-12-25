import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The rule editor's automation picker (docs/integrations.md MV140–MV143):
 * `GET /proxy/agency/integrations/magickvoice/automations` and `…/automations/:id`
 * through the whole stack, the link's key sealed on real Postgres and MagickVoice the fake transport.
 *
 * What it pins: the gates in order (`agency.campaigns.write`: an agent and an operator refused; the
 * account scope; the flag), `Cache-Control: no-store`, the answers' shapes (only an active
 * automation selectable, a paused or draft one with why; the declared event names and sample
 * variable names; the variable catalogue), the id's and the query's refusals, an unknown id's 404,
 * the minute's cache, MagickVoice's refusals in the link routes' codes and words, the key never in a
 * body, and another tenant's link never read.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'integration-automations-routes-secret-0123456';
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
  defaultAutomationWorkerDeps,
  fakeAutomation,
  fakeDescribedAutomation,
  setIntegrationSealerForTests,
  setIntegrationTransportForTests,
} from '../../../src/agency/integrations/index.js';

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

const KEY_A = `mvk_live_${'a1'.repeat(20)}`;
const KEY_OTHER = `mvk_live_${'c3'.repeat(20)}`;
const PATH = '/integrations/magickvoice';
const ROUTES = [`${PATH}/automations`, `${PATH}/automations/auto_pay`] as const;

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

const reads = () => fake.calls.filter((c) => c.method === 'listAutomations' || c.method === 'getAutomation');

const AUTOMATIONS = [
  fakeAutomation({
    id: 'auto_pay', name: 'Thank payers', status: 'active', event_names: ['call.dispositioned'],
    sample_payload: { variables: { customer_name: 'Ravi', amount: '12,500' } },
  }),
  fakeAutomation({ id: 'auto_paused', name: 'Old follow-up', status: 'paused' }),
  fakeAutomation({ id: 'auto_draft', name: 'Not ready', status: 'draft', sample_payload: { region: 'south', nested: { a: 1 } } }),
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
  fake.setAutomations(KEY_A, AUTOMATIONS);
  fake.setAutomations(KEY_OTHER, [fakeAutomation({ id: 'auto_other', name: 'Other tenant automation' })]);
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

describe('the gates (MV140, as MV77)', () => {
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
    expect(fake.calls).toEqual([]);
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

  it.each(ROUTES)('%s takes refresh alone, true or false: any other key or value is a 400, nothing asked', async (url) => {
    for (const query of ['status=active', 'refresh=yes', 'refresh=true&status=active']) {
      const res = await get(`${url}?${query}`);
      expect(res.statusCode, query).toBe(400);
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('the answers (MV141, MV142)', () => {
  it('the list: each automation, only an active one selectable, why not for the rest; the catalogue with the campaign facts', async () => {
    const body = (await get(`${PATH}/automations`)).json();
    expect(body.truncated).toBe(false);
    expect(body.automations).toEqual([
      {
        id: 'auto_pay', name: 'Thank payers', status: 'active', selectable: true, unselectable_reason: null,
        event_names: ['call.dispositioned'], variable_keys: ['customer_name', 'amount'], updated_at: '2026-11-01T10:00:00.000Z', source: null,
      },
      {
        id: 'auto_paused', name: 'Old follow-up', status: 'paused', selectable: false, unselectable_reason: 'paused',
        event_names: null, variable_keys: [], updated_at: '2026-11-01T10:00:00.000Z', source: null,
      },
      {
        id: 'auto_draft', name: 'Not ready', status: 'draft', selectable: false, unselectable_reason: 'draft',
        event_names: null, variable_keys: ['region'], updated_at: '2026-11-01T10:00:00.000Z', source: null,
      },
    ]);
    const triggersOf = (key: string) => body.variables.find((v: { key: string }) => v.key === key)?.triggers;
    expect(triggersOf('campaign.transition')).toEqual(['campaign.paused', 'campaign.stopped', 'campaign.completed']);
    expect(triggersOf('campaign.pause_reason')).toEqual(['campaign.paused']);
    expect(triggersOf('campaign.name')).toHaveLength(6);
    expect(reads()).toEqual([expect.objectContaining({ method: 'listAutomations', keyPrefix: KEY_A.slice(0, 15) })]);
  });

  it('one by id: the same shape; an id the account does not have is 404 integration_automation_not_found in the server\'s words', async () => {
    const one = await get(`${PATH}/automations/auto_paused`);
    expect(one.statusCode).toBe(200);
    expect(one.json()).toEqual({ automation: expect.objectContaining({ id: 'auto_paused', selectable: false, unselectable_reason: 'paused' }) });
    const gone = await get(`${PATH}/automations/auto_gone`);
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toMatchObject({ code: 'integration_automation_not_found' });
    expect(gone.json().message).toContain('no automation with this id');
    expect(gone.body).not.toContain('fake');
  });

  it('an id that is not a MagickVoice id is a 400, nothing asked', async () => {
    for (const bad of ['a%20b', 'x'.repeat(129), 'a.b']) {
      const res = await get(`${PATH}/automations/${bad}`);
      expect(res.statusCode, bad).toBe(400);
    }
    expect(fake.calls).toEqual([]);
  });

  it('?refresh=true reads past the minute\'s cache, once in ten seconds; the one by id says what it does (MV167, MV168)', async () => {
    const url = `${PATH}/automations/auto_after`;
    fake.setAutomations(KEY_A, [fakeDescribedAutomation({ id: 'auto_after' })]);
    const waits = () => defaultAutomationWorkerDeps().automationWaits!.known(floor.tenant, floor.account, 'auto_after');
    expect(waits()).toBeNull();
    expect((await get(url)).json().automation.summary).toMatchObject({ state: 'ready', lines: [{ depth: 0 }, { text: 'Waits 2 days' }, { depth: 0 }] });
    // MV172: the worker knows it from this read, and asks nothing itself.
    expect(waits()).toBe(true);
    fake.setAutomations(KEY_A, [fakeDescribedAutomation({ id: 'auto_after', ready: false, problems: [{ step: 0, code: 'connection_inactive' }] })]);
    expect((await get(url)).json().automation.summary.state).toBe('ready');
    expect((await get(`${url}?refresh=false`)).json().automation.summary.state).toBe('ready');
    expect((await get(`${url}?refresh=true`)).json().automation.summary).toMatchObject({
      state: 'needs_attention', problems: [{ text: 'Sales phone is logged out. Link it again in MagickVoice.' }],
    });
    await get(`${url}?refresh=true`);
    expect((await get(url)).json().automation.summary.state).toBe('needs_attention');
    expect(reads()).toHaveLength(2);
  });

  it('a minute\'s cache per link, read and id: asked once each, then answered from it', async () => {
    await get(`${PATH}/automations`);
    await get(`${PATH}/automations`);
    await get(`${PATH}/automations/auto_pay`);
    await get(`${PATH}/automations/auto_pay`);
    expect(reads().map((c) => c.method)).toEqual(['listAutomations', 'getAutomation']);
  });

  it('after Disconnect and a connect to another MagickVoice account, the old account\'s automations are never served', async () => {
    expect((await get(`${PATH}/automations`)).json().automations).toHaveLength(3);
    const off = await loaded.app.inject({ method: 'DELETE', url: `/proxy/agency${PATH}`, headers: headersFor(admin(), floor) });
    expect(off.statusCode).toBe(204);
    expect((await get(`${PATH}/automations`)).statusCode).toBe(404);
    expect((await connect(KEY_OTHER, admin(), floor)).statusCode).toBe(201);
    expect((await get(`${PATH}/automations`)).json().automations.map((a: { id: string }) => a.id)).toEqual(['auto_other']);
  });
});

describe('MagickVoice\'s refusals, in the link routes\' words (MV80, MV143)', () => {
  it('a final refusal is 422 integration_key_refused with its reason; MagickVoice\'s text never sent', async () => {
    fake.failNext('permission_denied', 'listAutomations');
    const res = await get(`${PATH}/automations`);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'integration_key_refused', reason: 'permission_denied', retryable: false });
    expect(res.json().message).toContain('MagickVoice did not let this integration act');
    expect(res.body).not.toContain('fake permission_denied');
  });

  it('unreachable or slow is 503 integration_unavailable, retryable, with its words; the failure is not cached', async () => {
    fake.failNext('timeout', 'getAutomation');
    const res = await get(`${PATH}/automations/auto_pay`);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'integration_unavailable', reason: 'timeout', retryable: true, message: 'Could not reach MagickVoice. Try again in a minute.' });
    expect((await get(`${PATH}/automations/auto_pay`)).statusCode).toBe(200);
  });

  it('a link whose last check failed: 422, re-check it, nothing asked', async () => {
    await q(`UPDATE agency_integration_links SET status = 'failed'`);
    const res = await get(`${PATH}/automations`);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toContain('Settings › Integrations');
    expect(fake.calls).toEqual([]);
  });
});

describe('a campaign\'s automation checks (MV168)', () => {
  const rule = (id: string, automationId: string, over: Record<string, unknown> = {}) => ({
    id, name: id, enabled: true, call_types: ['campaign'], trigger: { kind: 'call.finished' },
    action: { kind: 'run_automation', automation_id: automationId, variables: { customer_number: { source: 'fact', fact: 'customer_number' } } }, ...over,
  });
  const checksUrl = (on: TenantFloor = floor) => `/campaigns/${on.campaigns[0]!}/automation-checks`;

  beforeEach(async () => {
    fake.setAutomations(KEY_A, [
      fakeDescribedAutomation({ id: 'auto_ok', inputs: [{ name: 'customer_number', label: 'x', steps: [0] }] }),
      fakeDescribedAutomation({ id: 'auto_drift' }),
    ]);
    await q('UPDATE agency_campaigns SET automation_rules = $2::jsonb WHERE id = $1',
      [floor.campaigns[0]!, JSON.stringify([rule('ok', 'auto_ok'), rule('drift', 'auto_drift'), rule('gone', 'auto_gone'), rule('off', 'auto_ok', { enabled: false })])]);
  });

  it('each enabled rule that starts an automation: its state and problems, asked once a minute; no-store, no key', async () => {
    const res = await get(checksUrl());
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).not.toContain('mvk_live_');
    const { rules } = res.json();
    expect(rules.map((r: { rule_id: string; state: string }) => [r.rule_id, r.state])).toEqual([['ok', 'ready'], ['drift', 'needs_attention'], ['gone', 'needs_attention']]);
    expect(rules[1].problems.map((p: { text: string }) => p.text)).toEqual([
      'This automation now also needs Customer’s email. Choose its column in the rule, then save.',
      'This automation now also needs policy_number. Choose its column in the rule, then save.',
    ]);
    await get(checksUrl());
    expect(reads()).toHaveLength(3);
  });

  it('agency.supervise alone reads it; no query; another tenant\'s campaign is the missing one\'s 404', async () => {
    for (const actor of [agent(), operator]) expect((await get(checksUrl(), actor)).statusCode, actor.uid).toBe(403);
    expect((await get(`${checksUrl()}?refresh=true`)).statusCode).toBe(400);
    expect((await get(checksUrl(other))).statusCode).toBe(404);
    expect((await get(`/campaigns/${randomUUID()}/automation-checks`)).statusCode).toBe(404);
    expect(fake.calls).toEqual([]);
  });

  it('a campaign of another account of the same tenant is the missing one\'s 404, nothing asked', async () => {
    const account = randomUUID();
    const campaign = randomUUID();
    await q(`INSERT INTO accounts (id, tenant_id, name, slug, settings, status) VALUES ($1, $2, 'South', $3, '{}'::jsonb, 'active')`, [account, floor.tenant, `south-${account.slice(0, 8)}`]);
    await q(`INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids, status, automation_rules) VALUES ($1, $2, $3, 'South', ARRAY['+919000000001'], 'draft', $4::jsonb)`,
      [campaign, floor.tenant, account, JSON.stringify([rule('ok', 'auto_ok')])]);
    const res = await get(`/campaigns/${campaign}/automation-checks`);
    expect(res.statusCode, res.body).toBe(404);
    expect(res.body).not.toContain('auto_ok');
    expect(fake.calls).toEqual([]);
  });

  it('the automations off: no rules, nothing asked; no link: not checked', async () => {
    await setFlag(floor, false);
    expect((await get(checksUrl())).json()).toEqual({ rules: [] });
    expect(fake.calls).toEqual([]);
    await setFlag(floor, true);
    await q('DELETE FROM agency_integration_links');
    const res = await get(checksUrl());
    expect(res.statusCode).toBe(200);
    expect(res.json().rules.map((r: { state: string }) => r.state)).toEqual(['not_checked', 'not_checked', 'not_checked']);
  });
});

describe('tenant isolation', () => {
  it('another tenant with no link is 404; with its own link it reads its own account, never this one\'s', async () => {
    expect((await get(`${PATH}/automations`, other.supervisors[0]!, other)).statusCode).toBe(404);
    expect((await connect(KEY_OTHER, other.supervisors[0]!, other)).statusCode).toBe(201);
    fake.calls.length = 0;
    const theirs = (await get(`${PATH}/automations`, other.supervisors[0]!, other)).json();
    expect(theirs.automations.map((a: { id: string }) => a.id)).toEqual(['auto_other']);
    expect((await get(`${PATH}/automations/auto_pay`, other.supervisors[0]!, other)).statusCode).toBe(404);
    expect(reads().length).toBeGreaterThan(0);
    expect(reads().every((c) => c.keyPrefix === KEY_OTHER.slice(0, 15))).toBe(true);
  });
});
