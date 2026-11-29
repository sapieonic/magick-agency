import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The account's MagickVoice link (docs/integrations.md §2, §4; MV4–MV19) through the whole stack:
 * the session and tenant context, RBAC, the account scope, the flag, the routes, the service, the
 * credential sealer and the repository on real Postgres. MagickVoice is the fake transport.
 *
 * What it pins:
 *  1. the gates, in order: the permission (`agency.integrations.manage`, account admin: an agent
 *     and an operator are refused), the account scope, the `agency_automations_enabled` flag on
 *     connect, re-check and Replace key only (GET and DELETE skip it, MV19);
 *  2. connect: the key's shape is checked before anything is sent; MagickVoice's refusals become
 *     clear refusals and store nothing; a good key is sealed (never in the row, the response or
 *     the audit), one live link per account;
 *  3. re-check: success, a refusal (`failed`) and a passing failure (status kept);
 *  4. replace key: the new key must be for the same MagickVoice integration and account, else
 *     409 and the old key stays; on success the version moves and the next check uses the new key;
 *  5. disconnect: the key is erased and the account can connect again, with the flag off too;
 *  6. another tenant never reads or writes this tenant's link.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'integration-link-routes-secret-0123456789';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));

import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  drainAudits, headersFor, seedFloor, startLoadApp, stopLoadApp, verifyTestToken,
  type Actor, type LoadApp, type TenantFloor,
} from '../load/load-harness.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { CredentialSealer, EnvKeyringWrapper } from '../../../src/telephony/credentials/credential-sealer.js';
import {
  FAKE_CAPABILITIES,
  FakeIntegrationTransport,
  getIntegrationLinkService,
  setIntegrationSealerForTests,
  setIntegrationTransportForTests,
} from '../../../src/agency/integrations/index.js';

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

const KEY_A = `mvk_live_${'a1'.repeat(20)}`;
const KEY_B = `mvk_live_${'b2'.repeat(20)}`;
const KEY_OTHER = `mvk_live_${'c3'.repeat(20)}`;
const PATH = '/integrations/magickvoice';

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
let operator: Actor;
const fake = new FakeIntegrationTransport();
const sealer = new CredentialSealer(new EnvKeyringWrapper(`t1:${randomBytes(32).toString('base64')}`, 't1'));
const admin = () => floor.supervisors[0]!;
const agent = () => floor.agents[0]!;

function request(method: 'GET' | 'POST' | 'DELETE', url: string, actor: Actor, body?: unknown, on: TenantFloor = floor, extraHeaders: Record<string, string> = {}) {
  return loaded.app.inject({
    method,
    url: `/proxy/agency${url}`,
    headers: headersFor(actor, on, { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extraHeaders }),
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

const connect = (key: string, actor: Actor = admin(), on: TenantFloor = floor) => request('POST', PATH, actor, { api_key: key }, on);

async function setFlag(on: TenantFloor, value: boolean) {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_automations_enabled' AND tenant_id = $1`, [on.tenant]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value) VALUES ('agency_automations_enabled', 'tenant', $1, NULL, $2::jsonb)`,
    [on.tenant, JSON.stringify(value)]);
  await getFeatureFlagService().invalidate({ tenantId: on.tenant });
}

async function linkRows(on: TenantFloor = floor) {
  const { rows } = await q(`SELECT * FROM agency_integration_links WHERE tenant_id = $1 ORDER BY created_at`, [on.tenant]);
  return rows as Array<Record<string, unknown>>;
}

async function audits(action: string) {
  await drainAudits();
  const { rows } = await q(`SELECT user_id, resource_type, resource_id, details FROM platform_audit_log WHERE action = $1 AND tenant_id = $2 ORDER BY created_at`,
    [action, floor.tenant]);
  return rows as Array<{ user_id: string; resource_type: string; resource_id: string; details: Record<string, unknown> }>;
}

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  setIntegrationTransportForTests(fake);
  setIntegrationSealerForTests(sealer);
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = (await seedFloor({ tenants: 2, agentsPerTenant: 1, supervisorsPerTenant: 1, campaignsPerTenant: 1 })) as [TenantFloor, TenantFloor];
  // An operator of the floor's account: below account admin.
  const id = randomUUID();
  const uid = `load-operator-${id.slice(0, 8)}`;
  await q(`INSERT INTO users (id, firebase_uid, email, display_name, status) VALUES ($1, $2, $3, 'Operator', 'active')`, [id, uid, `${uid}@load.example.com`]);
  await q(`INSERT INTO memberships (id, user_id, tenant_id, account_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')`,
    [randomUUID(), id, floor.tenant, floor.account]);
  operator = { id, uid, tok: `tok:${uid}`, role: 'agent', ip: '10.9.9.9' };
});

beforeEach(async () => {
  fake.reset();
  fake.refuseUnknownKeys();
  fake.setIdentity(KEY_A, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' }, key: { id: 'key_a', prefix: 'mvk_live_a1a1a1' } });
  fake.setIdentity(KEY_B, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' }, key: { id: 'key_b', prefix: 'mvk_live_b2b2b2' } });
  fake.setIdentity(KEY_OTHER, { integration: { id: 'int_9', name: 'Another link' }, account: { id: 'acc_1', name: 'Collections' } });
  setIntegrationSealerForTests(sealer);
  await q('DELETE FROM agency_integration_links');
  await drainAudits();
  await q(`DELETE FROM platform_audit_log WHERE action LIKE 'agency_integration.%'`);
  await setFlag(floor, true);
  await setFlag(other, true);
});

afterAll(async () => {
  setIntegrationTransportForTests(null);
  setIntegrationSealerForTests(undefined);
  await stopLoadApp(loaded);
});

describe('the gates', () => {
  const routes: Array<['GET' | 'POST' | 'DELETE', string, unknown]> = [
    ['GET', PATH, undefined],
    ['POST', PATH, { api_key: KEY_A }],
    ['POST', `${PATH}/verify`, undefined],
    ['POST', `${PATH}/rotate`, { api_key: KEY_B }],
    ['DELETE', PATH, undefined],
  ];

  it.each(routes)('%s %s refuses an agent and an operator (RBAC 403) before anything else', async (method, url, body) => {
    for (const actor of [agent(), operator]) {
      const res = await request(method, url, actor, body);
      expect(res.statusCode, `${actor.uid}`).toBe(403);
      expect(res.json().code).not.toBe('feature_disabled');
    }
    expect(fake.calls).toEqual([]);
  });

  it.each(routes)('%s %s needs an account context', async (method, url, body) => {
    const res = await loaded.app.inject({
      method,
      url: `/proxy/agency${url}`,
      headers: { authorization: `Bearer ${admin().tok}`, 'x-tenant-id': floor.tenant, 'x-forwarded-for': admin().ip, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { payload: JSON.stringify(body) } : {}),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('account_scope_required');
  });

  /** MV19: the routes that ask MagickVoice are behind the flag; reading the link and Disconnect are not. */
  const flagGated = routes.filter(([method]) => method === 'POST');
  const flagFree = routes.filter(([method]) => method !== 'POST');

  it('pins which routes skip the flag: GET and DELETE only', () => {
    expect(flagFree.map(([method, url]) => `${method} ${url}`)).toEqual([`GET ${PATH}`, `DELETE ${PATH}`]);
    expect(flagGated.map(([method, url]) => `${method} ${url}`)).toEqual([`POST ${PATH}`, `POST ${PATH}/verify`, `POST ${PATH}/rotate`]);
  });

  it.each(flagGated)('%s %s is 403 feature_disabled while agency_automations_enabled is off', async (method, url, body) => {
    await setFlag(floor, false);
    const res = await request(method, url, admin(), body);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'feature_disabled' });
    expect(fake.calls).toEqual([]);
  });

  it.each(flagFree)('%s %s answers while agency_automations_enabled is off', async (method, url, body) => {
    await setFlag(floor, false);
    const res = await request(method, url, admin(), body);
    expect(res.json().code).not.toBe('feature_disabled');
    // No link yet: GET reads none, DELETE finds none.
    expect(res.statusCode).toBe(method === 'GET' ? 200 : 404);
    expect(fake.calls).toEqual([]);
  });

  it('answers with Cache-Control: no-store', async () => {
    const res = await request('GET', PATH, admin());
    expect(res.headers['cache-control']).toContain('no-store');
  });
});

describe('connect', () => {
  it('reads no link before one is made', async () => {
    const res = await request('GET', PATH, admin());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ link: null });
  });

  it.each(['mvk_live_abc', `mvk_test_${'a'.repeat(40)}`, `mvk_live_${'A'.repeat(40)}`, `mvk_live_${'a'.repeat(41)}`, ` ${KEY_A}`])(
    'refuses %j by its shape, sending nothing',
    async (key) => {
      const res = await connect(key);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'integration_key_invalid' });
      expect(res.json().message).toContain('mvk_live_');
      expect(fake.calls).toEqual([]);
      expect(await linkRows()).toEqual([]);
    },
  );

  it('checks the key, seals it and answers the link with its prefix only', async () => {
    const res = await connect(KEY_A);
    expect(res.statusCode).toBe(201);
    const { link } = res.json();
    expect(link).toMatchObject({
      provider: 'magickvoice', status: 'connected', integration: { id: 'int_1', name: 'Agency link' },
      account: { id: 'acc_1', name: 'Collections' }, key_prefix: 'mvk_live_a1a1a1', key_version: 1,
      scopes: ['messaging.send', 'messaging.read'], capabilities: { ...FAKE_CAPABILITIES }, last_error: null,
    });
    expect(res.body).not.toContain(KEY_A);
    expect(fake.calls).toEqual([{ method: 'me', keyPrefix: 'mvk_live_a1a1a1' }]);

    const [row] = await linkRows();
    expect(row).toMatchObject({ id: link.id, account_id: floor.account, created_by: admin().id, status: 'connected' });
    expect(Buffer.from(row!['key_ciphertext'] as Buffer).toString('utf8')).not.toContain(KEY_A.slice(9));
    // The sealed key opens to the key, under this link's context only.
    expect(await getIntegrationLinkService().openKey({ tenantId: floor.tenant, accountId: floor.account })).toEqual({ kind: 'key', apiKey: KEY_A, keyRef: expect.stringMatching(/^.+:[0-9]+$/) });

    const [audit] = await audits('agency_integration.connected');
    expect(audit).toMatchObject({ user_id: admin().id, resource_type: 'agency_integration_link', resource_id: link.id });
    expect(audit!.details).toMatchObject({ provider: 'magickvoice', integration_id: 'int_1', key_prefix: 'mvk_live_a1a1a1', key_version: 1 });
    expect(JSON.stringify(audit)).not.toContain(KEY_A);

    expect((await request('GET', PATH, admin())).json().link).toMatchObject({ id: link.id, status: 'connected' });
  });

  it('stores and shows the key\'s first 15 characters only, whatever MagickVoice says its prefix is', async () => {
    fake.setIdentity(KEY_A, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' }, key: { id: 'key_a', prefix: KEY_A } });
    const res = await connect(KEY_A);
    expect(res.json().link.key_prefix).toBe('mvk_live_a1a1a1');
    expect(res.body).not.toContain(KEY_A);
    expect((await linkRows())[0]).toMatchObject({ key_prefix: 'mvk_live_a1a1a1' });
  });

  it('one live link per account: a second connect is 409 and asks MagickVoice nothing', async () => {
    await connect(KEY_A);
    fake.calls.length = 0;
    const res = await connect(KEY_B);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'integration_already_connected' });
    expect(fake.calls).toEqual([]);
  });

  it.each([
    ['unauthenticated', 422, 'integration_key_refused', 'MagickVoice did not accept this key. Check that you copied all of it, that it has not been revoked, and that its integration has not been disabled or deleted on MagickVoice.', false],
    ['permission_denied', 422, 'integration_key_refused', "MagickVoice did not let this integration act in its account. The MagickVoice account may not be active, or the integration may have lost its access there. Check the integration's account and settings on MagickVoice, then try again.", false],
    ['not_found', 422, 'integration_key_refused', 'MagickVoice could not find what was asked for. Try again, and contact support if it keeps happening.', false],
    ['capability_disabled', 422, 'integration_key_refused', 'Integrations are not switched on for this MagickVoice account. Ask MagickVoice to switch them on, then try again.', false],
    ['timeout', 503, 'integration_unavailable', 'Could not reach MagickVoice. Try again in a minute.', true],
    ['connection_error', 503, 'integration_unavailable', 'Could not reach MagickVoice. Try again in a minute.', true],
    ['service_unavailable', 503, 'integration_unavailable', 'Could not reach MagickVoice. Try again in a minute.', true],
  ] as const)('a %s from MagickVoice is %i %s, and nothing is stored', async (reason, status, code, message, retryable) => {
    fake.failKey(KEY_A, reason);
    const res = await connect(KEY_A);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ error: expect.any(String), code, message, reason, retryable });
    expect(await linkRows()).toEqual([]);
    expect(await audits('agency_integration.connected')).toEqual([]);
    const [refusedRow] = await audits('agency_integration.connect_refused');
    expect(refusedRow).toMatchObject({ user_id: admin().id, resource_type: 'agency_integration_link', resource_id: null,
      details: { provider: 'magickvoice', outcome: 'refused', code, reason } });
    expect(JSON.stringify(refusedRow)).not.toContain(KEY_A);
  });

  it('is 503 integration_store_unavailable with no keyring, and asks MagickVoice nothing', async () => {
    setIntegrationSealerForTests(null);
    const res = await connect(KEY_A);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'integration_store_unavailable' });
    expect(fake.calls).toEqual([]);
  });
});

describe('re-check', () => {
  it('is 404 with no link', async () => {
    const res = await request('POST', `${PATH}/verify`, admin());
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'integration_not_found' });
  });

  it('a success refreshes the link with the stored key', async () => {
    await connect(KEY_A);
    fake.setIdentity(KEY_A, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections North' }, scopes: ['messaging.send', 'events.read'] });
    fake.calls.length = 0;
    const res = await request('POST', `${PATH}/verify`, admin());
    expect(res.statusCode).toBe(200);
    expect(res.json().link).toMatchObject({ status: 'connected', account: { name: 'Collections North' }, scopes: ['messaging.send', 'events.read'], last_error: null });
    expect(fake.calls).toEqual([{ method: 'me', keyPrefix: 'mvk_live_a1a1a1' }]);
    expect((await audits('agency_integration.checked'))[0]!.details).toMatchObject({ status: 'connected', error_code: null });
  });

  it('is connected whatever the capabilities say: integrations off (MagickVoice\'s governance off) is a working key', async () => {
    // With governance switched off MagickVoice still answers /me, and `integrations` can read false
    // there for a key that works. "Connected" is the check's result, never a capability.
    const off = { ...FAKE_CAPABILITIES, integrations: false, 'messaging.whatsapp': false, automations: false };
    fake.setIdentity(KEY_A, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' }, capabilities: off });
    const connected = await connect(KEY_A);
    expect(connected.statusCode).toBe(201);
    expect(connected.json().link).toMatchObject({ status: 'connected', capabilities: off, last_error: null });
    const checked = await request('POST', `${PATH}/verify`, admin());
    expect(checked.json().link).toMatchObject({ status: 'connected', capabilities: off, last_error: null });
  });

  it('keeps a long MagickVoice name, cut to 200 characters for the page', async () => {
    const long = 'Northern Region Collections and Recoveries '.repeat(20);
    fake.setIdentity(KEY_A, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: long }, tenant: { id: 't', name: long } });
    const res = await connect(KEY_A);
    expect(res.statusCode).toBe(201);
    const name: string = res.json().link.account.name;
    expect(Array.from(name)).toHaveLength(200);
    expect(name.endsWith('…')).toBe(true);
    expect((await linkRows())[0]).toMatchObject({ external_account_name: name });
  });

  it('a revoked key makes the link failed, with words to act on', async () => {
    await connect(KEY_A);
    fake.failKey(KEY_A, 'unauthenticated');
    const res = await request('POST', `${PATH}/verify`, admin());
    expect(res.statusCode).toBe(200);
    expect(res.json().link).toMatchObject({
      status: 'failed',
      last_error: { code: 'unauthenticated', retryable: false, message: expect.stringContaining('MagickVoice did not accept this key') },
    });
    expect((await audits('agency_integration.checked'))[0]!.details).toMatchObject({ status: 'failed', error_code: 'unauthenticated' });
  });

  it('MagickVoice out of reach keeps the status and records the error', async () => {
    await connect(KEY_A);
    fake.failKey(KEY_A, 'timeout');
    const res = await request('POST', `${PATH}/verify`, admin());
    expect(res.json().link).toMatchObject({ status: 'connected', last_error: { code: 'timeout', retryable: true } });
    fake.setIdentity(KEY_A, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' } });
    expect((await request('POST', `${PATH}/verify`, admin())).json().link).toMatchObject({ status: 'connected', last_error: null });
  });

  it('a key MagickVoice now places on another integration makes the link failed (integration_mismatch)', async () => {
    await connect(KEY_A);
    fake.setIdentity(KEY_A, { integration: { id: 'int_9', name: 'Moved' }, account: { id: 'acc_1', name: 'Collections' } });
    expect((await request('POST', `${PATH}/verify`, admin())).json().link).toMatchObject({ status: 'failed', last_error: { code: 'integration_mismatch' } });
  });
});

describe('replace key', () => {
  it('refuses a key for another MagickVoice integration, keeping the old key', async () => {
    await connect(KEY_A);
    const res = await request('POST', `${PATH}/rotate`, admin(), { api_key: KEY_OTHER });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'integration_mismatch' });
    expect(res.json().message).toContain('Agency link');
    expect(await getIntegrationLinkService().openKey({ tenantId: floor.tenant, accountId: floor.account })).toEqual({ kind: 'key', apiKey: KEY_A, keyRef: expect.stringMatching(/^.+:[0-9]+$/) });
    expect((await linkRows())[0]).toMatchObject({ key_version: 1, key_prefix: 'mvk_live_a1a1a1' });
    const [refusedRow] = await audits('agency_integration.key_replace_refused');
    expect(refusedRow).toMatchObject({ resource_id: (await linkRows())[0]!['id'], details: { outcome: 'refused', code: 'integration_mismatch' } });
    expect(JSON.stringify(refusedRow)).not.toContain(KEY_OTHER);
  });

  it('refuses a key for another MagickVoice account of the same integration', async () => {
    await connect(KEY_A);
    fake.setIdentity(KEY_OTHER, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_2', name: 'Sales' } });
    expect((await request('POST', `${PATH}/rotate`, admin(), { api_key: KEY_OTHER })).json()).toMatchObject({ code: 'integration_mismatch' });
  });

  it('checks the new key first: refused, nothing changes', async () => {
    await connect(KEY_A);
    fake.failKey(KEY_B, 'unauthenticated');
    const res = await request('POST', `${PATH}/rotate`, admin(), { api_key: KEY_B });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'integration_key_refused', reason: 'unauthenticated' });
    expect((await linkRows())[0]).toMatchObject({ key_version: 1 });
    expect((await request('POST', `${PATH}/rotate`, admin(), { api_key: 'nope' })).json()).toMatchObject({ code: 'integration_key_invalid' });
  });

  it('replaces the key of a failed link: the version moves and the next check uses the new key', async () => {
    await connect(KEY_A);
    fake.failKey(KEY_A, 'unauthenticated');
    await request('POST', `${PATH}/verify`, admin());
    const res = await request('POST', `${PATH}/rotate`, admin(), { api_key: KEY_B });
    expect(res.statusCode).toBe(200);
    expect(res.json().link).toMatchObject({ status: 'connected', key_version: 2, key_prefix: 'mvk_live_b2b2b2', last_error: null });
    expect(res.body).not.toContain(KEY_B);
    fake.calls.length = 0;
    await request('POST', `${PATH}/verify`, admin());
    expect(fake.calls).toEqual([{ method: 'me', keyPrefix: 'mvk_live_b2b2b2' }]);
    const [audit] = await audits('agency_integration.key_replaced');
    expect(audit!.details).toMatchObject({ key_version: 2, key_prefix: 'mvk_live_b2b2b2', previous_key_prefix: 'mvk_live_a1a1a1' });
    expect(JSON.stringify(audit)).not.toContain(KEY_B);
  });

  it('is 404 with no link', async () => {
    expect((await request('POST', `${PATH}/rotate`, admin(), { api_key: KEY_B })).json()).toMatchObject({ code: 'integration_not_found' });
  });
});

describe('disconnect', () => {
  it('erases the key, answers 204, and the account can connect again', async () => {
    const { link } = (await connect(KEY_A)).json();
    const res = await request('DELETE', PATH, admin());
    expect(res.statusCode).toBe(204);
    expect((await request('GET', PATH, admin())).json()).toEqual({ link: null });
    const [row] = await linkRows();
    expect(row).toMatchObject({ id: link.id, status: 'disconnected', key_ciphertext: null, key_wrapped_dek: null, key_kek_id: null, disconnected_by: admin().id });
    expect((await audits('agency_integration.disconnected'))[0]).toMatchObject({ resource_id: link.id });
    expect((await request('DELETE', PATH, admin())).statusCode).toBe(404);
    expect((await connect(KEY_A)).statusCode).toBe(201);
  });

  it('with automations switched off, the link is still shown and Disconnect still erases its key (MV19)', async () => {
    const { link } = (await connect(KEY_A)).json();
    await setFlag(floor, false);
    fake.reset();
    expect((await request('GET', PATH, admin())).json().link).toMatchObject({ id: link.id, status: 'connected', key_prefix: 'mvk_live_a1a1a1' });
    expect((await request('POST', `${PATH}/verify`, admin())).json()).toMatchObject({ code: 'feature_disabled' });
    const res = await request('DELETE', PATH, admin());
    expect(res.statusCode).toBe(204);
    const [row] = await linkRows();
    expect(row).toMatchObject({ id: link.id, status: 'disconnected', key_ciphertext: null, key_wrapped_dek: null, key_kek_id: null });
    expect((await audits('agency_integration.disconnected'))[0]).toMatchObject({ resource_id: link.id, user_id: admin().id });
    expect((await request('GET', PATH, admin())).json()).toEqual({ link: null });
    // Nothing was sent to MagickVoice to read or erase it.
    expect(fake.calls).toEqual([]);
  });

  it('with automations switched off, an agent or operator still cannot read or disconnect', async () => {
    await connect(KEY_A);
    await setFlag(floor, false);
    for (const actor of [agent(), operator]) {
      for (const method of ['GET', 'DELETE'] as const) {
        const res = await request(method, PATH, actor);
        expect(res.statusCode, `${actor.uid} ${method}`).toBe(403);
        expect(res.json().code).not.toBe('feature_disabled');
      }
    }
    expect(await linkRows()).toEqual([expect.objectContaining({ status: 'connected' })]);
  });
});

describe('tenant and account scope', () => {
  it('another tenant neither reads nor changes this link', async () => {
    const { link } = (await connect(KEY_A)).json();
    const otherAdmin = other.supervisors[0]!;
    expect((await request('GET', PATH, otherAdmin, undefined, other)).json()).toEqual({ link: null });
    expect((await request('POST', `${PATH}/verify`, otherAdmin, undefined, other)).statusCode).toBe(404);
    expect((await request('POST', `${PATH}/rotate`, otherAdmin, { api_key: KEY_B }, other)).statusCode).toBe(404);
    expect((await request('DELETE', PATH, otherAdmin, undefined, other)).statusCode).toBe(404);
    // This tenant's admin naming the other tenant is refused by the tenant context.
    const crossed = await request('GET', PATH, admin(), undefined, other);
    expect(crossed.statusCode).toBe(403);
    expect((await request('GET', PATH, admin())).json().link).toMatchObject({ id: link.id, status: 'connected', key_version: 1 });
  });

  it('the other tenant links its own account on its own', async () => {
    await connect(KEY_A);
    const res = await connect(KEY_A, other.supervisors[0]!, other);
    expect(res.statusCode).toBe(201);
    expect(await linkRows(other)).toHaveLength(1);
    expect(await linkRows()).toHaveLength(1);
  });
});
