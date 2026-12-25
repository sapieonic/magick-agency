import type { PoolClient } from 'pg';
import type { MembershipRecord, MembershipRole } from '@magick-agency/db/models/membership.model';
import { endOldSignInsIfSeatless } from '@magick-agency/db/repositories/membership.repository';
import type { UserRecord } from '@magick-agency/db/models/user.model';
import { TURN_SEAT_ON_SQL } from '@magick-agency/db/utils/seat-status';
import { PENDING_UID_PREFIX, pendingStubUid, type Queryable } from '../../auth/firebase-identity.js';

/** A seat the pause just turned off, with the uid its person's cached row is keyed by. */
export interface PausedSeat {
  id: string;
  user_id: string;
  tenant_id: string;
  account_id: string | null;
  firebase_uid: string;
}

/** An invitation to a mobile number that can still be accepted. */
export interface OpenPhoneInvitation {
  id: string;
  membership_id: string;
  tenant_id: string;
  account_id: string | null;
  role: MembershipRole;
  tenant_name: string | null;
  inviter_name: string | null;
}

const OPEN = 'i.claimed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()';

/**
 * The SQL of a person known by a mobile number (docs/mobile-number-sign-in.md): the lock every act on
 * them takes, their open invitations, the pause, the proof and the release.
 *
 * Every method runs on the caller's client, inside its transaction. **The user row is locked first,
 * always** ({@link lockByNumber}, {@link lockById}): a sign-in, an accept, an invitation, a resume, a
 * removal and an access save all begin there, so two of them on one person queue and each decides on
 * what the other committed. No method here takes a role, a number or a tenant from a request.
 */
export class PhoneIdentityRepository {
  /**
   * The person who holds this number now, locked. It waits for a release (MN14) in progress and then
   * answers null, since the row no longer carries the number.
   */
  async lockByNumber(db: Queryable, e164: string): Promise<UserRecord | null> {
    const { rows } = await db.query<UserRecord>('SELECT * FROM users WHERE phone_e164 = $1 FOR UPDATE', [e164]);
    return rows[0] ?? null;
  }

  async lockById(db: Queryable, userId: string): Promise<UserRecord | null> {
    const { rows } = await db.query<UserRecord>('SELECT * FROM users WHERE id = $1 FOR UPDATE', [userId]);
    return rows[0] ?? null;
  }

  /** The person's invitations that can be accepted now, newest first: the seat must still stand. */
  async openInvitations(db: Queryable, userId: string): Promise<OpenPhoneInvitation[]> {
    const { rows } = await db.query<OpenPhoneInvitation>(
      `SELECT i.id, i.membership_id, i.tenant_id, m.account_id, i.role,
              t.name AS tenant_name, inviter.display_name AS inviter_name
         FROM users u
         JOIN memberships m ON m.user_id = u.id AND m.status = 'active'
         JOIN membership_invites i ON i.membership_id = m.id AND i.phone_e164 = u.phone_e164
         LEFT JOIN tenants t ON t.id = i.tenant_id
         LEFT JOIN users inviter ON inviter.id = i.invited_by
        WHERE u.id = $1 AND ${OPEN}
        ORDER BY i.created_at DESC, i.id`,
      [userId],
    );
    return rows;
  }

  async claimInvitations(db: Queryable, inviteIds: readonly string[], userId: string): Promise<void> {
    await db.query(
      `UPDATE membership_invites i SET claimed_at = now(), claimed_by_user_id = $2
        WHERE i.id = ANY($1::uuid[]) AND ${OPEN}`,
      [inviteIds, userId],
    );
    // Accepted: those organisations see the person's own name from now on (MN19).
    await db.query(
      `UPDATE memberships SET invited_name = NULL
        WHERE user_id = $2 AND invited_name IS NOT NULL
          AND tenant_id IN (SELECT tenant_id FROM membership_invites WHERE id = ANY($1::uuid[]))`,
      [inviteIds, userId],
    );
  }

  /** What the organisation calls the person until they accept (MN19), on every seat of theirs there. */
  async nameUntilAccepted(db: Queryable, userId: string, tenantId: string, name: string): Promise<void> {
    await db.query(
      'UPDATE memberships SET invited_name = $3 WHERE user_id = $1 AND tenant_id = $2',
      [userId, tenantId, name],
    );
  }

  /**
   * At a first sign-in, pause every seat that was not given with one of the accepted invitations
   * (MN6): it was offered to whoever had the number while its own invitation was open.
   */
  async pauseSeatsNotInvited(db: Queryable, userId: string, acceptedIds: readonly string[]): Promise<PausedSeat[]> {
    const { rows } = await db.query<PausedSeat>(
      `UPDATE memberships m SET status = 'inactive', paused_at = now()
         FROM users u
        WHERE u.id = m.user_id AND m.user_id = $1 AND m.status = 'active'
          AND COALESCE(m.phone_invite_id = ANY($2::uuid[]), false) = false
        RETURNING m.id, m.user_id, m.tenant_id, m.account_id, u.firebase_uid`,
      [userId, acceptedIds],
    );
    return rows;
  }

  /** The seats now come with this invitation, which may be issued on another of the person's (AX10). */
  async putSeatsUnderInvitation(db: Queryable, membershipIds: readonly string[], inviteId: string): Promise<void> {
    await db.query('UPDATE memberships SET phone_invite_id = $2 WHERE id = ANY($1::uuid[])', [membershipIds, inviteId]);
  }

  /**
   * Withdraw the invitations a new link for this seat takes the place of, when nobody has taken them
   * up: the one it came with, and one issued on it. Answers their ids: other seats may have come with them.
   */
  async withdrawInvitationsOf(db: Queryable, seat: MembershipRecord): Promise<string[]> {
    const { rows } = await db.query<{ id: string }>(
      `UPDATE membership_invites SET revoked_at = now()
        WHERE (id = $1::uuid OR membership_id = $2::uuid) AND claimed_at IS NULL AND revoked_at IS NULL
        RETURNING id`,
      [seat.phone_invite_id ?? null, seat.id],
    );
    return rows.map((r) => r.id);
  }

  /**
   * Pause the seats whose person has not proved their number for `pauseAfterDays` (MN12), counted
   * from the later of the last proof and the day the seat was turned back on or given. Only people
   * without an email address who have signed in at least once.
   *
   * With `userId`, one person's, whose row the caller holds: a seat locked by somebody else is waited
   * for, since the caller is about to record a new proof that would hide it. Without, everybody's
   * (the hourly job), in one statement: a person being signed in, or changed, right now is skipped
   * and seen by the next run. Running it twice pauses nothing more.
   */
  async pauseUnusedSeats(db: Queryable, pauseAfterDays: number, userId?: string): Promise<PausedSeat[]> {
    const { rows } = await db.query<PausedSeat>(
      `WITH unused AS (
         SELECT m.id, u.firebase_uid
           FROM users u
           JOIN memberships m ON m.user_id = u.id
          WHERE m.status = 'active'
            AND u.email IS NULL
            AND u.phone_verified_at IS NOT NULL
            AND GREATEST(u.phone_verified_at, m.resumed_at) < now() - make_interval(days => $1::int)
            AND ($2::uuid IS NULL OR u.id = $2::uuid)
          FOR UPDATE OF u, m ${userId === undefined ? 'SKIP LOCKED' : ''}
       )
       UPDATE memberships m SET status = 'inactive', paused_at = now()
         FROM unused
        WHERE m.id = unused.id
        RETURNING m.id, m.user_id, m.tenant_id, m.account_id, unused.firebase_uid`,
      [pauseAfterDays, userId ?? null],
    );
    return rows;
  }

  /**
   * Record that the person proved their number (MN12), as of `signedInAt` seconds (the token's
   * `auth_time`): a refreshed token still says how it was signed in, weeks later. It never moves back,
   * and a sign-in already on record, which every reload is, writes nothing.
   *
   * Only while a seat of theirs is active. Somebody whose every seat is paused may be the number's
   * new owner, and their sign-in must not vouch for the old one: the number would read as in use for
   * another whole period (MN14) and a new invitation would land on the old person.
   */
  async recordProof(db: Queryable, userId: string, signedInAt: number | undefined): Promise<void> {
    await db.query(
      `UPDATE users u
          SET phone_verified_at = LEAST(now(), to_timestamp($2::double precision))
        WHERE u.id = $1
          AND (u.phone_verified_at IS NULL OR u.phone_verified_at < LEAST(now(), to_timestamp($2::double precision)))
          AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.status = 'active')`,
      [userId, signedInAt ?? null],
    );
  }

  /**
   * End every sign-in of the person's that began before `signedInAt` seconds, the token's `auth_time`
   * (SEC23 refuses one at or before the recorded second). For a Firebase account just bound (MN18).
   */
  async endSignInsBefore(db: Queryable, userId: string, signedInAt: number): Promise<void> {
    await db.query(
      `UPDATE users
          SET sessions_revoked_at = GREATEST(sessions_revoked_at, to_timestamp($2::double precision - 1))
        WHERE id = $1`,
      [userId, signedInAt],
    );
  }

  /**
   * Whether the number still belongs to this person as far as an invitation by `tenantId` goes (MN14).
   *
   * A seat another organisation turned back on, or gave, holds the number for its whole period (MN13),
   * unless it came with an invitation nobody took up, which holds it only while it is open:
   * one withdrawn was not taken up either. A seat turned back on after a pause comes with none
   * (`phone_invite_id` NULL).
   */
  async isInUse(db: Queryable, userId: string, tenantId: string, pauseAfterDays: number): Promise<boolean> {
    const { rows } = await db.query<{ in_use: boolean }>(
      `SELECT (
           u.email IS NOT NULL
           OR COALESCE(u.phone_verified_at >= now() - make_interval(days => $3::int), false)
           OR EXISTS (
                SELECT 1 FROM memberships m JOIN membership_invites i ON i.membership_id = m.id
                 WHERE m.user_id = u.id AND m.status = 'active' AND i.phone_e164 = u.phone_e164 AND ${OPEN})
           OR (u.phone_verified_at IS NOT NULL AND EXISTS (
                SELECT 1 FROM memberships m
                 WHERE m.user_id = u.id AND m.status = 'active'
                   AND m.resumed_at >= now() - make_interval(days => $3::int)
                   AND NOT EXISTS (
                         SELECT 1 FROM membership_invites i
                          WHERE i.id = m.phone_invite_id AND i.claimed_at IS NULL)))
           OR EXISTS (
                SELECT 1 FROM memberships m
                 WHERE m.user_id = u.id AND m.tenant_id = $2 AND m.status <> 'revoked')
         ) AS in_use
         FROM users u WHERE u.id = $1`,
      [userId, tenantId, pauseAfterDays],
    );
    return rows[0]?.in_use ?? false;
  }

  /**
   * Take the number and its Firebase account off the person (MN14). Firebase gives one number one
   * account for as long as it exists, so the account must go with the number or the new owner would
   * sign in as the old person. Any seat they could still open is paused, so Team does not show them
   * as somebody who can work; one never signed in to is left as it is, an invitation nobody took up.
   *
   * `held`: every seat they still have, paused ones too, so each organisation's trail says the number
   * went.
   */
  async release(db: Queryable, user: UserRecord): Promise<{ paused: PausedSeat[]; held: PausedSeat[] }> {
    const { rows: held } = await db.query<PausedSeat>(
      `SELECT id, user_id, tenant_id, account_id, $2::text AS firebase_uid
         FROM memberships WHERE user_id = $1 AND status <> 'revoked' ORDER BY id`,
      [user.id, user.firebase_uid],
    );
    const paused = user.phone_verified_at
      ? (await db.query<PausedSeat>(
        `UPDATE memberships SET status = 'inactive', paused_at = now()
          WHERE user_id = $1 AND status = 'active'
          RETURNING id, user_id, tenant_id, account_id, $2::text AS firebase_uid`,
        [user.id, user.firebase_uid],
      )).rows
      : [];
    await db.query(
      `UPDATE users SET phone_e164 = NULL, phone_released_at = now(), firebase_uid = $2 WHERE id = $1`,
      [user.id, pendingStubUid()],
    );
    return { paused, held };
  }

  /**
   * One organisation's invitations to mobile numbers, one at a time (MN10): held to the end of the
   * transaction, so a count read under it cannot be passed by a concurrent invitation.
   */
  async lockTenantInvitations(db: Queryable, tenantId: string): Promise<void> {
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('phone_invitations'), hashtext($1::text))`, [tenantId]);
  }

  /**
   * How many invitations to numbers the organisation issued in the last 24 hours, new links included,
   * and in how many seconds the oldest of them stops counting.
   */
  async countInvitationsInLastDay(db: Queryable, tenantId: string): Promise<{ count: number; nextInSeconds: number }> {
    const { rows } = await db.query<{ count: number; next_in: number }>(
      `SELECT count(*)::int AS count,
              COALESCE(ceil(extract(epoch FROM min(created_at) + interval '24 hours' - now())), 0)::int AS next_in
         FROM membership_invites
        WHERE tenant_id = $1 AND phone_e164 IS NOT NULL AND created_at > now() - interval '24 hours'`,
      [tenantId],
    );
    return { count: rows[0]!.count, nextInSeconds: rows[0]!.next_in };
  }

  /** Every seat the person ever held in the tenant, locked. */
  async lockSeats(db: Queryable, userId: string, tenantId: string): Promise<MembershipRecord[]> {
    const { rows } = await db.query<MembershipRecord>(
      'SELECT * FROM memberships WHERE user_id = $1 AND tenant_id = $2 ORDER BY id FOR UPDATE',
      [userId, tenantId],
    );
    return rows;
  }

  /**
   * Give the person an agent seat in one account (null: organisation-wide): a new row, or the removed
   * or paused one turned back on, its leftover invitation withdrawn as every revival does.
   * It forgets the invitation it was given with: the caller puts under the new one the seats that
   * hang on it. `resumed_at` is set either way, so the seat has a full pause period of its own (MN12,
   * MN13), and a person who held no seat has their old sign-ins ended first (MN18).
   */
  async giveAgentSeat(
    db: Pick<PoolClient, 'query'>,
    seat: { userId: string; tenantId: string; accountId: string | null; invitedBy: string | null; existingId?: string },
  ): Promise<MembershipRecord> {
    await endOldSignInsIfSeatless(db, seat.userId);
    if (seat.existingId === undefined) {
      const { rows } = await db.query<MembershipRecord>(
        `INSERT INTO memberships (user_id, tenant_id, account_id, role, invited_by, resumed_at)
         VALUES ($1, $2, $3, 'agent', $4, now())
         RETURNING *`,
        [seat.userId, seat.tenantId, seat.accountId, seat.invitedBy],
      );
      return rows[0]!;
    }
    await db.query(
      `UPDATE membership_invites SET revoked_at = now()
        WHERE membership_id = $1 AND claimed_at IS NULL AND revoked_at IS NULL`,
      [seat.existingId],
    );
    const { rows } = await db.query<MembershipRecord>(
      `UPDATE memberships SET ${TURN_SEAT_ON_SQL}, role = 'agent' WHERE id = $1 RETURNING *`,
      [seat.existingId],
    );
    return rows[0]!;
  }
}

export const phoneIdentityRepository = new PhoneIdentityRepository();
