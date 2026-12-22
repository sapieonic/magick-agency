/*
 * `POST /customers/erase` (docs/security.md §6, SEC111–SEC116): "Erase this number". The number is
 * the one the caller's customer-history search found (`search_id`, never the number itself, CH6),
 * erased in every account where the caller may manage the Do Not Call list (`agency.dnc.manage`,
 * account admin and above); for a caller who holds it across the organisation (organisation admin
 * or owner), across the whole organisation. Part of `proxy-agency-customers.routes.ts`.
 *
 * Guards, in this order: session and tenant context (the family's hooks); the family's
 * `agency.customer_history.read`, then `agency.dnc.manage`, on the request's membership; the body (`400 invalid_search_request`); the search (`404 search_expired`).
 * Not the dialer flag and not the search cap: an erasure is a legal obligation, owed whatever the
 * account's switches, and it is allowed while the account is on hold (write-allow-list.ts). A call
 * with the number in progress is `409 call_in_progress` and nothing is erased.
 *
 * `add_to_dnc` says whether the number is also blocked for good (SEC113); left out means yes.
 *
 * The audit row (`customer_data.erased`, the choice made and a keyed hash of the number, SEC102) is
 * written in the erasure's transaction (SEC104).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { hasPermission } from '@magick-agency/contracts/rbac';
import {
  CUSTOMER_ERASURE_IN_PROGRESS_MESSAGE,
  type CustomerErasureConflict,
  type CustomerErasureResponse,
} from '@magick-agency/contracts/api/agency/customer-erasure';
import { requirePermission } from '../../../rbac/rbac.middleware.js';
import { resolveViewer } from '../../../agency/customer-history/service.js';
import {
  ErasureInProgressError,
  eraseCustomerNumber,
  tenantErasureScope,
  type ErasureScope,
} from '../../../agency/customer-erasure.js';
import { platformAuditLogger } from '../../../audit/platform/audit-logger.js';
import { requestAuditActor } from '../../../audit/platform/audit-actor.js';
import { auditNumberHash } from '../../../audit/number-hash.js';
import { ownSearch, parseBody, type CustomerRoutesDeps } from './shared.js';
import { noStore } from '../helpers/no-store.js';

const eraseRequestSchema = z.object({ search_id: z.string().max(64), add_to_dnc: z.boolean().default(true) });

export const CALL_IN_PROGRESS_BODY: CustomerErasureConflict = {
  error: 'Conflict',
  code: 'call_in_progress',
  message: CUSTOMER_ERASURE_IN_PROGRESS_MESSAGE,
};

export async function registerCustomerEraseRoute(app: FastifyInstance, deps: CustomerRoutesDeps): Promise<void> {
  app.post('/customers/erase', {
    // The family's read permission (its search id is a search's), then the erasure's own.
    preHandler: [requirePermission('agency.customer_history.read'), requirePermission('agency.dnc.manage')],
  }, async (request, reply) => {
    const body = await parseBody(eraseRequestSchema, request, reply);
    if (!body) return reply;
    const record = await ownSearch(deps.store, body.search_id, request, reply);
    if (!record) return reply;

    const tenantId = request.tenantId!;
    const viewer = await resolveViewer(request.user!.id, tenantId);
    const tenantWide = hasPermission(viewer.tenantRole, 'agency.dnc.manage');
    const scope: ErasureScope = tenantWide
      ? await tenantErasureScope(tenantId)
      : {
        tenantId,
        accountIds: [...viewer.accounts.values()].filter((a) => hasPermission(a.role, 'agency.dnc.manage')).map((a) => a.id),
        tenantWide: false,
      };

    let answer: CustomerErasureResponse;
    try {
      answer = await eraseCustomerNumber(scope, record.value, { userId: request.user!.id, addToDnc: body.add_to_dnc }, (client, outcome) =>
        platformAuditLogger.logInTransaction(client, {
          tenant_id: tenantId,
          ...(request.accountId ? { account_id: request.accountId } : {}),
          ...requestAuditActor(request),
          action: 'customer_data.erased',
          resource_type: 'customer_data',
          details: {
            number_hash: auditNumberHash(record.value),
            scope: tenantWide ? 'tenant' : 'accounts',
            account_ids: tenantWide ? null : scope.accountIds,
            counts: outcome.counts,
            add_to_dnc: body.add_to_dnc,
            dnc: outcome.dnc,
            via: 'console',
          },
          ...(request.ip ? { ip_address: request.ip } : {}),
        }));
    } catch (err) {
      if (err instanceof ErasureInProgressError) return reply.code(409).send(CALL_IN_PROGRESS_BODY);
      throw err;
    }
    noStore(reply);
    return reply.code(200).send(answer);
  });
}
