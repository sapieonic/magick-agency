import { membershipRepository } from '@magick-agency/db/repositories/membership.repository';
import { tenantRepository } from '@magick-agency/db/repositories/tenant.repository';
import { buildAgencyAccountSettingsMap } from '../settings/agency-account-settings.js';
import { createChildLogger } from '@magick-agency/observability';
import type { MembershipRecord } from '@magick-agency/db/models/membership.model';
import type { TenantRecord } from '@magick-agency/db/models/tenant.model';
import type { AgencyAccountSettingsMap } from '@magick-agency/contracts/api/platform/settings';
import type { TenantAccessView } from '@magick-agency/contracts/api/platform/tenant-access';
import { accessMapFor, peekTenantAccessService } from '../tenant-access/index.js';

const log = createChildLogger({ component: 'session-payload' });

/**
 * The body `POST /auth/session` answers with, built in one place.
 *
 * ── Why it is a shared function and not three copies ────────────────────────
 * `POST /invites/:token/claim` must return **exactly** this shape, because the
 * whole point of that endpoint is that the SPA can reuse its existing
 * `SessionResponse` type unchanged: an invited agent finishes claiming and is
 * already signed in, with no second round trip to `/auth/session` and no second
 * response type to keep in step. A second transcription of the three lookups
 * plus the settings resolve is exactly how the two would drift — and the
 * drift would be invisible, because both endpoints would keep returning
 * well-formed JSON that merely disagreed about what a session contains.
 *
 * The three lookups are also not interchangeable with anything simpler.
 * `findAllByUserId` orders by `created_at DESC`, so `memberships[0]`, "the
 * primary context", means "the most recent membership" — a rule that lives here
 * rather than being re-derived at each call site.
 */
export interface SessionPayload {
  user: unknown;
  tenants: TenantRecord[];
  memberships: MembershipRecord[];
  /** Effective per-account settings, keyed by `account_id`. */
  settings: AgencyAccountSettingsMap;
  /**
   * The tenants of these memberships whose account is on hold, each in the user's audience there
   * (docs/tenant-access.md TA13, TA14); `{}` when every one is active.
   */
  access: Record<string, TenantAccessView>;
  is_new: false;
  /** Present when every seat left to the person is paused ({@link accessPaused}). */
  access_paused?: true;
}

/**
 * The session's `access` map, shared by `POST /auth/session`, the invite claim and `GET /auth/me`:
 * read from this process's tenant access cache, so it costs no query. No service (a unit test
 * that never booted it) is `{}`.
 */
export function buildAccessMap(memberships: readonly MembershipRecord[]): Record<string, TenantAccessView> {
  return accessMapFor(memberships, peekTenantAccessService());
}

/**
 * Resolve the effective per-account settings map for the caller, fail-open.
 *
 * The contract keys the map by `account_id` across EVERY account the active
 * memberships reach (decision Q3 (a)).
 *
 * A resolver/DB error must never break login — on throw we log and return an
 * empty map.
 *
 * The fail-open posture matters more on the claim path than on the login path,
 * and for a reason worth stating: a claim that threw here would have already
 * spent the invite and bound the identity, so the 500 would be reported for work
 * that succeeded, and the recipient's link would be gone.
 */
export async function resolveSettingsSafe(
  memberships: MembershipRecord[],
): Promise<AgencyAccountSettingsMap> {
  try {
    return await buildAgencyAccountSettingsMap(memberships);
  } catch (err) {
    log.warn({ err }, 'account settings resolve failed; sending empty map');
    return {};
  }
}

/**
 * `{ access_paused: true }` for a person who has no active seat but a paused one
 * (docs/mobile-number-sign-in.md MN12), else `{}`: the client then says so rather than "you are not
 * in any organisation". Only a person without an email address can have a paused seat, so nobody else
 * costs a query.
 */
async function accessPaused(
  user: object | null,
  userId: string,
  memberships: readonly MembershipRecord[],
): Promise<{ access_paused?: true }> {
  if (memberships.length > 0 || (user as { email?: string | null } | null)?.email !== null) return {};
  return await membershipRepository.hasPausedSeat(userId) ? { access_paused: true } : {};
}

/**
 * Assemble the session body for a user who already exists.
 *
 * `is_new` is hard-coded `false` and typed as the literal, which is deliberate:
 * every caller of this function is a path where the user was found or adopted,
 * never provisioned. `POST /auth/session` never provisions an unknown user (path
 * 4 answers `403 no_membership`), so no session body here is ever `is_new: true`.
 *
 * `user` is passed in rather than re-read, because the two callers hold
 * different rows at this point: the session path holds the row it just adopted,
 * and the claim path holds the row its transaction returned. Re-reading here
 * would add a query whose only effect could be to disagree with the write that
 * just committed.
 *
 * ── `findAllByUserId` is deliberately UNSCOPED, and filtering it would be the
 *    wrong fix for the right worry ──────────────────────────────────────────
 * It lists every active membership the row holds, in every tenant — which is
 * what a session IS, and what the tenant switcher renders. On the claim path
 * that once meant a token minted in one workspace could return a `tenant_owner`
 * membership in another, because `POST /users/invite` REUSES a `users` row
 * whenever the address is already known and a `pending_` stub can therefore be
 * several workspaces' pending invitee at once.
 *
 * The fix is at the BIND, not here: `AdoptIdentityOptions.confineStubToTenantId`
 * refuses to activate a stub carrying active memberships outside the invite's
 * tenant, so by the time this function runs the row is either confined to that
 * tenant or was ALREADY the claimant's own identity — in which case every
 * membership on it is genuinely theirs and narrowing the list would hide their
 * other workspaces from them on the one screen that exists to list them. A
 * tenant filter here would also have to be threaded through the session path,
 * which has no invite and no single tenant to filter to.
 */
export async function buildSessionPayload(
  user: object | null,
  userId: string,
): Promise<SessionPayload> {
  const memberships = await membershipRepository.findAllByUserId(userId);
  const tenants = await tenantRepository.listByUserId(userId);
  const settings = await resolveSettingsSafe(memberships);
  const person = await sessionPerson(user, userId, memberships);
  return { ...person, tenants, memberships, settings, access: buildAccessMap(memberships), is_new: false };
}

/**
 * The person as every session body carries them (`POST /auth/session`, the invite claim,
 * `GET /auth/me`): the row as {@link sessionUser} sends it, and whether every seat is paused.
 */
export async function sessionPerson(
  user: object | null,
  userId: string,
  memberships: readonly MembershipRecord[],
): Promise<{ user: object | null; access_paused?: true }> {
  const paused = await accessPaused(user, userId, memberships);
  return { user: user === null ? null : sessionUser(user, paused), ...paused };
}

/**
 * The columns of a `users` row that stay on the server: they are read with `SELECT *`, but no
 * client reads them and the contract's `User` does not carry them (docs/security.md SEC33).
 * `sessions_revoked_at` is when the person's sign-ins were last ended (SEC21): a session body
 * that echoed it would tell a client, and anything that logs its responses, when an admin
 * signed this person out. `phone_verified_at` and `phone_released_at` are the pause's and the
 * release's own bookkeeping (docs/mobile-number-sign-in.md MN12, MN14); `phone_e164` is the person's
 * sign-in and is sent.
 */
const SERVER_ONLY_USER_COLUMNS = ['sessions_revoked_at', 'phone_verified_at', 'phone_released_at'] as const;

/**
 * The user row as {@link sessionPerson} sends it: without {@link SERVER_ONLY_USER_COLUMNS}. A copy; the row passed in
 * is not changed (the middleware's `request.user` is read again later in the request).
 *
 * With every seat paused, the name and picture stay here too: whoever signed in may be the number's
 * new owner, and they are the old one's (docs/mobile-number-sign-in.md MN12, MN14).
 */
export function sessionUser<T extends object>(
  user: T,
  { access_paused: paused }: { access_paused?: true } = {},
): Omit<T, (typeof SERVER_ONLY_USER_COLUMNS)[number]> {
  const copy = { ...user, ...(paused ? { display_name: null, avatar_url: null } : {}) } as Record<string, unknown>;
  for (const column of SERVER_ONLY_USER_COLUMNS) delete copy[column];
  return copy as Omit<T, (typeof SERVER_ONLY_USER_COLUMNS)[number]>;
}
