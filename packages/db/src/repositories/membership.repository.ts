import type { PoolClient } from 'pg';
import { getPool } from '../connection.js';
import { pausedSql, seatStatusSql, type SeatLookupOptions, TURN_SEAT_ON_SQL } from '../utils/seat-status.js';
import { withTransaction } from '../utils/transaction.js';
import { roleAllowsPhoneOnly } from '@magick-agency/contracts/rbac';
import type { MembershipRecord, CreateMembershipInput, MembershipRole } from '../models/membership.model.js';

/**
 * Outcome of a write guarded by {@link MembershipRepository.withLastOwnerGuard}.
 * `role_changed` means the membership was promoted or demoted between the
 * caller's RBAC check and the write, so that check no longer applies.
 * `email_required`: the person has no email address and the new role needs one
 * (docs/mobile-number-sign-in.md MN3).
 */
export type LastOwnerGuardResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'not_found' | 'role_changed' | 'last_owner' | 'email_required' };

/** A seat the route judged before {@link MembershipRepository.revokeSeatsGuardingLastOwner}: its id and the role it was judged on. */
export interface ExpectedSeat {
  id: string;
  role: MembershipRole;
}

/** What {@link MembershipRepository.revokeSeatsGuardingLastOwner} wrote. */
export interface RevokedSeats {
  /** The seats revoked, as they were before (their role and account). */
  removed: MembershipRecord[];
  /**
   * Set when the person was left with no active seat anywhere, so their sign-ins were revoked in
   * the same transaction (SEC21): their id, Firebase uid (for the cache eviction) and the instant.
   */
  sessionsRevoked: SignInsRevoked | null;
}

/** Runs inside a guarded write's transaction, after the write: what it writes commits or rolls back with it. */
export type InTransaction<A extends unknown[]> = (client: PoolClient, ...args: A) => Promise<void>;

/**
 * One seat a member should hold after {@link MembershipRepository.replaceAccess}:
 * `account_id` null is the organisation-wide seat.
 */
export interface AccessSeatInput {
  account_id: string | null;
  role: MembershipRole;
}

/** One seat as `<account or *>=<role>`: the key every access comparison uses. */
export function seatKey(seat: Pick<MembershipRecord, 'account_id' | 'role'>): string {
  return `${seat.account_id ?? '*'}=${seat.role}`;
}

/**
 * A member's active seats as one comparable string: `<account or *>=<role>`, sorted.
 * The route judges a change against the seats it read; {@link
 * MembershipRepository.replaceAccess} refuses when the locked rows no longer read the
 * same, so a judgement is never applied to seats it did not see.
 */
export function accessFingerprint(rows: ReadonlyArray<Pick<MembershipRecord, 'account_id' | 'role'>>): string {
  return rows
    .map(seatKey)
    .sort()
    .join(',');
}

export type ReplaceAccessResult =
  | {
    ok: true;
    before: MembershipRecord[];
    after: MembershipRecord[];
    /** Account ids (null = organisation-wide) whose seat was revoked. */
    removed: Array<string | null>;
    /**
     * Set when the write left the person no active seat in any organisation: their sign-ins were
     * revoked in the same transaction (`users.sessions_revoked_at`, SEC21, SEC33).
     */
    sessionsRevoked: SignInsRevoked | null;
  }
  | { ok: false; reason: 'not_member' | 'access_changed' | 'owner' | 'email_required' };

/** What {@link MembershipRepository.resumeSeats} did. */
export type ResumeSeatsResult =
  | { ok: true; seats: MembershipRecord[]; firebaseUid: string }
  /** `phone_released`: the number was taken off this person (MN14). */
  | { ok: false; reason: 'not_found' | 'role_changed' | 'phone_released' };

/** A person whose sign-ins a seat change revoked (SEC21): the user row's id, uid and the instant. */
export interface SignInsRevoked { id: string; firebase_uid: string; sessions_revoked_at: Date }

/**
 * Revoke a person's sign-ins when they hold no active seat in any organisation (SEC21, SEC33): the
 * one rule every seat change that can leave someone seatless applies, inside its own transaction,
 * after its seat writes (Remove, a super-admin's revoke, an access save). Null when they still
 * hold a seat somewhere.
 */
async function revokeSignInsIfSeatless(client: Pick<PoolClient, 'query'>, userId: string): Promise<SignInsRevoked | null> {
  const revoked = await client.query<SignInsRevoked>(
    `UPDATE users SET sessions_revoked_at = now()
      WHERE id = $1
        AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = $1 AND m.status = 'active')
      RETURNING id, firebase_uid, sessions_revoked_at`,
    [userId],
  );
  return revoked.rows[0] ?? null;
}

/**
 * Before a person known by a mobile number only gets a seat while holding none: end their sign-ins
 * older than an hour (docs/mobile-number-sign-in.md MN18). A removed or paused person's phone may still
 * be signed in with a number that has since gone to a colleague; the seat is for whoever can type a
 * code sent to it now. Inside the seat change's transaction; the caller drops the cached user row.
 */
export async function endOldSignInsIfSeatless(client: Pick<PoolClient, 'query'>, userId: string): Promise<void> {
  await client.query(
    `UPDATE users SET sessions_revoked_at = GREATEST(sessions_revoked_at, now() - interval '1 hour')
      WHERE id = $1 AND email IS NULL
        AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = $1 AND m.status = 'active')`,
    [userId],
  );
}

/**
 * After an access save for somebody invited by number who has never signed in: a seat the save gave,
 * or whose invitation it withdrew, comes with their outstanding invitation here, the longest open, so
 * accepting that one opens it (docs/mobile-number-sign-in.md MN6). A seat whose own invitation ran
 * out keeps it, and stays closed.
 */
async function putSeatsUnderOutstandingInvitation(
  client: Pick<PoolClient, 'query'>, tenantId: string, userId: string,
): Promise<void> {
  await client.query(
    `WITH outstanding AS (
       SELECT i.id, i.expires_at
         FROM membership_invites i JOIN memberships m ON m.id = i.membership_id
        WHERE m.user_id = $2 AND m.tenant_id = $1 AND m.status = 'active'
          AND i.phone_e164 IS NOT NULL AND i.claimed_at IS NULL AND i.revoked_at IS NULL)
     UPDATE memberships m
        SET phone_invite_id = (SELECT id FROM outstanding ORDER BY expires_at DESC, id LIMIT 1)
      WHERE m.user_id = $2 AND m.tenant_id = $1 AND m.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM outstanding o WHERE o.id = m.phone_invite_id)`,
    [tenantId, userId],
  );
}

/** Whether the person has an email address (MN3). Called inside a guarded write. */
async function hasEmail(client: Pick<PoolClient, 'query'>, userId: string): Promise<boolean> {
  const result = await client.query<{ has_email: boolean }>(
    `SELECT email IS NOT NULL AS has_email FROM users WHERE id = $1`,
    [userId],
  );
  return result.rows[0]?.has_email === true;
}

/**
 * Declared here rather than imported from a feature module, for the reason
 * `userRepository`'s identical constant gives: the DB layer does not depend
 * upward. See {@link MembershipRepository.findAnyByUsersAndTenant} for why this
 * layer needs it at all.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * The user fields `GET /tenants/:id/members` needs, plus the one it must never
 * serve.
 *
 * `firebase_uid` is here because `deriveMembershipInviteState` reads it,
 * and for no other reason. The ticket forbids putting it — or the
 * `pending_<uuid>` stub it may hold — on the wire, so the route names the four
 * fields it serves rather than spreading this object.
 */
export interface TenantMemberUser {
  id: string;
  /** `null` for a person who signs in with a mobile number only; {@link phone_e164} is then set. */
  email: string | null;
  phone_e164: string | null;
  display_name: string | null;
  avatar_url: string | null;
  firebase_uid: string;
}

/**
 * One active member of a tenant, with their identity row. Produced by
 * {@link MembershipRepository.findByTenantIdWithUser}.
 */
export interface TenantMemberWithUser {
  membership: MembershipRecord;
  /**
   * `null` when the member's `users` row is missing.
   *
   * Unreachable while `memberships.user_id` stays `NOT NULL REFERENCES
   * users(id) ON DELETE CASCADE` — a membership cannot outlive
   * its user. The LEFT JOIN and this arm are what keep a relaxed FK from
   * silently dropping a member off their own tenant's Team page rather than
   * showing them with no identity; the route has always carried the shape.
   */
  user: TenantMemberUser | null;
}

/**
 * The raw joined row, before it is split into {@link TenantMemberWithUser}.
 *
 * The user columns are aliased `u_*` rather than left bare so `m.*` can stay a
 * wildcard: `id`, `status`, `created_at` and `updated_at` all exist on both
 * sides of the join, and the membership half is what the response spreads
 * verbatim. The prefix is short and deliberately unlike anything in
 * `memberships`, since a future column of the same name there would shadow it
 * silently.
 */
type TenantMemberRow = MembershipRecord & {
  u_id: string | null;
  u_email: string | null;
  u_phone_e164: string | null;
  u_display_name: string | null;
  u_avatar_url: string | null;
  u_firebase_uid: string | null;
};

export class MembershipRepository {
  async create(
    input: CreateMembershipInput,
    options: { requireProvenEmail?: string } = {},
  ): Promise<MembershipRecord | null> {
    const pool = getPool();

    /**
     * ── `requireProvenEmail` is a RACE guard, not a second permission check ──
     * The by-address reuse paths resolve a typed-in address to a row and then
     * attach authority to it, and those are two statements. In between, a
     * concurrent `POST /invites/:token/claim` can bind an identity to that very
     * row — so the predicate held when the row was READ and not when it was
     * USED, and the membership lands on a row that is now somebody else's. That
     * is the original takeover reached through an interleaving rather than
     * through a missing check.
     *
     * The CTE closes it by doing both in ONE statement: `FOR UPDATE` blocks
     * while a concurrent bind is in flight and, when it unblocks, Postgres
     * re-evaluates the qual against the NEW row version — a row the claim just
     * changed no longer matches, the CTE yields nothing, and the INSERT writes
     * nothing rather than writing onto it. A zero-row result is therefore
     * "somebody bound this address while we were deciding", which the caller
     * answers the same way it answers finding the row already unusable.
     *
     * ── The option is the ADDRESS, and a flag-only recheck missed half of it ──
     * The value is the address the caller resolved this row BY, and the guard
     * asserts the row still keys under it. Rechecking `email_unverified` alone
     * covered only the UNVERIFIED claim, and the claim path deliberately
     * accepts a verified address that differs from the invited one: that arm
     * takes `adoptEmail`'s proven branch, which REWRITES `users.email` to the
     * claimant's own address and sets the flag to `false`. So the row the
     * invite resolved as `victim@corp.test` could become the claimant's,
     * keyed under the claimant's address, with the flag clear — and a
     * flag-only CTE saw nothing wrong and attached the membership to it. The
     * follow-up re-read never ran, because the INSERT succeeded.
     *
     * Equality rather than `lower(btrim(...))` deliberately: this must be the
     * SAME comparison `resolveByProvenEmail` used to pick the row, or the guard
     * can pass on a row that lookup would never have returned.
     *
     * Off by default: every other caller either creates its own user row in the
     * same breath or is not address-keyed at all, and a lock nobody needs is a
     * lock somebody eventually waits behind.
     */
    if (options.requireProvenEmail !== undefined) {
      const guarded = await pool.query<MembershipRecord>(
        `WITH proven AS (
           SELECT id FROM users
            WHERE id = $1
              AND email = $6
              AND email_unverified = false
            FOR UPDATE
         )
         INSERT INTO memberships (user_id, tenant_id, account_id, role, invited_by)
         SELECT $1, $2, $3, $4, $5 FROM proven
         RETURNING *`,
        [
          input.user_id,
          input.tenant_id,
          input.account_id || null,
          input.role,
          input.invited_by || null,
          options.requireProvenEmail,
        ],
      );
      return guarded.rows[0] || null;
    }

    const result = await pool.query<MembershipRecord>(
      `INSERT INTO memberships (user_id, tenant_id, account_id, role, invited_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [input.user_id, input.tenant_id, input.account_id || null, input.role, input.invited_by || null],
    );
    return result.rows[0]!;
  }

  /**
   * One membership by id, scoped to a tenant.
   *
   * ── There is deliberately no unscoped `findById` sibling ───────────────────
   * `accountRepository` keeps one, for the super-admin tree and the name
   * resolver. Nothing here needs one, and adding it would be an invitation to
   * fetch-then-check. The boundary belongs in the same statement as the lookup —
   * the tenancy rule (boundary and lookup in one statement), and the reason `accountRepository.findByIdInTenant`
   * exists at all: a fetch-then-compare is a read and a check that can disagree,
   * and it materialises a foreign tenant's row into this process before refusing
   * it, after which the next reader adds a log line or an error message over a
   * row that was never theirs to see.
   *
   * Both callers take a `membership_id` from an untrusted place. `POST
   * /invites/resend` takes it from a request body; `POST /invites/:token/claim`
   * takes it from an invite row and pairs it with that row's OWN `tenant_id`, so
   * a membership that had somehow been re-pointed cannot carry a claim across a
   * tenant boundary. Both answer 404 on a miss, so a foreign id and a
   * nonexistent one stay indistinguishable — structurally, since both are one
   * `null` here and there is no second branch that could drift.
   *
   * `status = 'active'` matches the other lookups on this repository, and on the
   * claim path it is load-bearing rather than conventional: offboarding
   * (`DELETE /users/:id/membership`) sets `status = 'revoked'` and touches
   * nothing in `membership_invites`, so this predicate is the only thing that
   * stops an outstanding invitation from binding an identity to a membership
   * that no longer grants anything.
   *
   * `includePaused` is for the acts that work on a paused seat: a new link, a removal (MN13).
   */
  async findByIdInTenant(id: string, tenantId: string, options: SeatLookupOptions = {}): Promise<MembershipRecord | null> {
    const pool = getPool();
    const result = await pool.query<MembershipRecord>(
      `SELECT * FROM memberships WHERE id = $1 AND tenant_id = $2 AND ${seatStatusSql(options)}`,
      [id, tenantId],
    );
    return result.rows[0] || null;
  }

  /** `includePaused` is for managing the person (Remove, resume); every "may they do this" leaves it out. */
  async findByUserAndTenant(userId: string, tenantId: string, options: SeatLookupOptions = {}): Promise<MembershipRecord[]> {
    const pool = getPool();
    const result = await pool.query<MembershipRecord>(
      // Ordered so "the first row" means something. `tenantContextMiddleware`
      // falls back to one of these when no X-Account-Id is sent, and without an
      // ORDER BY that choice was heap order — a user holding two account-scoped
      // memberships could resolve to a different account from one request (or
      // one cache refresh) to the next. `selectMembership` re-applies the same
      // order in code, because arrays already sitting in the membership cache
      // predate this clause.
      `SELECT * FROM memberships
        WHERE user_id = $1 AND tenant_id = $2 AND ${seatStatusSql(options)}
        ORDER BY created_at ASC, id ASC`,
      [userId, tenantId],
    );
    return result.rows;
  }

  /**
   * Every membership this user has EVER held in this tenant — `revoked` and
   * `inactive` rows included.
   *
   * ── Why the status-filtered sibling is the wrong lookup for a HISTORY read ──
   * {@link findByUserAndTenant} answers "what may this person do here", so it
   * filters `status = 'active'` and every authorization caller wants that. The
   * supervisory agent-record routes ask a different question — "was this person
   * ever one of ours" — and offboarding sets `status = 'revoked'`. Asked through
   * the active-only lookup, a departed agent's record therefore answered *"That
   * user is not a member of this workspace"*, which is precisely the dispute case
   * the surface is justified by: the numbers are read AFTER somebody leaves, not
   * while they are still on the roster.
   *
   * ── It is still a TENANT boundary, not an absence of one ───────────────────
   * The `tenant_id` predicate is in the same statement as the read (the tenancy rule),
   * so a user who was never in this tenant still
   * resolves to nothing and the caller still answers 404. What is dropped is the
   * status filter and nothing else — the same deliberate choice, for the same
   * reason and in the same words, as `userRepository.findDisplayNamesInTenant`:
   * *a revoked membership still means this person was legitimately in this
   * tenant, and the predicate exists to stop reads crossing a tenant boundary,
   * which a revoked membership does not do.*
   *
   * A SECOND method rather than a flag on the first, following the precedent
   * `agencyCampaignAgentRepository.listAllForUser` sets over `listActiveForUser`:
   * every existing caller of the active-only lookup is an authorization decision
   * and would be WRONG with more rows, so the distinction belongs in the name
   * rather than one wrong argument away.
   */
  async findAnyByUserAndTenant(userId: string, tenantId: string): Promise<MembershipRecord[]> {
    const pool = getPool();
    const result = await pool.query<MembershipRecord>(
      `SELECT * FROM memberships WHERE user_id = $1 AND tenant_id = $2`,
      [userId, tenantId],
    );
    return result.rows;
  }

  /**
   * The SET form of {@link findAnyByUserAndTenant} — every membership, of every
   * status, that any of these users has ever held in this tenant. One query for a
   * whole page of ids.
   *
   * ── Why a set-shaped sibling exists at all ─────────────────────────────────
   * The supervisory ROSTER read (`GET /proxy/agency/agents/stats`) gets its rows
   * from the dialer runtime, which has no user table and therefore returns **every** agent who
   * dialled in the window — including one whose membership has since been
   * revoked, because it cannot know (`agency_agent_sessions.agent_user_id`
   * has no FK). The public API layer decides which of those rows survive, and that decision
   * needs the status of up to `limit` (200) memberships at once. Asked through
   * {@link findAnyByUserAndTenant} it would be one query per row — the "no
   * per-item loops over I/O" rule, and the same N+1
   * `userRepository.findDisplayNamesInTenant` was introduced to avoid.
   *
   * ── Status is RETURNED, not filtered ──────────────────────────────────────
   * The caller needs all three answers apart: `active` (a current member),
   * `revoked`/`inactive` (departed — a row to drop or keep depending on
   * `include_inactive`), and **no row at all** (never in this tenant — a row that
   * must not be shown under any flag). A status predicate here would collapse the
   * last two into one, which is precisely the distinction the filter is made of.
   * Same reasoning as {@link findAnyByUserAndTenant}, one cardinality up.
   *
   * ── Still a tenant boundary, and non-UUIDs never reach the cast ────────────
   * `tenant_id` is in the same statement as the read (the tenancy rule), so a user who was never in this tenant resolves to nothing here and
   * the caller drops their row. The ids come from the dialer runtime's response body, where
   * `agent_user_id` is an opaque string with no FK behind it — so a malformed one
   * is reachable, and it would raise Postgres `22P02` from inside
   * `= ANY($1::uuid[])`, which `errorMaskHook` turns into "contact support". They
   * are filtered in JS instead, exactly as `userRepository.findDisplayNamesInTenant`
   * does, and the caller then sees them as "no membership row" — which is the
   * truth about an id that cannot be a user id.
   */
  async findAnyByUsersAndTenant(
    userIds: readonly string[],
    tenantId: string,
  ): Promise<MembershipRecord[]> {
    const candidates = [...new Set(userIds)].filter(isUuid);
    if (candidates.length === 0 || !isUuid(tenantId)) return [];

    const pool = getPool();
    const result = await pool.query<MembershipRecord>(
      `SELECT * FROM memberships WHERE user_id = ANY($1::uuid[]) AND tenant_id = $2::uuid`,
      [candidates, tenantId],
    );
    return result.rows;
  }

  async findByTenantId(tenantId: string): Promise<MembershipRecord[]> {
    const pool = getPool();
    const result = await pool.query<MembershipRecord>(
      `SELECT * FROM memberships WHERE tenant_id = $1 AND status = 'active' ORDER BY created_at DESC`,
      [tenantId],
    );
    return result.rows;
  }


  /**
   * The tenant's active members joined to their `users` rows — in ONE statement.
   *
   * ── Why this is a second method rather than a flag on {@link findByTenantId} ─
   * It is a genuinely different query — `LEFT JOIN users` — answering the
   * narrower question `GET /tenants/:id/members` asks, and a flag would put that
   * decision one wrong argument away from every caller of the plain lookup. Same
   * reasoning {@link findAnyByUserAndTenant} gives for being a second method.
   *
   * Worth knowing rather than assuming: `GET /tenants/:id/members` was
   * {@link findByTenantId}'s only production caller, so that method is now
   * reached from its own repository test alone. It is deliberately left in place
   * — removing an exported repository method is a separate change from this one
   * — but do not read its continued existence as evidence that something needs
   * the unjoined shape.
   *
   * ── It closes an N+1 ──────────────────────────────────────────────────────
   * The route used to do `Promise.all(memberships.map(m => userRepository
   * .findById(m.user_id)))` — one round trip per member, on a page a supervisor
   * opens to look at their whole floor. It collapses into the join here; see the
   * "no per-item loops over I/O" rule.
   *
   * ── What is preserved exactly ─────────────────────────────────────────────
   * `status = 'active'` and `ORDER BY created_at DESC` are the filter and the
   * ordering `findByTenantId` has always applied, and — when `accountId` is
   * omitted — the response is the same list in the same order. `m.*` rather than an enumerated column list, so a
   * future `memberships` column keeps reaching the response body — the handler
   * spreads this row verbatim.
   *
   * The `ORDER BY` is qualified `m.created_at` because that is what this method
   * means, not because an unqualified one would fail: `ORDER BY` resolves
   * against OUTPUT column names first, and the select list exposes exactly one
   * `created_at` (the membership's, via `m.*`), so `ORDER BY created_at` runs
   * today. It becomes genuinely ambiguous the moment somebody adds `u.created_at`
   * or `u.*` to the select list — which is precisely why it is qualified now.
   *
   * ── `firebase_uid` comes back, and must not go out ────────────────────────
   * It is here for one consumer, `deriveMembershipInviteState`, and for nothing
   * else. The route names the four user fields it serves rather than spreading
   * this object, so the uid — stub or real — cannot reach the browser by
   * omission.
   *
   * ── `accountId` confines the roster to ONE account ────────────────────────
   * Passed by the route when the CALLER's own membership is account-scoped.
   * Without it an account-scoped `viewer` of account A (`tenant.read` floors at
   * `viewer`) received every active member of the tenant — sibling accounts'
   * emails, display names, roles and `account_id`s — the same enumeration
   * `GET /accounts` was already confined against. The predicate is an
   * EQUALITY, not `IS NULL OR =`: tenant-wide members (`account_id IS NULL`)
   * are deliberately NOT served to an account-scoped caller, matching
   * `dncRepository.deleteById`'s and `closeAllForUser`'s scoped branches and
   * `user.routes.ts`, where an account-scoped admin cannot manage a
   * tenant-level row either. `NULL = $2` is never true in SQL, so this needs
   * no extra clause. Omitted (a tenant-wide caller) ⇒ the whole roster,
   * exactly as before.
   *
   * `includePaused` adds the paused seats (docs/mobile-number-sign-in.md MN12), for the Team page.
   */
  async findByTenantIdWithUser(
    tenantId: string,
    accountId?: string,
    options: SeatLookupOptions = {},
  ): Promise<TenantMemberWithUser[]> {
    const pool = getPool();
    const params: string[] = [tenantId];
    let accountClause = '';
    if (accountId !== undefined) {
      params.push(accountId);
      accountClause = ' AND m.account_id = $2';
    }
    const result = await pool.query<TenantMemberRow>(
      `SELECT
         m.*,
         u.id           AS u_id,
         u.email        AS u_email,
         u.phone_e164   AS u_phone_e164,
         COALESCE(m.invited_name, u.display_name) AS u_display_name,
         CASE WHEN m.invited_name IS NULL THEN u.avatar_url END AS u_avatar_url,
         u.firebase_uid AS u_firebase_uid
       FROM memberships m
       LEFT JOIN users u ON u.id = m.user_id
       WHERE m.tenant_id = $1 AND ${seatStatusSql(options, 'm.')}${accountClause}
       ORDER BY m.created_at DESC`,
      params,
    );

    return result.rows.map((row) => {
      const {
        u_id,
        u_email,
        u_phone_e164,
        u_display_name,
        u_avatar_url,
        u_firebase_uid,
        ...membership
      } = row;

      return {
        membership,
        // `u_id` is NULL for exactly one reason — the LEFT JOIN found no user
        // row — so it is what decides the null arm, never `u_email`, which a
        // present row could in principle carry empty.
        user:
          u_id === null
            ? null
            : {
              id: u_id,
              email: u_email,
              phone_e164: u_phone_e164,
              display_name: u_display_name!,
              avatar_url: u_avatar_url!,
              firebase_uid: u_firebase_uid!,
            },
      };
    });
  }

  async findByAccountId(accountId: string): Promise<MembershipRecord[]> {
    const pool = getPool();
    const result = await pool.query<MembershipRecord>(
      `SELECT * FROM memberships WHERE account_id = $1 AND status = 'active' ORDER BY created_at DESC`,
      [accountId],
    );
    return result.rows;
  }

  /**
   * Whether the person holds an active seat outside a caller's reach (SEC22a): in another
   * organisation, or, when `accountId` is set (an account-scoped caller), in this organisation
   * outside that account (an organisation-wide seat included). `client` joins the caller's
   * transaction.
   */
  async hasActiveSeatOutside(
    userId: string, tenantId: string, accountId: string | null, client?: Pick<PoolClient, 'query'>,
  ): Promise<boolean> {
    const result = await (client ?? getPool()).query<{ outside: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM memberships
          WHERE user_id = $1 AND status = 'active'
            AND (tenant_id <> $2::uuid OR ($3::uuid IS NOT NULL AND account_id IS DISTINCT FROM $3::uuid))
       ) AS outside`,
      [userId, tenantId, accountId],
    );
    return result.rows[0]?.outside ?? false;
  }

  async findAllByUserId(userId: string): Promise<MembershipRecord[]> {
    const pool = getPool();
    const result = await pool.query<MembershipRecord>(
      `SELECT * FROM memberships WHERE user_id = $1 AND status = 'active' ORDER BY created_at DESC`,
      [userId],
    );
    return result.rows;
  }

  /**
   * Flip a leftover `revoked`/`inactive` membership back to `active` with a
   * new role.
   *
   * Offboarding (`DELETE /users/:id/membership`) sets `status = 'revoked'`
   * rather than deleting the row, and tenant delete sets `'inactive'`. Unique
   * indexes still apply (`UNIQUE(user_id, tenant_id, account_id)` and
   * `idx_memberships_user_tenant_level` for `account_id IS NULL`), so a
   * subsequent INSERT of the same user+tenant is Postgres 23505, which
   * `errorMaskHook` rewrites into a generic duplicate-key 500.
   *
   * `status <> 'active'` is the predicate rather than an enumerated pair so an
   * already-active row is a miss (the caller 409s on that path itself) and a
   * concurrent reactivate of the same leftover still returns a row only to the
   * first writer.
   */
  async reactivateWithRole(
    id: string,
    role: MembershipRole,
    tenantId: string,
    options: { requireProvenEmail?: string } = {},
  ): Promise<MembershipRecord | null> {
    const pool = getPool();
    const client = await pool.connect();
    let rollbackFailed = false;
    try {
      await client.query('BEGIN');

      /**
       * The same race guard {@link create} carries, and it is needed here for
       * the same reason: reactivating a leftover membership attaches authority
       * to a user row that a concurrent invite claim may be rebinding right
       * now. Inside this transaction, so the lock is held until the reactivate
       * commits; a row that changed hands in the meantime yields no lock row
       * and the reactivate is abandoned rather than landing on a trap.
       *
       * Both halves of the predicate matter, for the reason {@link create}
       * spells out: the address, because a VERIFIED mismatched claim rewrites
       * `users.email` and leaves the flag clear, and the flag, because an
       * unverified one leaves the address alone and sets it.
       */
      if (options.requireProvenEmail !== undefined) {
        const proven = await client.query(
          `SELECT u.id
             FROM users u
             JOIN memberships m ON m.user_id = u.id
            WHERE m.id = $1
              AND u.email = $2
              AND u.email_unverified = false
            FOR UPDATE OF u`,
          [id, options.requireProvenEmail],
        );
        if (!proven.rows[0]) {
          await client.query('ROLLBACK');
          return null;
        }
      }

      const result = await client.query<MembershipRecord>(
        `UPDATE memberships
            SET status = 'active', role = $1, paused_at = NULL
          WHERE id = $2 AND tenant_id = $3 AND status <> 'active'
          RETURNING *`,
        [role, id, tenantId],
      );
      const membership = result.rows[0];
      if (!membership) {
        await client.query('ROLLBACK');
        return null;
      }

      // Same statement as the reactivate. Claim treats a non-active membership
      // as revoked, so committing the role flip first would make a leftover
      // unclaimed token valid again until a later revoke — and non-agent
      // invites never write a replacement row that would supersede it.
      await client.query(
        `UPDATE membership_invites
            SET revoked_at = NOW()
          WHERE membership_id = $1
            AND tenant_id = $2
            AND claimed_at IS NULL
            AND revoked_at IS NULL`,
        [id, tenantId],
      );

      await client.query('COMMIT');
      return membership;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        rollbackFailed = true;
      }
      throw err;
    } finally {
      client.release(rollbackFailed ? true : undefined);
    }
  }

  /**
   * Unguarded role write. NOT for the tenant-facing routes — `PUT /users/:id/role`
   * must use {@link updateRoleGuardingLastOwner}, which makes the last-owner
   * check and the write one transaction. Pairing this with a separate
   * `countByTenantAndRole` read is the race that guard exists to close.
   */
  async updateRole(id: string, role: MembershipRole): Promise<MembershipRecord | null> {
    const pool = getPool();
    const result = await pool.query<MembershipRecord>(
      `UPDATE memberships SET role = $1 WHERE id = $2 RETURNING *`,
      [role, id],
    );
    return result.rows[0] || null;
  }

  /**
   * Unguarded revoke. NOT for the tenant-facing routes — see
   * {@link removeGuardingLastOwner}, and the note on {@link updateRole}.
   */
  async remove(id: string): Promise<boolean> {
    const pool = getPool();
    const result = await pool.query(
      `UPDATE memberships SET status = 'revoked' WHERE id = $1 AND status = 'active'`,
      [id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Demote or revoke a membership under a lock that makes the last-owner check
   * and the write ONE decision.
   *
   * The routes used to read the owner count and then write, which is two
   * statements and two snapshots: with two owners, a concurrent demotion of
   * each both read `count = 2`, both pass the guard, and the tenant is left
   * with zero owners. That is not a transient state — `updateRoleSchema` and
   * `inviteUserSchema` both exclude `tenant_owner`, so no customer-facing route
   * can put one back. It needs a super admin or a manual UPDATE.
   *
   * A single conditional UPDATE with a counting subquery does NOT fix it
   * (under READ COMMITTED both statements' subqueries still see the pre-image),
   * and having each statement lock its own target first deadlocks when two
   * owners are demoted at once. So: lock EVERY active owner row in the tenant
   * FIRST, in a fixed order, before reading anything. Two callers then queue,
   * and the second re-evaluates `role = 'tenant_owner'` against the first's
   * committed row (READ COMMITTED re-checks the predicate on a row it waited
   * for), sees one owner left, and refuses.
   *
   * `expectedRole` makes the whole thing a compare-and-swap: the caller checked
   * `canManageExistingRole` against the role it read outside this transaction,
   * so if the target has been promoted since, that check is stale and the write
   * must not land on the strength of it.
   *
   * Locking the owner rows on every role change serialises role changes per
   * tenant. They are rare admin operations; the last owner is not recoverable.
   */
  private async withLastOwnerGuard<T>(
    membershipId: string,
    tenantId: string,
    expectedRole: MembershipRole,
    write: (client: PoolClient, target: MembershipRecord) => Promise<T>,
    newRole?: MembershipRole,
  ): Promise<LastOwnerGuardResult<T>> {
    const pool = getPool();
    const client = await pool.connect();
    // Set when ROLLBACK itself fails; such a client may still hold an open
    // transaction, so it is destroyed rather than returned to the pool.
    let rollbackFailed = false;
    try {
      await client.query('BEGIN');

      // Every owner, locked, before the target is even read — see above. The
      // `ORDER BY id` is what keeps two concurrent callers from each holding
      // half the set and waiting on the other.
      const owners = await client.query<{ id: string }>(
        `SELECT id FROM memberships
          WHERE tenant_id = $1 AND role = 'tenant_owner' AND status = 'active'
          ORDER BY id
          FOR UPDATE`,
        [tenantId],
      );

      const found = await client.query<MembershipRecord>(
        `SELECT * FROM memberships
          WHERE id = $1 AND tenant_id = $2 AND status = 'active'
          FOR UPDATE`,
        [membershipId, tenantId],
      );
      const target = found.rows[0];

      if (!target) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'not_found' };
      }
      if (target.role !== expectedRole) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'role_changed' };
      }
      if (target.role === 'tenant_owner' && (owners.rowCount ?? 0) <= 1) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'last_owner' };
      }
      // MN3. No lock on the user row is needed: an address is never taken away from a person.
      if (newRole !== undefined && !roleAllowsPhoneOnly(newRole) && !(await hasEmail(client, target.user_id))) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'email_required' };
      }

      const value = await write(client, target);
      await client.query('COMMIT');
      return { ok: true, value };
    } catch (err) {
      // Guarded for the same reason as `agencyCampaignAgentRepository.assign`:
      // an unguarded ROLLBACK would replace the original error with its own and
      // still hand a possibly-open transaction back to the pool.
      try {
        await client.query('ROLLBACK');
      } catch {
        rollbackFailed = true;
      }
      throw err;
    } finally {
      client.release(rollbackFailed ? true : undefined);
    }
  }

  /**
   * Demote a membership, refusing to leave the tenant with no owner. `afterWrite` (the route's
   * audit row, SEC27) runs in the same transaction, with the row before and after.
   *
   * A person without an email address may only be an agent (docs/mobile-number-sign-in.md MN3), so
   * any other role is refused `email_required` here, for every route that changes a role.
   */
  async updateRoleGuardingLastOwner(
    membershipId: string,
    tenantId: string,
    expectedRole: MembershipRole,
    role: MembershipRole,
    afterWrite?: InTransaction<[before: MembershipRecord, after: MembershipRecord]>,
  ): Promise<LastOwnerGuardResult<MembershipRecord>> {
    return this.withLastOwnerGuard(membershipId, tenantId, expectedRole, async (client, target) => {
      const result = await client.query<MembershipRecord>(
        `UPDATE memberships SET role = $1 WHERE id = $2 RETURNING *`,
        [role, target.id],
      );
      const after = result.rows[0]!;
      if (afterWrite) await afterWrite(client, target, after);
      return after;
    }, role);
  }

  /**
   * Revoke several of one person's seats in a tenant at once, refusing to leave the tenant with no
   * owner (SEC25, `DELETE /users/:id/membership`).
   *
   * One transaction: the person's user row first (as `replaceAccess` and an invite lock it), then
   * the same locking as {@link withLastOwnerGuard}: every active owner row of the tenant (in id
   * order, so two removals queue rather than deadlock), then the seats named, in id order. Then, against the locked rows:
   *  - none of the named seats is still held (active, or paused: MN12): `not_found` (removed meanwhile);
   *  - some are gone or any role differs from the one the route judged (`expected`): `role_changed`,
   *    since the route's "can the caller manage every one of these seats" was made on a stale read;
   *  - the seats include owner rows and revoking them leaves no active owner: `last_owner`.
   * Otherwise each is set `revoked` (rows are never deleted), `afterWrite` runs (the route's audit
   * rows, so they commit or roll back with the removal), and, when the person is left with no active
   * seat in any organisation, their sign-ins are revoked (`users.sessions_revoked_at`, SEC21).
   *
   * A seat of the person's that the route did not name (one in another account, for an
   * account-scoped caller) is not touched, and `expected` does not need to list it.
   */
  async revokeSeatsGuardingLastOwner(
    tenantId: string,
    userId: string,
    expected: readonly ExpectedSeat[],
    afterWrite?: InTransaction<[removed: MembershipRecord[]]>,
  ): Promise<LastOwnerGuardResult<RevokedSeats>> {
    if (expected.length === 0) return { ok: false, reason: 'not_found' };
    const ids = [...new Set(expected.map((e) => e.id))].sort();
    return withTransaction(async (client, tx) => {
      // The person's user row first, as `replaceAccess` and an invite's seat write take it, so the
      // three queue in one order (no deadlock with this transaction's write of the same row below).
      await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
      const owners = await client.query<{ id: string }>(
        `SELECT id FROM memberships
          WHERE tenant_id = $1 AND role = 'tenant_owner' AND status = 'active'
          ORDER BY id
          FOR UPDATE`,
        [tenantId],
      );
      const found = await client.query<MembershipRecord>(
        `SELECT * FROM memberships
          WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND user_id = $3 AND ${seatStatusSql({ includePaused: true })}
          ORDER BY id
          FOR UPDATE`,
        [ids, tenantId, userId],
      );
      const rows = found.rows;
      if (rows.length === 0) {
        await tx.rollback();
        return { ok: false, reason: 'not_found' };
      }
      const roleOf = new Map(expected.map((e) => [e.id, e.role]));
      if (rows.length !== ids.length || rows.some((r) => roleOf.get(r.id) !== r.role)) {
        await tx.rollback();
        return { ok: false, reason: 'role_changed' };
      }
      const ownerRowsRemoved = rows.filter((r) => r.role === 'tenant_owner').length;
      if (ownerRowsRemoved > 0 && (owners.rowCount ?? 0) - ownerRowsRemoved < 1) {
        await tx.rollback();
        return { ok: false, reason: 'last_owner' };
      }
      await client.query(
        `UPDATE memberships SET status = 'revoked' WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      if (afterWrite) await afterWrite(client, rows);
      const sessionsRevoked = await revokeSignInsIfSeatless(client, userId);
      return { ok: true, value: { removed: rows, sessionsRevoked } };
    }, { pool: getPool() });
  }

  /**
   * Turn a person's paused seats back on (docs/mobile-number-sign-in.md MN13): the ones the route
   * judged (`expected`), in one transaction with `afterWrite` (its audit rows). The user row is
   * locked first, as every other seat write takes it, so a number being released (MN14) and a resume
   * queue. The caller drops the cached user row after.
   */
  async resumeSeats(
    tenantId: string,
    userId: string,
    expected: readonly ExpectedSeat[],
    afterWrite?: InTransaction<[resumed: MembershipRecord[]]>,
  ): Promise<ResumeSeatsResult> {
    return withTransaction<ResumeSeatsResult>(async (client, tx) => {
      const person = await client.query<{ released: boolean; firebase_uid: string }>(
        `SELECT firebase_uid, (email IS NULL AND phone_e164 IS NULL) AS released FROM users WHERE id = $1 FOR UPDATE`,
        [userId],
      );
      const found = await client.query<MembershipRecord>(
        `SELECT * FROM memberships
          WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND user_id = $3 AND ${pausedSql()}
          ORDER BY id
          FOR UPDATE`,
        [expected.map((e) => e.id), tenantId, userId],
      );
      const refusal = found.rows.length === 0
        ? 'not_found'
        : person.rows[0]?.released !== false
          ? 'phone_released'
          : found.rows.some((r) => expected.find((e) => e.id === r.id)?.role !== r.role)
            ? 'role_changed'
            : null;
      if (refusal) {
        await tx.rollback();
        return { ok: false, reason: refusal };
      }
      await endOldSignInsIfSeatless(client, userId);
      const resumed = await client.query<MembershipRecord>(
        `UPDATE memberships SET ${TURN_SEAT_ON_SQL}
          WHERE id = ANY($1::uuid[])
          RETURNING *`,
        [found.rows.map((r) => r.id)],
      );
      if (afterWrite) await afterWrite(client, resumed.rows);
      return { ok: true, seats: resumed.rows, firebaseUid: person.rows[0]!.firebase_uid };
    }, { pool: getPool() });
  }

  /** Whether any seat of this person, in any organisation, is paused (MN12). */
  async hasPausedSeat(userId: string): Promise<boolean> {
    const result = await getPool().query<{ paused: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM memberships WHERE user_id = $1 AND ${pausedSql()}) AS paused`,
      [userId],
    );
    return result.rows[0]?.paused ?? false;
  }

  /** Revoke a membership, refusing to leave the tenant with no owner. */
  async removeGuardingLastOwner(
    membershipId: string,
    tenantId: string,
    expectedRole: MembershipRole,
  ): Promise<LastOwnerGuardResult<true>> {
    return this.withLastOwnerGuard(membershipId, tenantId, expectedRole, async (client, target) => {
      await client.query(
        `UPDATE memberships SET status = 'revoked' WHERE id = $1 AND status = 'active'`,
        [target.id],
      );
      return true as const;
    });
  }

  /**
   * Replace a member's seats in a tenant with exactly `seats`, in one transaction
   * (decision AX4).
   *
   * Every row of the user in the tenant (any status) is locked `FOR UPDATE` in id order
   * first, so two saves of one member queue and the second sees the first's result.
   * Then, against the locked rows:
   *  - no active row: `not_member` (they were removed meanwhile);
   *  - an active `tenant_owner` row: `owner` (the owner's access is fixed, AX6; checked
   *    here as well as at the route so a promotion in flight cannot slip past);
   *  - the active rows no longer match `expected` ({@link accessFingerprint}):
   *    `access_changed`;
   *  - a role other than agent for a person without an email address: `email_required` (MN3).
   * Otherwise each wanted seat is kept, re-roled, revived (a revoked or inactive row of
   * the same account, as an invite revives one) or inserted, and every other active row
   * is revoked (`status = 'revoked'`, as Remove does; rows are never deleted).
   *
   * A revived row's unclaimed invitations are revoked: they were issued for the seat as it
   * was, and the member already holds an identity or a pending invite on another seat
   * (claiming binds the user, not the seat).
   *
   * A revoked row's outstanding invitation (unclaimed, not revoked) goes with it unless the
   * person has never signed in (AX15). For a `pending_` stub the mailed link is their only way
   * in, so the invitation moves to the FIRST of `seats` (the caller orders them strongest
   * first), keeping its token, address and expiry and taking that seat's role, so the link
   * already sent still claims and the join page names the seat it opens. The address rule is
   * judged at the claim on every seat the person holds, so moving it changes nothing there.
   * Where that seat already has a live invitation of its own (one live token per membership),
   * the moved one is revoked instead: the person still holds a working link. Someone who has
   * signed in needs no link (their seats open at their next sign-in), so theirs is revoked.
   */
  async replaceAccess(
    tenantId: string,
    userId: string,
    seats: readonly AccessSeatInput[],
    expected: string,
    invitedBy?: string,
  ): Promise<ReplaceAccessResult> {
    return withTransaction(async (client, tx) => {
      // The user's row first: an invite writing a seat for this person locks it too
      // (`create` / `reactivateWithRole` with `requireProvenEmail`), so the two queue rather than
      // an invite's new seat surviving this replace or colliding with it (23505).
      const person = await client.query<{ pending: boolean; has_email: boolean }>(
        `SELECT starts_with(firebase_uid, 'pending_') AS pending, email IS NOT NULL AS has_email
           FROM users WHERE id = $1 FOR UPDATE`,
        [userId],
      );
      const neverSignedIn = person.rows[0]?.pending === true;
      const locked = await client.query<MembershipRecord>(
        `SELECT * FROM memberships
          WHERE tenant_id = $1 AND user_id = $2
          ORDER BY id
          FOR UPDATE`,
        [tenantId, userId],
      );
      const before = locked.rows.filter((m) => m.status === 'active');
      if (before.length === 0) {
        await tx.rollback();
        return { ok: false, reason: 'not_member' };
      }
      if (before.some((m) => m.role === 'tenant_owner')) {
        await tx.rollback();
        return { ok: false, reason: 'owner' };
      }
      if (accessFingerprint(before) !== expected) {
        await tx.rollback();
        return { ok: false, reason: 'access_changed' };
      }
      const phoneOnly = person.rows[0]?.has_email === false;
      // MN3: without an email address, agent seats only.
      if (phoneOnly && seats.some((s) => !roleAllowsPhoneOnly(s.role))) {
        await tx.rollback();
        return { ok: false, reason: 'email_required' };
      }

      const wanted = new Map<string | null, MembershipRole>();
      for (const seat of seats) wanted.set(seat.account_id, seat.role);

      // A seat given to a person with only a number starts its own pause clock (`resumed_at`, MN12):
      // given after a long gap, it would otherwise be paused within the hour. A new seat says what the
      // others here say of the person's name (MN19).
      const invitedName = locked.rows.find((m) => m.invited_name != null)?.invited_name ?? null;
      for (const [accountId, role] of wanted) {
        const row = locked.rows.find((m) => m.account_id === accountId);
        if (!row) {
          await client.query(
            `INSERT INTO memberships (user_id, tenant_id, account_id, role, invited_by, resumed_at, invited_name)
             VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN now() END, $7)`,
            [userId, tenantId, accountId, role, invitedBy ?? null, phoneOnly, invitedName],
          );
        } else if (row.status !== 'active' || row.role !== role) {
          await client.query(
            `UPDATE memberships
                SET status = 'active', role = $1, paused_at = NULL,
                    resumed_at = CASE WHEN $3::boolean AND status <> 'active' THEN now() ELSE resumed_at END,
                    phone_invite_id = CASE WHEN status = 'active' THEN phone_invite_id END
              WHERE id = $2`,
            [role, row.id, phoneOnly],
          );
          // A revived row's leftover unclaimed invitation must not come back to life with it,
          // as `reactivateWithRole` revokes it in the same statement as the revive.
          if (row.status !== 'active') {
            await client.query(
              `UPDATE membership_invites
                  SET revoked_at = NOW()
                WHERE membership_id = $1
                  AND tenant_id = $2
                  AND claimed_at IS NULL
                  AND revoked_at IS NULL`,
              [row.id, tenantId],
            );
          }
        }
      }

      const removed: Array<string | null> = [];
      for (const row of before) {
        if (wanted.has(row.account_id)) continue;
        await client.query(
          `UPDATE memberships SET status = 'revoked' WHERE id = $1 AND status = 'active'`,
          [row.id],
        );
        removed.push(row.account_id);
      }

      const after = await client.query<MembershipRecord>(
        `SELECT * FROM memberships
          WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'
          ORDER BY created_at ASC, id ASC`,
        [tenantId, userId],
      );

      // The outstanding invitations of the seats just revoked (AX15): moved to the first wanted
      // seat for someone who has never signed in, else revoked with the seat.
      const heir = neverSignedIn && seats.length > 0
        ? after.rows.find((m) => m.account_id === seats[0]!.account_id)
        : undefined;
      for (const row of before) {
        if (wanted.has(row.account_id)) continue;
        if (heir) {
          await client.query(
            `UPDATE membership_invites
                SET membership_id = $3, role = $4
              WHERE membership_id = $1
                AND tenant_id = $2
                AND claimed_at IS NULL
                AND revoked_at IS NULL
                AND NOT EXISTS (
                  SELECT 1 FROM membership_invites live
                   WHERE live.membership_id = $3
                     AND live.claimed_at IS NULL
                     AND live.revoked_at IS NULL
                )`,
            [row.id, tenantId, heir.id, heir.role],
          );
        }
        await client.query(
          `UPDATE membership_invites
              SET revoked_at = NOW()
            WHERE membership_id = $1
              AND tenant_id = $2
              AND claimed_at IS NULL
              AND revoked_at IS NULL`,
          [row.id, tenantId],
        );
      }
      if (neverSignedIn && phoneOnly) await putSeatsUnderOutstandingInvitation(client, tenantId, userId);
      // No seat left anywhere (the route refuses an empty save, `no_accounts`, so today only a
      // caller of this repository could get here; the rule is kept with the write all the same).
      const sessionsRevoked = await revokeSignInsIfSeatless(client, userId);
      return { ok: true, before, after: after.rows, removed, sessionsRevoked };
    }, { pool: getPool() });
  }

  /**
   * A point-in-time count. Safe for reporting; NOT safe as the guard on a write
   * that follows it — see {@link updateRoleGuardingLastOwner}.
   */
  async countByTenantAndRole(tenantId: string, role: MembershipRole): Promise<number> {
    const pool = getPool();
    const result = await pool.query<{ count: string }>(
      `SELECT COUNT(*) as count FROM memberships WHERE tenant_id = $1 AND role = $2 AND status = 'active'`,
      [tenantId, role],
    );
    return parseInt(result.rows[0]?.count || '0', 10);
  }
}

export const membershipRepository = new MembershipRepository();
