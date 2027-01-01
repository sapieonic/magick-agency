/*
 * The SIP trunk routes, and adding, moving and assigning numbers on that carrier
 * (docs/gossip.md GS1–GS3, GS6–GS8), on real Postgres and the SDK's fake edge, with the real
 * service, sealer and sync.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { GossipClient } from '@magick-comms/gossip-sdk';
import { FakeEdge } from '@magick-comms/gossip-sdk/testing';
import { closePool, initDbPool } from '@magick-agency/db';
import { gossipTrunkRepository } from '@magick-agency/db/repositories/gossip-trunk.repository';
import type { GossipTrunk, GossipTrunksResponse } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/integration/setup/test-utils.js';
import { insertTenant } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { trackSuperAdminAuditWrites } from '../../helpers/drain-super-admin-audit.js';
import { digestSettings, ipSettings, testSealer } from '../../helpers/gossip-trunks.js';

initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });

const admin = vi.hoisted(() => ({ id: '' }));
vi.mock('../../../src/auth/super-admin.middleware.js', () => ({
  superAdminMiddleware: async (req: { superAdmin?: unknown }) => { req.superAdmin = { id: admin.id, email: 'root@example.test' }; },
}));
const logged = vi.hoisted(() => [] as string[]);
vi.mock('@magick-agency/observability', async (importOriginal) => {
  const level = (...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Object ? Object.values(a).map((v) => (v instanceof Error ? v.stack : JSON.stringify(v))).join(' ') : String(a))).join(' ')); };
  return { ...(await importOriginal<typeof import('@magick-agency/observability')>()), createChildLogger: () => ({ info: level, warn: level, error: level, debug: level }) };
});

const { superAdminPhoneRoutes } = await import('../../../src/api/routes/super-admin-phone.routes.js');
const { superAdminGossipTrunkRoutes } = await import('../../../src/api/routes/super-admin-gossip-trunks.routes.js');
const { GossipTrunkService } = await import('../../../src/telephony/gossip/gossip-trunk-service.js');
const { GossipTrunkSync } = await import('../../../src/telephony/gossip/gossip-trunk-sync.js');
const { trunkSealContext } = await import('../../../src/telephony/gossip/gossip-trunk-seal.js');

const PASSWORD = 'pa55-word-one';
const TOKEN = 'edge-token-0123456789';
const auditWrites = trackSuperAdminAuditWrites();
const pool = () => getTestPool();

let app: FastifyInstance;
let edge: FakeEdge;
let client: GossipClient | null;
let sealer: ReturnType<typeof testSealer> | null;
let sync: InstanceType<typeof GossipTrunkSync>;
let tenant: string;
let otherTenant: string;
let providers: { gossip: string; voicelink: string };

const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) => {
  const res = await app.inject({ method, url: `/super-admin${url}`, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, text: res.body, body: res.body ? res.json() : null };
};
const create = async (over: Record<string, unknown> = {}): Promise<GossipTrunk> => {
  const r = await call('POST', '/gossip/trunks', { label: `Trunk ${randomUUID().slice(0, 8)}`, tenant_id: null, enabled: true, settings: ipSettings(), ...over });
  expect(r.status, r.text).toBe(201);
  return r.body.trunk;
};
const createDigest = (over: Record<string, unknown> = {}) => create({ settings: digestSettings(), password: PASSWORD, ...over });
const edit = (t: GossipTrunk, over: Record<string, unknown> = {}) =>
  call('PUT', `/gossip/trunks/${t.id}`, { label: t.label, enabled: t.enabled, settings: t.settings, expected_updated_at: t.updated_at, ...over });
const list = async (): Promise<GossipTrunksResponse> => (await call('GET', '/gossip/trunks')).body;
const statusOf = async (id: string) => (await list()).trunks.find((t) => t.id === id)!.status;
const addNumber = (over: Record<string, unknown> = {}) =>
  call('POST', '/phone-numbers', { phone_number: '+919800000001', provider_id: providers.gossip, max_concurrent_calls: 2, ...over });
const audits = async () => {
  await auditWrites.drain();
  return (await pool().query<{ action: string; resource_id: string | null; details: Record<string, unknown> }>(
    'SELECT action, resource_id, details FROM super_admin_audit_log ORDER BY created_at, id')).rows;
};
/** The password as the edge would get it, opened from the row. */
const stored = async (id: string) => {
  const row = (await gossipTrunkRepository.listForSync()).find((r) => r.id === id)!;
  return row.sealed ? { version: row.password_version, ...await sealer!.open(row.sealed, trunkSealContext(id, row.tenant_id, row.password_version)) } : null;
};

beforeEach(async () => {
  await truncateAll();
  admin.id = (await pool().query<{ id: string }>(
    `INSERT INTO super_admins (email, password_hash, name) VALUES ($1, 'x', 'Root') RETURNING id`, [`root-${randomUUID()}@example.test`])).rows[0]!.id;
  const { rows } = await pool().query<{ id: string; name: string }>(
    `INSERT INTO telephony_providers (name, display_name, status) VALUES ('gossip', 'GosSIP', 'active'), ('voicelink', 'VoiceLink', 'active') RETURNING id, name`);
  providers = { gossip: rows.find((r) => r.name === 'gossip')!.id, voicelink: rows.find((r) => r.name === 'voicelink')!.id };
  tenant = (await insertTenant()).id as string;
  otherTenant = (await insertTenant()).id as string;
  logged.length = 0;

  edge = new FakeEdge({ consumer: 'agency-test', token: TOKEN });
  client = new GossipClient({ baseUrl: 'http://edge.test', token: TOKEN, fetch: edge.fetch });
  sealer = testSealer();
  sync = new GossipTrunkSync({ client, consumer: 'agency-test', repo: gossipTrunkRepository, sealer, timing: { retryBaseMs: 20, retryMaxMs: 40 } });
  sync.start();
  const service = new GossipTrunkService({
    repo: gossipTrunkRepository, sealer: () => sealer, client: () => client, sync: () => (client ? sync : null), timing: { healthMs: 200, sendAgainMs: 300 },
  });
  app = Fastify({ logger: false });
  await app.register(superAdminGossipTrunkRoutes, { prefix: '/super-admin', service: () => service });
  await app.register(superAdminPhoneRoutes, { prefix: '/super-admin', trunks: () => service, inbound: () => ({ reconcileNumber: async () => false }) as never });
  await app.ready();
});
afterEach(async () => {
  await sync.stop();
  await app.close();
  await auditWrites.drain();
});
afterAll(async () => {
  await closePool();
  await closeTestPool();
});

describe('trunks', () => {
  it('adds a trunk, sends it to the edge and lists how it is, the password nowhere but there', async () => {
    const t = await createDigest({ label: 'Main', tenant_id: tenant });
    expect(t).toMatchObject({ label: 'Main', tenant_id: tenant, enabled: true, password_set: true, number_count: 0, settings: digestSettings() });
    await vi.waitFor(async () => expect((await statusOf(t.id)).sync).toBe('synced'));
    expect(edge.trunkConfig(t.id)?.auth?.password).toBe(PASSWORD);
    const all = await list();
    expect(all).toMatchObject({ configured: true, store_available: true, edge: { reachable: true, draining: false, sync: 'synced', problem: null, last_synced_at: expect.any(String) } });
    expect(all.trunks[0]!.status).toMatchObject({ code: null, field: null, state: expect.stringMatching(/up|down|unknown/), active_calls: 0 });

    const [entry] = await audits();
    expect(entry).toMatchObject({ action: 'create_gossip_trunk', resource_id: t.id, details: { label: 'Main', tenant_id: tenant, password_set: true, password_changed: true, password_version: 1, settings: { host: 'sip.example.com' } } });
    const row = (await pool().query('SELECT * FROM gossip_trunks')).rows[0];
    for (const text of [JSON.stringify(t), JSON.stringify(all), JSON.stringify(await audits()), JSON.stringify(row), logged.join('\n')]) expect(text).not.toContain(PASSWORD);
  });

  it('refuses a bad request without saying the password back, and writes nothing', async () => {
    const r = await call('POST', '/gossip/trunks', { label: 'x', tenant_id: null, enabled: true, settings: digestSettings({ host: 'sip:x' }), password: `${PASSWORD}\u0007` });
    expect(r).toMatchObject({ status: 400, body: { error: 'invalid_input' } });
    expect(r.body.details.map((d: { path: string }) => d.path)).toEqual(['settings.host', 'password']);
    expect(r.text).not.toContain(PASSWORD);
    expect(await call('POST', '/gossip/trunks', { label: 'x', tenant_id: null, enabled: true, settings: digestSettings() }))
      .toMatchObject({ status: 400, body: { error: 'password_required', details: [{ path: 'password' }] } });
    expect(await call('POST', '/gossip/trunks', { label: 'x', tenant_id: randomUUID(), enabled: true, settings: ipSettings() }))
      .toMatchObject({ status: 404, body: { error: 'tenant_not_found' } });
    await create({ label: 'Main' });
    expect(await call('POST', '/gossip/trunks', { label: 'main', tenant_id: null, enabled: true, settings: ipSettings() }))
      .toMatchObject({ status: 409, body: { error: 'duplicate_label' } });
    expect((await list()).trunks).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it('keeps the password through an edit that leaves the login`s place and name alone', async () => {
    const t = await createDigest();
    const r = await edit(t, { label: 'Renamed', settings: { ...t.settings, max_channels: 25, host: 'SIP.example.com' } });
    expect(r).toMatchObject({ status: 200, body: { trunk: { label: 'Renamed', password_set: true } } });
    expect(await stored(t.id)).toEqual({ version: 1, password: PASSWORD });
    await vi.waitFor(() => expect(edge.trunkConfig(t.id)).toMatchObject({ max_channels: 25, auth: { password: PASSWORD } }));
    expect((await audits()).at(-1)).toMatchObject({ action: 'update_gossip_trunk', details: { password_changed: false, password_version: 1, previous: { label: t.label, enabled: true, settings: t.settings } } });
  });

  it('a new server, port, transport, username or realm needs the password again', async () => {
    const t = await createDigest();
    for (const settings of [
      { ...t.settings, host: 'sip.attacker.example' }, { ...t.settings, port: 5099 }, { ...t.settings, transport: 'tcp' },
      { ...t.settings, auth: { mode: 'digest', username: 'someone' } }, { ...t.settings, auth: { ...t.settings.auth, realm: 'elsewhere' } },
    ]) {
      expect(await edit(t, { settings })).toMatchObject({ status: 400, body: { error: 'password_required', details: [{ path: 'password' }] } });
    }
    expect((await list()).trunks[0]!.settings).toEqual(t.settings);
    expect(await edit(t, { settings: { ...t.settings, host: 'sip2.example.com' }, password: 'pa55-word-two' })).toMatchObject({ status: 200 });
    expect(await stored(t.id)).toEqual({ version: 2, password: 'pa55-word-two' });
    expect((await audits()).at(-1)).toMatchObject({ details: { password_changed: true, password_version: 2 } });
  });

  it('two forms open at once: the second cannot put the first one`s password on its own server', async () => {
    const t = await createDigest();
    const [a, b] = await Promise.all([
      edit(t, { settings: { ...t.settings, host: 'new.example.com' }, password: 'pa55-word-two' }),
      edit(t, { label: 'Other' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(a.status === 409 ? a.body.error : b.body.error).toBe('trunk_changed');
  });

  it('going to the trusted-address mode drops the password; coming back needs one', async () => {
    const t = await createDigest();
    const ip = await edit(t, { settings: ipSettings() });
    expect(ip).toMatchObject({ status: 200, body: { trunk: { password_set: false } } });
    expect(await stored(t.id)).toBeNull();
    expect(await edit(ip.body.trunk, { settings: digestSettings() })).toMatchObject({ status: 400, body: { error: 'password_required' } });
    expect(await edit(ip.body.trunk, { settings: digestSettings(), password: PASSWORD })).toMatchObject({ status: 200 });
    expect(await stored(t.id)).toEqual({ version: 2, password: PASSWORD });
  });

  it('without a credential key: no password is saved, and what needs none still is', async () => {
    const t = await createDigest();
    sealer = null;
    expect((await list()).store_available).toBe(false);
    expect(await call('POST', '/gossip/trunks', { label: 'x', tenant_id: null, enabled: true, settings: digestSettings(), password: PASSWORD }))
      .toMatchObject({ status: 503, body: { error: 'credential_store_unavailable' } });
    expect(await edit(t, { password: PASSWORD })).toMatchObject({ status: 503 });
    expect(await edit(t, { enabled: false })).toMatchObject({ status: 200, body: { trunk: { enabled: false, password_set: true, status: { sync: 'pending' } } } });
    await create();
  });

  it('switching the last trunk off takes it off the edge, on puts it back', async () => {
    const t = await create();
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([t.id]));
    const off = await edit(t, { enabled: false });
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([]));
    expect(await statusOf(t.id)).toEqual({ sync: 'off', code: null, field: null, state: null, registration: null, active_calls: null });
    expect(await edit(off.body.trunk, { enabled: true })).toMatchObject({ status: 200 });
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([t.id]));
  });

  it('a trunk that is off reads so only once the edge no longer has it', async () => {
    const t = await create();
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([t.id]));
    // The edge will not delete it: it can still be dialled, and the page says so.
    edge.fail({ method: 'DELETE', path: /trunks/, kind: 'answer', status: 500, code: 'internal_error', times: Infinity });
    expect(await edit(t, { enabled: false })).toMatchObject({ body: { trunk: { status: { sync: 'pending' } } } });
    await vi.waitFor(async () => expect((await statusOf(t.id)).sync).toBe('failed'));
    expect(edge.trunkIds).toEqual([t.id]);
    edge.clearFaults();
    await vi.waitFor(async () => expect((await statusOf(t.id)).sync).toBe('off'), { timeout: 4000 });
    expect(edge.trunkIds).toEqual([]);
    // Down later on: it was seen gone, so it stays off.
    edge.down();
    expect((await statusOf(t.id)).sync).toBe('off');
  });

  it('a trunk turned off while the edge is down is not off yet', async () => {
    const t = await create();
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([t.id]));
    edge.down();
    await edit(t, { enabled: false });
    await vi.waitFor(() => expect(sync.status().state).toBe('failing'));
    expect((await statusOf(t.id)).sync).toBe('pending');
  });

  it('says that another deployment seems to use the account', async () => {
    await create();
    expect(await list()).toMatchObject({ edge: { contested: false } });
    const real = sync.status.bind(sync);
    vi.spyOn(sync, 'status').mockImplementation(() => ({ ...real(), contested: true }));
    expect(await list()).toMatchObject({ edge: { contested: true } });
  });

  it('deletes a trunk once no number is on it', async () => {
    const t = await create();
    const n = (await addNumber({ gossip_trunk_id: t.id })).body.phone_number;
    expect(await call('DELETE', `/gossip/trunks/${t.id}`)).toMatchObject({ status: 409, body: { error: 'trunk_in_use', message: expect.stringMatching(/^1 number is/) } });
    await call('DELETE', `/phone-numbers/${n.id}`);
    await call('POST', `/phone-numbers/${n.id}/delete`);
    expect(await call('DELETE', `/gossip/trunks/${t.id}`)).toMatchObject({ status: 204 });
    await vi.waitFor(() => expect(edge.trunkIds).toEqual([]));
    expect((await audits()).at(-1)).toMatchObject({ action: 'delete_gossip_trunk', resource_id: t.id, details: { label: t.label, settings: t.settings } });
    for (const id of [t.id, 'nope']) expect(await call('DELETE', `/gossip/trunks/${id}`)).toMatchObject({ status: 404, body: { error: 'trunk_not_found' } });
    expect(await edit({ ...t, id: randomUUID() })).toMatchObject({ status: 404, body: { error: 'trunk_not_found' } });
  });

  it('answers the list while the edge is down or hangs, and saves an edit for later', async () => {
    const t = await create();
    await vi.waitFor(async () => expect((await statusOf(t.id)).sync).toBe('synced'));
    edge.down();
    expect(await edit(t, { settings: { ...t.settings, port: 5080 } })).toMatchObject({ status: 200 });
    await vi.waitFor(async () => expect(await list()).toMatchObject({ edge: { reachable: false, sync: 'failing', problem: 'unreachable' }, trunks: [{ status: { sync: 'pending', state: null } }] }));
    edge.up();
    await vi.waitFor(() => expect(edge.trunkConfig(t.id)?.port).toBe(5080), { timeout: 4000 });
    await sync.stop();
    edge.fail({ path: /health/, kind: 'hang', times: Infinity });
    const started = Date.now();
    expect(await list()).toMatchObject({ edge: { reachable: false, sync: 'stopped' }, trunks: [{ id: t.id }] });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('sends everything again when asked, and does not wait for ever', async () => {
    await create();
    await vi.waitFor(() => expect(sync.status().state).toBe('synced'));
    expect(await call('POST', '/gossip/trunks/sync')).toMatchObject({ status: 200, body: { outcome: 'complete', pushed: 1, problems: 0 } });
    expect((await audits()).at(-1)).toMatchObject({ action: 'sync_gossip_trunks', details: { outcome: 'complete' } });
    edge.fail({ kind: 'hang', times: Infinity });
    expect(await call('POST', '/gossip/trunks/sync')).toMatchObject({ status: 200, body: { outcome: 'running' } });
  });

  it('not configured: the list says so and every write is refused, nothing written', async () => {
    const t = await create();
    const number = (await addNumber({ gossip_trunk_id: t.id })).body.phone_number;
    const before = (await audits()).length;
    client = null;
    expect(await list()).toMatchObject({ configured: false, edge: null, trunks: [{ id: t.id, status: { sync: 'pending' } }] });
    const writes = [
      await call('POST', '/gossip/trunks', {}),
      await edit(t, { enabled: false }),
      await call('DELETE', `/gossip/trunks/${t.id}`),
      await call('POST', '/gossip/trunks/sync'),
    ];
    for (const w of writes) expect(w).toMatchObject({ status: 409, body: { error: 'gossip_not_configured' } });
    expect(await addNumber({ phone_number: '+919800000002', gossip_trunk_id: t.id })).toMatchObject({ status: 409, body: { code: 'gossip_not_configured' } });
    expect(await call('POST', `/phone-numbers/${number.id}/trunk`, { gossip_trunk_id: t.id })).toMatchObject({ status: 409, body: { code: 'gossip_not_configured' } });
    expect(await audits()).toHaveLength(before);
    const names = (await call('GET', '/telephony-providers')).body.providers.map((p: { name: string }) => p.name);
    expect(names).toEqual(['voicelink']);
  });
});

it('a trunk reserved for a tenant that is deleted comes off the edge, and is listed as off', async () => {
  const t = await create({ tenant_id: tenant });
  await vi.waitFor(async () => expect((await statusOf(t.id)).sync).toBe('synced'));
  await pool().query(`UPDATE tenants SET status = 'deleted' WHERE id = $1`, [tenant]);
  // Until the next run it is still there, and calls could still be on it.
  expect((await list()).trunks[0]).toMatchObject({ enabled: true, tenant_deleted: true, status: { sync: 'pending' } });
  await call('POST', '/gossip/trunks/sync');
  expect(edge.trunkConfig(t.id)).toBeUndefined();
  expect((await list()).trunks[0]).toMatchObject({ enabled: true, tenant_deleted: true, status: { sync: 'off' } });
  expect((await list()).edge).toMatchObject({ sync: 'synced', contested: false });
  expect(await call('DELETE', `/gossip/trunks/${t.id}`)).toMatchObject({ status: 204 });
});

describe('numbers on a trunk', () => {
  it('the provider list has the carrier and says it needs a trunk, and no other does', async () => {
    const rows = (await call('GET', '/telephony-providers')).body.providers;
    expect(rows.find((p: { name: string }) => p.name === 'gossip')).toMatchObject({ needs_trunk: true, service_account: true, tenant_accounts: false });
    expect(rows.find((p: { name: string }) => p.name === 'voicelink')).not.toHaveProperty('needs_trunk');
  });

  it('adds a number with a trunk only, and refuses a trunk on another carrier', async () => {
    const t = await create();
    expect(await addNumber()).toMatchObject({ status: 400, body: { code: 'trunk_required' } });
    expect(await addNumber({ gossip_trunk_id: randomUUID() })).toMatchObject({ status: 404, body: { code: 'trunk_not_found' } });
    expect(await addNumber({ provider_id: providers.voicelink, gossip_trunk_id: t.id })).toMatchObject({ status: 409, body: { code: 'trunk_not_allowed' } });
    // Told before the credential is looked up, so a number for a tenant's own account is told as well.
    expect(await addNumber({ provider_id: providers.voicelink, gossip_trunk_id: t.id, telephony_credential_id: randomUUID() })).toMatchObject({ status: 409, body: { code: 'trunk_not_allowed' } });
    expect(await addNumber({ gossip_trunk_id: t.id })).toMatchObject({ status: 201, body: { phone_number: { gossip_trunk_id: t.id } } });
    expect((await audits()).at(-1)).toMatchObject({ action: 'create_phone_number', details: { gossip_trunk_id: t.id } });
    expect((await list()).trunks[0]!.number_count).toBe(1);
    expect((await call('GET', '/phone-numbers')).body.phone_numbers[0].gossip_trunk_id).toBe(t.id);
  });

  it('moves a number to another trunk and says why not', async () => {
    const a = await create();
    const b = await create();
    const reserved = await create({ tenant_id: tenant });
    const n = (await addNumber({ gossip_trunk_id: a.id })).body.phone_number;
    const move = (trunk: string, id = n.id) => call('POST', `/phone-numbers/${id}/trunk`, { gossip_trunk_id: trunk });
    expect(await move(b.id)).toMatchObject({ status: 200, body: { phone_number: { id: n.id, gossip_trunk_id: b.id } } });
    expect((await audits()).at(-1)).toMatchObject({ action: 'move_phone_number_trunk', resource_id: n.id, details: { gossip_trunk_id: b.id, previous_gossip_trunk_id: a.id } });
    expect(await move(randomUUID())).toMatchObject({ status: 404, body: { code: 'trunk_not_found' } });
    expect(await move(b.id, randomUUID())).toMatchObject({ status: 404, body: { code: 'phone_number_not_found' } });
    expect(await move('nope')).toMatchObject({ status: 400 });
    await call('POST', `/phone-numbers/${n.id}/assign`, { tenant_id: otherTenant });
    expect(await move(reserved.id)).toMatchObject({ status: 409, body: { code: 'trunk_reserved' } });
    const vl = (await addNumber({ phone_number: '+919800000009', provider_id: providers.voicelink })).body.phone_number;
    expect(await move(b.id, vl.id)).toMatchObject({ status: 409, body: { code: 'trunk_not_allowed' } });
  });

  it('assigns a reserved trunk`s number to its tenant only', async () => {
    const reserved = await create({ tenant_id: tenant });
    const n = (await addNumber({ gossip_trunk_id: reserved.id })).body.phone_number;
    expect(await call('POST', `/phone-numbers/${n.id}/assign`, { tenant_id: otherTenant })).toMatchObject({ status: 409, body: { code: 'trunk_reserved' } });
    expect(await call('POST', `/phone-numbers/${n.id}/assign`, { tenant_id: tenant })).toMatchObject({ status: 201 });
  });

  it('a pin is refused, and a deleted number comes back only with a trunk', async () => {
    const t = await create();
    const n = (await addNumber({ gossip_trunk_id: t.id })).body.phone_number;
    expect(await call('POST', `/phone-numbers/${n.id}/pin`, { telephony_credential_id: randomUUID() })).toMatchObject({ status: 409, body: { code: 'carrier_numbers_not_pinned_by_hand' } });
    expect(await call('PUT', `/phone-numbers/${n.id}`, { status: 'deleted' })).toMatchObject({ status: 200, body: { phone_number: { gossip_trunk_id: null } } });
    expect(await call('PUT', `/phone-numbers/${n.id}`, { status: 'active' })).toMatchObject({ status: 409, body: { code: 'trunk_required', message: expect.stringMatching(/Choose a trunk/) } });
    const move = (body: Record<string, unknown>) => call('POST', `/phone-numbers/${n.id}/trunk`, { gossip_trunk_id: t.id, ...body });
    expect(await move({})).toMatchObject({ status: 409, body: { code: 'phone_number_deleted' } });
    expect(await move({ restore: 'yes' })).toMatchObject({ status: 400 });
    expect(await addNumber({ gossip_trunk_id: t.id })).toMatchObject({ status: 409 });
    expect(await move({ restore: true })).toMatchObject({ status: 200, body: { phone_number: { status: 'active', gossip_trunk_id: t.id } } });
    expect((await audits()).at(-1)).toMatchObject({ action: 'move_phone_number_trunk', resource_id: n.id, details: { gossip_trunk_id: t.id, previous_gossip_trunk_id: null, restored: true } });
    expect(await move({ restore: true })).toMatchObject({ status: 200 });
    expect((await audits()).at(-1)!.details).not.toHaveProperty('restored');
  });
});
