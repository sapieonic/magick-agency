// Real Postgres: `src/connection.js` is pointed at the test pool.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { getTestPool, closeTestPool, truncateAll } from '../setup/test-utils.js';
import { insertTenant, insertUser, insertAccount, insertMembership } from '../setup/platform-factories.js';

vi.mock('../../../src/connection.js', () => ({
  getPool: () => getTestPool(),
}));

const { membershipRepository } = await import('../../../src/repositories/membership.repository.js');
const { userRepository } = await import('../../../src/repositories/user.repository.js');
const { auditRepository } = await import('../../../src/repositories/platform/audit.repository.js');

/**
 * SEC25 (every seat in reach revoked at once, guarded), SEC27 (the audit rows in the same
 * transaction) and SEC21 (the last seat gone ends the person's sign-ins), on real Postgres.
 */

async function statusOf(id: string): Promise<string> {
  const { rows } = await getTestPool().query<{ status: string }>('SELECT status FROM memberships WHERE id = $1', [id]);
  return rows[0]!.status;
}

async function revokedAt(userId: string): Promise<Date | null> {
  const { rows } = await getTestPool().query<{ sessions_revoked_at: Date | null }>(
    'SELECT sessions_revoked_at FROM users WHERE id = $1', [userId],
  );
  return rows[0]!.sessions_revoked_at;
}

async function auditRows(action: string): Promise<Array<{ resource_id: string; details: Record<string, unknown> }>> {
  const { rows } = await getTestPool().query(
    'SELECT resource_id, details FROM platform_audit_log WHERE action = $1 ORDER BY created_at', [action],
  );
  return rows;
}

describe('membershipRepository.revokeSeatsGuardingLastOwner (SEC25)', () => {
  let tenant: any;
  let user: any;
  let north: any;
  let south: any;

  beforeEach(async () => {
    await truncateAll();
    tenant = await insertTenant();
    user = await insertUser();
    north = await insertAccount({ tenant_id: tenant.id });
    south = await insertAccount({ tenant_id: tenant.id });
    // The organisation keeps an owner throughout unless a case says otherwise.
    const owner = await insertUser();
    await insertMembership({ user_id: owner.id, tenant_id: tenant.id, role: 'tenant_owner' });
  });

  afterAll(async () => {
    await closeTestPool();
  });

  it('revokes the organisation seat and every account seat in one write, and ends the sign-ins of a now seatless person', async () => {
    const org = await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'viewer' });
    const a = await insertMembership({ user_id: user.id, tenant_id: tenant.id, account_id: north.id, role: 'agent' });
    const b = await insertMembership({ user_id: user.id, tenant_id: tenant.id, account_id: south.id, role: 'operator' });

    const result = await membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [
      { id: org.id, role: 'viewer' }, { id: a.id, role: 'agent' }, { id: b.id, role: 'operator' },
    ]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.removed.map((m) => m.id).sort()).toEqual([org.id, a.id, b.id].sort());
    expect(await statusOf(org.id)).toBe('revoked');
    expect(await statusOf(a.id)).toBe('revoked');
    expect(await statusOf(b.id)).toBe('revoked');
    expect(await membershipRepository.findByUserAndTenant(user.id, tenant.id)).toEqual([]);
    expect(result.value.sessionsRevoked).toMatchObject({ id: user.id, firebase_uid: user.firebase_uid });
    expect(await revokedAt(user.id)).toBeInstanceOf(Date);
  });

  it('leaves a seat it was not given (an account-scoped removal), and the person\u2019s sign-ins', async () => {
    const a = await insertMembership({ user_id: user.id, tenant_id: tenant.id, account_id: north.id, role: 'agent' });
    const b = await insertMembership({ user_id: user.id, tenant_id: tenant.id, account_id: south.id, role: 'agent' });

    const result = await membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [{ id: a.id, role: 'agent' }]);

    expect(result).toMatchObject({ ok: true, value: { sessionsRevoked: null } });
    expect(await statusOf(a.id)).toBe('revoked');
    expect(await statusOf(b.id)).toBe('active');
    expect(await revokedAt(user.id)).toBeNull();
  });

  it('keeps the person\u2019s sign-ins while they hold a seat in another organisation', async () => {
    const other = await insertTenant();
    await insertMembership({ user_id: user.id, tenant_id: other.id, role: 'agent' });
    const seat = await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'agent' });

    const result = await membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [{ id: seat.id, role: 'agent' }]);

    expect(result).toMatchObject({ ok: true, value: { sessionsRevoked: null } });
    expect(await revokedAt(user.id)).toBeNull();
  });

  it('refuses (role_changed) and writes nothing when a seat\u2019s role moved since the route judged it', async () => {
    const org = await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'viewer' });
    const a = await insertMembership({ user_id: user.id, tenant_id: tenant.id, account_id: north.id, role: 'account_admin' });

    const result = await membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [
      { id: org.id, role: 'viewer' }, { id: a.id, role: 'agent' },
    ]);

    expect(result).toEqual({ ok: false, reason: 'role_changed' });
    expect(await statusOf(org.id)).toBe('active');
    expect(await statusOf(a.id)).toBe('active');
  });

  it('refuses (role_changed) when one named seat was removed meanwhile, and not_found when all were', async () => {
    const org = await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'viewer' });
    const a = await insertMembership({ user_id: user.id, tenant_id: tenant.id, account_id: north.id, role: 'agent', status: 'revoked' });

    expect(await membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [
      { id: org.id, role: 'viewer' }, { id: a.id, role: 'agent' },
    ])).toEqual({ ok: false, reason: 'role_changed' });
    expect(await statusOf(org.id)).toBe('active');

    expect(await membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [{ id: a.id, role: 'agent' }]))
      .toEqual({ ok: false, reason: 'not_found' });
  });

  it('never revokes another person\u2019s seat or one in another organisation, whatever ids it is given', async () => {
    const stranger = await insertUser();
    const theirs = await insertMembership({ user_id: stranger.id, tenant_id: tenant.id, role: 'viewer' });

    const result = await membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [{ id: theirs.id, role: 'viewer' }]);

    expect(result).toEqual({ ok: false, reason: 'not_found' });
    expect(await statusOf(theirs.id)).toBe('active');
  });

  it('refuses to leave the organisation without an owner (last_owner), across several seats', async () => {
    await truncateAll();
    tenant = await insertTenant();
    user = await insertUser();
    const own = await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'tenant_owner' });
    const extra = await insertMembership({ user_id: user.id, tenant_id: tenant.id, account_id: (await insertAccount({ tenant_id: tenant.id })).id, role: 'agent' });

    const result = await membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [
      { id: own.id, role: 'tenant_owner' }, { id: extra.id, role: 'agent' },
    ]);

    expect(result).toEqual({ ok: false, reason: 'last_owner' });
    expect(await statusOf(own.id)).toBe('active');
    expect(await statusOf(extra.id)).toBe('active');
  });

  it('writes the audit rows in the same transaction: they commit with the removal (SEC27)', async () => {
    const org = await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'viewer' });

    await membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [{ id: org.id, role: 'viewer' }],
      async (client, removed) => {
        await auditRepository.insertBatch(removed.map((m) => ({
          tenant_id: tenant.id,
          actor_type: 'system' as const,
          action: 'user.membership_removed',
          resource_type: 'membership',
          resource_id: user.id,
          details: { membership_id: m.id, role: m.role },
        })), client);
      });

    const rows = await auditRows('user.membership_removed');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ resource_id: user.id, details: { membership_id: org.id, role: 'viewer' } });
  });

  it('a failing audit write rolls the removal back: no removal without its row', async () => {
    const org = await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'viewer' });

    await expect(membershipRepository.revokeSeatsGuardingLastOwner(tenant.id, user.id, [{ id: org.id, role: 'viewer' }],
      async () => { throw new Error('audit insert failed'); })).rejects.toThrow('audit insert failed');

    expect(await statusOf(org.id)).toBe('active');
    expect(await revokedAt(user.id)).toBeNull();
  });
});

describe('membershipRepository.updateRoleGuardingLastOwner — its audit row in the transaction (SEC27)', () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it('a failing audit write rolls the role change back', async () => {
    const tenant = await insertTenant();
    const user = await insertUser();
    const seat = await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'operator' });

    await expect(membershipRepository.updateRoleGuardingLastOwner(seat.id, tenant.id, 'operator', 'viewer',
      async () => { throw new Error('audit insert failed'); })).rejects.toThrow('audit insert failed');

    const [row] = await membershipRepository.findByUserAndTenant(user.id, tenant.id);
    expect(row!.role).toBe('operator');
  });

  it('hands the row before and after to the audit writer', async () => {
    const tenant = await insertTenant();
    const user = await insertUser();
    const seat = await insertMembership({ user_id: user.id, tenant_id: tenant.id, role: 'operator' });
    const seen: Array<[string, string]> = [];

    const result = await membershipRepository.updateRoleGuardingLastOwner(seat.id, tenant.id, 'operator', 'viewer',
      async (_client, before, after) => { seen.push([before.role, after.role]); });

    expect(result.ok).toBe(true);
    expect(seen).toEqual([['operator', 'viewer']]);
  });
});

describe('userRepository — sign-ins revoked (SEC21)', () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it('revokeSessions records the instant and answers what the cache eviction needs', async () => {
    const user = await insertUser();
    const before = Date.now();

    const revoked = await userRepository.revokeSessions(user.id);

    expect(revoked).toMatchObject({ id: user.id, firebase_uid: user.firebase_uid });
    expect(revoked!.sessions_revoked_at.getTime()).toBeGreaterThanOrEqual(before - 5_000);
    expect(await revokedAt(user.id)).toEqual(revoked!.sessions_revoked_at);
  });

  it('revokeSessions answers null for no such user', async () => {
    expect(await userRepository.revokeSessions('00000000-0000-4000-8000-000000000999')).toBeNull();
  });

  it('deactivating a person revokes their sign-ins; other updates do not', async () => {
    const user = await insertUser();
    await userRepository.update(user.id, { display_name: 'Renamed' });
    expect(await revokedAt(user.id)).toBeNull();

    await userRepository.update(user.id, { status: 'inactive' });
    expect(await revokedAt(user.id)).toBeInstanceOf(Date);
  });
});
