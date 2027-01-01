// The SIP trunks of the `gossip` carrier and which number is on which (docs/gossip.md GS2, GS3,
// GS6, GS7), against real Postgres:
//  - create, read, list, edit under the row lock, delete, the sync's read, the key ids;
//  - a `gossip` number has a trunk until it is deleted, and no other number ever has one, whoever
//    writes it (`create`, `update`, `softDelete`, `moveNumber`);
//  - a reserved trunk's numbers are assigned to its tenant only, in `assign` and `moveNumber`;
//  - the races, each with a second connection holding a transaction open: delete against a number
//    added or moved, assign against move, two edits.
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertTenant } from '../setup/factories.js';
import type { GossipTrunkRecord, SealedTrunkPassword } from '../../../src/models/gossip-trunk.model.js';

vi.mock('../../../src/connection.js', () => ({
  getPool: () => getTestPool(),
  healthCheck: async () => true,
}));

const { gossipTrunkRepository, GOSSIP_TRUNK_LABEL_UNIQUE } = await import('../../../src/repositories/gossip-trunk.repository.js');
const { phoneNumberRepository, PhoneNumberTrunkError } = await import('../../../src/repositories/phone-number.repository.js');
const { tenantPhoneAssignmentRepository, PhoneNumberTrunkReservedError } = await import('../../../src/repositories/tenant-phone-assignment.repository.js');

let tenant: string;
let otherTenant: string;
let admin: string;
let gossip: string;
let plivo: string;
let seq = 0;

const sealed = (kekId = 'env:v1'): SealedTrunkPassword => ({ ciphertext: Buffer.from('cipher'), wrappedDek: Buffer.from('dek'), kekId });

const newTrunk = (over: Partial<Parameters<typeof gossipTrunkRepository.create>[0]> = {}): Promise<GossipTrunkRecord> =>
  gossipTrunkRepository.create({
    id: randomUUID(), tenant_id: null, label: `Trunk ${++seq}`, enabled: true, config: { host: 'sip.example.test' }, password: null, admin_id: admin, ...over,
  });

const newNumber = (trunkId: string | null, providerId = gossip) =>
  phoneNumberRepository.create({
    phone_number: `+9198000${String(++seq).padStart(5, '0')}`, provider_id: providerId, max_concurrent_calls: 2, created_by: admin, gossip_trunk_id: trunkId,
  });

const trunkOf = async (id: string): Promise<string | null> =>
  (await getTestPool().query<{ gossip_trunk_id: string | null }>('SELECT gossip_trunk_id FROM phone_numbers WHERE id = $1', [id])).rows[0]!.gossip_trunk_id;

/** Runs `held` in an open transaction on its own connection, starts `racing`, sees it wait for a lock, commits. */
async function race<T>(held: (client: PoolClient) => Promise<unknown>, racing: () => Promise<T>): Promise<T> {
  const client = await getTestPool().connect();
  try {
    await client.query('BEGIN');
    await held(client);
    const result = racing();
    result.catch(() => {});
    await vi.waitFor(async () => {
      const { rows } = await getTestPool().query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(rows.length).toBeGreaterThan(0);
    }, { timeout: 3000, interval: 20 });
    await client.query('COMMIT');
    return await result;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

beforeEach(async () => {
  await truncateAll();
  const { rows } = await getTestPool().query<{ id: string; name: string }>(
    `INSERT INTO telephony_providers (name, display_name) VALUES ('gossip', 'SIP trunk'), ('plivo', 'Plivo') RETURNING id, name`,
  );
  gossip = rows.find((r) => r.name === 'gossip')!.id;
  plivo = rows.find((r) => r.name === 'plivo')!.id;
  tenant = (await insertTenant()).id as string;
  otherTenant = (await insertTenant()).id as string;
  admin = (await getTestPool().query<{ id: string }>(
    `INSERT INTO super_admins (email, password_hash, name) VALUES ($1, 'x', 'Root') RETURNING id`, [`root-${randomUUID()}@example.test`],
  )).rows[0]!.id;
});

afterAll(async () => {
  await closeTestPool();
});

describe('gossipTrunkRepository: trunks', () => {
  it('stores a trunk and reads it without its sealed password', async () => {
    const created = await newTrunk({ tenant_id: tenant, label: 'Main', password: sealed() });
    expect(created).toMatchObject({ tenant_id: tenant, label: 'Main', enabled: true, config: { host: 'sip.example.test' }, password_set: true, password_version: 1, number_count: 0, created_by: admin, updated_by: admin });
    expect(created.tenant_name).toBeTruthy();
    expect(Object.keys(created).filter((k) => /cipher|dek|kek/.test(k))).toEqual([]);
    expect(await gossipTrunkRepository.findById(created.id)).toEqual(created);
    expect(await gossipTrunkRepository.findById(randomUUID())).toBeNull();
    expect(await newTrunk()).toMatchObject({ tenant_id: null, tenant_name: null, password_set: false, password_version: 0 });
  });

  it('lists by label with the count of numbers that are not deleted', async () => {
    const b = await newTrunk({ label: 'b' });
    await newTrunk({ label: 'A' });
    await newNumber(b.id);
    const retired = await newNumber(b.id);
    await phoneNumberRepository.retire(retired.id);
    const gone = await newNumber(b.id);
    await phoneNumberRepository.retire(gone.id);
    await phoneNumberRepository.softDelete(gone.id);
    expect((await gossipTrunkRepository.list()).map((t) => [t.label, t.number_count])).toEqual([['A', 0], ['b', 2]]);
  });

  it('refuses a label another trunk has, whatever its case', async () => {
    await newTrunk({ label: 'Main' });
    await expect(newTrunk({ label: 'MAIN' })).rejects.toMatchObject({ code: '23505', constraint: GOSSIP_TRUNK_LABEL_UNIQUE });
  });

  it('gives the sync the enabled trunks only, with the seal, and throws when it cannot read', async () => {
    const on = await newTrunk({ password: sealed(), tenant_id: tenant });
    const open = await newTrunk();
    await newTrunk({ enabled: false });
    const rows = await gossipTrunkRepository.listForSync();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === on.id)).toEqual({ id: on.id, tenant_id: tenant, config: { host: 'sip.example.test' }, password_version: 1, sealed: sealed() });
    expect(rows.find((r) => r.id === open.id)!.sealed).toBeNull();
    const query = vi.spyOn(getTestPool(), 'query').mockRejectedValueOnce(new Error('down') as never);
    await expect(gossipTrunkRepository.listForSync()).rejects.toThrow('down');
    query.mockRestore();
  });

  it('leaves out a trunk reserved for a deleted tenant, and says so of it', async () => {
    const theirs = await newTrunk({ tenant_id: tenant });
    const shared = await newTrunk();
    expect(await gossipTrunkRepository.findById(theirs.id)).toMatchObject({ tenant_deleted: false });
    await getTestPool().query(`UPDATE tenants SET status = 'suspended' WHERE id = $1`, [tenant]);
    expect(await gossipTrunkRepository.listForSync()).toHaveLength(2);
    await getTestPool().query(`UPDATE tenants SET status = 'deleted' WHERE id = $1`, [tenant]);
    expect((await gossipTrunkRepository.listForSync()).map((r) => r.id)).toEqual([shared.id]);
    expect(await gossipTrunkRepository.findById(theirs.id)).toMatchObject({ enabled: true, tenant_deleted: true });
    expect(await gossipTrunkRepository.findById(shared.id)).toMatchObject({ tenant_deleted: false });
  });

  it('names each key id once, disabled trunks included', async () => {
    await newTrunk({ password: sealed('env:v2') });
    await newTrunk({ password: sealed('env:v1'), enabled: false });
    await newTrunk({ password: sealed('env:v1') });
    await newTrunk();
    expect(await gossipTrunkRepository.distinctKekIds()).toEqual(['env:v1', 'env:v2']);
  });

  it('writes what the decision says and nothing else; a new password takes the next version', async () => {
    const t = await newTrunk({ label: 'Main', password: sealed() });
    const off = await gossipTrunkRepository.update(t.id, admin, async () => ({ write: { enabled: false } }));
    expect(off).toMatchObject({ ok: true, trunk: { enabled: false, label: 'Main', password_set: true, password_version: 1 } });
    const next = await gossipTrunkRepository.update(t.id, admin, async () => ({ write: { password: sealed('env:v2'), config: { host: 'b' } } }));
    expect(next).toMatchObject({ ok: true, trunk: { password_version: 2, config: { host: 'b' } } });
    const dropped = await gossipTrunkRepository.update(t.id, admin, async () => ({ write: { password: null } }));
    // The version stays, so the next password is never sealed under one that was used before.
    expect(dropped).toMatchObject({ ok: true, trunk: { password_set: false, password_version: 2 } });
    expect(await gossipTrunkRepository.distinctKekIds()).toEqual([]);
  });

  it('writes nothing when the decision refuses or throws, or the trunk is not there', async () => {
    const t = await newTrunk();
    expect(await gossipTrunkRepository.update(t.id, admin, async () => ({ refuse: 'no' as const }))).toEqual({ ok: false, reason: 'refused', refusal: 'no' });
    await expect(gossipTrunkRepository.update(t.id, admin, async () => { throw new Error('sealer'); })).rejects.toThrow('sealer');
    expect(await gossipTrunkRepository.findById(t.id)).toEqual(t);
    const decide = vi.fn();
    expect(await gossipTrunkRepository.update(randomUUID(), admin, decide)).toEqual({ ok: false, reason: 'trunk_not_found' });
    expect(decide).not.toHaveBeenCalled();
  });

  it('two edits at once: the second decides on what the first wrote', async () => {
    const t = await newTrunk({ config: { host: 'a' } });
    const seen = await race(
      (client) => client.query(`UPDATE gossip_trunks SET config = '{"host":"b"}' WHERE id = $1`, [t.id]),
      async () => {
        let host: unknown;
        await gossipTrunkRepository.update(t.id, admin, async (current) => { host = current.config.host; return { refuse: null }; });
        return host;
      },
    );
    expect(seen).toBe('b');
  });

  it('deletes a trunk no number is on, and no other', async () => {
    const t = await newTrunk();
    const n = await newNumber(t.id);
    expect(await gossipTrunkRepository.delete(t.id)).toEqual({ ok: false, reason: 'trunk_in_use', numberCount: 1 });
    await phoneNumberRepository.retire(n.id);
    expect(await gossipTrunkRepository.delete(t.id)).toEqual({ ok: false, reason: 'trunk_in_use', numberCount: 1 });
    await phoneNumberRepository.softDelete(n.id);
    expect(await gossipTrunkRepository.delete(t.id)).toMatchObject({ ok: true, trunk: { id: t.id, label: t.label } });
    expect(await gossipTrunkRepository.delete(t.id)).toEqual({ ok: false, reason: 'trunk_not_found' });
  });
});

describe('a number and its trunk (GS2)', () => {
  it('adds a number of this carrier only with a trunk, and any other only without', async () => {
    const t = await newTrunk();
    expect(await newNumber(t.id)).toMatchObject({ gossip_trunk_id: t.id, provider_id: gossip, status: 'active' });
    expect(await newNumber(null, plivo)).toMatchObject({ gossip_trunk_id: null, provider_id: plivo });
    await expect(newNumber(null)).rejects.toMatchObject({ name: 'PhoneNumberTrunkError', reason: 'trunk_required' });
    await expect(newNumber(t.id, plivo)).rejects.toMatchObject({ reason: 'trunk_not_allowed' });
    await expect(newNumber(randomUUID())).rejects.toMatchObject({ reason: 'trunk_not_found' });
    // A carrier that is not there is still the FK's answer, as before.
    await expect(newNumber(null, randomUUID())).rejects.toMatchObject({ code: '23503' });
  });

  it('a deleted number lets go of its trunk, by either way of deleting, and cannot come back without one', async () => {
    const t = await newTrunk();
    const a = await newNumber(t.id);
    await phoneNumberRepository.retire(a.id);
    expect(await trunkOf(a.id)).toBe(t.id);
    await phoneNumberRepository.softDelete(a.id);
    expect(await trunkOf(a.id)).toBeNull();
    const b = await newNumber(t.id);
    await phoneNumberRepository.update(b.id, { status: 'deleted' });
    expect(await trunkOf(b.id)).toBeNull();
    await expect(phoneNumberRepository.update(b.id, { status: 'active' })).rejects.toBeInstanceOf(PhoneNumberTrunkError);
    await expect(phoneNumberRepository.update(b.id, { status: 'retired' })).rejects.toBeInstanceOf(PhoneNumberTrunkError);
    expect(await phoneNumberRepository.update(b.id, { label: 'still editable' })).toMatchObject({ label: 'still editable' });
    expect(await phoneNumberRepository.update(randomUUID(), { status: 'active' })).toBeNull();
  });

  it('changes the status of a number with a trunk, and of any other carrier, as before', async () => {
    const t = await newTrunk();
    const a = await newNumber(t.id);
    expect(await phoneNumberRepository.update(a.id, { status: 'retired' })).toMatchObject({ status: 'retired', gossip_trunk_id: t.id });
    expect(await phoneNumberRepository.update(a.id, { status: 'active' })).toMatchObject({ status: 'active' });
    const p = await newNumber(null, plivo);
    await phoneNumberRepository.update(p.id, { status: 'deleted' });
    expect(await phoneNumberRepository.update(p.id, { status: 'active' })).toMatchObject({ status: 'active' });
  });

  it('moves a number to another trunk, a disabled one included', async () => {
    const from = await newTrunk();
    const to = await newTrunk({ enabled: false });
    const n = await newNumber(from.id);
    expect(await gossipTrunkRepository.moveNumber(n.id, to.id)).toMatchObject({
      ok: true, previousTrunkId: from.id, phoneNumber: { id: n.id, gossip_trunk_id: to.id, provider_name: 'gossip' },
    });
    expect(await trunkOf(n.id)).toBe(to.id);
  });

  it('brings a deleted number back on a trunk, when that is what is asked, and to no trunk its tenants may not use', async () => {
    const from = await newTrunk();
    const n = await newNumber(from.id);
    await phoneNumberRepository.update(n.id, { status: 'deleted' });
    const theirs = await newTrunk({ tenant_id: tenant });
    await tenantPhoneAssignmentRepository.assign(otherTenant, n.id, false);
    expect(await gossipTrunkRepository.moveNumber(n.id, theirs.id, { restore: true })).toEqual({ ok: false, reason: 'trunk_reserved' });
    expect(await phoneNumberRepository.findById(n.id)).toMatchObject({ status: 'deleted', gossip_trunk_id: null });
    expect(await gossipTrunkRepository.moveNumber(n.id, from.id, { restore: true })).toMatchObject({
      ok: true, restored: true, previousTrunkId: null, phoneNumber: { status: 'active', gossip_trunk_id: from.id },
    });
    // Asked of a number that is not deleted, it is a move and leaves the status.
    await phoneNumberRepository.retire(n.id);
    expect(await gossipTrunkRepository.moveNumber(n.id, from.id, { restore: true })).toMatchObject({ ok: true, restored: false, phoneNumber: { status: 'retired' } });
  });

  it('refuses a move of another carrier`s, a deleted or a missing number, and to a missing trunk', async () => {
    const t = await newTrunk();
    const n = await newNumber(t.id);
    const p = await newNumber(null, plivo);
    expect(await gossipTrunkRepository.moveNumber(p.id, t.id)).toEqual({ ok: false, reason: 'trunk_not_allowed' });
    expect(await trunkOf(p.id)).toBeNull();
    expect(await gossipTrunkRepository.moveNumber(randomUUID(), t.id)).toEqual({ ok: false, reason: 'phone_number_not_found' });
    expect(await gossipTrunkRepository.moveNumber(n.id, randomUUID())).toEqual({ ok: false, reason: 'trunk_not_found' });
    await phoneNumberRepository.update(n.id, { status: 'deleted' });
    expect(await gossipTrunkRepository.moveNumber(n.id, t.id)).toEqual({ ok: false, reason: 'phone_number_deleted' });
    expect(await trunkOf(n.id)).toBeNull();
  });

  it('delete waits for a number being added, then counts it', async () => {
    const t = await newTrunk();
    const result = await race(
      (client) => client.query(`INSERT INTO phone_numbers (phone_number, provider_id, gossip_trunk_id) VALUES ('+919800099999', $1, $2)`, [gossip, t.id]),
      () => gossipTrunkRepository.delete(t.id),
    );
    expect(result).toEqual({ ok: false, reason: 'trunk_in_use', numberCount: 1 });
  });

  it('a number added while its trunk is being deleted is refused, never left without one', async () => {
    const t = await newTrunk();
    await expect(race(
      (client) => client.query('DELETE FROM gossip_trunks WHERE id = $1', [t.id]),
      () => newNumber(t.id),
    )).rejects.toMatchObject({ reason: 'trunk_not_found' });
  });

  it('a move to a trunk being deleted is refused; a delete waits for a move to it', async () => {
    const from = await newTrunk();
    const gone = await newTrunk();
    const n = await newNumber(from.id);
    expect(await race(
      (client) => client.query('DELETE FROM gossip_trunks WHERE id = $1', [gone.id]),
      () => gossipTrunkRepository.moveNumber(n.id, gone.id),
    )).toEqual({ ok: false, reason: 'trunk_not_found' });
    const to = await newTrunk();
    expect(await race(
      (client) => client.query('UPDATE phone_numbers SET gossip_trunk_id = $2 WHERE id = $1', [n.id, to.id]),
      () => gossipTrunkRepository.delete(to.id),
    )).toEqual({ ok: false, reason: 'trunk_in_use', numberCount: 1 });
  });
});

describe('a trunk reserved for a tenant (GS3)', () => {
  it('its numbers are assigned to that tenant only; a shared trunk`s to anyone', async () => {
    const reserved = await newTrunk({ tenant_id: tenant });
    const n = await newNumber(reserved.id);
    await expect(tenantPhoneAssignmentRepository.assign(otherTenant, n.id, false)).rejects.toBeInstanceOf(PhoneNumberTrunkReservedError);
    expect(await tenantPhoneAssignmentRepository.assign(tenant, n.id, false)).toMatchObject({ tenant_id: tenant });
    const shared = await newNumber((await newTrunk()).id);
    expect(await tenantPhoneAssignmentRepository.assign(otherTenant, shared.id, false)).toMatchObject({ tenant_id: otherTenant });
  });

  it('takes a moved number only when no other tenant has it', async () => {
    const reserved = await newTrunk({ tenant_id: tenant });
    const shared = await newTrunk();
    const n = await newNumber(shared.id);
    await tenantPhoneAssignmentRepository.assign(tenant, n.id, false);
    await tenantPhoneAssignmentRepository.assign(otherTenant, n.id, false);
    expect(await gossipTrunkRepository.moveNumber(n.id, reserved.id)).toEqual({ ok: false, reason: 'trunk_reserved' });
    expect(await trunkOf(n.id)).toBe(shared.id);
    await getTestPool().query('DELETE FROM tenant_phone_assignments WHERE tenant_id = $1', [otherTenant]);
    expect(await gossipTrunkRepository.moveNumber(n.id, reserved.id)).toMatchObject({ ok: true });
  });

  it('a move waits for an assignment being written, then sees it', async () => {
    const reserved = await newTrunk({ tenant_id: tenant });
    const n = await newNumber((await newTrunk()).id);
    expect(await race(
      async (client) => {
        await client.query('SELECT 1 FROM phone_numbers WHERE id = $1 FOR SHARE', [n.id]);
        await client.query('INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) VALUES ($1, $2)', [otherTenant, n.id]);
      },
      () => gossipTrunkRepository.moveNumber(n.id, reserved.id),
    )).toEqual({ ok: false, reason: 'trunk_reserved' });
  });

  it('an assignment waits for a move being written, then is refused', async () => {
    const reserved = await newTrunk({ tenant_id: tenant });
    const n = await newNumber((await newTrunk()).id);
    await expect(race(
      async (client) => {
        await client.query('SELECT 1 FROM phone_numbers WHERE id = $1 FOR UPDATE', [n.id]);
        await client.query('UPDATE phone_numbers SET gossip_trunk_id = $2 WHERE id = $1', [n.id, reserved.id]);
      },
      () => tenantPhoneAssignmentRepository.assign(otherTenant, n.id, false),
    )).rejects.toBeInstanceOf(PhoneNumberTrunkReservedError);
    const { rows } = await getTestPool().query('SELECT 1 FROM tenant_phone_assignments WHERE phone_number_id = $1', [n.id]);
    expect(rows).toEqual([]);
  });
});
