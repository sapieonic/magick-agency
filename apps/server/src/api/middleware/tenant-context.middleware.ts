import type { FastifyRequest, FastifyReply } from 'fastify';
import { membershipRepository } from '@magick-agency/db/repositories/membership.repository';
import { redisCache } from '../../cache/redis-cache.js';
import { membershipCacheKey } from './membership-cache-key.js';
import {
  resolveTenantAccountNames,
  getCachedAccountRecord,
} from '../../services/tenant-name-resolver.js';
import type { MembershipRecord } from '@magick-agency/db/models/membership.model';
import { selectMembership } from '../../rbac/select-membership.js';
import { applyTenantAccessGate } from '../../tenant-access/request-gate.js';
import { malformedScopeHeader } from './scope-header-shape.js';

declare module 'fastify' {
  interface FastifyRequest {
    tenantId?: string;
    accountId?: string;
    /** Display name of the resolved tenant (log context). */
    tenantName?: string;
    /** Display name of the resolved account (log context). */
    accountName?: string;
    membership?: MembershipRecord;
  }
}

const MEMBERSHIP_CACHE_TTL = 30 * 60; // 30 minutes

/**
 * Invalidate every cached membership for a tenant (`cache:membership:*:{tenantId}`
 * — the key is user-then-tenant, so the tenant is the suffix). Call when a
 * tenant-wide membership change lands that isn't scoped to a single user, e.g.
 * deleting/suspending a tenant deactivates all its memberships at once.
 */
export async function invalidateTenantMembershipCache(tenantId: string): Promise<void> {
  await redisCache.delByPattern(`cache:membership:*:${tenantId}`);
}

/**
 * Postgres `22P02 invalid_text_representation` — what a non-UUID `X-Account-Id`
 * produces against a `UUID` column. A client-supplied header must not be able to
 * turn into a 500, and it must not be able to skip the ownership check either,
 * so this is mapped to the same refusal as an unknown account.
 */
function isInvalidUuidError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '22P02';
}

/**
 * Does `accountId` actually belong to `tenantId`?
 *
 * ── The hole this closes ────────────────────────────────────────────────────
 * `X-Account-Id` was read from the header and assigned to `request.accountId`
 * **verbatim**, with the only membership check being the tenant-wide fallback
 * below — which succeeds for any tenant-wide member of the tenant they named. So
 * a legitimate tenant-wide member of A could send `X-Tenant-Id: A` with
 * `X-Account-Id: <an account of B>` and every downstream consumer would take the
 * foreign id as fact:
 *
 *  - **writes** store it — `agencyIngestJobRepository.create` stamps it on the
 *    ingest job, and from there onto the campaign's roster rows;
 *  - **reads** leak with it — `resolveTenantAccountNames` would resolve B's
 *    display name, and `callCore` would send B's id as `x-mgkvc-account`.
 *
 * The invite fix closed the other door (a membership row written cross-tenant);
 * this is the door that needed no membership row at all.
 *
 * ── Why here ────────────────────────────────────────────────────────────────
 * Every `/proxy/*`, agency and platform route that takes a tenant inherits this
 * middleware, and none of them re-derives the account. Checking per-route means
 * checking in ~100 places and missing the next one; the header is parsed exactly
 * once, so it should be constrained exactly once.
 *
 * **Fails closed on a malformed id, propagates a genuine fault.** A 22P02 is the
 * client's doing and is refused; a connection error is ours and must not be
 * disguised as an authorization decision.
 */
async function accountBelongsToTenant(accountId: string, tenantId: string): Promise<boolean> {
  try {
    const account = await getCachedAccountRecord(accountId);
    return account !== null && account.tenant_id === tenantId;
  } catch (err) {
    if (isInvalidUuidError(err)) return false;
    throw err;
  }
}

/**
 * Extracts X-Tenant-Id and optional X-Account-Id from headers,
 * validates that the authenticated user has a membership in the given tenant/account,
 * validates that the named account belongs to the named tenant,
 * and attaches tenantId, accountId, and membership to the request.
 */
export async function tenantContextMiddleware(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  // The ids must be hyphenated uuids, refused before any lookup (`malformedScopeHeader`, the
  // agency plugin's answer too), then lower-cased once, here, which makes them canonical: they are
  // compared as strings below (`selectMembership`'s account seat, the account's tenant), form the
  // membership cache key and key the tenant access gate, while Postgres reads a uuid in any case
  // and in other spellings (`{…}`, no hyphens). Another spelling must not miss an account seat and
  // fall back to a wider tenant-wide role, cache under a key the invalidation never deletes, nor
  // miss the gate's entry for a held tenant and write as if it were active.
  const malformed = malformedScopeHeader(request.headers);
  if (malformed) return reply.code(malformed.status).send(malformed.body);
  const tenantId = lowerHeader(request.headers['x-tenant-id']);
  const accountId = lowerHeader(request.headers['x-account-id']);

  if (!tenantId) {
    return reply.code(400).send({ error: 'Bad Request', message: 'X-Tenant-Id header is required' });
  }

  /*
   * There are no API keys: every request reaching here is a Firebase-authenticated
   * user, checked below.
   */

  // Firebase-authenticated user: validate membership
  if (!request.user) {
    return reply.code(401).send({ error: 'Unauthorized', message: 'User context not found' });
  }

  // Look for a membership in this tenant — try Redis cache first
  const cacheKey = membershipCacheKey(request.user.id, tenantId);
  let memberships = await redisCache.get<MembershipRecord[]>(cacheKey);
  if (!memberships) {
    memberships = await membershipRepository.findByUserAndTenant(request.user.id, tenantId);
    if (memberships.length > 0) {
      await redisCache.set(cacheKey, memberships, MEMBERSHIP_CACHE_TTL);
    }
  }
  if (memberships.length === 0) {
    return reply.code(403).send({ error: 'Forbidden', message: 'You are not a member of this organisation' });
  }

  const membership = selectMembership(memberships, accountId);

  if (!membership || membership.status !== 'active') {
    return reply.code(403).send({ error: 'Forbidden', message: 'No active membership for this context' });
  }

  /**
   * Ownership, checked AFTER membership and as a separate question.
   *
   * The membership resolution above answers "may this user act in this tenant",
   * and its tenant-wide fallback (`m.account_id === null`) deliberately grants
   * access to every account **in that tenant**. It cannot answer "is this account
   * in that tenant", because a tenant-wide membership row has no account to
   * compare against — which is exactly why naming a foreign account satisfied it.
   */
  if (accountId && !(await accountBelongsToTenant(accountId, tenantId))) {
    return reply.code(403).send({
      error: 'Forbidden',
      message: 'X-Account-Id does not belong to this tenant',
    });
  }

  request.tenantId = tenantId;
  request.accountId = accountId;
  request.membership = membership;
  await attachTenantAccountNames(request, tenantId, accountId);
  // Tenant access (docs/tenant-access.md TA4, TA14): the `x-tenant-access` header on every
  // tenant-scoped answer, and 423 for a write the tenant's level does not allow. Last, so the
  // tenant is proved first; every tenant-scoped route runs this middleware exactly once.
  if (!(await applyTenantAccessGate(request, reply))) return reply;
}

/** A header's value lower-cased; undefined when absent or empty. */
function lowerHeader(value: string | string[] | undefined): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  return v ? v.toLowerCase() : undefined;
}

/**
 * Resolve and attach tenant/account display names to the request, which is the
 * live log-context source. Best-effort: failures leave the names unset.
 */
async function attachTenantAccountNames(
  request: FastifyRequest,
  tenantId: string,
  accountId?: string,
): Promise<void> {
  const names = await resolveTenantAccountNames(tenantId, accountId);
  request.tenantName = names.tenantName;
  request.accountName = names.accountName;
}
