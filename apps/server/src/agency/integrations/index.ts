/*
 * The process's MagickVoice transport and link service, built from config on first use
 * (docs/integrations.md §3, §5). `AGENCY_MAGICKVOICE_TRANSPORT` picks the transport: `fetch`
 * (`magickvoice-fetch-transport.ts`, the one file that calls MagickVoice) or `fake`
 * (`fake-integration-transport.ts`, tests and the e2e stack). The key is sealed with the
 * server's credential sealer (`TELEPHONY_CREDENTIAL_KEYS`), read per call so a test can swap it.
 */
import { config } from '../../config/index.js';
import { buildSealerFromConfig } from '../../telephony/credentials/index.js';
import type { CredentialSealer } from '../../telephony/credentials/credential-sealer.js';
import { agencyIntegrationLinkRepository } from '../../db/repositories/agency.repository.js';
import { FakeIntegrationTransport } from './fake-integration-transport.js';
import { createMagickVoiceFetchTransport } from './magickvoice-fetch-transport.js';
import type { IntegrationTransport } from './integration-transport.js';
import { IntegrationLinkService } from './integration-link-service.js';

let transport: IntegrationTransport | null = null;
let sealer: CredentialSealer | null | undefined;
let service: IntegrationLinkService | null = null;

/** The configured transport. */
export function getIntegrationTransport(): IntegrationTransport {
  if (!transport) {
    const mv = config.agency.magickvoice;
    transport = mv.transport === 'fake'
      ? new FakeIntegrationTransport()
      : createMagickVoiceFetchTransport({ baseUrl: mv.baseUrl, timeoutMs: mv.timeoutMs });
  }
  return transport;
}

function getSealer(): CredentialSealer | null {
  if (sealer === undefined) sealer = buildSealerFromConfig(config.telephonyCredentials);
  return sealer;
}

export function getIntegrationLinkService(): IntegrationLinkService {
  if (!service) {
    service = new IntegrationLinkService({
      repo: agencyIntegrationLinkRepository,
      sealer: getSealer,
      transport: getIntegrationTransport,
    });
  }
  return service;
}

/** Tests: the transport every later call uses (null: back to the configured one). */
export function setIntegrationTransportForTests(t: IntegrationTransport | null): void {
  transport = t;
}

/** Tests: the sealer (null: no keyring; undefined: back to the configured one). */
export function setIntegrationSealerForTests(s: CredentialSealer | null | undefined): void {
  sealer = s;
}

export { FakeIntegrationTransport, fakeIdentity, fakeTransportError } from './fake-integration-transport.js';
export { IntegrationLinkService, MAGICKVOICE_PROVIDER, toWireLink } from './integration-link-service.js';
export type { IntegrationActor, IntegrationRefusal, IntegrationResult } from './integration-link-service.js';
export { IntegrationTransportError } from './integration-transport.js';
export type { IntegrationIdentity, IntegrationSendRequest, IntegrationSendResult, IntegrationTransport } from './integration-transport.js';
