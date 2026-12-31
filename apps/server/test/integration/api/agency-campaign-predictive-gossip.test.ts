import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Choosing Predictive for a campaign on GosSIP through the campaign API (docs/gossip.md GS9), over
 * the real database: offered with the carrier, saved with its settings, still refused for what
 * predictive itself needs, and never with answering-machine detection, which the carrier lacks.
 */
const mocks = vi.hoisted(() => {
  Object.assign(process.env, {
    GOSSIP_BASE_URL: 'http://edge.test:8080',
    GOSSIP_CONSUMER: 'agency-test',
    GOSSIP_TOKEN: 'gossip-e2e-control-token-0123456789',
    GOSSIP_CALLBACK_SECRETS: 'gossip-e2e-callback-secret-new-01234',
    GOSSIP_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/gossip',
  });
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));

import type { FastifyInstance } from 'fastify';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { insertAccount, insertMembership, insertUser } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { buildApp } from '../../../src/app.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { NUMBER, TENANT, TRUNK, insertNumber, insertTrunk, seedGossipTenant } from '../telephony/gossip-rig.js';

initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });
const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

let app: FastifyInstance;
let headers: Record<string, string>;
let clip: string;

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(async (token: string) => ({ uid: token.slice(4), email: `${token.slice(4)}@example.com`, email_verified: true }));
  app = await buildApp({ ctx: null });
  await app.ready();
});
beforeEach(async () => {
  await seedGossipTenant();
  await insertTrunk(TRUNK);
  await insertNumber(NUMBER, TRUNK);
  const account = (await insertAccount({ tenant_id: TENANT })).id as string;
  const user = await insertUser({ display_name: 'Sam Supervisor' });
  await insertMembership({ user_id: user.id, tenant_id: TENANT, account_id: account, role: 'account_admin' });
  const file = (await q(
    `INSERT INTO audio_files (tenant_id, account_id, name, slug, original_filename, content_type, size_bytes, s3_key)
     VALUES ($1, $2, 'Sorry', 'sorry', 'sorry.wav', 'audio/wav', 100, 'k/sorry.wav') RETURNING id`, [TENANT, account])).rows[0].id;
  clip = (await q(
    `INSERT INTO announcements (tenant_id, account_id, name, type, audio_file_id, is_active) VALUES ($1, $2, 'Sorry', 'audio', $3, true) RETURNING id`,
    [TENANT, account, file])).rows[0].id;
  for (const flag of ['agency_dialer_enabled', 'agency_predictive_enabled']) await setFlag(flag, true);
  headers = { authorization: `Bearer tok:${user.firebase_uid as string}`, 'x-tenant-id': TENANT, 'x-account-id': account };
});
afterAll(async () => {
  await app?.close();
  await closePool();
  await closeTestPool();
});

async function setFlag(flag: string, on: boolean): Promise<void> {
  await q('DELETE FROM feature_flag_overrides WHERE flag_key = $1 AND tenant_id = $2', [flag, TENANT]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value) VALUES ($1, 'tenant', $2, $3::jsonb)`, [flag, TENANT, on ? 'true' : 'false']);
  await getFeatureFlagService().invalidate({ tenantId: TENANT });
}
const create = (over: Record<string, unknown> = {}) => app.inject({
  method: 'POST', url: '/proxy/agency/campaigns', headers,
  payload: { name: 'Collections', telephony_provider: 'gossip', caller_ids: [NUMBER], dialling_mode: 'predictive', abandon_announcement_id: clip, ...over },
});

describe('a predictive campaign on GosSIP', () => {
  it('the carrier is offered as one that can', async () => {
    const res = await app.inject({ method: 'GET', url: '/proxy/agency/carriers', headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().carriers).toContainEqual(expect.objectContaining({
      telephony_provider: 'gossip', supports_predictive: true, supports_machine_detection: false, supports_recording: false,
    }));
  });

  it('is created with its settings, and reads back', async () => {
    const res = await create({ predictive_ceiling: 1.8, predictive_min_agents: 5 });
    expect(res.statusCode, res.body).toBe(201);
    const { id } = res.json();
    const read = await app.inject({ method: 'GET', url: `/proxy/agency/campaigns/${id}`, headers });
    expect(read.json()).toMatchObject({ telephony_provider: 'gossip', dialling_mode: 'predictive', predictive_ceiling: 1.8, predictive_min_agents: 5 });
  });

  it('a power one becomes predictive while it is not running', async () => {
    const { id } = (await create({ dialling_mode: 'power' })).json();
    const res = await app.inject({ method: 'PATCH', url: `/proxy/agency/campaigns/${id}`, headers, payload: { dialling_mode: 'predictive' } });
    expect(res.statusCode, res.body).toBe(200);
    expect((await q('SELECT dialling_mode FROM agency_campaigns WHERE id = $1', [id])).rows[0].dialling_mode).toBe('predictive');
  });

  it.each([
    ['no announcement', { abandon_announcement_id: undefined }, 400, 'predictive_needs_clip'],
    ['contacts tied to agents', { assignment_mode: 'strict' }, 409, 'predictive_needs_shared_list'],
    ['answering-machine detection', { machine_detection: true }, 409, 'machine_detection_not_supported'],
  ])('is refused with %s', async (_what, over, status, code) => {
    await setFlag('agency_contact_assignment_enabled', true);
    const res = await create(over);
    expect(res.statusCode, res.body).toBe(status);
    expect(res.json()).toMatchObject({ code });
  });

  it('is refused with the feature off', async () => {
    await setFlag('agency_predictive_enabled', false);
    const res = await create();
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'predictive_not_enabled' });
  });
});
