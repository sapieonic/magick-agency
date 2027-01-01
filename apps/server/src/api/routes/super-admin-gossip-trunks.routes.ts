import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { GossipTrunkErrorCode, GossipTrunkResponse } from '@magick-agency/contracts/api/platform/super-admin-gossip-trunks';
import { superAdminMiddleware } from '../../auth/super-admin.middleware.js';
import { writeSuperAdminAudit } from '../../audit/super-admin-audit.js';
import { safeIssues } from '../../telephony/credentials/safe-issues.js';
import { getGossipTrunkService, type GossipTrunkService, type TrunkResult, type TrunkWrite } from '../../telephony/gossip/gossip-trunk-service.js';
import { createGossipTrunkSchema, updateGossipTrunkSchema } from '../../telephony/gossip/gossip-trunk-settings.js';

/*
 * The SIP trunks of the `gossip` carrier, for super-admins (docs/gossip.md GS7). The wire contract
 * is `@magick-agency/contracts/api/platform/super-admin-gossip-trunks`; which number is on which
 * trunk is `super-admin-phone.routes.ts` (`POST /phone-numbers` and `/phone-numbers/:id/trunk`).
 *
 *  - The password is write-only: `password_set` is all any answer says of it, a 400 names fields
 *    and never what was typed, and an audit entry says only that it changed.
 *  - The list always answers: while the carrier is not configured (`configured: false`), and while
 *    the edge is down (one health read with a short timeout). Every write is refused then with
 *    `gossip_not_configured`, or only saved and pushed once the edge is back.
 */

/** Each code's HTTP status, for these routes and the phone routes that answer the same codes. */
export const GOSSIP_TRUNK_ERROR_STATUS: Record<GossipTrunkErrorCode, number> = {
  gossip_not_configured: 409,
  credential_store_unavailable: 503,
  invalid_input: 400,
  tenant_not_found: 404,
  trunk_not_found: 404,
  duplicate_label: 409,
  password_required: 400,
  trunk_changed: 409,
  trunk_in_use: 409,
  trunk_required: 400,
  trunk_not_allowed: 409,
  trunk_reserved: 409,
  phone_number_not_found: 404,
  phone_number_deleted: 409,
};

const idParams = z.object({ id: z.string().uuid() });

function sendFailure(reply: FastifyReply, r: Extract<TrunkResult<unknown>, { ok: false }>): FastifyReply {
  const status = GOSSIP_TRUNK_ERROR_STATUS[r.code];
  // A reviewed, fixed message: the app-wide mask would replace it with "contact support".
  if (status >= 500) reply.request.preserveReviewedUpstreamError = true;
  return reply.code(status).send({ error: r.code, message: r.message, ...(r.path ? { details: [{ path: r.path, message: r.message }] } : {}) });
}

function badRequest(reply: FastifyReply, err: z.ZodError): FastifyReply {
  return reply.code(400).send({ error: 'invalid_input', message: 'Check the settings and try again', details: safeIssues(err.issues) });
}

/** The trunk's id, or null once its 404 is sent. */
function trunkId(request: FastifyRequest, reply: FastifyReply): string | null {
  const p = idParams.safeParse(request.params);
  if (p.success) return p.data.id;
  sendFailure(reply, { ok: false, code: 'trunk_not_found', message: 'This trunk is not there any more' });
  return null;
}

export async function superAdminGossipTrunkRoutes(
  app: FastifyInstance,
  opts: { service?: () => GossipTrunkService } = {},
): Promise<void> {
  const service = opts.service ?? getGossipTrunkService;
  app.addHook('preHandler', superAdminMiddleware);

  const audit = (request: FastifyRequest, action: string, id: string | null, details: Record<string, unknown>) =>
    writeSuperAdminAudit({
      admin_id: request.superAdmin!.id,
      admin_email: request.superAdmin!.email,
      action,
      resource_type: 'gossip_trunk',
      ...(id ? { resource_id: id } : {}),
      details,
    });
  const auditWrite = (request: FastifyRequest, action: string, { trunk, passwordChanged, passwordVersion, previous }: TrunkWrite) =>
    audit(request, action, trunk.id, {
      label: trunk.label, tenant_id: trunk.tenant_id, enabled: trunk.enabled, settings: trunk.settings,
      password_set: trunk.password_set, password_changed: passwordChanged, password_version: passwordVersion,
      ...(previous ? { previous } : {}),
    });

  /** GET /super-admin/gossip/trunks — every trunk with its status, and how the edge is. */
  app.get('/gossip/trunks', async (_request, reply) => reply.send(await service().list()));

  /** POST /super-admin/gossip/trunks — add a trunk and send it. */
  app.post('/gossip/trunks', async (request, reply) => {
    const off = service().unconfigured();
    if (off) return sendFailure(reply, off);
    const parsed = createGossipTrunkSchema.safeParse(request.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const r = await service().create(parsed.data, request.superAdmin!.id);
    if (!r.ok) return sendFailure(reply, r);
    await auditWrite(request, 'create_gossip_trunk', r.value);
    return reply.code(201).send({ trunk: r.value.trunk } satisfies GossipTrunkResponse);
  });

  /** POST /super-admin/gossip/trunks/sync — send every trunk again, and wait a little for the result. */
  app.post('/gossip/trunks/sync', async (request, reply) => {
    const r = await service().sendAgain();
    if (!r.ok) return sendFailure(reply, r);
    await audit(request, 'sync_gossip_trunks', null, { ...r.value });
    return reply.send(r.value);
  });

  /** PUT /super-admin/gossip/trunks/:id — the whole trunk as it should be; on and off included. */
  app.put('/gossip/trunks/:id', async (request, reply) => {
    const off = service().unconfigured();
    if (off) return sendFailure(reply, off);
    const id = trunkId(request, reply);
    if (!id) return reply;
    const parsed = updateGossipTrunkSchema.safeParse(request.body);
    if (!parsed.success) return badRequest(reply, parsed.error);
    const r = await service().update(id, parsed.data, request.superAdmin!.id);
    if (!r.ok) return sendFailure(reply, r);
    await auditWrite(request, 'update_gossip_trunk', r.value);
    return reply.send({ trunk: r.value.trunk } satisfies GossipTrunkResponse);
  });

  /** DELETE /super-admin/gossip/trunks/:id — refused while a number that is not deleted is on it. */
  app.delete('/gossip/trunks/:id', async (request, reply) => {
    const id = trunkId(request, reply);
    if (!id) return reply;
    const r = await service().delete(id);
    if (!r.ok) return sendFailure(reply, r);
    await audit(request, 'delete_gossip_trunk', id, { label: r.value.label, tenant_id: r.value.tenant_id, settings: r.value.config });
    return reply.code(204).send();
  });
}
