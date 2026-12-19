/*
 * A tenant's dialling policy (docs/security.md §1.2, SEC19): a super admin reads and changes the
 * calling ceiling (SEC10), the countries calls may go to (SEC14) and the most an account admin may
 * set a campaign's pause limit to (SEC17). Part of `super-admin.routes.ts`, inside its
 * authenticated scope.
 *
 * Not tenant-scoped requests (no `x-mgkvc-tenant`): the tenant is the path's, and the routes sit
 * outside the tenant-access request gate, as the tenant-access routes do (docs/tenant-access.md),
 * so a tenant on hold can still be given a narrower policy.
 *
 * The ceiling may be narrower or wider than the platform's, inside the absolute bound (SEC19a,
 * `AGENCY_ABSOLUTE_CALLING_BOUND`, 08:00 to 21:00): a ceiling outside it is refused 400.
 *
 * Errors in the super-admin dialect, as `tenant-access.ts` answers them: a bad id or an unknown or
 * deleted tenant is `404 { error: 'Not Found', message: 'Tenant not found' }`; a bad body is
 * `400 { error: 'Bad Request', details }`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  SuperAdminDiallingPolicyValues,
  SuperAdminTenantDiallingPolicy,
} from '@magick-agency/contracts/api/platform/super-admin';
import {
  tenantDiallingPolicyRepository,
  type TenantDiallingPolicyPatch,
  type TenantDiallingPolicyRow,
} from '@magick-agency/db/repositories/tenant-dialling-policy.repository';
import { tenantRepository } from '@magick-agency/db/repositories/tenant.repository';
import { getPool } from '@magick-agency/db';
import { withTransaction } from '@magick-agency/db/utils/transaction';
import { createChildLogger } from '@magick-agency/observability';
import { AGENCY_ABSOLUTE_CALLING_BOUND } from '@magick-agency/contracts/agency';
import { canonicalUuidOrNull } from '../../../utils/uuid.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { updateTenantDiallingPolicySchema } from '../../validators/super-admin.validator.js';
import { writeSuperAdminAudit } from '../../../audit/super-admin-audit.js';
import {
  platformDiallingPolicy,
  resolveDiallingPolicy,
  type TenantDiallingPolicy,
} from '../../../dialling-policy/policy.js';
import { getDiallingPolicyService } from '../../../dialling-policy/dialling-policy.service.js';

const log = createChildLogger({ component: 'super-admin-dialling-policy' });

type IdRequest = FastifyRequest<{ Params: { id: string } }>;

const NOT_FOUND = { error: 'Not Found', message: 'Tenant not found' } as const;

function valuesOf(policy: TenantDiallingPolicy): SuperAdminDiallingPolicyValues {
  return {
    calling_ceiling: { ...policy.callingCeiling },
    allowed_calling_codes: policy.allowedCallingCodes === '*' ? '*' : [...policy.allowedCallingCodes],
    max_abandonment_ceiling_pct: policy.maxAbandonmentCeilingPct,
  };
}

function bodyOf(tenantId: string, row: TenantDiallingPolicyRow | null): SuperAdminTenantDiallingPolicy {
  const platform = platformDiallingPolicy();
  return {
    tenant_id: tenantId,
    effective: valuesOf(resolveDiallingPolicy(row, platform)),
    platform: valuesOf(platform),
    overrides: {
      calling_ceiling: row?.calling_ceiling_start && row.calling_ceiling_end
        ? { start: row.calling_ceiling_start.slice(0, 5), end: row.calling_ceiling_end.slice(0, 5) }
        : null,
      allowed_calling_codes: row?.allowed_calling_codes ? [...row.allowed_calling_codes] : null,
      max_abandonment_ceiling_pct: row?.max_abandonment_ceiling_pct ?? null,
    },
    dialled_calling_codes: row ? [...row.dialled_calling_codes] : [],
    calling_ceiling_bound: { ...AGENCY_ABSOLUTE_CALLING_BOUND },
    updated_at: row ? row.updated_at.toISOString() : null,
  };
}

/** The tenant id, canonical; null (404 sent) when it is not a uuid, or not a live tenant. */
async function liveTenantIdOr404(request: IdRequest, reply: FastifyReply): Promise<string | null> {
  const id = canonicalUuidOrNull(request.params.id);
  const tenant = id === null ? null : await tenantRepository.findById(id);
  if (id === null || !tenant || tenant.status === 'deleted') {
    void reply.code(404).send(NOT_FOUND);
    return null;
  }
  return id;
}

/**
 * SEC19a: a tenant's ceiling lies inside the absolute bound (08:00 to 21:00). It may be narrower
 * or wider than the platform's 8 AM–7 PM (ruling SEC-B: a super admin sets a different ceiling per
 * tenant, 9 AM–9 PM for a client that is not a lender, say), never past the bound.
 */
export function insideAbsoluteCallingBound(ceiling: { start: string; end: string }): boolean {
  const bound = AGENCY_ABSOLUTE_CALLING_BOUND;
  return minutes(ceiling.start) >= minutes(bound.start) && minutes(ceiling.end) <= minutes(bound.end);
}

/** `HH:MM` (both validated by now, `24:00` included) as minutes past midnight. */
function minutes(hhmm: string): number {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export async function registerSuperAdminDiallingPolicyRoutes(authApp: FastifyInstance): Promise<void> {
  /** GET /super-admin/tenants/:id/dialling-policy — `SuperAdminTenantDiallingPolicy`, from the table. */
  authApp.get('/tenants/:id/dialling-policy', async (request: IdRequest, reply: FastifyReply) => {
    const id = await liveTenantIdOr404(request, reply);
    if (id === null) return reply;
    return reply.send(bodyOf(id, await tenantDiallingPolicyRepository.findByTenant(id)));
  });

  /**
   * PUT /super-admin/tenants/:id/dialling-policy — `UpdateTenantDiallingPolicyBody`; 200 with the
   * policy as stored. Audited (`update_dialling_policy`) with the values before and after and the
   * reason, in the change's transaction (SEC19e); this process's cached policy for the tenant is
   * dropped once it commits, any other process's within its 30 s cache.
   */
  authApp.put('/tenants/:id/dialling-policy', async (request: IdRequest, reply: FastifyReply) => {
    const id = await liveTenantIdOr404(request, reply);
    if (id === null) return reply;
    const parsed = parseOr400(updateTenantDiallingPolicySchema, request.body, reply, 'platform');
    if (!parsed) return reply;
    const { reason, ...change } = parsed.data;
    if (change.calling_ceiling && !insideAbsoluteCallingBound(change.calling_ceiling)) {
      const bound = AGENCY_ABSOLUTE_CALLING_BOUND;
      return reply.code(400).send({
        error: 'Bad Request',
        details: [{
          path: ['calling_ceiling'],
          message: `The calling hours must lie between ${bound.start} and ${bound.end} in the customer's local time: no tenant may call outside them.`,
        }],
      });
    }
    const patch: TenantDiallingPolicyPatch = {
      ...(change.calling_ceiling !== undefined ? { calling_ceiling: change.calling_ceiling } : {}),
      ...(change.allowed_calling_codes !== undefined ? { allowed_calling_codes: change.allowed_calling_codes } : {}),
      ...(change.max_abandonment_ceiling_pct !== undefined
        ? { max_abandonment_ceiling_pct: change.max_abandonment_ceiling_pct }
        : {}),
    };
    // The change and its audit row in one transaction (SEC19e): a row that cannot be written
    // leaves the policy as it was. The cache is dropped only after the commit, so no read in
    // between can cache a change that is then rolled back.
    const after = await withTransaction(async (client) => {
      const before = bodyOf(id, await tenantDiallingPolicyRepository.findByTenant(id, client));
      const row = await tenantDiallingPolicyRepository.upsert(id, patch, request.superAdmin!.id, client);
      const stored = bodyOf(id, row);
      await writeSuperAdminAudit({
        admin_id: request.superAdmin!.id,
        admin_email: request.superAdmin!.email,
        action: 'update_dialling_policy',
        resource_type: 'tenant',
        resource_id: id,
        details: { tenant_id: id, reason, before: before.overrides, after: stored.overrides },
      }, { client });
      return stored;
    }, { pool: getPool() });
    getDiallingPolicyService().invalidate(id);
    log.info({ tenantId: id, adminId: request.superAdmin!.id, changed: Object.keys(patch) }, 'Tenant dialling policy changed');
    return reply.send(after);
  });
}
