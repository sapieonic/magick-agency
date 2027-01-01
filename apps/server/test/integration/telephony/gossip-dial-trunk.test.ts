import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL, closeTestPool, getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { gossipTrunkRepository } from '@magick-agency/db/repositories/gossip-trunk.repository';
import { findGossipDialTrunk } from '../../../src/telephony/gossip/gossip-dial-trunk.js';
import { ACCOUNT, NUMBER, OTHER_TENANT, TENANT, TRUNK, insertNumber, insertTrunk, seedGossipTenant } from './gossip-rig.js';

/*
 * The trunk a call leaves on (docs/gossip.md GS4), on real Postgres: read from the call's own row,
 * so each case changes one fact about the number, the trunk or the call and nothing is dialled.
 */

vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const OWN_TRUNK = '0c9d7a52-52b1-4f35-9a53-6f8f1e6a7002';
const FOUND = { trunkId: TRUNK, callerIdDigits: NUMBER.slice(1) };

async function call(over: { tenant?: string; callerId?: string; provider?: string } = {}): Promise<string> {
  const { rows: [r] } = await getTestPool().query<{ id: string }>(
    `INSERT INTO agency_calls (tenant_id, account_id, caller_id, destination_phone, provider, status)
     VALUES ($1, $2, $3, '+919812345678', $4, 'initiating') RETURNING id`,
    [over.tenant ?? TENANT, ACCOUNT, over.callerId ?? NUMBER, over.provider ?? 'gossip']);
  return r!.id;
}
const sql = (text: string, ...values: unknown[]) => getTestPool().query(text, values);

beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 }); });
beforeEach(async () => { await seedGossipTenant(); await insertTrunk(TRUNK); });
afterAll(async () => { await closePool(); await closeTestPool(); });

describe('the trunk of a call`s caller ID', () => {
  it('is the number`s, matched by digits however either is written', async () => {
    await insertNumber(NUMBER, TRUNK);
    expect(await findGossipDialTrunk(await call())).toEqual(FOUND);
    expect(await findGossipDialTrunk(await call({ callerId: '91 80355-50100' }))).toEqual(FOUND);
  });

  it('is never found for a tenant the number is not assigned to', async () => {
    await insertNumber(NUMBER, TRUNK, OTHER_TENANT);
    expect(await findGossipDialTrunk(await call())).toBeNull();
    expect(await findGossipDialTrunk(await call({ tenant: OTHER_TENANT }))).toEqual(FOUND);
  });

  it('is never a trunk reserved for another tenant, and may be the tenant`s own', async () => {
    await insertTrunk(OWN_TRUNK, { tenantId: OTHER_TENANT });
    await insertNumber(NUMBER, OWN_TRUNK);
    const id = await call();
    expect(await findGossipDialTrunk(id)).toBeNull();
    const mine = OWN_TRUNK.replace(/2$/, '3');
    await insertTrunk(mine, { tenantId: TENANT });
    await sql('UPDATE phone_numbers SET gossip_trunk_id = $1', mine);
    expect(await findGossipDialTrunk(id)).toEqual({ ...FOUND, trunkId: mine });
  });

  it('is none for a disabled trunk, a number with none, one nobody holds, one not active, and an unknown call', async () => {
    await insertNumber(NUMBER, TRUNK);
    const id = await call();
    await sql('UPDATE gossip_trunks SET enabled = false');
    expect(await findGossipDialTrunk(id)).toBeNull();
    await sql('UPDATE gossip_trunks SET enabled = true');
    expect(await findGossipDialTrunk(id)).toEqual(FOUND);
    await sql('UPDATE phone_numbers SET gossip_trunk_id = NULL');
    expect(await findGossipDialTrunk(id)).toBeNull();
    await sql('UPDATE phone_numbers SET gossip_trunk_id = $1', TRUNK);
    await sql(`UPDATE phone_numbers SET status = 'retired'`);
    expect(await findGossipDialTrunk(id)).toBeNull();
    await sql(`UPDATE phone_numbers SET status = 'active'`);
    await sql('DELETE FROM tenant_phone_assignments');
    expect(await findGossipDialTrunk(id)).toBeNull();
    expect(await findGossipDialTrunk('6b1f7d4e-0c1a-4a55-9a3e-2f1d6c0b9e11')).toBeNull();
  });

  it('is none for a number that is on an account of its own', async () => {
    await insertNumber(NUMBER, TRUNK);
    const { rows: [own] } = await getTestPool().query<{ id: string }>(
      `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Own line', 'own-1') RETURNING id`, [TENANT]);
    await sql('UPDATE phone_numbers SET telephony_credential_id = $1', own!.id);
    expect(await findGossipDialTrunk(await call())).toBeNull();
  });

  it('is none for a call of another carrier', async () => {
    await insertNumber(NUMBER, TRUNK);
    expect(await findGossipDialTrunk(await call({ provider: 'voicelink' }))).toBeNull();
  });
});

it('a trunk`s lines are counted for its active numbers only', async () => {
  await sql(`UPDATE gossip_trunks SET config = config || '{"max_channels":5}'`);
  await insertNumber(NUMBER, TRUNK);
  expect(await gossipTrunkRepository.linesOf([NUMBER])).toEqual([{ trunkId: TRUNK, limit: 5, callerIds: [NUMBER] }]);
  await sql(`UPDATE phone_numbers SET status = 'inactive'`);
  expect(await gossipTrunkRepository.linesOf([NUMBER])).toEqual([]);
});
