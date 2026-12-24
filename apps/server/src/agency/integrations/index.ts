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
import { eventsFreshSeconds } from './integration-event-sweep.js';
import { FakeIntegrationTransport } from './fake-integration-transport.js';
import { createMagickVoiceFetchTransport } from './magickvoice-fetch-transport.js';
import type { IntegrationTransport } from './integration-transport.js';
import { IntegrationLinkService, MAGICKVOICE_PROVIDER } from './integration-link-service.js';
import { IntegrationCatalog } from './integration-catalog.js';
import type { ActionRunWorkerDeps } from './action-run-worker.js';
import { automationsEnabled } from './gate.js';
import { createActionRunSendSafety } from './action-run-send-safety.js';
import { actionRunSafetyLimits } from './action-run-safety.js';

let transport: IntegrationTransport | null = null;
let sealer: CredentialSealer | null | undefined;
let service: IntegrationLinkService | null = null;
let catalog: IntegrationCatalog | null = null;

/** The configured transport. */
export function getIntegrationTransport(): IntegrationTransport {
  if (!transport) {
    const mv = config.agency.magickvoice;
    transport = mv.transport === 'fake'
      ? new FakeIntegrationTransport()
      : createMagickVoiceFetchTransport({ baseUrl: mv.baseUrl, timeoutMs: mv.readTimeoutMs, sendTimeoutMs: mv.sendTimeoutMs });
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

/**
 * The automation worker's injections for this process (docs/integrations.md §8, MV36), set by
 * `index.ts` before `startAgency`: the configured transport (in phase 1 its `send` is the fake's,
 * or the fetch transport's refusal, MV3, MV16), the account's unsealed key from its live link, or why
 * there is none (`openKey`, MV41: no link fails the run `integration_not_linked`; a failed link or a
 * key that will not open is tried again with the backoff), the `agency_automations_enabled`
 * flag for the run's tenant and account (`gate.ts`, the read the outcome-save hook makes too, MV47),
 * the safety checks just before each send (`action-run-send-safety.ts`, MV49–MV55), and whether
 * MagickVoice's events flow for the account (its link's events sweep, MV125), which thins the status
 * check's looks (MV126).
 */
export function defaultAutomationWorkerDeps(): ActionRunWorkerDeps {
  return {
    transport: getIntegrationTransport(),
    resolveApiKey: (tenantId, accountId) => getIntegrationLinkService().openKey({ tenantId, accountId }),
    isEnabled: automationsEnabled,
    safety: createActionRunSendSafety(),
    paceLimit: actionRunSafetyLimits,
    // MV125: events flow for the account while its link's events sweep finishes passes.
    eventsFlowing: (tenantId, accountId) => agencyIntegrationLinkRepository.eventsFlowing({ tenantId, accountId, provider: MAGICKVOICE_PROVIDER },
      eventsFreshSeconds(config.agency.automations.eventsSweepSeconds)),
    // MV172: what the editor's and the campaign page's reads already said, else one read of its own.
    automationWaits: {
      known: (tenantId, accountId, automationId) => getIntegrationCatalog().hasWait({ tenantId, accountId }, automationId),
      learn: (tenantId, accountId, automationId) => getIntegrationCatalog().learnWait({ tenantId, accountId }, automationId),
    },
  };
}

/**
 * The rule editor's live reads of the linked account (MV77–MV80): the account's key from its live
 * link, the configured transport read per call (so a test's swap reaches it), a minute's cache.
 */
export function getIntegrationCatalog(): IntegrationCatalog {
  if (!catalog) {
    catalog = new IntegrationCatalog({
      linkRef: (scope) => getIntegrationLinkService().linkRef(scope),
      openKey: (scope) => getIntegrationLinkService().openKey(scope),
      transport: getIntegrationTransport,
    });
  }
  return catalog;
}

/** Tests: the transport every later call uses (null: back to the configured one). The catalogue's cache is cleared. */
export function setIntegrationTransportForTests(t: IntegrationTransport | null): void {
  transport = t;
  catalog?.clear();
}

/** Tests: the sealer (null: no keyring; undefined: back to the configured one). */
export function setIntegrationSealerForTests(s: CredentialSealer | null | undefined): void {
  sealer = s;
}

export {
  FAKE_CAPABILITIES,
  FakeIntegrationTransport,
  fakeAutomation,
  fakeAutomationStep,
  fakeDescribedAutomation,
  fakeBodyParameter,
  fakeConnection,
  fakeIdentity,
  fakeTemplate,
  fakeTransportError,
  fakeValidationError,
} from './fake-integration-transport.js';
export { IntegrationLinkService, MAGICKVOICE_PROVIDER, toWireLink } from './integration-link-service.js';
export type { IntegrationActor, IntegrationRefusal, IntegrationResult, OpenedIntegrationKey } from './integration-link-service.js';
export { IntegrationTransportError } from './integration-transport.js';
export type {
  IntegrationConnection,
  IntegrationIdentity,
  IntegrationMessage,
  IntegrationPage,
  IntegrationSendMessageRequest,
  IntegrationSendMessageResult,
  IntegrationTemplate,
  IntegrationTransport,
} from './integration-transport.js';
