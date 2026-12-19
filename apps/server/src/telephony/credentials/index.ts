// The process's one credential service, built from config on first use (decision B19).
import { config } from '../../config/index.js';
import { tenantRepository } from '@magick-agency/db/repositories/tenant.repository';
import { telephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import { phoneNumberRepository } from '@magick-agency/db/repositories/phone-number.repository';
import { getPool } from '@magick-agency/db';
import type { CredentialSealer } from './credential-sealer.js';
import { sdkKms, sealerFor, type KmsLike } from './kms-key-wrapper.js';
import { staticAwsCredentials } from '../../storage/s3.js';
import { TelephonyCredentialService } from './credential-service.js';
import { TelephonyInboundService } from './inbound-service.js';
import { agencyInboundCallRepository, agencyInboundRouteRepository } from '../../db/repositories/agency.repository.js';
import { findInboundCarrier } from '../inbound/inbound-carriers.js';
import { recordSuperAdminAudit } from '../../audit/super-admin-audit.js';

let service: TelephonyCredentialService | null = null;
let inboundService: TelephonyInboundService | null = null;

/**
 * The sealer for the configured master key (the KMS key, else the env keyring), or null when
 * neither is set: no `TELEPHONY_CREDENTIAL_KMS_KEY_ID` and `TELEPHONY_CREDENTIAL_KEYS` has no
 * entries. "No entries" is the config schema's own test (`keyringEntries`), so a blank,
 * whitespace or comma-only value the schema accepts as "store off" is off here too,
 * instead of reaching `EnvKeyringWrapper` and throwing on the first call (which
 * `startVoice` makes unconditionally).
 */
export function buildSealerFromConfig(
  cfg: { keyring: string; activeKeyId: string; kmsKeyId?: string | undefined },
  kms: (keyArn: string) => KmsLike = (keyArn) => sdkKms(keyArn, staticAwsCredentials(config.s3)),
): CredentialSealer | null {
  // SEC128: with a KMS key, new seals are wrapped by KMS (`sealerFor`).
  return sealerFor(cfg, kms);
}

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
