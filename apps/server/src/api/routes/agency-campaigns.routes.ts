import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../middleware/auth.middleware.js';
import type { AccountConcurrencyGuard } from '../../core/account-concurrency-guard.js';
import type { AgencyPredictiveHoldReason } from '@magick-agency/contracts/agency';
import type { AgencyCampaignRecord } from '../../db/models/agency.model.js';
import { registerCampaignCrudRoutes } from './agency-campaigns/crud.js';
import { registerCampaignStatsRoutes } from './agency-campaigns/stats.js';
import { registerCampaignSpineRoutes } from './agency-campaigns/spine.js';
import { registerCampaignRetryRoutes } from './agency-campaigns/retry.js';
import { registerCampaignLifecycleRoutes } from './agency-campaigns/lifecycle.js';
import { registerCampaignArchiveRoutes } from './agency-campaigns/archive.js';
import { registerAbandonClipRoutes } from './agency-campaigns/abandon-clips.js';
export { parseStatusFilter } from './agency-campaigns/crud.js';

/**
 * Campaign CRUD + lifecycle. The campaign is an EXECUTION object with one table,
 * `agency_campaigns`; the public API layer's proxy routes keep no copy of their own —
 * two writable copies of one business object is how they drift.
 *
 * **No concurrency setter appears here, deliberately.** The dialing ceiling is the
 * account's `max_concurrent_calls`, which is super-admin-only; a campaign reads it
 * and never sets it. `GET /:id/stats` reports utilisation against it read-only.
 */

/**
 * Dependencies the STATS route needs and no other route here does.
 *
 * The health strip's diagnoses need DNC availability and the account concurrency
 * counter, both of which live on objects this file has no other access to. Injected
 * the same way `agencyRoutes` receives its runtime, rather than reached through a
 * module singleton — the alternative makes every test in this file construct a
 * Redis.
 *
 * Narrowed to the two METHODS the stats strip calls, rather than to the objects
 * that own them. A test can then supply a faithful stub that type-checks on its
 * own terms, instead of casting a narrow literal through `never` — and a cast is
 * how a test ends up asserting against a permanently degraded strip without
 * anything saying so.
 */

/*
 * The two `runtime` members are typed structurally rather than as
 * `Pick<AgencyRuntime[...]>`, and `callManager` is the telephony guard host
 * (`TelephonyGuardHost`, which owns `accountConcurrencyGuard`). `dnc.appliedVersion` has
 * no Redis set behind it (decision B8): `agencyPlugin` supplies a probe of the same DNC
 * read the pre-dial gate makes, answering `null` exactly when that gate would halt — see
 * `agency/dnc-availability.ts`.
 */
export interface AgencyCampaignRouteDeps {
  runtime: {
    dnc: { appliedVersion(tenantId: string): Promise<number | null> };
    /**
     * Agent liveness for the supervisor floor's connected column.
     *
     * One method and no more, for the reason this whole interface is written in
     * methods: a test supplies a two-line stub that type-checks on its own terms
     * instead of constructing a `StationRegistry` and a Redis.
     *
     * Deliberately `connectedBySession` rather than `ownerOf` — the latter cannot
     * distinguish a Redis fault from an absent key, so it would report every agent
     * disconnected during a blip. See the method's own comment.
     */
    stations: {
      connectedBySession(sessionIds: readonly string[]): Promise<Map<string, boolean>>;
      /**
       * IQ56: the floor's "can take inbound calls" column, from the stations this process holds
       * (`StationRegistry.inboundCapabilityBySession`); a session missing from the map is `null`.
       */
      inboundCapabilityBySession(sessionIds: readonly string[]): Map<string, boolean>;
    };
    /**
     * The predictive brake of this process's pacing engine (`PredictivePacingState.ratioNow`): a
     * campaign's calls per free agent now, null when this process does not lead it (PR18).
     * Optional: without it (a test's stub, no runtime) the stats serve `predictive.ratio: null`.
     * `holdReasonNow` (`PredictivePacingState.holdReasonNow`): why the brake itself holds the
     * campaign back now, null when it does not or this process does not lead it.
     */
    predictive?: {
      ratioNow(campaignId: string): number | null;
      holdReasonNow?(campaignId: string): AgencyPredictiveHoldReason | null;
    };
  };
  callManager: {
    accountConcurrencyGuard: Pick<AccountConcurrencyGuard, 'getDistributedAccountCount'>;
  };
  /**
   * How long one campaign's stats read is shared between requests
   * (`AGENCY_CAMPAIGN_STATS_CACHE_MS`, `agency/campaign-stats-reads.ts`). `agencyPlugin` passes
   * its context's config, so a test app's `configure` reaches it; absent, the loaded config's.
   */
  statsCacheMs?: number;
  /** Told of a campaign started or resumed (`AgencyDialer.forgetTrunkTrouble`). Never throws. Optional: a test's stub. */
  campaignRunning?(campaign: AgencyCampaignRecord): Promise<void>;
}

export async function agencyCampaignRoutes(
  app: FastifyInstance,
  deps: AgencyCampaignRouteDeps,
): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  // The routes, by family (`./agency-campaigns/`), on THIS instance so the hook
  // above applies to each of them; their shared guards are `./agency-campaigns/guards.ts`.
  await registerCampaignCrudRoutes(app);
  await registerCampaignStatsRoutes(app, deps);
  await registerCampaignSpineRoutes(app);
  await registerCampaignRetryRoutes(app);
  await registerCampaignLifecycleRoutes(app, deps);
  await registerCampaignArchiveRoutes(app);
  // The account's abandon clips (docs/predictive.md PR16): the recordings a campaign may name.
  await registerAbandonClipRoutes(app);
}
