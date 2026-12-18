import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { sessionMiddleware } from '../../auth/session.middleware.js';
import { tenantContextMiddleware } from '../middleware/tenant-context.middleware.js';
import { requirePermission } from '../../rbac/rbac.middleware.js';
import { tenantPhoneAssignmentRepository } from '@magick-agency/db/repositories/tenant-phone-assignment.repository';
import { accountRepository } from '@magick-agency/db/repositories/account.repository';
import type { NumberAccountsErrorCode } from '@magick-agency/contracts/api/agency/phone-numbers';
import { z } from 'zod';
import { listOrganisationNumbers, numberAccountsImpact, updateNumberAccounts } from '../../agency/organisation-numbers.js';
import { tenantWideSeatRefused } from './helpers/tenant-wide-seat.js';
import { parseOr400 } from './helpers/parse-or-400.js';
import { sendRefusal } from './helpers/refusal.js';
import { isUuid } from '../../utils/uuid.js';
import { platformAuditLogger } from '../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../audit/platform/audit-actor.js';

/*
 * `GET /phone-numbers`, the caller-ID list, and the organisation's number administration
 * (`/phone-numbers/organisation…`, docs/decisions.md AN3–AN12) below it.
 *
 * `GET /phone-numbers`:
 *  - One list: numbers on the service's own account and numbers synced from the
 *    tenant's own carrier accounts (B18) come from the same assignment model. A synced
 *    number carries its `telephony_credential_id` (null on the service's), which is
 *    what tells the console which carrier account a caller ID dials on; there is no
 *    separate `is_byoc` flag.
 *  - Read for ONE account, it lists only the numbers that account may use: shared numbers and
 *    numbers dedicated to it, never one dedicated to another account (AN5, Manas's "not in the
 *    common queue"), with `account_default` and `used_by`.
 *  - Number inventory and assignment to the organisation stay the super-admin's
 *    (`super-admin-phone.routes.ts`); which accounts may use a number is an Organisation
 *    admin's (`agency.phone_numbers.manage`, below).
 * The permission is `agency.phone_numbers.read` (floor `viewer`; contracts
 * `rbac.ts`). The response is `{ phone_numbers }`.
 */

export async function phoneNumberRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', sessionMiddleware);
  app.addHook('preHandler', tenantContextMiddleware);

  /**
   * GET /phone-numbers — list assigned phone numbers for current tenant/account.
   */
  app.get('/', {
    preHandler: [requirePermission('agency.phone_numbers.read')],
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = request.tenantId!;
    /**
     * `request.accountId` is the `X-Account-Id` HEADER — optional, and an
     * account-scoped caller who simply omits it (legal: `tenantContextMiddleware`
     * falls through to their own membership) would otherwise fall through to
     * `findByTenantId`, returning every account's phone assignments AND
     * `findTagsForAssignment`'s per-tag `accounts.name` join for all of them.
     * `request.membership.account_id` is the authority, as it is everywhere
     * else: when it is set, `tenantContextMiddleware` has already proven it agrees
     * with the header whenever one was sent (a disagreeing header would 403
     * upstream), so preferring it never overrides an explicit, validated header —
     * it only fills in when one was never sent.
     */
    const accountId = request.membership?.account_id ?? request.accountId;

    const assignments = accountId
      ? await tenantPhoneAssignmentRepository.findAvailableForAccount(tenantId, accountId)
      : await tenantPhoneAssignmentRepository.findByTenantId(tenantId);

    // Load tags for each assignment
    const phoneNumbers: Array<Record<string, unknown>> = await Promise.all(
      assignments.map(async (assignment) => {
        const assignmentId = 'assignment_id' in assignment
          ? (assignment as any).assignment_id as string
          : assignment.id;
        const tags = await tenantPhoneAssignmentRepository.findTagsForAssignment(assignmentId);
        /**
         * `findTagsForAssignment` answers for the ASSIGNMENT, not for any one
         * account — a shared/untagged number can be tagged to several accounts
         * at once, and `findAvailableForAccount` above correctly limits which
         * PHONE ROWS come back without limiting which TAGS ride along on each
         * one. Left unfiltered, an account-scoped caller whose own account
         * legitimately has access to a number still received every SIBLING
         * account's `account_id`/`account_name` in `account_tags` for that same
         * row. A tenant-wide caller (`accountId` unset) sees every tag, as
         * before — there is no "own account" to narrow to.
         */
        const visibleTags = accountId ? tags.filter((tag) => tag.account_id === accountId) : tags;
        return {
          ...assignment,
          account_tags: visibleTags,
        };
      }),
    );

    return reply.send({ phone_numbers: phoneNumbers });
  });

  /**
   * GET /phone-numbers/organisation — every number of the organisation, who may use it, the
   * campaigns holding it and its inbound route (AN9). `agency.phone_numbers.manage`
   * (Organisation admins) and a seat covering the whole organisation, as for account create.
   */
  app.get('/organisation', {
    preHandler: [requirePermission('agency.phone_numbers.manage')],
  }, async (request, reply) => {
    if (tenantWideSeatRefused(request, reply, ONE_ACCOUNT_SEAT)) return reply;
    return reply.send({ phone_numbers: await listOrganisationNumbers(request.tenantId!) });
  });

  /**
   * GET /phone-numbers/organisation/:assignmentId/impact?accounts=<id>,<id> — what giving the
   * number to these accounts (none named: every account) would take away (AN10).
   */
  app.get<{ Params: { assignmentId: string }; Querystring: { accounts?: string } }>('/organisation/:assignmentId/impact', {
    preHandler: [requirePermission('agency.phone_numbers.manage')],
  }, async (request, reply) => {
    if (tenantWideSeatRefused(request, reply, ONE_ACCOUNT_SEAT)) return reply;
    const { assignmentId } = request.params;
    if (!isUuid(assignmentId)) return reply.code(404).send({ error: 'Not Found', message: 'Phone number not found' });
    const raw = request.query.accounts;
    // Lower-cased at the edge, as every id the server compares is (the accounts' ids are
    // Postgres's lower-case text): an upper-case id names the same account.
    const wanted = raw === undefined || raw === '' ? null : raw.split(',').map((id) => id.trim().toLowerCase());
    if (wanted && wanted.some((id) => !isUuid(id))) {
      return sendRefusal<NumberAccountsErrorCode>(reply, 400, 'account_not_found', 'One of these accounts is not in this organisation.');
    }
    const impact = await numberAccountsImpact(request.tenantId!, assignmentId, wanted);
    if (!impact) return reply.code(404).send({ error: 'Not Found', message: 'Phone number not found' });
    return reply.send(impact);
  });

  /**
   * PUT /phone-numbers/organisation/:assignmentId/accounts — who may call from the number:
   * every account, or only the ticked ones with an account default among them (AN4, AN8). The
   * inbound route on the number is never dropped silently (AN11). Audited
   * `phone_number.accounts_changed`, under each account that gained or lost the number.
   */
  app.put<{ Params: { assignmentId: string } }>('/organisation/:assignmentId/accounts', {
    preHandler: [requirePermission('agency.phone_numbers.manage')],
  }, async (request, reply) => {
    if (tenantWideSeatRefused(request, reply, ONE_ACCOUNT_SEAT)) return reply;
    const { assignmentId } = request.params;
    if (!isUuid(assignmentId)) return reply.code(404).send({ error: 'Not Found', message: 'Phone number not found' });
    const parsed = parseOr400(numberAccountsSchema, request.body, reply, 'agency');
    if (!parsed) return reply;

    const tenantId = request.tenantId!;
    const accounts = await accountRepository.findByTenantId(tenantId);
    const result = await updateNumberAccounts({
      tenantId,
      assignmentId,
      body: parsed.data,
      tenantAccountIds: new Set(accounts.map((a) => a.id)),
      userId: request.user?.id ?? null,
    });
    if (!result.ok) {
      if (result.code === 'not_found') return reply.code(404).send({ error: 'Not Found', message: 'Phone number not found' });
      return reply.code(result.status).send({
        error: result.status === 409 ? 'Conflict' : 'Bad Request',
        code: result.code,
        message: NUMBER_REFUSALS[result.code],
        ...(result.details ? { details: result.details } : {}),
      });
    }

    const changed = new Set([
      ...result.before.filter((id) => !result.after.includes(id)),
      ...result.after.filter((id) => !result.before.includes(id)),
    ]);
    // "Every account" on either side touches every account; file it once with no account.
    const filedUnder: Array<string | null> = result.before.length === 0 || result.after.length === 0
      ? [null]
      : [...changed];
    const names = new Map(accounts.map((a) => [a.id, a.name]));
    const describe = (ids: string[]) => (ids.length === 0 ? 'all' : ids.map((id) => ({ account_id: id, account_name: names.get(id) ?? null })));
    for (const accountId of filedUnder.length > 0 ? filedUnder : [null]) {
      platformAuditLogger.log({
        tenant_id: tenantId,
        ...(accountId ? { account_id: accountId } : {}),
        ...requestAuditActor(request),
        action: 'phone_number.accounts_changed',
        resource_type: 'phone_number',
        resource_id: result.number.phone_number_id,
        details: {
          phone_number: result.number.phone_number,
          from: describe(result.before),
          to: describe(result.after),
          defaults: result.number.accounts.filter((a) => a.is_default).map((a) => a.account_id),
          ...(result.inbound ? { inbound: result.inbound } : {}),
        },
        ip_address: request.ip,
      });
    }
    return reply.send({ phone_number: result.number });
  });
}

const ONE_ACCOUNT_SEAT = 'Your admin access covers one account, not the whole organisation, so you cannot change which accounts use a number. Ask an admin with access to the whole organisation.';

const NUMBER_REFUSALS: Record<NumberAccountsErrorCode, string> = {
  account_not_found: 'One of these accounts is not in this organisation.',
  no_accounts: 'Tick at least one account, or choose All accounts.',
  inbound_route_affected: 'An inbound route uses this number in an account that would lose it. Choose whether to take the number off the route or move it to another route.',
  move_target_invalid: 'That route can’t take this number. Choose a live route in an account that keeps the number.',
};

const inboundSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('detach') }),
  z.object({ action: z.literal('move'), route_id: z.string().uuid().transform((id) => id.toLowerCase()) }),
]);

/**
 * `UpdateNumberAccountsBody` (AN4): at most one entry per account. Ids are lower-cased at the
 * edge (as the account-access validator does): they are compared with the organisation's
 * accounts and routes as text, so an upper-case id would read as another organisation's.
 */
const numberAccountsSchema = z.discriminatedUnion('used_by', [
  z.object({ used_by: z.literal('all'), inbound: inboundSchema.optional() }),
  z.object({
    used_by: z.literal('accounts'),
    accounts: z.array(z.object({ account_id: z.string().uuid().transform((id) => id.toLowerCase()), is_default: z.boolean() }))
      .max(500)
      .refine((list) => new Set(list.map((a) => a.account_id)).size === list.length, { message: 'An account may be listed once' }),
    inbound: inboundSchema.optional(),
  }),
]);
