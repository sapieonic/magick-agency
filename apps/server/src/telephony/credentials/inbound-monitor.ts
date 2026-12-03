// Inbound operations on a deployment (docs/inbound.md §3.2, §3.3, §8.1; docs/operations.md
// "Inbound calls"): what an operator must hear about without opening a page.
//
//  - Connect availability (IB8): with media workers on (`MEDIA_WORKERS > 0`) inbound calls are
//    answered but nobody is put through to an agent, and every open route's caller hears the
//    call-back message. `agency_inbound_connect_available` says which, set once at boot, and a
//    boot warning names the condition when any credential has inbound enabled
//    (`agy-inbound-connect-unavailable` alerts on the two together).
//  - Outage cover (§3.3): in production, inbound enabled on a carrier with no off-deployment
//    fallback set (its registry entry names the setting: Plivo's
//    `PLIVO_INBOUND_FALLBACK_ANSWER_URL`, Twilio's `TWILIO_INBOUND_FALLBACK_URL`) means a caller who
//    rings while this deployment is down hears nothing useful (the fallback is our own route, down
//    with us): a boot warning per such carrier.
//  - The Application health check, on a timer: every inbound-enabled credential's carrier
//    Application compared with what is stored (`TelephonyInboundService.health`), every
//    {@link INBOUND_HEALTH_INTERVAL_MS}, the results counted in `agency_inbound_applications`
//    (`agy-inbound-application-broken`, `agy-inbound-application-unchecked`) and each one that is
//    not `ok` logged with its credential and tenant. An Application someone edits in the
//    carrier's console otherwise breaks inbound with no signal: its calls are refused (the token
//    or URL no longer matches) until a super-admin clicks Check health. No credential with
//    inbound enabled: nothing is asked, nothing is logged, the gauges read 0.
//  - Linked numbers whose calls do not reach us, from the same check: on a SIP trunk (TW33,
//    `numbers_on_trunk`: the tenant attached the number to a trunk after its link, so its calls go
//    to the trunk), or on no app or another one and not on a trunk (`numbers_off_app`: moved in
//    the carrier's console, or taken off a trunk, which leaves a Twilio number on no App). Either
//    way its callers silently stop reaching the tenant's agents. Each credential with such numbers
//    is logged with them (with the remedy that works: Re-point puts an off-app number back; a
//    number on a trunk is unlinked, or taken off the trunk and then re-pointed), and their totals
//    across the pass are `agency_inbound_numbers_on_trunk` and `agency_inbound_numbers_off_app`.
//    A check that could not ask the carrier (`unreachable`, `failed`) names none.
//
// Main process only (`bootstrap/voice.ts`), once per deployment.
import { createChildLogger } from '@magick-agency/observability';
import {
  INBOUND_APPLICATION_HEALTHS,
  trackInboundApplicationHealth,
  trackInboundConnectAvailable,
  trackInboundNumbersOffApp,
  trackInboundNumbersOnTrunk,
  type InboundApplicationHealth,
} from '@magick-agency/observability/metrics/agency';
import type { TelephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import type { TelephonyInboundService } from './inbound-service.js';

const log = createChildLogger({ component: 'telephony-inbound-monitor' });

/** How often every inbound-enabled credential's Application is checked. */
export const INBOUND_HEALTH_INTERVAL_MS = 15 * 60 * 1000;

export interface InboundMonitorDeps {
  /** `findInbound` is read at boot only, for the carrier of each credential with inbound enabled. */
  credentials: Pick<TelephonyCredentialRepository, 'listInboundEnabled' | 'findInbound'>;
  inbound: Pick<TelephonyInboundService, 'health'>;
  /** `MEDIA_WORKERS`. */
  mediaWorkers: number;
  /** `NODE_ENV=production` (staging included: it runs production builds). */
  production: boolean;
  /**
   * A carrier's off-deployment fallback answer URL: the env setting that holds it and its value
   * ('' when unset); null for a carrier with no inbound entry (`inboundFallbackOf`, the inbound
   * registry).
   */
  fallbackOf: (provider: string) => { env: string; url: string } | null;
}

const zeroCounts = (): Record<InboundApplicationHealth, number> =>
  Object.fromEntries(INBOUND_APPLICATION_HEALTHS.map((h) => [h, 0])) as Record<InboundApplicationHealth, number>;

/**
 * One health pass over every inbound-enabled credential, one at a time (each a carrier request
 * bounded by its carrier's request timeout). Sets `agency_inbound_applications`,
 * `agency_inbound_numbers_on_trunk` and `agency_inbound_numbers_off_app` and returns the counts;
 * null when the credentials could not be listed (the gauges keep their last values).
 */
export async function runInboundHealthPass(deps: Pick<InboundMonitorDeps, 'credentials' | 'inbound'>): Promise<Record<InboundApplicationHealth, number> | null> {
  let enabled: Awaited<ReturnType<InboundMonitorDeps['credentials']['listInboundEnabled']>>;
  try {
    enabled = await deps.credentials.listInboundEnabled();
  } catch (err) {
    log.warn({ err }, 'Inbound Application health check could not list the credentials with inbound enabled');
    return null;
  }
  const counts = zeroCounts();
  let numbersOnTrunk = 0;
  let numbersOffApp = 0;
  for (const { credential_id: credentialId, tenant_id: tenantId, status } of enabled) {
    let health: InboundApplicationHealth;
    try {
      const r = await deps.inbound.health(credentialId);
      if (r.ok) {
        health = r.value.health.health;
        if (health !== 'ok') {
          log.warn(
            { credentialId, tenantId, credentialStatus: status, health, mismatched: r.value.health.mismatched },
            health === 'unreachable'
              ? 'Inbound Application could not be checked: the carrier did not answer'
              : 'Inbound Application does not match what is stored: its calls are refused until a super-admin re-points it',
          );
        }
        const onTrunk = r.value.health.numbers_on_trunk;
        if (onTrunk.length > 0) {
          numbersOnTrunk += onTrunk.length;
          log.warn(
            { credentialId, tenantId, credentialStatus: status, numbers: onTrunk },
            'Numbers linked to inbound are attached to a SIP trunk on the carrier account: their calls go to the trunk, not here. To leave them on the trunk, a super-admin unlinks them. To take their calls here, the tenant takes them off the trunk, then a super-admin re-points the credential',
          );
        }
        const offApp = r.value.health.numbers_off_app;
        if (offApp.length > 0) {
          numbersOffApp += offApp.length;
          log.warn(
            { credentialId, tenantId, credentialStatus: status, numbers: offApp },
            'Numbers linked to inbound are not on the inbound app at the carrier (moved to another app, or to none): their calls do not reach here. A super-admin re-points the credential to put them back',
          );
        }
      } else {
        health = 'failed';
        log.warn({ credentialId, tenantId, credentialStatus: status, code: r.code }, 'Inbound Application health check refused for a credential');
      }
    } catch (err) {
      health = 'failed';
      log.warn({ err, credentialId, tenantId }, 'Inbound Application health check failed for a credential');
    }
    counts[health]++;
  }
  trackInboundApplicationHealth(counts);
  trackInboundNumbersOnTrunk(numbersOnTrunk);
  trackInboundNumbersOffApp(numbersOffApp);
  return counts;
}

/**
 * The outage-cover warning (§3.3): one per carrier that has a credential with inbound enabled and
 * no off-deployment fallback set, naming that carrier's setting. Never throws.
 */
async function warnMissingFallbacks(
  deps: Pick<InboundMonitorDeps, 'credentials' | 'fallbackOf'>,
  enabled: ReadonlyArray<{ credential_id: string }>,
): Promise<void> {
  const counts = new Map<string, number>();
  for (const { credential_id: credentialId } of enabled) {
    try {
      const provider = (await deps.credentials.findInbound(credentialId))?.provider;
      if (provider) counts.set(provider, (counts.get(provider) ?? 0) + 1);
    } catch (err) {
      log.warn({ err, credentialId }, 'Could not read the carrier of a credential with inbound enabled at boot');
    }
  }
  for (const [provider, inboundCredentials] of counts) {
    const fallback = deps.fallbackOf(provider);
    if (!fallback || fallback.url !== '') continue;
    log.warn(
      { provider, inboundCredentials },
      `Inbound calls are enabled with no ${fallback.env}: while this deployment is down, callers reach a fallback served by this deployment, so they hear nothing. Host the fallback off this deployment, set the URL and re-point each credential (docs/inbound.md §3.3)`,
    );
  }
}

/**
 * Start the monitor: the connect gauge and the boot warnings now, a health pass in the
 * background, then one every `intervalMs` (a pass never starts while the previous one runs).
 * Resolves once the boot warnings are decided; returns the stop function.
 */
export async function startInboundMonitor(deps: InboundMonitorDeps, intervalMs = INBOUND_HEALTH_INTERVAL_MS): Promise<() => void> {
  trackInboundConnectAvailable(deps.mediaWorkers === 0);
  let enabled: Awaited<ReturnType<InboundMonitorDeps['credentials']['listInboundEnabled']>> = [];
  try {
    enabled = await deps.credentials.listInboundEnabled();
  } catch (err) {
    log.warn({ err }, 'Could not read the credentials with inbound enabled at boot');
  }
  const enabledCount = enabled.length;
  if (enabledCount > 0 && deps.mediaWorkers > 0) {
    log.warn(
      { mediaWorkers: deps.mediaWorkers, inboundCredentials: enabledCount },
      'Inbound calls are enabled but MEDIA_WORKERS is above 0: callers are answered, nobody is put through to an agent, and every open route answers with the call-back message (IB8). Run with MEDIA_WORKERS=0 while any credential has inbound enabled',
    );
  }
  if (enabledCount > 0 && deps.production) await warnMissingFallbacks(deps, enabled);

  let running: Promise<unknown> | null = runInboundHealthPass(deps).finally(() => { running = null; });
  const timer = setInterval(() => {
    if (running) return;
    running = runInboundHealthPass(deps).finally(() => { running = null; });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
