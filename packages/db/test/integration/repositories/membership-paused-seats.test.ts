import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertAccount, insertMembership, insertMembershipInvite, insertTenant, insertUser } from '../setup/platform-factories.js';

/**
 * The membership writes for a person with only a mobile number, on real Postgres
 * (docs/mobile-number-sign-in.md MN3, MN12, MN13): which lookups see a paused seat, turning seats back
 * on, and the agents-only rule inside each write that gives a role.
 */

vi.mock('../../../src/connection.js', () => ({ getPool: () => getTestPool() }));

const { membershipRepository, accessFingerprint } = await import('../../../src/repositories/membership.repository.js');

const PAUSED = { status: 'inactive', paused_at: new Date(Date.now() - 86_400_000) };

describe('paused seats and agents-only people (integration)', () => {
  let tenantId: string;
  let userId: string;

  beforeEach(async () => {
    await truncateAll();
    tenantId = (await insertTenant()).id;
    userId = (await insertUser({ email: null, phone_e164: '+919876543210', phone_verified_at: new Date() })).id;
  });
  afterAll(closeTestPool);

  const seat = (overrides: Record<string, unknown> = {}) =>
    insertMembership({ user_id: userId, tenant_id: tenantId, role: 'agent', ...overrides }) as Promise<{ id: string }>;
  const statusOf = async (id: string) =>
    (await getTestPool().query('SELECT status, role, paused_at, resumed_at, phone_invite_id FROM memberships WHERE id = $1', [id])).rows[0];

  it('leaves a paused seat out of every lookup that does not ask for it, and never takes "inactive" for paused', async () => {
    const paused = await seat(PAUSED);
    const account = await insertAccount({ tenant_id: tenantId });
    await seat({ status: 'inactive', account_id: account.id });

    expect(await membershipRepository.findByIdInTenant(paused.id, tenantId)).toBeNull();
    expect(await membershipRepository.findByUserAndTenant(userId, tenantId)).toEqual([]);
    expect(await membershipRepository.findByTenantIdWithUser(tenantId)).toEqual([]);

    const options = { includePaused: true };
    expect(await membershipRepository.findByIdInTenant(paused.id, tenantId, options)).toMatchObject({ id: paused.id });
    expect((await membershipRepository.findByUserAndTenant(userId, tenantId, options)).map((m) => m.id)).toEqual([paused.id]);
    const members = await membershipRepository.findByTenantIdWithUser(tenantId, undefined, options);
    expect(members.map((m) => [m.membership.id, m.user?.phone_e164])).toEqual([[paused.id, '+919876543210']]);
    expect(await membershipRepository.hasPausedSeat(userId)).toBe(true);
  });

  it('resumes the seats judged, starting their clock, with the audit write in the same transaction', async () => {
    const paused = await seat(PAUSED);
    const invitation = await insertMembershipInvite({
      membership_id: paused.id, tenant_id: tenantId, email: null, phone_e164: '+919876543210',
    });
    await getTestPool().query('UPDATE memberships SET phone_invite_id = $2 WHERE id = $1', [paused.id, invitation.id]);
    const judged = [{ id: paused.id, role: 'agent' as const }];

    await expect(membershipRepository.resumeSeats(tenantId, userId, judged, async () => { throw new Error('audit down'); }))
      .rejects.toThrow('audit down');
    expect((await statusOf(paused.id)).status).toBe('inactive');

    expect(await membershipRepository.resumeSeats(tenantId, userId, judged)).toMatchObject({ ok: true, seats: [{ id: paused.id }] });
    expect(await statusOf(paused.id)).toMatchObject({
      status: 'active', paused_at: null, resumed_at: expect.any(Date), phone_invite_id: null,
    });
    expect(await membershipRepository.resumeSeats(tenantId, userId, judged)).toEqual({ ok: false, reason: 'not_found' });
  });

  it('does not resume a seat whose role changed since, nor one whose number was taken off the person (MN14)', async () => {
    const paused = await seat(PAUSED);
    expect(await membershipRepository.resumeSeats(tenantId, userId, [{ id: paused.id, role: 'viewer' }]))
      .toEqual({ ok: false, reason: 'role_changed' });
    await getTestPool().query('UPDATE users SET phone_e164 = NULL, phone_released_at = now() WHERE id = $1', [userId]);
    expect(await membershipRepository.resumeSeats(tenantId, userId, [{ id: paused.id, role: 'agent' }]))
      .toEqual({ ok: false, reason: 'phone_released' });
    expect((await statusOf(paused.id)).status).toBe('inactive');
  });

  it('refuses any other role to a person without an email address, in a role change and an access save (MN3)', async () => {
    const active = await seat();
    expect(await membershipRepository.updateRoleGuardingLastOwner(active.id, tenantId, 'agent', 'viewer'))
      .toEqual({ ok: false, reason: 'email_required' });

    const expected = accessFingerprint(await membershipRepository.findByUserAndTenant(userId, tenantId));
    expect(await membershipRepository.replaceAccess(tenantId, userId, [{ account_id: null, role: 'tenant_admin' }], expected)).toEqual({ ok: false, reason: 'email_required' });
    expect(await statusOf(active.id)).toMatchObject({ status: 'active', role: 'agent' });
  });

  it('starts the clock of a seat an access save gives, and removes a paused one', async () => {
    const account = await insertAccount({ tenant_id: tenantId });
    await seat();
    const expected = accessFingerprint(await membershipRepository.findByUserAndTenant(userId, tenantId));
    expect(await membershipRepository.replaceAccess(tenantId, userId, [{ account_id: account.id, role: 'agent' }], expected)).toMatchObject({ ok: true });
    const [given] = await membershipRepository.findByUserAndTenant(userId, tenantId);
    expect(given).toMatchObject({ account_id: account.id, resumed_at: expect.any(Date) });

    await getTestPool().query(`UPDATE memberships SET status = 'inactive', paused_at = now() WHERE id = $1`, [given!.id]);
    expect(await membershipRepository.revokeSeatsGuardingLastOwner(tenantId, userId, [{ id: given!.id, role: 'agent' }]))
      .toMatchObject({ ok: true });
    expect((await statusOf(given!.id)).status).toBe('revoked');
  });
});
