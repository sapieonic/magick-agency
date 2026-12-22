import type { PoolClient } from 'pg';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { auditRepository } from '@magick-agency/db/repositories/platform/audit.repository';
import { createChildLogger } from '@magick-agency/observability';
import { seatsPausedTotal, type SeatPauseCause } from '@magick-agency/observability/metrics/platform';
import { SYSTEM_AUDIT_ACTOR } from '../audit/platform/audit-actor.js';
import type { PlatformCreateAuditLogInput } from '../audit/platform/audit-logger.js';
import { phoneIdentityRepository, type PausedSeat } from '../db/repositories/phone-identity.repository.js';
import { membershipRevoked } from '../rbac/membership-changed.js';
import { invalidateUserCacheForRevocation } from './session.middleware.js';

/*
 * The two halves every pause shares (docs/mobile-number-sign-in.md MN12), whoever does it: the hourly
 * job, a sign-in, an accept, a release. The audit rows go in the pause's own transaction; the caches
 * and the count follow the commit. Campaign staffing is left alone, so a resumed agent finds their
 * campaigns as they were.
 */

const log = createChildLogger({ component: 'seat-pause' });

/** One row per seat, by the system, in the transaction of the change it records. */
async function auditSeats(
  client: Pick<PoolClient, 'query'>,
  seats: readonly PausedSeat[],
  action: 'user.access_paused' | 'user.phone_released',
  detail: Record<string, unknown>,
): Promise<void> {
  if (seats.length === 0) return;
  await auditRepository.insertBatch(seats.map((seat) => ({
    tenant_id: seat.tenant_id,
    ...(seat.account_id ? { account_id: seat.account_id } : {}),
    ...SYSTEM_AUDIT_ACTOR,
    action,
    resource_type: 'membership',
    resource_id: seat.user_id,
    details: { user_id: seat.user_id, membership_id: seat.id, account_id: seat.account_id, ...detail },
  } satisfies PlatformCreateAuditLogInput)), client);
}

/** The pause of each seat. */
export const auditPausedSeats = (client: Pick<PoolClient, 'query'>, seats: readonly PausedSeat[], cause: SeatPauseCause) =>
  auditSeats(client, seats, 'user.access_paused', { cause });

/** The release of a number (MN14), for each seat the person still has. */
export const auditReleasedNumber = (client: Pick<PoolClient, 'query'>, seats: readonly PausedSeat[], phoneLast4: string) =>
  auditSeats(client, seats, 'user.phone_released', { phone_last4: phoneLast4 });

/**
 * After the commit: drop what still grants the paused people access, as Remove does (the cached
 * membership, whose subscribers end their listens and stations, and the cached user row), and count.
 * A cache that cannot be cleared is logged there and expires by itself.
 */
export async function afterSeatsPaused(seats: readonly PausedSeat[], cause: SeatPauseCause): Promise<void> {
  if (seats.length === 0) return;
  seatsPausedTotal.inc({ cause }, seats.length);
  const people = new Map(seats.map((s) => [s.user_id, s.firebase_uid]));
  const places = new Map(seats.map((s) => [`${s.tenant_id}:${s.user_id}`, s]));
  for (const seat of places.values()) await membershipRevoked(seat.tenant_id, seat.user_id);
  for (const [userId, uid] of people) await invalidateUserCacheForRevocation(userId, uid);
  log.info({ cause, seats: seats.length, people: people.size }, 'Paused seats of people who sign in with a mobile number');
}

/**
 * One run of the hourly job (MN12). It runs with the switch off too: people already signed in with a
 * number still can, so their seats must still be paused. Idempotent.
 */
export async function pauseUnusedSeats(pauseAfterDays: number): Promise<number> {
  const paused = await withTransaction(async (client) => {
    const seats = await phoneIdentityRepository.pauseUnusedSeats(client, pauseAfterDays);
    await auditPausedSeats(client, seats, 'unused');
    return seats;
  }, { pool: getPool() });
  await afterSeatsPaused(paused, 'unused');
  return paused.length;
}
