import type { FastifyInstance } from 'fastify';
import type { CampaignCallerIdStandingResponse } from '@magick-agency/contracts/api/agency/phone-numbers';
import { requirePermission } from '../../../rbac/rbac.middleware.js';
import { fetchOwnedCoreCampaign } from '../helpers/core-campaign.js';
import { agencyCampaignRepository } from '../../../db/repositories/agency.repository.js';
import { callerIdStanding } from '../../../agency/service-caller-ids.js';

/**
 * `GET /proxy/agency/campaigns/:id/caller-id-standing` (docs/decisions.md AN7): each caller ID
 * the campaign stores, dialable or why not, so its Caller IDs list can show a number it may no
 * longer dial with an explanation and a Remove button. `agency.campaigns.read`; the campaign is
 * proved the caller's by the ownership probe (tenant and account) first.
 */
export async function registerCallerIdStandingRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string } }>('/campaigns/:id/caller-id-standing', {
    preHandler: requirePermission('agency.campaigns.read'),
  }, async (request, reply) => {
    const probe = await fetchOwnedCoreCampaign(request, request.params.id);
    if (!probe.ok) return reply.code(probe.status).send(probe.body);
    const campaign = await agencyCampaignRepository.findById(request.params.id);
    if (!campaign || campaign.tenant_id !== request.tenantId) {
      return reply.code(404).send({ error: 'Not Found', code: 'campaign_not_found', message: 'Campaign not found.' });
    }
    const body: CampaignCallerIdStandingResponse = { caller_ids: await callerIdStanding(campaign) };
    return reply.send(body);
  });
}
