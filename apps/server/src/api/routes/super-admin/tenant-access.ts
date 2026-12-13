/*
 * Tenant access (docs/tenant-access.md TA11, TA12): a super admin puts a tenant's account on
 * hold, changes the hold's text, previews what a hold would touch, and restores it. Part of
 * `super-admin.routes.ts`, inside its authenticated scope.
 *
 * Errors in the super-admin dialect, as `tenants.ts` answers them: a bad id or an unknown or
 * deleted tenant is `404 { error: 'Not Found', message: 'Tenant not found' }`; a bad body is
 * `400 { error: 'Bad Request', details }` (`parseOr400`, `'platform'`).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type {
  RestoreTenantAccessResponse,
  SetTenantAccessResponse,
  SuperAdminTenantAccess,
  SuperAdminTenantAccessImpact,
} from '@magick-agency/contracts/api/platform/super-admin';
import { tenantAccessRepository } from '@magick-agency/db/repositories/tenant-access.repository';
import { tenantRepository } from '@magick-agency/db/repositories/tenant.repository';
import { canonicalUuidOrNull } from '../../../utils/uuid.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { restoreTenantAccessSchema, setTenantAccessSchema } from '../../validators/super-admin.validator.js';
import {
  TenantNotFoundError,
  getTenantAccessService,
  stateFromRow,
  superAdminAccessOf,
  type TenantAccessActor,
} from '../../../tenant-access/index.js';

type IdRequest = FastifyRequest<{ Params: { id: string } }>;

const NOT_FOUND = { error: 'Not Found', message: 'Tenant not found' } as const;

function actorOf(request: FastifyRequest): TenantAccessActor {
  const ua = request.headers['user-agent'];
  return {
    superAdminId: request.superAdmin!.id,
    email: request.superAdmin!.email,
    ip: request.ip ?? null,
    userAgent: typeof ua === 'string' ? ua.slice(0, 500) : null,
  };
}

/** The tenant exists and is not deleted. */
async function liveTenant(id: string): Promise<boolean> {
  const tenant = await tenantRepository.findById(id);
  return !!tenant && tenant.status !== 'deleted';
}

/**
 * The route's tenant id, canonical so the cache, the gates and the broadcast key the tenant as the
 * database does; null (the 404 sent) when it is not a uuid.
 */
function tenantIdOr404(request: IdRequest, reply: FastifyReply): string | null {
  const id = canonicalUuidOrNull(request.params.id);
  if (id === null) void reply.code(404).send(NOT_FOUND);
  return id;
}

/** A live tenant's read: `read` runs beside the tenant check, its answer dropped when the tenant is not live (404). */
async function readLiveTenantOr404<T>(id: string, reply: FastifyReply, read: (id: string) => Promise<T>): Promise<{ value: T } | null> {
  const [live, value] = await Promise.all([liveTenant(id), read(id)]);
  if (live) return { value };
  void reply.code(404).send(NOT_FOUND);
  return null;
}

/** Run a hold change and send the body it answers; an unknown or deleted tenant (`TenantNotFoundError`) is the 404. */
async function sendOrTenantNotFound<T>(reply: FastifyReply, change: () => Promise<T>): Promise<FastifyReply> {
  let body: T;
  try {
    body = await change();
  } catch (err) {
    if (err instanceof TenantNotFoundError) return reply.code(404).send(NOT_FOUND);
    throw err;
  }
  return reply.send(body);
}

export async function registerSuperAdminTenantAccessRoutes(authApp: FastifyInstance): Promise<void> {
  /**
   * GET /super-admin/tenants/:id/access — `SuperAdminTenantAccess`, read from the table (not the
   * cache), internal note included.
   */
  authApp.get('/tenants/:id/access', async (request: IdRequest, reply: FastifyReply) => {
    const id = tenantIdOr404(request, reply);
    if (id === null) return reply;
    const read = await readLiveTenantOr404(id, reply, (t) => tenantAccessRepository.findByTenant(t));
    if (!read) return reply;
    const row = read.value;
    const body: SuperAdminTenantAccess = superAdminAccessOf(id, row ? stateFromRow(row) : null);
    return reply.send(body);
  });

  /** GET /super-admin/tenants/:id/access/impact — `SuperAdminTenantAccessImpact`, for the form's preview. */
  authApp.get('/tenants/:id/access/impact', async (request: IdRequest, reply: FastifyReply) => {
    const id = tenantIdOr404(request, reply);
    if (id === null) return reply;
    const read = await readLiveTenantOr404(id, reply, (t) => tenantAccessRepository.impact(t));
    if (!read) return reply;
    const body: SuperAdminTenantAccessImpact = read.value;
    return reply.send(body);
  });

  /**
   * PUT /super-admin/tenants/:id/access — put the account on hold, or change the hold's text
   * (`since` kept). 200 `SetTenantAccessResponse`; `campaigns_paused` is non-empty only on
   * active → on hold (TA7).
   */
  authApp.put('/tenants/:id/access', async (request: IdRequest, reply: FastifyReply) => {
    const id = tenantIdOr404(request, reply);
    if (id === null) return reply;
    const parsed = parseOr400(setTenantAccessSchema, request.body, reply, 'platform');
    if (!parsed) return reply;
    return sendOrTenantNotFound(reply, async (): Promise<SetTenantAccessResponse> => {
      const result = await getTenantAccessService().set({ tenantId: id, ...parsed.data }, actorOf(request));
      return { access: superAdminAccessOf(id, result.state), campaigns_paused: result.campaignsPaused };
    });
  });

  /**
   * POST /super-admin/tenants/:id/access/restore — the account is active again. Nothing is
   * resumed (TA7). Restoring an active tenant is a no-op that still answers 200 and writes no
   * audit row. The body is required (`internal_note`, null allowed): a missing one is a 400.
   */
  authApp.post('/tenants/:id/access/restore', async (request: IdRequest, reply: FastifyReply) => {
    const id = tenantIdOr404(request, reply);
    if (id === null) return reply;
    const parsed = parseOr400(restoreTenantAccessSchema, request.body, reply, 'platform');
    if (!parsed) return reply;
    return sendOrTenantNotFound(reply, async (): Promise<RestoreTenantAccessResponse> => {
      await getTenantAccessService().restore(id, parsed.data.internal_note, actorOf(request));
      return { access: superAdminAccessOf(id, null) };
    });
  });
}
