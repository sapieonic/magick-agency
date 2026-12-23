import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { getPool } from '@magick-agency/db';
import { logger } from '@magick-agency/observability';
import { platformAuditLogger } from '../../src/audit/platform/audit-logger.js';
import type { DecodedFirebaseToken } from '../../src/auth/firebase.js';
import { TenantAccessRepository } from '@magick-agency/db/repositories/tenant-access.repository';
import { initTenantAccessService, resetTenantAccessServiceForTests } from '../../src/tenant-access/index.js';
import { mintInviteToken } from '../../src/notifications/invite-token.js';
import {
  insertMembership, insertMembershipInvite, insertUser,
} from '../../../../packages/db/test/integration/setup/platform-factories.js';

/*
 * People and invitations known by a mobile number, for the real-Postgres suites of
 * docs/mobile-number-sign-in.md. Tokens are the caller's `verifyIdToken` stub's: the bearer IS the
 * JSON of the decoded token, so requests by different people can run at the same moment.
 */

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** What the stubbed `verifyIdToken` answers: the token each request carries. */
export const decodeTestToken = async (bearer: string): Promise<DecodedFirebaseToken> =>
  JSON.parse(Buffer.from(bearer, 'base64url').toString('utf8')) as DecodedFirebaseToken;

export const encodeTestToken = (token: Partial<DecodedFirebaseToken> & { uid: string }): string =>
  Buffer.from(JSON.stringify({ auth_time: nowSeconds(), ...token })).toString('base64url');

/** A sign-in that just proved `number` with a code. */
export const phoneToken = (number: string, uid = `fb-phone-${number}`, extra: Partial<DecodedFirebaseToken> = {}): string =>
  encodeTestToken({ uid, phone_number: number, sign_in_provider: 'phone', ...extra });

export function emailToken(user: { firebase_uid: string; email: string }, extra: Partial<DecodedFirebaseToken> = {}): string {
  return encodeTestToken({
    uid: user.firebase_uid, email: user.email, email_verified: true, sign_in_provider: 'password', ...extra,
  });
}

let next = 0;
/** A new Indian mobile number, E.164. */
export const newNumber = (): string => `+9198765${String(10_000 + (next += 1))}`;

export interface PhonePerson { id: string; firebase_uid: string; phone_e164: string }

/** A person with only a number. `provedDaysAgo` undefined: never signed in, a `pending_` stub. */
export async function insertPhonePerson(
  { phone = newNumber(), provedDaysAgo, name = 'Ravi Kumar' }: { phone?: string; provedDaysAgo?: number; name?: string } = {},
): Promise<PhonePerson> {
  return await insertUser({
    firebase_uid: provedDaysAgo === undefined ? `pending_${randomUUID()}` : `fb-phone-${phone}`,
    email: null,
    phone_e164: phone,
    display_name: name,
    phone_verified_at: provedDaysAgo === undefined ? null : daysAgo(provedDaysAgo),
  }) as PhonePerson;
}

export const daysAgo = (days: number): Date => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

/**
 * An agent seat, with an invitation to the person's number unless `invite` is false, or given with
 * another seat's (`inviteId`).
 */
export async function insertPhoneSeat(
  person: PhonePerson,
  tenantId: string,
  { accountId = null, invite = {}, inviteId, seat = {} }: {
    accountId?: string | null;
    invite?: false | { expires_at?: Date; claimed_at?: Date; revoked_at?: Date; created_at?: Date; invited_by?: string };
    inviteId?: string | null;
    seat?: Record<string, unknown>;
  } = {},
): Promise<{ id: string; token: string | null; inviteId: string | null }> {
  const membership = await insertMembership({
    user_id: person.id, tenant_id: tenantId, account_id: accountId, role: 'agent', phone_invite_id: inviteId ?? null, ...seat,
  }) as { id: string };
  if (invite === false || inviteId) return { id: membership.id, token: null, inviteId: inviteId ?? null };
  const { token, tokenHash } = await mintInviteToken();
  const issued = await insertMembershipInvite({
    membership_id: membership.id, tenant_id: tenantId, email: null, phone_e164: person.phone_e164,
    token_hash: tokenHash, ...invite,
  }) as { id: string };
  await getPool().query('UPDATE memberships SET phone_invite_id = $2 WHERE id = $1', [membership.id, issued.id]);
  return { id: membership.id, token, inviteId: issued.id };
}

export async function seatById(id: string) {
  const { rows } = await getPool().query<{ status: string; role: string; paused_at: Date | null; resumed_at: Date | null }>(
    'SELECT status, role, paused_at, resumed_at FROM memberships WHERE id = $1', [id]);
  return rows[0]!;
}

export async function userById(id: string) {
  const { rows } = await getPool().query<{
    firebase_uid: string; email: string | null; phone_e164: string | null; display_name: string | null;
    phone_verified_at: Date | null; phone_released_at: Date | null;
  }>('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0]!;
}

/** The audit rows of one action, oldest first. The buffered logger is flushed first. */
export async function auditRows(action: string) {
  await platformAuditLogger.flush();
  const { rows } = await getPool().query<{
    tenant_id: string; actor_type: string; user_id: string | null; resource_id: string; details: Record<string, unknown>;
  }>('SELECT * FROM platform_audit_log WHERE action = $1 ORDER BY created_at, id', [action]);
  return rows;
}

/** Run `act` with the organisation on hold (docs/tenant-access.md), as a super admin's hold leaves it. */
export async function whileOnHold<T>(tenantId: string, act: () => Promise<T>): Promise<T> {
  await getPool().query(
    `INSERT INTO tenant_access (tenant_id, level, reason, message, agent_message, internal_note)
     VALUES ($1, 'read_only', 'payment_due', 'Please pay', NULL, 'note')`, [tenantId]);
  resetTenantAccessServiceForTests();
  await initTenantAccessService({ repo: new TenantAccessRepository(getPool()), pool: getPool(), logger }).load();
  try {
    return await act();
  } finally {
    resetTenantAccessServiceForTests();
  }
}

export function requester(app: FastifyInstance) {
  return (
    token: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    opts: { tenantId?: string; accountId?: string; payload?: Record<string, unknown> } = {},
  ) => app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${token}`,
      ...(opts.tenantId ? { 'x-tenant-id': opts.tenantId } : {}),
      ...(opts.accountId ? { 'x-account-id': opts.accountId } : {}),
    },
    ...(opts.payload ? { payload: opts.payload } : {}),
  });
}
