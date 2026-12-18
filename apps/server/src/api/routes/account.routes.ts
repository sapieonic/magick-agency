import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import { accountRepository } from '@magick-agency/db/repositories/account.repository';
import { membershipRepository } from '@magick-agency/db/repositories/membership.repository';
import type { MembershipRole } from '@magick-agency/db/models/membership.model';
import { hasPermission } from '@magick-agency/contracts/rbac';
import type { CreateAccountErrorCode, RenameAccountErrorCode } from '@magick-agency/contracts/api/platform/auth';
import { createAccountSchema, renameAccountSchema } from '../validators/account.validator.js';
import { isUuid } from '../../utils/uuid.js';
import { invalidateAccountRecordCache } from '../../services/tenant-name-resolver.js';
import { parseOr400 } from './helpers/parse-or-400.js';
import { sendRefusal } from './helpers/refusal.js';
import { createTenantAccount, renameTenantAccount } from './helpers/create-account.js';
import { tenantWideSeatRefused } from './helpers/tenant-wide-seat.js';
import { platformAuditLogger } from '../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../audit/platform/audit-actor.js';
import { createChildLogger } from '@magick-agency/observability';

const log = createChildLogger({ component: 'account-routes' });

/*
 * Accounts of the caller's tenant: list, the caller's own, create and rename. There is
 * no delete route: removing an account is not a console act (the contract has no
 * `account.delete`).
 */

export async function accountRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);

  /**
   * POST /accounts — add an account to the caller's tenant (tenant_admin+,
   * `account.create`). Body `CreateAccountBody`, 201 `CreateAccountResponse`.
   *
   * ── A tenant-wide seat only ──────────────────────────────────────────────
   * `requirePermission` proves the ROLE. A `tenant_admin` whose membership is
   * scoped to one account (super-admin can add one) holds the role but not the
   * tenant: `GET /accounts` confines them to their own account, so the account
   * they made would vanish from their switcher the moment it existed. Refused
   * 403 `tenant_wide_membership_required` instead. The console sends this
   * request without `X-Account-Id`, so the tenant-context middleware picks the
   * caller's tenant-wide membership when they hold one beside an account seat.
   *
   * 409 `account_name_taken` when a live account already has the name, ignoring
   * case and spacing (`createTenantAccount`). Nothing is cached about a new
   * account id, so nothing is invalidated.
   *
   * The account starts with `max_concurrent_calls = 0`: it can be set up but
   * places no call until a super admin gives it a limit (decision AA4).
   */
  app.post('/', {
    preHandler: [requirePermission('account.create')],
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    if (tenantWideSeatRefused(
      request,
      reply,
      'Your admin access covers one account, not the whole organisation, so you cannot create accounts. Ask an admin with access to the whole organisation.',
    )) return reply;

    const parsed = parseOr400(createAccountSchema, request.body, reply, 'platform');
    if (!parsed) return reply;
    const { name } = parsed.data;
    const tenantId = request.tenantId!;

    // Zero calls until a super admin sets the account's limit (decision AA4): call
    // capacity is not the tenant admin's to grant, and there is no tenant-wide cap.
    const result = await createTenantAccount(tenantId, name, { initialMaxConcurrentCalls: 0 });
    if (result.status === 'tenant_not_found') {
      // The tenant-context middleware proved the tenant; it was deleted since.
      return reply.code(404).send({ error: 'Not Found', message: 'Organisation not found' });
    }
    if (result.status === 'name_taken') {
      return sendRefusal<CreateAccountErrorCode>(
        reply,
        409,
        'account_name_taken',
        `There is already an account called "${name}" in this organisation.`,
      );
    }
    const { account } = result;

    log.info({ tenantId, accountId: account.id }, 'Account created');
    platformAuditLogger.log({
      tenant_id: tenantId,
      account_id: account.id,
      ...requestAuditActor(request),
      action: 'account.created',
      resource_type: 'account',
      resource_id: account.id,
      details: { name: account.name, slug: account.slug },
      ip_address: request.ip,
    });

    return reply.code(201).send({ account });
  });

  /**
   * GET /accounts — list accounts in tenant (viewer+)
   *
   * `account.read` proves the caller's ROLE only, and `findByTenantId` has no
   * account predicate — so without the confinement below an account-scoped
   * `viewer` would get every sibling account's full row (`name`, `slug`,
   * `settings`, `status`): an enumeration surface. A caller with a tenant-wide
   * seat gets every live account; anyone else gets the accounts their OWN seats
   * point at, and nothing more.
   *
   * ── Every seat, not the selected one (AX11) ─────────────────────────────
   * The confinement used to key off `request.membership`, the ONE seat this
   * request runs under. The console asks without `X-Account-Id`, so that seat is
   * the caller's oldest (`selectMembership`), and a supervisor or viewer with
   * seats in two accounts and no tenant-wide seat saw one account in the
   * switcher and could never reach the other. The list is the set of accounts
   * the caller holds a seat in, read from their memberships as `/accounts/mine`
   * does; the selected seat still decides the permission check above.
   */
  app.get('/', {
    preHandler: [requirePermission('account.read')],
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    // Only the accounts where the caller's seat may read accounts: an agent seat elsewhere is
    // named by `/accounts/mine` (id and name), never handed a full account row here.
    const accounts = await accountsOfCaller(request, (role) => hasPermission(role, 'account.read'));
    return reply.send({ accounts });
  });

  /**
   * GET /accounts/mine — the accounts the CALLER is a member of.
   * Authentication only — no RBAC permission check.
   *
   * ── Why this route exists ───────────────────────────────────────────────
   * `GET /accounts` above floors at `account.read` = `viewer` (10). The
   * Agency Dialer's `agent` role is deliberately `5` — BELOW `viewer` (see
   * `@magick-agency/contracts/rbac`) — so an agent signing in gets a 403 from
   * `GET /accounts` and has no other way to learn which account to activate: the
   * console's `TenantContext` swallows that error, never sets an active account,
   * and the feature-flag context spins forever with no visible error. Lowering
   * `account.read` to `agent` was rejected on purpose — a test pins that agents
   * lack it (`apps/console/src/__tests__/utils/agentPermissions.test.ts`) — and
   * widening it would grant every other viewer-floored read on the platform
   * along with it.
   *
   * ── Why this is safe without a permission check ─────────────────────────
   * The response is never the tenant's account list — it is the SET OF
   * ACCOUNTS THE CALLER'S OWN MEMBERSHIPS ALREADY POINT AT, which every
   * authenticated member of a tenant is entitled to know about themselves
   * (it is exactly the information `POST /auth/session` already returns as
   * `memberships[].account_id` — this route just resolves those ids to
   * `{id, name, tenant_id}` for a caller who wasn't given `account.read` to
   * do it themselves). A membership with `account_id = NULL` is tenant-wide
   * by the same rule `tenant-context.middleware.ts` and the RBAC layer
   * already apply ("Tenant-level members … can access all accounts"), so it
   * resolves to every account in the tenant rather than zero.
   *
   * `request.tenantId` is already proven to belong to the caller by
   * `tenantContextMiddleware` (403s upstream otherwise), so the MEMBERSHIP
   * lookup below is scoped by construction. That alone is not enough to
   * guarantee the ACCOUNTS it resolves to are also this tenant's: nothing in
   * the schema stops a membership's `account_id` from pointing at another
   * tenant's account (see `accountRepository.findByIds`'s docstring), so
   * `findByIds` is called with `request.tenantId` as an independent second
   * filter — the membership scoping and the account scoping are two separate
   * locks, not one. `request.user` is always the Firebase-verified caller (there
   * are no platform API keys in v1); the empty-list branch is defensive.
   */
  app.get('/mine', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      return reply.send({ accounts: [] });
    }

    const accounts = await accountsOfCaller(request);

    return reply.send({
      accounts: accounts.map((a) => ({ id: a.id, name: a.name, tenant_id: a.tenant_id })),
    });
  });

  /**
   * PUT /accounts/:id — rename an account (`account.update`, tenant_admin+, AX1;
   * decided by Manas 2026-12-17: Organisation admins and owners).
   *
   * A tenant-wide seat only, as for create (AA1): an admin whose seat is one
   * account's runs that account, not the organisation's names. Same name rule as
   * create (AA2), judged under the same tenant lock (`renameTenantAccount`), the
   * account's own name excepted. 404 for an account that is not this tenant's or
   * is deleted (one answer for both, so ids elsewhere cannot be probed).
   *
   * The cached account record and name are dropped, so log lines and the
   * request's `accountName` read the new name at once rather than after the
   * five-minute cache. Generated reports keep the name they were made with: a
   * report run stores its rendered file, not a live name (AX2).
   *
   * No `DELETE /accounts/:id`: `account.delete` is not in the contract.
   */
  app.put<{ Params: { id: string } }>('/:id', {
    preHandler: [requirePermission('account.update')],
  }, async (request, reply) => {
    if (tenantWideSeatRefused(
      request,
      reply,
      'Your admin access covers one account, not the whole organisation, so you cannot rename accounts. Ask an admin with access to the whole organisation.',
    )) return reply;

    const accountId = request.params.id;
    if (!isUuid(accountId)) {
      return reply.code(404).send({ error: 'Not Found', message: 'Account not found' });
    }
    const parsed = parseOr400(renameAccountSchema, request.body, reply, 'platform');
    if (!parsed) return reply;
    const { name } = parsed.data;
    const tenantId = request.tenantId!;

    const result = await renameTenantAccount(tenantId, accountId, name);
    if (result.status === 'not_found') {
      return reply.code(404).send({ error: 'Not Found', message: 'Account not found' });
    }
    if (result.status === 'name_taken') {
      return sendRefusal<RenameAccountErrorCode>(
        reply,
        409,
        'account_name_taken',
        `There is already an account called "${name}" in this organisation.`,
      );
    }
    if (result.status === 'unchanged') return reply.send({ account: result.account });

    await invalidateAccountRecordCache(accountId);
    log.info({ tenantId, accountId }, 'Account renamed');
    platformAuditLogger.log({
      tenant_id: tenantId,
      account_id: accountId,
      ...requestAuditActor(request),
      action: 'account.renamed',
      resource_type: 'account',
      resource_id: accountId,
      details: { from: result.previousName, to: result.account.name },
      ip_address: request.ip,
    });
    return reply.send({ account: result.account });
  });
}

/**
 * The live accounts the caller holds a seat in (those `seatCounts` keeps): every account of the
 * tenant for a tenant-wide seat, else the accounts their seats point at (AX11). Read from the
 * caller's own memberships, never from the one seat the request selected.
 *
 * `request.tenantId` is proven the caller's by `tenantContextMiddleware`, and
 * `findByIds` filters by it again: nothing in the schema stops a membership's
 * `account_id` from pointing at another tenant's account, so the membership scoping
 * and the account scoping are two separate locks, not one.
 */
async function accountsOfCaller(request: FastifyRequest, seatCounts: (role: MembershipRole) => boolean = () => true) {
  if (!request.user) return [];
  const memberships = (await membershipRepository.findByUserAndTenant(request.user.id, request.tenantId!))
    .filter((m) => seatCounts(m.role));
  if (memberships.some((m) => m.account_id === null)) {
    return accountRepository.findByTenantId(request.tenantId!);
  }
  const ids = [...new Set(memberships.map((m) => m.account_id).filter((id): id is string => id !== null))];
  return accountRepository.findByIds(ids, request.tenantId!);
}
