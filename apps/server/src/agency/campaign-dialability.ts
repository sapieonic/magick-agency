/*
 * Whether a campaign can place a call on its carrier account right now, beyond its own
 * row: its carrier can dial from this server at all (PL12), the caller IDs that are still
 * dialable (PL13 on a tenant's account, CR9 on the service's) and the carrier's concurrency
 * allocation (PL14). Read at the dial
 * (pacing, the agent's own dials, the soft phone), at start and resume (a refusal a
 * supervisor can act on, {@link campaignDialBlockers}), and by the health strip.
 *
 * ── PL12: a tenant-account carrier that cannot dial from this server ─────────────────
 *
 * A campaign pinned to a tenant carrier account whose carrier cannot place calls from this
 * server (`carrierDialReady`: its webhook base is not configured) would have every dial
 * refused before the carrier, so it is not started. The service's own account is judged only
 * on a carrier whose service account is optional (`serviceAccountDialReady`, docs/twilio.md
 * TW3): one that is not configured is not started either. A service account required at load
 * (VoiceLink's) is not judged here.
 *
 * ── PL13: a stored caller ID is dialled only while the carrier account still has it ──
 *
 * A campaign pinned to a tenant's own carrier account (`telephony_credential_id`) stores
 * its caller IDs when they are chosen. A number sync can later retire one (the carrier
 * no longer lists it), a super-admin can retire or unassign it, or untag it from the
 * account. Such a number stays in `caller_ids` (a save leaves it there, `campaign-carrier.ts`)
 * but is never dialled: the carrier refuses the call (each one charged to a contact) or
 * presents a number the tenant no longer owns. So the dial rotates only the stored numbers
 * that are still `active` on that credential and available to the campaign's account
 * (`findCredentialNumbersForAccount`, the rule the write itself applies).
 *
 * ── CR9: a campaign on the service's own account never dials a number pinned to a credential ─
 *
 * A campaign on the service's own account (no credential) dials its stored numbers
 * (`usableCallerIds`) except every one that is a number pinned to ANY credential, whatever its
 * status or tenant (`phoneNumberRepository.findPinnedAmong`, the rule the write applies): that is
 * a tenant's own number, and dialling it on the service's account bills and presents it on the
 * wrong carrier account. The write refuses such a number (`campaign-carrier.ts`), but a campaign
 * can still hold one: written before CR9, inherited by a retry, or holding a number that a move
 * (CR6), a hand-added number or a sync pinned after the campaign was written.
 *
 * ── AN5, AN2: and never a number another account has, nor (switched on) one the organisation lacks ─
 *
 * It also skips a number of the organisation dedicated to OTHER accounts (AN5: an Organisation
 * admin narrowed it; always), and, while `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK` is on, a
 * number that is not one of the organisation's active numbers on the service's account of the
 * campaign's own carrier (AN2: a number on VoiceLink's service account is not dialled by a
 * campaign on Twilio's). With the switch off such a number is dialled, as before this rule; the one-off report
 * lists the campaigns holding one (`scripts/report-service-campaign-caller-ids.ts`). The rule is
 * `service-caller-ids.ts`'s, shared with the write. A tag change clears the cache.
 *
 * The read is cached per campaign, carrier account, carrier and pool for {@link DIALABLE_CACHE_TTL_MS},
 * so a pacing tick costs nothing between reads; a sync, retire, unassign, a number added by hand
 * or moved onto a tenant's account clears the WHOLE cache ({@link invalidateDialableCallerIds}),
 * service-account campaigns' entries included, so the very next dial sees it. The cache is a
 * {@link GenerationTtlCache}: a read that started before a clear does not store what it
 * read when it returns (it would put a retired number back for a whole TTL). A lookup that
 * finds an entry expired deletes it, and a full cache drops its expired entries before
 * its oldest.
 *
 * With media workers (`MEDIA_WORKERS`) every worker keeps its own cache: the dials that run
 * there (the agent's own call, the wrap-up redial, the tagged soft phone) read it. The
 * clear runs where the change is made (the super-admin routes, in the primary), and the
 * primary sends it to every worker (`dialable.invalidate`, {@link onDialableCallerIdsInvalidated},
 * `cluster/primary.ts`), which clears its own ({@link clearDialableCallerIdCache}). A lost
 * message costs at most the TTL.
 *
 * ── PL14: a carrier with no allocation on a per-carrier breakdown cannot dial ─────────
 *
 * An account on a per-carrier concurrency breakdown (`provider_breakdown`) admits a call
 * only against its carrier's allocation, and a carrier with no allocation row (or zero)
 * has none: every dial is refused at admission, which pacing reads as back-pressure, so
 * the campaign runs and places nothing. {@link carrierCapacityMissing} names that state:
 * start and resume are refused for it, and the health strip says it of a running one.
 * It applies to every carrier, the service's own included.
 *
 * Messages are British English and name no carrier brand (they reach the console).
 */
import { gossipTrunkRepository } from '@magick-agency/db/repositories/gossip-trunk.repository';
import { phoneNumberRepository } from '@magick-agency/db/repositories/phone-number.repository';
import { providerConcurrencyRepository } from '@magick-agency/db/repositories/provider-concurrency.repository';
import { tenantPhoneAssignmentRepository } from '@magick-agency/db/repositories/tenant-phone-assignment.repository';
import type { AgencyCampaignRecord } from '../db/models/agency.model.js';
import { carrierHasServiceAccount, carrierNumbersNeedTrunk } from '../telephony/carrier-catalog.js';
import { carrierDialReady, serviceAccountDialReady } from '../telephony/carrier-dial-readiness.js';
import { createChildLogger } from '@magick-agency/observability';
import { DEFAULT_CAMPAIGN_PROVIDER } from './campaign-carrier.js';
import { usableCallerIds } from './pacing/caller-id-pool.js';
import { campaignProvider, serviceCallerIdsRefused } from './service-caller-ids.js';
import { GenerationTtlCache, MAX_TRACKED_GENERATIONS } from './pacing/read-cache.js';

const log = createChildLogger({ component: 'agency-campaign-dialability' });

/** How long one read of a campaign's dialable caller IDs is reused. */
export const DIALABLE_CACHE_TTL_MS = 15_000;
const DIALABLE_CACHE_MAX_ENTRIES = 5_000;

export type DialabilityCampaign = Pick<AgencyCampaignRecord, 'id' | 'tenant_id' | 'account_id' | 'caller_ids' | 'telephony_credential_id' | 'telephony_provider'>;

const cache = new GenerationTtlCache<string[]>(
  DIALABLE_CACHE_TTL_MS, () => Date.now(), MAX_TRACKED_GENERATIONS, DIALABLE_CACHE_MAX_ENTRIES,
);

/** Who else must hear of a clear: the primary's relay to its media workers. */
const invalidationListeners = new Set<() => void>();

/**
 * Forget every cached read, here and (through {@link onDialableCallerIdsInvalidated}) in
 * every media worker: a number was synced, retired, unassigned, re-tagged, added by hand or
 * moved onto a tenant's account (which takes it out of every service-account campaign's pool).
 */
export function invalidateDialableCallerIds(): void {
  clearDialableCallerIdCache();
  for (const listener of invalidationListeners) {
    try {
      listener();
    } catch (err) {
      log.warn({ err }, 'Could not relay a dialable caller-ID invalidation — the other processes see it within the cache TTL');
    }
  }
}

/**
 * Forget every cached read in THIS process only: what a media worker runs when the primary
 * relays a clear. A read in flight across it stores nothing (the cache's generation moved).
 */
export function clearDialableCallerIdCache(): void {
  cache.clear();
}

/** Hear every {@link invalidateDialableCallerIds} of this process. Returns the unsubscribe. */
export function onDialableCallerIdsInvalidated(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}

/** The cache's name for the service's own carrier account (a credential is a UUID). */
const SERVICE_ACCOUNT = 'service';

/**
 * The caller IDs a campaign's dials may use now, in its stored order: on a tenant's own carrier
 * account those still active on its credential and available to the account (PL13); on the
 * service's own account all of them but the numbers pinned to a credential (CR9), the numbers
 * dedicated to other accounts (AN5) and, with the inventory check on, the numbers that are not
 * the organisation's on the service's account of the campaign's carrier (AN2). A failed read
 * rejects (the caller treats it as it treats any other failed read on its path).
 */
export async function dialableCallerIds(campaign: DialabilityCampaign): Promise<string[]> {
  const pool = usableCallerIds(campaign as AgencyCampaignRecord);
  if (pool.length === 0) return pool;
  const account = campaign.telephony_credential_id || SERVICE_ACCOUNT;
  const key = dialableCacheKey(campaign.id, account, campaignProvider(campaign), pool);
  const hit = cache.get(key);
  if (hit) return hit;
  // Read before the read starts: a clear while it runs moves it, and the store is skipped.
  const generation = cache.generation(key);
  const numbers = account === SERVICE_ACCOUNT
    ? withoutPinned(pool, await serviceUndialable(campaign.tenant_id, campaign.account_id, campaignProvider(campaign), pool))
    : keepOnly(pool, await tenantPhoneAssignmentRepository.findCredentialNumbersForAccount(
      campaign.tenant_id, campaign.account_id, account, pool,
    ));
  cache.setIf(key, generation, numbers);
  return numbers;
}

/**
 * The numbers of `numbers` a service-account campaign of the account on carrier `provider` may
 * not dial: pinned numbers (CR9), numbers dedicated to other accounts (AN5), and, with the
 * inventory check on, numbers that are not the organisation's on the service's account of that
 * carrier (AN2; `service-caller-ids.ts`).
 */
async function serviceUndialable(
  tenantId: string,
  accountId: string,
  provider: string,
  numbers: readonly string[],
): Promise<string[]> {
  const [pinned, refused] = await Promise.all([
    phoneNumberRepository.findPinnedAmong(numbers),
    serviceCallerIdsRefused(tenantId, accountId, provider, numbers),
  ]);
  return [...pinned, ...refused.keys()];
}

function keepOnly(pool: readonly string[], allowed: readonly string[]): string[] {
  const set = new Set(allowed);
  return pool.filter((n) => set.has(n));
}

function withoutPinned(pool: readonly string[], pinned: readonly string[]): string[] {
  const set = new Set(pinned);
  return pool.filter((n) => !set.has(n));
}

/**
 * One cached read: the campaign, its carrier account and carrier (a move from one carrier's
 * service account to another's is a different inventory, AN2) and its stored pool.
 */
function dialableCacheKey(campaignId: string, account: string, provider: string, pool: readonly string[]): string {
  return `${campaignId}|${account}|${provider}|${pool.join(',')}`;
}

/** The campaign with its caller IDs narrowed to the dialable ones, for a path that reads the row. */
export async function withDialableCallerIds<T extends DialabilityCampaign>(campaign: T): Promise<T> {
  return { ...campaign, caller_ids: await dialableCallerIds(campaign) };
}

/**
 * {@link withDialableCallerIds} for many campaigns at once (the soft phone's list of
 * campaigns to tag a call with), in their order: each answer the cache holds, then one read
 * per organisation, account, carrier account and carrier for the rest, over the union of their
 * pools, each campaign's numbers filtered from it. On the service's own account that read is of
 * the pinned numbers (CR9) and of the account's standing for each number (AN5, AN2), which
 * depend on the account and the carrier, so two service-account campaigns share a read only
 * when both match. The same numbers as one read per campaign: within one read the rule is per
 * number.
 */
export async function withDialableCallerIdsAll<T extends DialabilityCampaign>(
  campaigns: readonly T[],
): Promise<T[]> {
  const out = [...campaigns];
  const reads = new Map<string, {
    tenantId: string; accountId: string; account: string; provider: string; numbers: Set<string>;
    campaigns: Array<{ index: number; pool: string[]; key: string; generation: number }>;
  }>();
  campaigns.forEach((campaign, index) => {
    const account = campaign.telephony_credential_id || SERVICE_ACCOUNT;
    const provider = campaignProvider(campaign);
    const pool = usableCallerIds(campaign as DialabilityCampaign as AgencyCampaignRecord);
    const key = dialableCacheKey(campaign.id, account, provider, pool);
    const known = pool.length === 0 ? pool : cache.get(key);
    if (known) {
      out[index] = { ...campaign, caller_ids: known };
      return;
    }
    // One read per organisation, account, carrier account and carrier: a number's standing for a
    // service-account campaign depends on the account it may be dedicated to (AN5) and on the
    // carrier whose service account it must be on (AN2).
    const readKey = `${campaign.tenant_id}|${campaign.account_id}|${account}|${provider}`;
    let read = reads.get(readKey);
    if (!read) {
      read = { tenantId: campaign.tenant_id, accountId: campaign.account_id, account, provider, numbers: new Set(), campaigns: [] };
      reads.set(readKey, read);
    }
    for (const n of pool) read.numbers.add(n);
    // Each key's generation before any read starts, as in `dialableCallerIds`.
    read.campaigns.push({ index, pool, key, generation: cache.generation(key) });
  });
  await Promise.all([...reads.values()].map(async (read) => {
    const numbers = [...read.numbers];
    let narrow: (pool: readonly string[]) => string[];
    if (read.account === SERVICE_ACCOUNT) {
      const undialable = await serviceUndialable(read.tenantId, read.accountId, read.provider, numbers);
      narrow = (pool) => withoutPinned(pool, undialable);
    } else {
      const allowed = await tenantPhoneAssignmentRepository.findCredentialNumbersForAccount(
        read.tenantId, read.accountId, read.account, numbers,
      );
      narrow = (pool) => keepOnly(pool, allowed);
    }
    for (const { index, pool, key, generation } of read.campaigns) {
      const dialable = narrow(pool);
      cache.setIf(key, generation, dialable);
      out[index] = { ...campaigns[index]!, caller_ids: dialable };
    }
  }));
  return out;
}

/**
 * Whether the campaign's account is on a per-carrier concurrency breakdown that gives the
 * campaign's carrier no lines (PL14): every dial would be refused at admission. False on
 * the single-total mode, where every carrier shares the account's total.
 */
export async function carrierCapacityMissing(
  campaign: Pick<AgencyCampaignRecord, 'tenant_id' | 'account_id' | 'telephony_provider'>,
): Promise<boolean> {
  const allocation = await providerConcurrencyRepository.getProviderLimit(
    campaign.tenant_id, campaign.account_id, (campaign.telephony_provider || DEFAULT_CAMPAIGN_PROVIDER).toLowerCase(),
  );
  return allocation.mode === 'provider_breakdown' && (allocation.limit ?? 0) <= 0;
}

export type CampaignDialBlockerCode = 'carrier_not_ready' | 'campaign_caller_ids_unavailable' | 'carrier_capacity_unallocated';

/** A reason the campaign's carrier account cannot place a call now: its start or resume refusal. */
export interface CampaignDialBlocker {
  status: 409;
  code: CampaignDialBlockerCode;
  message: string;
}

// Two causes, one message: the server cannot receive the carrier's call updates, or the
// service's own account on that carrier is not configured. So it names neither (nor the vendor).
const CARRIER_NOT_READY: CampaignDialBlocker = {
  status: 409,
  code: 'carrier_not_ready',
  message: 'This campaign’s carrier account cannot place calls yet, as it is not fully set up on the platform. '
    + 'Contact support to finish setting it up, or move the campaign to another carrier account.',
};

const CALLER_IDS_UNAVAILABLE: CampaignDialBlocker = {
  status: 409,
  code: 'campaign_caller_ids_unavailable',
  message: 'None of this campaign’s caller IDs is available on its carrier account any more, so it cannot place calls. '
    + 'Choose numbers that are still available in the campaign’s settings, or contact support if numbers are missing.',
};

const CARRIER_CAPACITY_UNALLOCATED: CampaignDialBlocker = {
  status: 409,
  code: 'carrier_capacity_unallocated',
  message: 'This account has no call capacity on this campaign’s carrier, so it cannot place calls. '
    + 'Contact support to add capacity for this carrier, or move the campaign to another carrier.',
};

/**
 * The PL12 check alone: a campaign whose carrier account cannot dial from this server, or null.
 * A tenant carrier account by `carrierDialReady`; the service's own account by
 * `serviceAccountDialReady` (TW3), which passes a service account required at load unjudged. A
 * null credential on a carrier with no service account is left to the account-mode rule (CR8).
 * No read.
 */
export function carrierNotReadyBlocker(
  campaign: Pick<AgencyCampaignRecord, 'telephony_provider' | 'telephony_credential_id'>,
): CampaignDialBlocker | null {
  if (campaign.telephony_credential_id) {
    return carrierDialReady(campaign.telephony_provider, 'tenant') ? null : CARRIER_NOT_READY;
  }
  if (!carrierHasServiceAccount(campaign.telephony_provider)) return null;
  return serviceAccountDialReady(campaign.telephony_provider) ? null : CARRIER_NOT_READY;
}

/** On a carrier whose numbers go out on trunks: every trunk of `numbers` is turned off (docs/gossip.md GS2). */
async function everyTrunkIsOff(
  campaign: Pick<AgencyCampaignRecord, 'tenant_id' | 'telephony_provider'>, numbers: readonly string[],
): Promise<boolean> {
  return carrierNumbersNeedTrunk(campaign.telephony_provider)
    && !(await gossipTrunkRepository.anyOnUsableTrunk(campaign.tenant_id, numbers));
}

/**
 * What blocks the campaign from placing a call now, in the order start and resume answer
 * them (PL12, PL13 or CR9, PL14), or `[]`. Checked after `campaignCredentialStartRefusal` (an
 * inactive account is the first thing to fix). Vendor-free: it reaches the console.
 *
 * The reads run in parallel; the list is read in order. A read that fails rejects, unless an
 * earlier check already blocks: then the list ends there, so the first blocker is the answer
 * the checks run one after another would give.
 */
export async function campaignDialBlockers(
  campaign: DialabilityCampaign & Pick<AgencyCampaignRecord, 'telephony_provider'>,
): Promise<CampaignDialBlocker[]> {
  const checks: Array<[CampaignDialBlocker, Promise<boolean>]> = [
    [CARRIER_NOT_READY, Promise.resolve(carrierNotReadyBlocker(campaign) !== null)],
    // An empty stored pool is not this one (the write refuses it; pacing names it apart).
    [CALLER_IDS_UNAVAILABLE, usableCallerIds(campaign as AgencyCampaignRecord).length > 0
      ? dialableCallerIds(campaign).then((numbers) => numbers.length === 0 || everyTrunkIsOff(campaign, numbers))
      : Promise.resolve(false)],
    [CARRIER_CAPACITY_UNALLOCATED, carrierCapacityMissing(campaign)],
  ];
  // Each read is awaited below, or its failure is moot once an earlier check blocks.
  for (const [, blocked] of checks) blocked.catch(() => undefined);
  const blockers: CampaignDialBlocker[] = [];
  for (const [blocker, blocked] of checks) {
    try {
      if (await blocked) blockers.push(blocker);
    } catch (err) {
      if (blockers.length === 0) throw err;
      break;
    }
  }
  return blockers;
}
