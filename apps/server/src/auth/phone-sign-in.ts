import type { FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { signInNumberLast4 } from '@magick-agency/domain/sign-in-number';
import type { UserRecord } from '@magick-agency/db/models/user.model';
import { createChildLogger } from '@magick-agency/observability';
import { inviteClaimsTotal } from '@magick-agency/observability/metrics/platform';
import { resolvedUserAuditActor } from '../audit/platform/audit-actor.js';
import { platformAuditLogger } from '../audit/platform/audit-logger.js';
import {
  phoneIdentityRepository,
  type OpenPhoneInvitation,
  type PausedSeat,
} from '../db/repositories/phone-identity.repository.js';
import { membershipAdded } from '../rbac/membership-changed.js';
import type { DecodedFirebaseToken } from './firebase.js';
import { adoptFirebaseIdentity, isFirebaseUidCollision, PENDING_UID_PREFIX } from './firebase-identity.js';
import { phoneSignInRules } from './phone-sign-in-rules.js';
import { afterSeatsPaused, auditPausedSeats, pauseOverdueSeats } from './seat-pause.js';
import { provenPhoneNumber } from './session-phone.js';
import { sessionRefusal, staleProofRefusal, type SessionRefusal } from './session-rules.js';
import { invalidateUserCache } from './session.middleware.js';

/*
 * Signing in with a mobile number (docs/mobile-number-sign-in.md MN4, MN6, MN12, MN17): what
 * `POST /auth/session` and the claim of an invitation to a number do to the person. Both bind through
 * {@link bindProvenNumber}, so a seat is opened by one rule whichever door it came through.
 *
 * Each runs in one transaction that starts by locking the person's row. Two accepts at once queue
 * there: the first claims, and the second finds the row already its own with nothing left to claim,
 * so it is simply signed in.
 */

const log = createChildLogger({ component: 'phone-sign-in' });

interface Bound {
  status: 'bound';
  user: UserRecord;
  /** The uid the row carried before, for the cache. */
  previousUid: string;
  accepted: OpenPhoneInvitation[];
  paused: PausedSeat[];
  pauseCause: 'unused' | 'not_invited';
}

export type PhoneSignInResult =
  | Bound
  /** The sign-in is over by the server's own rules (SEC21–SEC24). */
  | { status: 'ended'; refusal: SessionRefusal }
  /** Never signed in, and invitations wait for an answer (MN6). Nothing was written. */
  | { status: 'invite_pending'; invitations: OpenPhoneInvitation[] }
  /** Never signed in, and no invitation is open any more. Nothing was written. */
  | { status: 'invite_expired' }
  /** Nobody here has this number (any more). */
  | { status: 'unknown' }
  /** The Firebase account belongs to somebody else here. Nothing was written. */
  | { status: 'identity_in_use' };

/**
 * A sign-in whose Firebase account is not on file yet but which just proved `number`: the person who
 * holds the number, or why not. `accept`: they accepted the invitations a first answer named.
 */
export async function signInByNumber(
  decoded: DecodedFirebaseToken,
  number: string,
  accept: boolean,
): Promise<PhoneSignInResult> {
  return bindInTransaction(async (client) => {
    const user = await phoneIdentityRepository.lockByNumber(client, number);
    return user ? bindProvenNumber(client, user, decoded, accept) : { status: 'unknown' };
  });
}

/**
 * The claim of an invitation to a number: the token named the person, and the caller checked that
 * this sign-in proved the invited `number`. Opening the link is accepting, so nothing is asked.
 */
export async function claimByNumber(
  decoded: DecodedFirebaseToken,
  number: string,
  userId: string,
): Promise<PhoneSignInResult> {
  return bindInTransaction(async (client) => {
    const user = await phoneIdentityRepository.lockById(client, userId);
    // Released since the invitation went out (MN14): the number is not theirs to open any more.
    if (user?.phone_e164 !== number) return { status: 'unknown' };
    return bindProvenNumber(client, user, decoded, true);
  });
}

async function bindInTransaction(
  work: (client: PoolClient) => Promise<PhoneSignInResult>,
): Promise<PhoneSignInResult> {
  try {
    return await withTransaction(work, { pool: getPool() });
  } catch (err) {
    if (isFirebaseUidCollision(err)) return { status: 'identity_in_use' };
    throw err;
  }
}

/**
 * Bind the sign-in to the locked `user`, whose number it proved. The one bind for a number.
 *
 * Unlike the claim of an emailed link it may open seats in several organisations at once: the proof
 * is of the number itself, as a verified address is on `POST /auth/session`, not of a link that one
 * organisation's supervisor could have opened. Only the token's uid is written to the row: an
 * address linked in Firebase would lift the agents-only rule (MN3) and the pause (MN12), and the name
 * and picture may be a former holder's (MN18).
 *
 * A Firebase account new to the person must have proved the number within the hour, and every older
 * sign-in on it ends: they may be a former holder's (MN18).
 */
async function bindProvenNumber(
  client: PoolClient,
  user: UserRecord,
  decoded: DecodedFirebaseToken,
  accept: boolean,
): Promise<PhoneSignInResult> {
  const refusal = sessionRefusal(decoded, user);
  if (refusal) return { status: 'ended', refusal };

  const firstSignIn = user.firebase_uid.startsWith(PENDING_UID_PREFIX);
  const open = await phoneIdentityRepository.openInvitations(client, user.id);
  if (firstSignIn && open.length === 0) return { status: 'invite_expired' };
  const newAccount = user.firebase_uid !== decoded.uid;
  const stale = newAccount ? staleProofRefusal(decoded) : null;
  if (stale) return { status: 'ended', refusal: stale };
  if (firstSignIn && !accept) return { status: 'invite_pending', invitations: open };

  const accepted = accept ? open : [];
  if (accepted.length > 0) {
    await phoneIdentityRepository.claimInvitations(client, accepted.map((i) => i.id), user.id);
  }
  // Before the proof is recorded: it would make a long gap look like none (MN12).
  const pauseCause = firstSignIn ? 'not_invited' : 'unused';
  let paused: PausedSeat[];
  if (firstSignIn) {
    paused = await phoneIdentityRepository.pauseSeatsNotInvited(client, user.id, accepted.map((i) => i.id));
    await auditPausedSeats(client, paused, pauseCause);
  } else {
    paused = await pauseOverdueSeats(client, phoneSignInRules().pauseAfterDays, user.id);
  }

  const bound = await adoptFirebaseIdentity(client, user.id, { uid: decoded.uid });
  if (newAccount) await phoneIdentityRepository.endSignInsBefore(client, user.id, decoded.auth_time!);
  await phoneIdentityRepository.recordProof(client, user.id, decoded.auth_time);
  return { status: 'bound', user: bound!, previousUid: user.firebase_uid, accepted, paused, pauseCause };
}

/**
 * A person already bound to this Firebase account and known by a number only signs in again: pause
 * what went unused (MN12), then record the proof, but only when the sign-in proved their OWN number
 * (MN17). False when the number was released meanwhile (MN14): the account is not theirs any more.
 *
 * `user` is the row as just read. Every reload and app start comes here, nearly always with a sign-in
 * already on record: a proof inside the pause period leaves no seat overdue, so nothing is locked.
 */
export async function refreshPhoneSignIn(user: UserRecord, decoded: DecodedFirebaseToken): Promise<boolean> {
  const { pauseAfterDays } = phoneSignInRules();
  const provedAt = new Date(user.phone_verified_at ?? 0).getTime();
  const onRecord = decoded.auth_time !== undefined && provedAt >= decoded.auth_time * 1000;
  if (onRecord && Date.now() - provedAt < pauseAfterDays * 86_400_000) return true;

  const paused = await withTransaction(async (client) => {
    const locked = await phoneIdentityRepository.lockById(client, user.id);
    if (locked?.firebase_uid !== decoded.uid) return null;
    const seats = await pauseOverdueSeats(client, pauseAfterDays, user.id);
    const proven = provenPhoneNumber(decoded);
    if (proven !== null && proven === locked.phone_e164) {
      await phoneIdentityRepository.recordProof(client, user.id, decoded.auth_time);
    }
    return seats;
  }, { pool: getPool() });
  if (paused === null) return false;
  await afterSeatsPaused(paused, 'unused');
  return true;
}

/** After a bind committed: the caches, one `user.invite_claimed` row per invitation, and the counts. */
export async function afterPhoneBind(request: FastifyRequest, bound: Bound): Promise<void> {
  const { user, accepted } = bound;
  await invalidateUserCache(user.id, bound.previousUid);
  // The account may have been somebody else's until their number was released (MN14).
  await invalidateUserCache(user.id, user.firebase_uid);
  await afterSeatsPaused(bound.paused, bound.pauseCause);
  for (const tenantId of new Set(accepted.map((i) => i.tenant_id))) await membershipAdded(tenantId, user.id);
  for (const invitation of accepted) {
    platformAuditLogger.log({
      tenant_id: invitation.tenant_id,
      ...(invitation.account_id ? { account_id: invitation.account_id } : {}),
      ...resolvedUserAuditActor(request, user.id),
      action: 'user.invite_claimed',
      resource_type: 'membership_invite',
      resource_id: invitation.id,
      details: {
        membership_id: invitation.membership_id,
        role: invitation.role,
        channel: 'phone',
        phone_last4: signInNumberLast4(user.phone_e164!),
      },
      ip_address: request.ip,
    });
    inviteClaimsTotal.inc({ result: 'claimed' });
  }
  log.info(
    { userId: user.id, accepted: accepted.length, paused: bound.paused.length },
    'Signed in with a mobile number',
  );
}
