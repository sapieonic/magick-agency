import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS } from '../setup/factories.js';
import { insertAgencyCampaign, insertAgencyContact } from './agency-factories.js';

/**
 * Caller IDs of a campaign on the service's own carrier account, on real Postgres
 * (docs/decisions.md AN2, AN5, AN7):
 *  - a number dedicated to OTHER accounts is refused at the write and never dialled, always;
 *  - a number that is not the organisation's is refused and dropped only with the inventory
 *    check on, and dialled as before with it off;
 *  - the standing read says which stored number may not be dialled, and why.
 */

const carriers = vi.hoisted(() => ({
  voicelink: { accounts: { service: true, tenant: true } },
  twilio: { accounts: { service: true, tenant: true } },
  gossip: { callerIdsFromInventoryOnly: true as const, serviceAccountReady: () => true, campaignsNeedReadyServiceAccount: undefined, accounts: { service: true, tenant: false } },
}));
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
const { auditLog } = vi.hoisted(() => ({ auditLog: vi.fn() }));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: auditLog } }));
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

const create = (callerIds: string[], provider = 'voicelink') =>
  app.inject({ method: 'POST', url: '/api/v1/agency-campaigns', headers: HEADERS, payload: { name: 'C', telephony_provider: provider, caller_ids: callerIds } });

beforeEach(async () => {
  await truncateAll();
  setServiceCallerIdInventoryCheckForTests(false);
  const { rows } = await (await db()).query<{ id: string }>(
    `INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active') RETURNING id`);
  const providerId = rows[0]!.id;
  await (await db()).query(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('twilio', 'Twilio', 'active')`);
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

describe('a number is matched by its digits, as the carriers dial it (AN15)', () => {
  const VARIANTS = ['919000000003', '+91 90000 00003', '+91-9000-000003'];

  it.each(VARIANTS)('refuses %s, a formatting variant of a number dedicated to another account, with the check off', async (variant) => {
    const res = await create([SHARED, variant]);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toContain(`${variant} (dedicated to other accounts)`);
  });

  it('never dials a stored variant of a number dedicated to another account, and says why', async () => {
    const { rows: [row] } = await (await db()).query(
      `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, telephony_provider)
       VALUES ($1, $2, 'Stored before', ARRAY[$3, $4], 'voicelink') RETURNING *`,
      [TENANT, ACCOUNT, SHARED, '919000000003']);
    expect(await dialableCallerIds(row)).toEqual([SHARED]);
    expect(await callerIdStanding(row)).toEqual([
      { phone_number: SHARED, dialable: true },
      { phone_number: '919000000003', dialable: false, reason: 'other_accounts' },
    ]);
  });

  it('takes a variant of a number dedicated to this account, as the number itself', async () => {
    setServiceCallerIdInventoryCheckForTests(true);
    const res = await create(['919000000002']);
    expect(res.statusCode, res.body).toBe(201);
  });

  describe('numbers on a carrier account of an organisation (CR9)', () => {
    const PINNED = '+919000000004';
    const FOREIGN_PINNED = '+919000000005';
    const OTHER_TENANT = '00000000-0000-4000-8000-0000000000c3';

    beforeEach(async () => {
      const pool = await db();
      const { rows: [provider] } = await pool.query<{ id: string }>(`SELECT id FROM telephony_providers WHERE name = 'voicelink'`);
      await pool.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Other', $2)`, [OTHER_TENANT, `o-${randomUUID().slice(0, 8)}`]);
      const { rows: [own] } = await pool.query<{ id: string }>(
        `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Own', 'acct-own') RETURNING id`, [TENANT]);
      const { rows: [theirs] } = await pool.query<{ id: string }>(
        `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Theirs', 'acct-theirs') RETURNING id`, [OTHER_TENANT]);
      await pool.query(`INSERT INTO phone_numbers (phone_number, provider_id, telephony_credential_id) VALUES ($1, $2, $3), ($4, $2, $5)`,
        [PINNED, provider!.id, own!.id, FOREIGN_PINNED, theirs!.id]);
      invalidateDialableCallerIds();
    });

    it.each(['919000000004', '+91 9000 000004'])('refuses %s, a formatting variant of a pinned number, at the write', async (variant) => {
      const res = await create([variant]);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.body).toContain(`cannot use a number of an organisation’s own carrier account; not: ${variant}`);
    });

    it('on the organisation’s own carrier account, says a variant of a number dedicated to another account is that', async () => {
      const pool = await db();
      const { rows: [pn] } = await pool.query<{ id: string; telephony_credential_id: string }>(
        `SELECT id, telephony_credential_id FROM phone_numbers WHERE phone_number = $1`, [PINNED]);
      const { rows: [tpa] } = await pool.query<{ id: string }>(
        `INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) VALUES ($1, $2) RETURNING id`, [TENANT, pn!.id]);
      await tag(tpa!.id, OTHER_ACCOUNT);
      const row = {
        id: randomUUID(), tenant_id: TENANT, account_id: ACCOUNT, caller_ids: ['+91 9000 000004'],
        telephony_credential_id: pn!.telephony_credential_id, telephony_provider: 'voicelink',
      };
      expect(await callerIdStanding(row)).toEqual([
        { phone_number: '+91 9000 000004', dialable: false, reason: 'other_accounts' },
      ]);
    });

    it('says a number on the organisation’s own carrier account is that, and another’s is not its number', async () => {
      const { rows: [row] } = await (await db()).query(
        `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, telephony_provider)
         VALUES ($1, $2, 'Stored before', ARRAY[$3, $4, $5], 'voicelink') RETURNING *`,
        [TENANT, ACCOUNT, SHARED, '91 9000 000004', FOREIGN_PINNED]);
      expect(await dialableCallerIds(row)).toEqual([SHARED]);
      expect(await callerIdStanding(row)).toEqual([
        { phone_number: SHARED, dialable: true },
        { phone_number: '91 9000 000004', dialable: false, reason: 'own_carrier_account' },
        { phone_number: FOREIGN_PINNED, dialable: false, reason: 'not_in_inventory' },
      ]);
    });
  });
});

describe('the standing reads the caller IDs as the dial does', () => {
  it('trims them, drops blanks and names each once', async () => {
    const { rows: [row] } = await (await db()).query(
      `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, telephony_provider)
       VALUES ($1, $2, 'Messy', ARRAY[$3, $4, '  '], 'voicelink') RETURNING *`,
      [TENANT, ACCOUNT, ` ${SHARED} `, SHARED]);
    expect(await callerIdStanding(row)).toEqual([{ phone_number: SHARED, dialable: true }]);
  });
});

describe('the inventory is the service account of the campaign’s own carrier (AN2)', () => {
  // SHARED, OURS and THEIRS are on VoiceLink's service account.
  const stored = async (provider: string, callerIds: string[]) => (await (await db()).query(
    `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, telephony_provider)
     VALUES ($1, $2, 'Stored before', $3, $4) RETURNING *`,
    [TENANT, ACCOUNT, callerIds, provider])).rows[0];

  it('with the check on, a campaign on another carrier’s service account may not take one of them', async () => {
    setServiceCallerIdInventoryCheckForTests(true);
    const res = await create([SHARED], 'twilio');
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toContain(`${SHARED} (not one of your organisation’s numbers)`);
    expect((await create([SHARED], 'voicelink')).statusCode).toBe(201);
  });

  it('with the check on, such a campaign never dials one, and the standing says why', async () => {
    setServiceCallerIdInventoryCheckForTests(true);
    const row = await stored('twilio', [SHARED, OURS]);
    expect(await dialableCallerIds(row)).toEqual([]);
    expect(await callerIdStanding(row)).toEqual([
      { phone_number: SHARED, dialable: false, reason: 'not_in_inventory' },
      { phone_number: OURS, dialable: false, reason: 'not_in_inventory' },
    ]);
    // On the number's own carrier, the same campaign dials both.
    expect(await dialableCallerIds({ ...row, id: randomUUID(), telephony_provider: 'voicelink' })).toEqual([SHARED, OURS]);
  });

  it('with the check off, takes and dials it as before; a number dedicated to another account stays refused on any carrier (AN5)', async () => {
    expect((await create([SHARED], 'twilio')).statusCode).toBe(201);
    const row = await stored('twilio', [SHARED, THEIRS]);
    expect(await dialableCallerIds(row)).toEqual([SHARED]);
    expect((await create([THEIRS], 'twilio')).body).toContain(`${THEIRS} (dedicated to other accounts)`);
  });
});

describe('on a carrier that dials only from our inventory (docs/gossip.md GS5)', () => {
  const GOSSIP_NUMBER = '+919000000021';
  beforeEach(async () => {
    const { rows: [p] } = await (await db()).query<{ id: string }>(
      `INSERT INTO telephony_providers (name, display_name, status) VALUES ('gossip', 'GosSIP', 'active') RETURNING id`);
    await number(GOSSIP_NUMBER, p!.id);
    invalidateDialableCallerIds();
  });

  it('refuses a number that is not one of them at the write with the check off, and takes one that is', async () => {
    for (const other of [STRANGER, SHARED]) {
      const res = await create([GOSSIP_NUMBER, other], 'gossip');
      expect(res.statusCode, res.body).toBe(400);
      expect(res.body).toContain(other);
    }
    expect((await create([GOSSIP_NUMBER], 'gossip')).statusCode).toBe(201);
  });

  it('never dials one a campaign already holds', async () => {
    const campaign = await insertAgencyCampaign({ tenant_id: TENANT, account_id: ACCOUNT, telephony_provider: 'gossip', caller_ids: [GOSSIP_NUMBER, STRANGER] });
    expect(await dialableCallerIds(campaign as never)).toEqual([GOSSIP_NUMBER]);
    expect(await callerIdStanding(campaign as never)).toEqual([
      { phone_number: GOSSIP_NUMBER, dialable: true },
      { phone_number: STRANGER, dialable: false, reason: 'not_in_inventory' },
    ]);
  });
});

describe('on the organisation’s own carrier account, the standing tells a retired number from a stranger (AN7)', () => {
  it('says `retired` of a number of that carrier account it may no longer dial, `not_in_inventory` of one never on it', async () => {
    const pool = await db();
    const { rows: [provider] } = await pool.query<{ id: string }>(`SELECT id FROM telephony_providers WHERE name = 'voicelink'`);
    const { rows: [cred] } = await pool.query<{ id: string }>(
      `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Own', 'acct-own') RETURNING id`, [TENANT]);
    const ACTIVE = '+919000000011';
    const RETIRED = '+919000000012';
    const UNASSIGNED = '+919000000013';
    for (const [phone, status] of [[ACTIVE, 'active'], [RETIRED, 'retired'], [UNASSIGNED, 'active']] as const) {
      const { rows: [pn] } = await pool.query<{ id: string }>(
        `INSERT INTO phone_numbers (phone_number, provider_id, telephony_credential_id, status) VALUES ($1, $2, $3, $4) RETURNING id`,
        [phone, provider!.id, cred!.id, status]);
      if (phone !== UNASSIGNED) {
        await pool.query(`INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) VALUES ($1, $2)`, [TENANT, pn!.id]);
      }
    }
    const row = {
      id: randomUUID(), tenant_id: TENANT, account_id: ACCOUNT, telephony_credential_id: cred!.id, telephony_provider: 'voicelink',
      caller_ids: [ACTIVE, RETIRED, UNASSIGNED, STRANGER, SHARED],
    };
    expect(await callerIdStanding(row)).toEqual([
      { phone_number: ACTIVE, dialable: true },
      { phone_number: RETIRED, dialable: false, reason: 'retired' },
      { phone_number: UNASSIGNED, dialable: false, reason: 'retired' },
      // Never a number of this carrier account: a stranger, and the organisation's number on the service's.
      { phone_number: STRANGER, dialable: false, reason: 'not_in_inventory' },
      { phone_number: SHARED, dialable: false, reason: 'not_in_inventory' },
    ]);
  });
});

describe('a number with a twin on another carrier account is judged by the campaign’s own carrier account’s rows (AN15)', () => {
  // The service's row and the organisation's own: one number's digits, spelled two ways, two rows.
  const SERVICE_SPELLING = '919876543210';
  const OWN_SPELLING = '+919876543210';
  let credentialId: string;
  let serviceAssignment: string;
  let ownAssignment: string;
  let providerId: string;

  beforeEach(async () => {
    const pool = await db();
    const { rows: [provider] } = await pool.query<{ id: string }>(`SELECT id FROM telephony_providers WHERE name = 'voicelink'`);
    providerId = provider!.id;
    serviceAssignment = await number(SERVICE_SPELLING, providerId);
    const { rows: [cred] } = await pool.query<{ id: string }>(
      `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Own', 'acct-own') RETURNING id`, [TENANT]);
    credentialId = cred!.id;
    const { rows: [pn] } = await pool.query<{ id: string }>(
      `INSERT INTO phone_numbers (phone_number, provider_id, telephony_credential_id) VALUES ($1, $2, $3) RETURNING id`,
      [OWN_SPELLING, provider!.id, credentialId]);
    const { rows: [tpa] } = await pool.query<{ id: string }>(
      `INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) VALUES ($1, $2) RETURNING id`, [TENANT, pn!.id]);
    ownAssignment = tpa!.id;
    invalidateDialableCallerIds();
  });

  const onOwnAccount = async (callerIds: string[]) => (await (await db()).query(
    `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, telephony_provider, telephony_credential_id)
     VALUES ($1, $2, 'Own account', $3, 'voicelink', $4) RETURNING *`,
    [TENANT, ACCOUNT, callerIds, credentialId])).rows[0];
  const createOnOwnAccount = (callerIds: string[]) => app.inject({
    method: 'POST', url: '/api/v1/agency-campaigns', headers: HEADERS,
    payload: { name: 'C', telephony_provider: 'voicelink', telephony_credential_id: credentialId, caller_ids: callerIds },
  });

  // The twin as it may stand: the organisation's on the service's account, in the service's
  // inventory only (unassigned), retired, another organisation's, or on another carrier account
  // of the organisation. None of them is a row of this carrier account, so none is a veto.
  const TWINS: Array<[string, () => Promise<void>]> = [
    ['the organisation’s, on the service’s account', async () => {}],
    ['in the service’s inventory only', async () => {
      await (await db()).query(`DELETE FROM tenant_phone_assignments WHERE id = $1`, [serviceAssignment]);
    }],
    ['retired', async () => {
      await (await db()).query(`UPDATE phone_numbers SET status = 'retired' WHERE phone_number = $1`, [SERVICE_SPELLING]);
    }],
    ['another organisation’s', async () => {
      const pool = await db();
      const other = randomUUID();
      await pool.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Other', $2)`, [other, `o-${other.slice(0, 8)}`]);
      await pool.query(`UPDATE tenant_phone_assignments SET tenant_id = $2 WHERE id = $1`, [serviceAssignment, other]);
    }],
    ['on another carrier account of the organisation', async () => {
      const pool = await db();
      await pool.query(`DELETE FROM tenant_phone_assignments WHERE id = $1`, [serviceAssignment]);
      await pool.query(
        `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Second', 'acct-second')`, [TENANT]);
      await pool.query(
        `INSERT INTO phone_numbers (phone_number, provider_id, telephony_credential_id)
         SELECT '+91 98765 43210', $1, id FROM telephony_credentials WHERE account_ref = 'acct-second'`, [providerId]);
    }],
  ];

  it.each(TWINS)('on the organisation’s own carrier account, takes and dials its number when the twin is %s', async (_, arrange) => {
    await arrange();
    invalidateDialableCallerIds();
    expect((await createOnOwnAccount([OWN_SPELLING])).statusCode).toBe(201);
    const row = await onOwnAccount([OWN_SPELLING]);
    expect(await dialableCallerIds(row)).toEqual([OWN_SPELLING]);
    expect(await callerIdStanding(row)).toEqual([{ phone_number: OWN_SPELLING, dialable: true }]);
  });

  it('still refuses it when the twin is dedicated to other accounts (AN5)', async () => {
    await tag(serviceAssignment, OTHER_ACCOUNT);
    const res = await createOnOwnAccount([OWN_SPELLING]);
    expect(res.statusCode, res.body).toBe(400);
    const row = await onOwnAccount([OWN_SPELLING]);
    expect(await dialableCallerIds(row)).toEqual([]);
    expect(await callerIdStanding(row)).toEqual([{ phone_number: OWN_SPELLING, dialable: false, reason: 'other_accounts' }]);
  });

  it('still refuses it when its own row is dedicated to other accounts, whatever the service’s twin is', async () => {
    await tag(ownAssignment, OTHER_ACCOUNT);
    const row = await onOwnAccount([OWN_SPELLING]);
    expect(await dialableCallerIds(row)).toEqual([]);
    expect(await callerIdStanding(row)).toEqual([{ phone_number: OWN_SPELLING, dialable: false, reason: 'other_accounts' }]);
  });

  it('on the service’s carrier account, the pinned twin still refuses the service’s spelling (CR9)', async () => {
    const res = await create([SERVICE_SPELLING]);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toContain(`cannot use a number of an organisation’s own carrier account; not: ${SERVICE_SPELLING}`);
    const { rows: [row] } = await (await db()).query(
      `INSERT INTO agency_campaigns (tenant_id, account_id, name, caller_ids, telephony_provider)
       VALUES ($1, $2, 'Service account', ARRAY[$3, $4], 'voicelink') RETURNING *`,
      [TENANT, ACCOUNT, SHARED, SERVICE_SPELLING]);
    expect(await dialableCallerIds(row)).toEqual([SHARED]);
    expect(await callerIdStanding(row)).toEqual([
      { phone_number: SHARED, dialable: true },
      { phone_number: SERVICE_SPELLING, dialable: false, reason: 'own_carrier_account' },
    ]);
  });
});

describe('a retry leaves out an inherited number its account may no longer dial (AN6)', () => {
  const retry = (id: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/v1/agency-campaigns/${id}/retry`, headers: HEADERS, payload });

  it('drops a number dedicated to another account since, keeps the rest, and the audit row names it', async () => {
    const parent = await insertAgencyCampaign({ caller_ids: [SHARED, THEIRS], status: 'stopped' });
    await insertAgencyContact(parent.id);
    auditLog.mockClear();

    const res = await retry(parent.id, { selector: { state: ['pending'] } });

    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().campaign.caller_ids).toEqual([SHARED]);
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'agency_campaign.created',
      eventData: expect.objectContaining({ caller_ids_left_out: [THEIRS] }),
    }));
  });

  it('with the check on, drops a number that is not the organisation’s too', async () => {
    setServiceCallerIdInventoryCheckForTests(true);
    const parent = await insertAgencyCampaign({ caller_ids: [STRANGER, OURS], status: 'stopped' });
    await insertAgencyContact(parent.id);
    const res = await retry(parent.id, { selector: { state: ['pending'] } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().campaign.caller_ids).toEqual([OURS]);
  });

  it('refuses, naming them, when no inherited number would remain; an override is judged as given', async () => {
    const parent = await insertAgencyCampaign({ caller_ids: [THEIRS], status: 'stopped' });
    await insertAgencyContact(parent.id);
    const res = await retry(parent.id, { selector: { state: ['pending'] } });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain(`${THEIRS} (dedicated to other accounts)`);

    const both = await insertAgencyCampaign({ caller_ids: [SHARED], status: 'stopped' });
    await insertAgencyContact(both.id);
    const overridden = await retry(both.id, { selector: { state: ['pending'] }, config_overrides: { caller_ids: [SHARED, THEIRS] } });
    expect(overridden.statusCode).toBe(400);
  });
});
