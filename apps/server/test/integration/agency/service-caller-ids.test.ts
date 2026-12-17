import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS } from '../setup/factories.js';

/**
 * Caller IDs of a campaign on the service's own carrier account, on real Postgres
 * (docs/decisions.md AN2, AN5, AN7):
 *  - a number dedicated to OTHER accounts is refused at the write and never dialled, always;
 *  - a number that is not the organisation's is refused and dropped only with the inventory
 *    check on, and dialled as before with it off;
 *  - the standing read says which stored number may not be dialled, and why.
 */

const carriers = vi.hoisted(() => ({ voicelink: { accounts: { service: true, tenant: true } } }));
vi.mock('../../../src/telephony/carrier-catalog.js', async (importOriginal) =>
  (await import('../../helpers/carrier-catalog-double.js')).catalogDouble(await importOriginal(), carriers));
vi.mock('@magick-agency/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));
vi.mock('@magick-agency/db/connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/db/connection')>()),
  getPool: () => getTestPool(),
}));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));
const { flags } = vi.hoisted(() => ({ flags: { isEnabled: vi.fn().mockResolvedValue(true) } }));
vi.mock('../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => flags,
  FLAGS: { agency_dialer_enabled: { key: 'agency_dialer_enabled', type: 'boolean' } },
}));

const { agencyCampaignRoutes } = await import('../../../src/api/routes/agency-campaigns.routes.js');
const { dialableCallerIds, invalidateDialableCallerIds } = await import('../../../src/agency/campaign-dialability.js');
const { setServiceCallerIdInventoryCheckForTests, callerIdStanding } = await import('../../../src/agency/service-caller-ids.js');
type AgencyCampaignRouteDeps = import('../../../src/api/routes/agency-campaigns.routes.js').AgencyCampaignRouteDeps;

const TENANT = DEFAULTS.tenantId;
const ACCOUNT = DEFAULTS.accountId;
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000000b2';
const HEADERS = { 'x-mgkvc-tenant': TENANT, 'x-mgkvc-account': ACCOUNT };
const SHARED = '+919000000001';
const OURS = '+919000000002';
const THEIRS = '+919000000003';
const STRANGER = '+919000000009';

let app: FastifyInstance;

const db = async () => getTestPool();

async function number(phone: string, providerId: string): Promise<string> {
  const { rows: [pn] } = await (await db()).query<{ id: string }>(
    `INSERT INTO phone_numbers (phone_number, provider_id) VALUES ($1, $2) RETURNING id`, [phone, providerId]);
  const { rows: [tpa] } = await (await db()).query<{ id: string }>(
    `INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) VALUES ($1, $2) RETURNING id`, [TENANT, pn!.id]);
  return tpa!.id;
}

async function tag(assignmentId: string, accountId: string): Promise<void> {
  await (await db()).query(`INSERT INTO phone_account_tags (assignment_id, account_id) VALUES ($1, $2)`, [assignmentId, accountId]);
  invalidateDialableCallerIds();
}

const create = (callerIds: string[]) =>
  app.inject({ method: 'POST', url: '/api/v1/agency-campaigns', headers: HEADERS, payload: { name: 'C', telephony_provider: 'voicelink', caller_ids: callerIds } });

beforeEach(async () => {
  await truncateAll();
  setServiceCallerIdInventoryCheckForTests(false);
  const { rows } = await (await db()).query<{ id: string }>(
    `INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active') RETURNING id`);
  const providerId = rows[0]!.id;
  await (await db()).query(`INSERT INTO tenants (id, name, slug) VALUES ($1, $2, $2)`, [TENANT, `t-${randomUUID().slice(0, 8)}`]);
  await (await db()).query(
    `INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $3, 'Collections North', 'north'), ($2, $3, 'Sales West', 'west')
     ON CONFLICT (id) DO NOTHING`,
    [ACCOUNT, OTHER_ACCOUNT, TENANT],
  );
  await number(SHARED, providerId);
  await tag(await number(OURS, providerId), ACCOUNT);
  await tag(await number(THEIRS, providerId), OTHER_ACCOUNT);
  invalidateDialableCallerIds();
  app = Fastify({ logger: false });
  await app.register(async (scope) => agencyCampaignRoutes(scope, {} as AgencyCampaignRouteDeps), { prefix: '/api/v1/agency-campaigns' });
  await app.ready();
});

afterEach(async () => {
  setServiceCallerIdInventoryCheckForTests(null);
  await app?.close();
});

afterAll(closeTestPool);

describe('numbers dedicated to other accounts (AN5): always', () => {
  it('takes a shared number and a number dedicated to this account', async () => {
    const res = await create([SHARED, OURS]);
    expect(res.statusCode, res.body).toBe(201);
  });

  it('refuses a number dedicated to another account, naming it and why', async () => {
    const res = await create([SHARED, THEIRS]);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain(`${THEIRS} (dedicated to other accounts)`);
  });

  it('never dials a stored number that was given to another account later', async () => {
    const res = await create([SHARED, OURS]);
    const campaign = res.json() as { id: string };
    const { rows: [row] } = await (await db()).query(`SELECT * FROM agency_campaigns WHERE id = $1`, [campaign.id]);
    expect(await dialableCallerIds(row)).toEqual([SHARED, OURS]);

    // An Organisation admin narrows OURS to the other account.
    await (await db()).query(
      `UPDATE phone_account_tags SET account_id = $1 WHERE account_id = $2`, [OTHER_ACCOUNT, ACCOUNT]);
    invalidateDialableCallerIds();

    expect(await dialableCallerIds(row)).toEqual([SHARED]);
    expect(await callerIdStanding(row)).toEqual([
      { phone_number: SHARED, dialable: true },
      { phone_number: OURS, dialable: false, reason: 'other_accounts' },
    ]);
  });
});

describe('numbers the organisation does not have (AN2): behind the switch', () => {
  it('with the check off, takes and dials a number not in the inventory, as before', async () => {
    const res = await create([STRANGER]);
    expect(res.statusCode, res.body).toBe(201);
    const { rows: [row] } = await (await db()).query(`SELECT * FROM agency_campaigns WHERE id = $1`, [res.json().id]);
    expect(await dialableCallerIds(row)).toEqual([STRANGER]);
    expect(await callerIdStanding(row)).toEqual([{ phone_number: STRANGER, dialable: true }]);
  });

  it('with the check on, refuses it at the write', async () => {
    setServiceCallerIdInventoryCheckForTests(true);
    const res = await create([SHARED, STRANGER]);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain(`${STRANGER} (not one of your organisation’s numbers)`);
  });

  it('with the check on, drops it from a campaign written before', async () => {
    const res = await create([SHARED, STRANGER]);
    const { rows: [row] } = await (await db()).query(`SELECT * FROM agency_campaigns WHERE id = $1`, [res.json().id]);
    setServiceCallerIdInventoryCheckForTests(true);
    invalidateDialableCallerIds();

    expect(await dialableCallerIds(row)).toEqual([SHARED]);
    expect(await callerIdStanding(row)).toEqual([
      { phone_number: SHARED, dialable: true },
      { phone_number: STRANGER, dialable: false, reason: 'not_in_inventory' },
    ]);
  });

  it('a retired number of the organisation is not in its inventory', async () => {
    setServiceCallerIdInventoryCheckForTests(true);
    await (await db()).query(`UPDATE phone_numbers SET status = 'retired' WHERE phone_number = $1`, [SHARED]);
    const res = await create([SHARED]);
    expect(res.statusCode).toBe(400);
  });
});
