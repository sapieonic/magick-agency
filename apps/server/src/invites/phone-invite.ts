import type { PoolClient } from 'pg';
import { getPool } from '@magick-agency/db';
import { isUniqueViolation } from '@magick-agency/db/pg-errors';
import { userRepository } from '@magick-agency/db/repositories/user.repository';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { signInNumberLast4 } from '@magick-agency/domain/sign-in-number';
import type { MembershipRecord } from '@magick-agency/db/models/membership.model';
import type { UserRecord } from '@magick-agency/db/models/user.model';
import { createChildLogger } from '@magick-agency/observability';
import { phoneInviteLimitRefusalsTotal } from '@magick-agency/observability/metrics/platform';
import { pendingStubUid } from '../auth/firebase-identity.js';
import { phoneSignInRules } from '../auth/phone-sign-in-rules.js';
import { afterSeatsPaused, auditPausedSeats, auditReleasedNumber } from '../auth/seat-pause.js';
import { invalidateUserCache, invalidateUserCacheForRevocation } from '../auth/session.middleware.js';
import { membershipInviteRepository } from '../db/repositories/membership-invite.repository.js';
import { phoneIdentityRepository, type PausedSeat } from '../db/repositories/phone-identity.repository.js';
import { inviteSignInUrl } from '../notifications/invite-mailer.js';
import { mintInviteToken, type MintedInviteToken } from '../notifications/invite-token.js';
import { membershipAdded } from '../rbac/membership-changed.js';

/*
 * Inviting an agent by mobile number (docs/mobile-number-sign-in.md MN1, MN3, MN8, MN10, MN13, MN14):
 * the person, their seats and the invitation in ONE transaction, unlike the email invite, whose mail
 * may fail after the seat stands. Nothing is sent here, so there is nothing to fail afterwards: the
 * supervisor passes the link on.
 *
 * Order of locks: the organisation's invitations (so the daily count holds), then the person.
 * No HTTP: each outcome is a typed result the route words, and the route writes its audit row.
 */

const log = createChildLogger({ component: 'phone-invite' });

/** The organisation reached its daily limit (MN10). */
export interface LimitReached { status: 'limit'; retryAfterSeconds: number }

export interface IssuedPhoneInvite {
  inviteId: string;
  /** Null when `CONSOLE_BASE_URL` is unset or unreadable; the agent can still just sign in. */
  signInUrl: string | null;
}

export type InviteByPhoneResult =
  | ({
    status: 'invited';
    user: UserRecord;
    memberships: MembershipRecord[];
    /** One of the seats was paused and is on again (MN13). */
    resumed: boolean;
  } & IssuedPhoneInvite)
  | LimitReached
  /** The number belongs to somebody who holds another role here (MN3). */
  | { status: 'agents_only' }
  /** They already hold one of these seats. */
  | { status: 'already_member'; user: UserRecord };

/** A number taken off its old person by this invitation (MN14), for the caches. */
interface Released { userId: string; firebaseUid: string; paused: PausedSeat[] }

/**
 * Invite `phone` (E.164, already parsed) as an agent on each of `accountIds` (null: the whole
 * organisation). The invitation is issued on the first seat; accepting opens them all.
 *
 * Two organisations inviting a new number at once both try to create the person; the loser's insert
 * is refused by the unique index (MN1) and the whole transaction runs again, now finding them.
 */
export async function inviteByPhone(input: {
  tenantId: string;
  phone: string;
  name: string;
  accountIds: ReadonlyArray<string | null>;
  invitedBy: string | null;
}): Promise<InviteByPhoneResult> {
  const minted = await mintInviteToken();
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { result, released } = await writeInvitation(input, minted);
      if (released) await afterRelease(released);
      if (result.status !== 'invited') return result;
      await invalidateUserCache(result.user.id, result.user.firebase_uid);
      await membershipAdded(input.tenantId, result.user.id);
      return { ...result, signInUrl: await joinUrl(minted.token) };
    } catch (err) {
      if (attempt >= 3 || !isUniqueViolation(err, 'uq_users_phone_e164')) throw err;
    }
  }
}

type Written = Exclude<InviteByPhoneResult, { status: 'invited' }>
  | Omit<Extract<InviteByPhoneResult, { status: 'invited' }>, 'signInUrl'>;

async function writeInvitation(
  input: Parameters<typeof inviteByPhone>[0],
  minted: MintedInviteToken,
): Promise<{ result: Written; released: Released | null }> {
  const { tenantId, phone, accountIds, invitedBy } = input;
  return withTransaction(async (client, tx) => {
    const refuse = async (result: Written) => {
      await tx.rollback();
      return { result, released: null };
    };
    const limit = await limitReached(client, tenantId);
    if (limit) return refuse(limit);

    let user = await phoneIdentityRepository.lockByNumber(client, phone);
    let released: Released | null = null;
    let seats: MembershipRecord[] = [];
    if (user) {
      const { pauseAfterDays } = phoneSignInRules();
      if (await phoneIdentityRepository.isInUse(client, user.id, tenantId, pauseAfterDays)) {
        seats = await phoneIdentityRepository.lockSeats(client, user.id, tenantId);
        if (seats.some((s) => s.status !== 'revoked' && s.role !== 'agent')) return refuse({ status: 'agents_only' });
        if (seats.some((s) => s.status === 'active' && accountIds.includes(s.account_id))) {
          return refuse({ status: 'already_member', user });
        }
      } else {
        // MN14: whoever has the number now must not appear under the old person's name and history.
        const { paused, held } = await phoneIdentityRepository.release(client, user);
        await auditPausedSeats(client, paused, 'released');
        await auditReleasedNumber(client, held, signInNumberLast4(phone));
        released = { userId: user.id, firebaseUid: user.firebase_uid, paused };
        user = null;
      }
    }
    user ??= await userRepository.create(
      { firebase_uid: pendingStubUid(), phone_e164: phone, display_name: input.name },
      client,
    );

    const memberships: MembershipRecord[] = [];
    for (const accountId of accountIds) {
      const existing = seats.find((s) => s.account_id === accountId);
      memberships.push(await phoneIdentityRepository.giveAgentSeat(client, {
        userId: user.id, tenantId, accountId, invitedBy, ...(existing ? { existingId: existing.id } : {}),
      }));
    }
    const inviteId = await issue(client, memberships, phone, minted, invitedBy);
    const resumed = seats.some((s) => s.status === 'inactive' && accountIds.includes(s.account_id));
    return { result: { status: 'invited', user, memberships, resumed, inviteId }, released };
  }, { pool: getPool() });
}

export type ResendPhoneInviteResult =
  | ({ status: 'sent'; phone: string } & IssuedPhoneInvite)
  | LimitReached
  /** The number was taken off this person (MN14): remove them and invite them again. */
  | { status: 'released' }
  | { status: 'not_found' };

/**
 * A new link for a person known by a number: the older one stops working, and a paused seat is turned
 * back on (MN13). It counts towards the daily limit as a first invitation does (MN10).
 */
export async function resendPhoneInvite(input: {
  tenantId: string;
  userId: string;
  membershipId: string;
  invitedBy: string | null;
}): Promise<ResendPhoneInviteResult> {
  const { tenantId, userId, membershipId, invitedBy } = input;
  const minted = await mintInviteToken();
  const written = await withTransaction(async (client) => {
    const limit = await limitReached(client, tenantId);
    if (limit) return limit;
    const user = await phoneIdentityRepository.lockById(client, userId);
    const seats = (await phoneIdentityRepository.lockSeats(client, userId, tenantId)).filter((s) => s.status !== 'revoked');
    const seat = seats.find((s) => s.id === membershipId);
    if (!user || !seat) return { status: 'not_found' as const };
    if (!user.phone_e164) return { status: 'released' as const };
    // The new link takes the place of the one the seat came with, for every seat that came with it (AX10).
    const together = seats.filter((s) => s.id !== seat.id && seat.phone_invite_id && s.phone_invite_id === seat.phone_invite_id);
    if (seat.phone_invite_id) await phoneIdentityRepository.withdrawInvitation(client, seat.phone_invite_id);
    const given = await phoneIdentityRepository.giveAgentSeat(client, {
      userId, tenantId, accountId: seat.account_id, invitedBy, existingId: seat.id,
    });
    return {
      status: 'sent' as const,
      firebaseUid: user.firebase_uid,
      phone: user.phone_e164,
      inviteId: await issue(client, [given, ...together], user.phone_e164, minted, invitedBy),
    };
  }, { pool: getPool() });
  if (written.status !== 'sent') return written;
  const { firebaseUid, ...sent } = written;
  await invalidateUserCache(userId, firebaseUid);
  await membershipAdded(tenantId, userId);
  return { ...sent, signInUrl: await joinUrl(minted.token) };
}

/** The refusal when the organisation may issue no more today, else null. Holds its invitations until the transaction ends. */
async function limitReached(client: PoolClient, tenantId: string): Promise<LimitReached | null> {
  await phoneIdentityRepository.lockTenantInvitations(client, tenantId);
  const { invitesPerDay } = phoneSignInRules();
  const { count, nextInSeconds } = await phoneIdentityRepository.countInvitationsInLastDay(client, tenantId);
  if (count < invitesPerDay) return null;
  phoneInviteLimitRefusalsTotal.inc();
  log.warn({ tenantId, invitesPerDay }, 'Invitation to a mobile number refused: the daily limit is reached');
  return { status: 'limit', retryAfterSeconds: nextInSeconds };
}

/** One invitation for all of `seats`, issued on the first (AX10). */
async function issue(
  client: PoolClient,
  seats: readonly MembershipRecord[],
  phone: string,
  minted: MintedInviteToken,
  invitedBy: string | null,
): Promise<string> {
  const seat = seats[0]!;
  const invite = await membershipInviteRepository.createSupersedingOutstanding({
    membership_id: seat.id,
    tenant_id: seat.tenant_id,
    phone_e164: phone,
    role: seat.role,
    token_hash: minted.tokenHash,
    expires_at: minted.expiresAt,
    invited_by: invitedBy,
  }, client);
  await phoneIdentityRepository.putSeatsUnderInvitation(client, seats.map((s) => s.id), invite.id);
  return invite.id;
}

/** The released person's Firebase account is the new owner's now: no cached row may still name them. */
async function afterRelease({ userId, firebaseUid, paused }: Released): Promise<void> {
  log.info({ userId }, 'A mobile number no longer in use was taken off its old person (MN14)');
  await afterSeatsPaused(paused, 'released');
  await invalidateUserCacheForRevocation(userId, firebaseUid);
}

/** The invitation stands whether or not its link can be built. */
async function joinUrl(token: string): Promise<string | null> {
  try {
    return await inviteSignInUrl('agent', token);
  } catch (err) {
    log.error({ err }, 'Could not build the join link of an invitation to a mobile number');
    return null;
  }
}
