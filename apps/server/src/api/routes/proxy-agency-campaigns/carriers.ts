/*
 * `GET /proxy/agency/carriers`: the carrier accounts the tenant's campaigns may dial on
 * (decisions B18–B22). Part of `proxy-agency-campaigns.routes.ts`.
 *
 * Answered here, not by an internal handler: it is tenant data (a credential serves every
 * account of its tenant, B20) and holds no campaign, so there is nothing for the dialer
 * runtime to own. The list is what the campaign write accepts (`agency/campaign-carrier.ts`):
 *  - each active carrier with a service account (`carrierHasServiceAccount`) that can dial
 *    from this server (`serviceAccountDialReady`, TW3: a carrier whose service account is
 *    optional and not configured is left out), with no credential. One whose caller IDs come from
 *    our inventory only (GS5) comes last, and only when the tenant has a number on it: nothing
 *    could be dialled on it otherwise, and nobody else's choice or default carrier changes;
 *  - each `active` credential of the tenant on an active carrier that takes tenant
 *    accounts (`carrierTakesTenantAccounts`) and can dial from this server
 *    (`carrierDialReady`, PL12: not while its webhook base is unset): its id, carrier and
 *    label. Never `account_ref`, config or any secret.
 * Each carrier says whether it can dial predictively, detect answering machines and record (its
 * catalogue declarations), and the response whether this server runs media workers, so New
 * campaign and Settings can say why Predictive cannot be chosen (docs/predictive.md §3).
 * Which accounts a carrier offers comes from its catalogue entry's account modes (CR1), not
 * its name.
 *
 * Floor `agency.campaigns.read`: an editor fills the campaign create and edit from it, and a
 * read-only viewer of a campaign's settings is told which carrier account it dials on. It
 * holds labels and ids only, nothing a viewer of the campaign could not already learn.
 */
import type { FastifyInstance } from 'fastify';
import { requirePermission } from '../../../rbac/rbac.middleware.js';
import { telephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import { tenantPhoneAssignmentRepository } from '@magick-agency/db/repositories/tenant-phone-assignment.repository';
import { telephonyProviderRepository } from '../../../db/repositories/telephony-provider.repository.js';
import {
  carrierCallerIdsFromInventoryOnly, carrierDetectsMachines, carrierHasServiceAccount, carrierSupportsPredictive, carrierTakesTenantAccounts,
} from '../../../telephony/carrier-catalog.js';
import { carrierRecordsCalls } from '../../../telephony/carrier-recording.js';
import { carrierDialReady, serviceAccountDialReady } from '../../../telephony/carrier-dial-readiness.js';
import { config } from '../../../config/index.js';
import type { AgencyCarrier, AgencyCarriersResponse } from '@magick-agency/contracts/api/agency/agency-campaign';

/**
 * What New campaign and Settings need of a carrier: to offer predictive and the machine check
 * (docs/predictive.md §3), and to say when its calls are never recorded (docs/gossip.md GS11).
 */
function capabilities(provider: string): Pick<AgencyCarrier, 'supports_predictive' | 'supports_machine_detection' | 'supports_recording'> {
  return {
    supports_predictive: carrierSupportsPredictive(provider),
    supports_machine_detection: carrierDetectsMachines(provider),
    supports_recording: carrierRecordsCalls(provider),
  };
}

/** Registered by `proxyAgencyCampaignsRoutes` on its own instance, after its hooks. */
export async function registerCarrierRoutes(app: FastifyInstance): Promise<void> {
  app.get('/carriers', {
    preHandler: requirePermission('agency.campaigns.read'),
  }, async (request, reply) => {
    const tenantId = request.tenantId!;
    const [providers, credentials] = await Promise.all([
      telephonyProviderRepository.findAll('active'),
      telephonyCredentialRepository.list({ tenantId }),
    ]);
    const active = new Set(providers.map((p) => p.name));
    const service = providers.map((p) => p.name).filter((name) => carrierHasServiceAccount(name) && serviceAccountDialReady(name));
    const byNumberOnly = service.filter(carrierCallerIdsFromInventoryOnly);
    const held = byNumberOnly.length > 0
      ? new Set((await tenantPhoneAssignmentRepository.findByTenantId(tenantId)).map((n) => n.provider_name))
      : new Set<string>();
    const onService = (name: string): AgencyCarrier => ({
      telephony_provider: name, telephony_credential_id: null, label: null, status: 'active', ...capabilities(name),
    });
    const carriers: AgencyCarrier[] = [
      ...service.filter((name) => !carrierCallerIdsFromInventoryOnly(name)).map(onService),
      ...credentials
        .filter((c) => c.status === 'active' && active.has(c.provider) && carrierTakesTenantAccounts(c.provider)
          && carrierDialReady(c.provider, 'tenant'))
        .map((c): AgencyCarrier => ({
          telephony_provider: c.provider, telephony_credential_id: c.id, label: c.label, status: 'active', ...capabilities(c.provider),
        })),
      ...byNumberOnly.filter((name) => held.has(name)).map(onService),
    ];
    const body: AgencyCarriersResponse = { carriers, media_workers: config.processes.mediaWorkers > 0 };
    return reply.send(body);
  });
}
