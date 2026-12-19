// The process's one credential service, built from config on first use (decision B19).
import { config } from '../../config/index.js';
import { tenantRepository } from '@magick-agency/db/repositories/tenant.repository';
import { telephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import { phoneNumberRepository } from '@magick-agency/db/repositories/phone-number.repository';
import { getPool } from '@magick-agency/db';
import { buildSealerFromConfig } from './configured-sealer.js';
import { TelephonyCredentialService } from './credential-service.js';
import { TelephonyInboundService } from './inbound-service.js';
import { agencyInboundCallRepository, agencyInboundRouteRepository } from '../../db/repositories/agency.repository.js';
import { findInboundCarrier } from '../inbound/inbound-carriers.js';
import { recordSuperAdminAudit } from '../../audit/super-admin-audit.js';

let service: TelephonyCredentialService | null = null;
let inboundService: TelephonyInboundService | null = null;

// The configured sealer's builder lives in `configured-sealer.ts` (shared with the super-admin
// two-step sign-in, SEC42); re-exported here for the callers that already import it from here.
export { buildSealerFromConfig } from './configured-sealer.js';

export function getTelephonyCredentialService(): TelephonyCredentialService {
  if (!service) {
    service = new TelephonyCredentialService({
      repo: telephonyCredentialRepository,
      tenants: tenantRepository,
      sealer: buildSealerFromConfig(config.telephonyCredentials),
      numbers: phoneNumberRepository,
      telephony: config.telephony,
    });
  }
  return service;
}

export function setTelephonyCredentialServiceForTests(s: TelephonyCredentialService | null): void {
  service = s;
  inboundService = null;
}

/**
 * The process's inbound service (`inbound-service.ts`): the credential's inbound Application and
 * the numbers' links, on the credential service above (it opens the secrets), each carrier's
 * inbound client and env settings from the inbound registry (`../inbound/inbound-carriers.ts`:
 * fixed hosts; tests reach a mock carrier through that carrier's test transport) and its public
 * callback base, read per call.
 */
export function getTelephonyInboundService(): TelephonyInboundService {
  if (!inboundService) {
    inboundService = new TelephonyInboundService({
      credentials: getTelephonyCredentialService(),
      repo: telephonyCredentialRepository,
      numbers: phoneNumberRepository,
      routes: agencyInboundRouteRepository,
      calls: agencyInboundCallRepository,
      carrierFor: (credential) => {
        const carrier = findInboundCarrier(credential.provider);
        // The service refuses every carrier action on a carrier that takes no inbound calls first.
        if (!carrier) throw new Error(`No inbound client for carrier ${credential.provider}`);
        return carrier.client(credential, config);
      },
      settings: (provider) => ({
        ...(findInboundCarrier(provider)?.settings(config.telephony) ?? { webhookBaseUrl: '', inboundFallbackAnswerUrl: '' }),
        mediaWorkers: config.processes.mediaWorkers,
      }),
      audit: (entry) => { void recordSuperAdminAudit(entry); },
      pool: getPool(),
    });
  }
  return inboundService;
}

export { TelephonyCredentialService, CredentialUnavailableError, ROTATION_GRACE_SECONDS } from './credential-service.js';
export { TelephonyInboundService } from './inbound-service.js';
export type { ResolvedCredential, ResolvePurpose } from './credential-service.js';
