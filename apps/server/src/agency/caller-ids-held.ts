/**
 * Whether a running campaign dials nothing because every caller ID it could dial from waits for a
 * line (docs/gossip.md §5): held by the carrier's adapter (its trunk is full, down or silent), or on
 * a trunk with as many of our calls as it takes. The health strip's `caller_ids_waiting`, by the two
 * tests pacing makes before it claims anybody (`pacing-engine.ts`). Reads nothing for a carrier that
 * holds no caller IDs.
 */
import { gossipTrunkRepository } from '@magick-agency/db/repositories/gossip-trunk.repository';
import type { AgencyCampaignRecord } from '../db/models/agency.model.js';
import { getCallerIdHolds } from '../telephony/caller-id-hold.js';
import { carrierHoldsBusyCallerIds, carrierNumbersNeedTrunk } from '../telephony/carrier-catalog.js';

export async function allCallerIdsWaiting(
  campaign: Pick<AgencyCampaignRecord, 'telephony_provider'>,
  dialable: readonly string[],
): Promise<boolean> {
  const provider = campaign.telephony_provider;
  if (dialable.length === 0 || !carrierHoldsBusyCallerIds(provider)) return false;
  const free = await getCallerIdHolds().withoutHeld(provider, dialable);
  if (free.length === 0) return true;
  if (!carrierNumbersNeedTrunk(provider)) return false;
  const trunks = await gossipTrunkRepository.linesOf(free);
  const onATrunk = new Set(trunks.flatMap((t) => t.callerIds));
  if (free.some((n) => !onATrunk.has(n))) return false;
  const full = await Promise.all(trunks.map(async (t) => (await gossipTrunkRepository.liveCalls(t.trunkId)) >= t.limit));
  return full.every(Boolean);
}
