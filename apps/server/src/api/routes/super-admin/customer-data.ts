/*
 * A tenant's customer data (docs/security.md §6): how long it is kept (SEC100, SEC111) and erasing
 * one number's (SEC111–SEC116). Part of `super-admin.routes.ts`, inside its authenticated scope.
 *
 *  - `GET /tenants/:id/retention`: `SuperAdminTenantRetention`.
 *  - `PUT /tenants/:id/retention`: the tenant's own period, or null to follow the deployment's.
 *    Held at or above `RETENTION_MIN_DAYS` (config) and at most `DATA_RETENTION_MAX_DAYS`. The
 *    change and its `super_admin_audit_log` row (`tenant_retention_set` / `tenant_retention_cleared`)
 *    are one transaction (SEC105). The next daily purge applies it.
 *  - `POST /tenants/:id/erasures`: "Erase this number" across the whole tenant (every account, the
 *    rows with no account), and block it for good unless `add_to_dnc` is false (SEC113).
 *    `super_admin_audit_log` `erase_customer_data` and the tenant's `customer_data.erased` (the
 *    SYSTEM actor) are written in the erasure's transaction, each with the choice and a keyed hash
 *    of the number (SEC102), never the number. `409 call_in_progress` while a call with the number
 *    is live.
 *
 * Errors in the super-admin dialect, as `tenant-access.ts` answers them: a bad id or an unknown or
 * deleted tenant is `404 { error: 'Not Found', message: 'Tenant not found' }`; a bad body is
 * `400 { error: 'Bad Request', details }`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  DATA_RETENTION_MAX_DAYS,
  type SuperAdminTenantRetention,
} from '@magick-agency/contracts/api/platform/super-admin';
import type { CustomerErasureResponse } from '@magick-agency/contracts/api/agency/customer-erasure';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { tenantRepository } from '@magick-agency/db/repositories/tenant.repository';
import {
  tenantDataRetentionRepository,
  type TenantDataRetentionRow,
} from '@magick-agency/db/repositories/tenant-data-retention.repository';
import { config } from '../../../config/index.js';
import { flooredDays } from '../../../maintenance/retention-periods.js';
import { canonicalUuidOrNull } from '../../../utils/uuid.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { setTenantRetentionSchema, superAdminErasureSchema } from '../../validators/super-admin.validator.js';
import { writeSuperAdminAudit } from '../../../audit/super-admin-audit.js';
import { platformAuditLogger } from '../../../audit/platform/audit-logger.js';
import { SYSTEM_AUDIT_ACTOR } from '../../../audit/platform/audit-actor.js';
import { auditNumberHash } from '../../../audit/number-hash.js';
import { ErasureInProgressError, eraseCustomerNumber, tenantErasureScope } from '../../../agency/customer-erasure.js';
import { CALL_IN_PROGRESS_BODY } from '../proxy-agency-customers/erase.js';

type IdRequest = FastifyRequest<{ Params: { id: string } }>;

const NOT_FOUND = { error: 'Not Found', message: 'Tenant not found' } as const;

/** The live tenant's canonical id, or null with the 404 sent (not a uuid, unknown or deleted). */
async function liveTenantOr404(request: IdRequest, reply: FastifyReply): Promise<string | null> {
  const id = canonicalUuidOrNull(request.params.id);
  const tenant = id === null ? null : await tenantRepository.findById(id);
  if (!tenant || tenant.status === 'deleted') {
    void reply.code(404).send(NOT_FOUND);
    return null;
  }
  return id;
}

/** The answer of the GET and the PUT. */
export function retentionOf(tenantId: string, row: TenantDataRetentionRow | null): SuperAdminTenantRetention {
  const deploymentDays = config.retention.agencyRetentionDays;
  return {
    tenant_id: tenantId,
    retention_days: row?.retention_days ?? null,
    deployment_days: deploymentDays,
    // The floor holds for a period saved before it was raised, as the purge applies it (SEC100a).
    effective_days: flooredDays(row?.retention_days ?? deploymentDays, config.retention.minDays),
    min_days: config.retention.minDays,
    max_days: DATA_RETENTION_MAX_DAYS,
    updated_at: row ? row.updated_at.toISOString() : null,
    updated_by: row?.updated_by && row.updated_by_email ? { id: row.updated_by, email: row.updated_by_email } : null,
  };
}

export async function registerSuperAdminCustomerDataRoutes(authApp: FastifyInstance): Promise<void> {
  /** GET /super-admin/tenants/:id/retention */
  authApp.get('/tenants/:id/retention', async (request: IdRequest, reply: FastifyReply) => {
    const id = await liveTenantOr404(request, reply);
    if (id === null) return reply;
    return reply.send(retentionOf(id, await tenantDataRetentionRepository.findByTenant(id)));
  });

  /** PUT /super-admin/tenants/:id/retention — `SetTenantRetentionBody`. */
  authApp.put('/tenants/:id/retention', async (request: IdRequest, reply: FastifyReply) => {
    const id = await liveTenantOr404(request, reply);
    if (id === null) return reply;
    const parsed = parseOr400(setTenantRetentionSchema, request.body, reply, 'platform');
    if (!parsed) return reply;
    const days = parsed.data.retention_days;
    if (days !== null && days < config.retention.minDays) {
      return reply.code(400).send({
        error: 'Bad Request',
        details: [{ path: ['retention_days'], message: `retention_days must be at least ${config.retention.minDays} (RETENTION_MIN_DAYS)` }],
      });
    }
    const admin = request.superAdmin!;
    const row = await withTransaction(async (client) => {
      const { previous } = days === null
        ? await tenantDataRetentionRepository.clear(id, client)
        : await tenantDataRetentionRepository.set(id, days, admin.id, client);
      await writeSuperAdminAudit({
        admin_id: admin.id,
        admin_email: admin.email,
        action: days === null ? 'tenant_retention_cleared' : 'tenant_retention_set',
        resource_type: 'tenant',
        resource_id: id,
        details: { retention_days: days, previous_days: previous, deployment_days: config.retention.agencyRetentionDays },
      }, { client });
      return tenantDataRetentionRepository.findByTenant(id, client);
    }, { pool: getPool() });
    return reply.send(retentionOf(id, row));
  });

  /** POST /super-admin/tenants/:id/erasures — `SuperAdminCustomerErasureRequest`. */
  authApp.post('/tenants/:id/erasures', async (request: IdRequest, reply: FastifyReply) => {
    const id = await liveTenantOr404(request, reply);
    if (id === null) return reply;
    const parsed = parseOr400(superAdminErasureSchema, request.body, reply, 'platform');
    if (!parsed) return reply;
    const { phone_e164: phone, add_to_dnc: addToDnc } = parsed.data;
    const admin = request.superAdmin!;
    const scope = await tenantErasureScope(id);
    let answer: CustomerErasureResponse;
    try {
      answer = await eraseCustomerNumber(scope, phone, { userId: null, addToDnc }, async (client, outcome) => {
        const numberHash = auditNumberHash(phone);
        await writeSuperAdminAudit({
          admin_id: admin.id,
          admin_email: admin.email,
          action: 'erase_customer_data',
          resource_type: 'tenant',
          resource_id: id,
          details: { number_hash: numberHash, counts: outcome.counts, add_to_dnc: addToDnc, dnc: outcome.dnc },
        }, { client });
        await platformAuditLogger.logInTransaction(client, {
          tenant_id: id,
          ...SYSTEM_AUDIT_ACTOR,
          action: 'customer_data.erased',
          resource_type: 'customer_data',
          details: { number_hash: numberHash, scope: 'tenant', account_ids: null, counts: outcome.counts, add_to_dnc: addToDnc, dnc: outcome.dnc, via: 'super_admin' },
        });
      });
    } catch (err) {
      if (err instanceof ErasureInProgressError) return reply.code(409).send(CALL_IN_PROGRESS_BODY);
      throw err;
    }
    return reply.send(answer);
  });
}
