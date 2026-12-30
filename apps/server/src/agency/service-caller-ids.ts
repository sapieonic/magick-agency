import { phoneNumberRepository } from '@magick-agency/db/repositories/phone-number.repository';
import { tenantPhoneAssignmentRepository, type ServiceNumberStanding } from '@magick-agency/db/repositories/tenant-phone-assignment.repository';
import type { CampaignCallerIdStanding } from '@magick-agency/contracts/api/agency/phone-numbers';
import { config } from '../config/index.js';
import { carrierCallerIdsFromInventoryOnly } from '../telephony/carrier-catalog.js';
import { usableCallerIds } from './pacing/caller-id-pool.js';
import { AGENCY_CAMPAIGN_COLUMN_DEFAULTS } from '@magick-agency/contracts/agency';

/**
 * The caller-ID rule for a campaign on the service's own carrier account in one account
 * (docs/decisions.md AN2, AN5, AN6), in one place for the write (`campaign-carrier.ts`), the
 * dial (`campaign-dialability.ts`) and the console's standing read:
 *
 *  - a number dedicated to OTHER accounts of the organisation is never taken nor dialled,
 *    always (AN5): an Organisation admin narrowing a number is honoured at once;
 *  - a number that is not one of the organisation's active numbers on the service's carrier
 *    account OF THE CAMPAIGN'S CARRIER (a number on VoiceLink's service account is not one a
 *    campaign on Twilio's may present) is refused and dropped only while
 *    `AGENCY_SERVICE_CALLER_ID_INVENTORY_CHECK` is on (AN2). It is off until the one-off report
 *    has been worked through, because before this rule any string passed, and switching it on
 *    drops such numbers from running campaigns.
 *
 * On a carrier that declares `callerIdsFromInventoryOnly` that half is always on (docs/gossip.md
 * GS5): a number without a trunk of ours cannot be dialled from.
 *
 * Pinned numbers (CR9) are judged separately, before this, and stay refused either way.
 */

/**
 * The campaign's carrier as the inventory check reads it: its `telephony_provider`, an unset
 * column being the default's, lower-cased (the standing read compares names ignoring case).
 */
export function campaignProvider(campaign: { telephony_provider: string | null }): string {
  return (campaign.telephony_provider || AGENCY_CAMPAIGN_COLUMN_DEFAULTS.telephony_provider).toLowerCase();
}

/** Whether the inventory half of the rule is on (`config.agency.serviceCallerIdInventoryCheck`). */
let inventoryCheckOverride: boolean | null = null;

export function serviceCallerIdInventoryCheckOn(): boolean {
  // Read as "on only when set true": a partial config (a test double, an older block) is off,
  // which is the default the switch ships with.
  return inventoryCheckOverride ?? (config.agency?.serviceCallerIdInventoryCheck === true);
}

/** Tests only: force the switch; `null` reads the config again. */
export function setServiceCallerIdInventoryCheckForTests(on: boolean | null): void {
  inventoryCheckOverride = on;
}

/**
 * Why a standing keeps a number out on carrier `provider`, under the switch as it is now; null when
 * it may be used.
 */
export function serviceStandingRefusal(
  standing: ServiceNumberStanding | undefined,
  provider: string,
): Exclude<ServiceNumberStanding, 'available'> | null {
  const s = standing ?? 'not_in_inventory';
  if (s === 'available') return null;
  if (s === 'other_accounts') return 'other_accounts';
  return serviceCallerIdInventoryCheckOn() || carrierCallerIdsFromInventoryOnly(provider) ? 'not_in_inventory' : null;
}

/**
 * The numbers of `numbers` a service-account campaign of the account on carrier `provider` (its
 * `telephony_provider`) may NOT use, with why.
 */
export async function serviceCallerIdsRefused(
  tenantId: string,
  accountId: string,
  provider: string,
  numbers: readonly string[],
): Promise<Map<string, Exclude<ServiceNumberStanding, 'available'>>> {
  const out = new Map<string, Exclude<ServiceNumberStanding, 'available'>>();
  if (numbers.length === 0) return out;
  const standing = await tenantPhoneAssignmentRepository.serviceNumberStanding(tenantId, accountId, provider, numbers);
  for (const n of numbers) {
    const refusal = serviceStandingRefusal(standing.get(n), provider);
    if (refusal) out.set(n, refusal);
  }
  return out;
}

/**
 * Where each caller ID a campaign stores stands (AN7): dialable, or why not. The console's
 * Caller IDs list shows a stored number it may not dial with this reason and a Remove button.
 * The same rules as the dial: on a tenant's own carrier account the credential's numbers the
 * account may use (PL13), on the service's the pinned rule (CR9) and the rule above.
 *
 * On a tenant's own carrier account a number the account may not dial is `other_accounts` when
 * it is dedicated to other accounts, `retired` when it is on that carrier account but no longer
 * usable (retired, unassigned from the organisation), and `not_in_inventory` when it was never
 * a number of that carrier account.
 */
export async function callerIdStanding(campaign: {
  tenant_id: string;
  account_id: string;
  caller_ids: readonly string[];
  telephony_credential_id: string | null;
  telephony_provider: string | null;
}): Promise<CampaignCallerIdStanding[]> {
  // The numbers the dial reads (`usableCallerIds`: trimmed, blanks dropped), once each.
  const numbers = [...new Set(usableCallerIds({ caller_ids: [...campaign.caller_ids] }))];
  if (numbers.length === 0) return [];
  if (campaign.telephony_credential_id) {
    const credentialId = campaign.telephony_credential_id;
    const [allowedList, knownList, elsewhereList] = await Promise.all([
      tenantPhoneAssignmentRepository.findCredentialNumbersForAccount(campaign.tenant_id, campaign.account_id, credentialId, numbers),
      tenantPhoneAssignmentRepository.credentialNumbersAmong(credentialId, numbers),
      tenantPhoneAssignmentRepository.dedicatedElsewhere(campaign.tenant_id, campaign.account_id, numbers),
    ]);
    const allowed = new Set(allowedList);
    const known = new Set(knownList);
    const elsewhere = new Set(elsewhereList);
    return numbers.map((n): CampaignCallerIdStanding => {
      if (allowed.has(n)) return { phone_number: n, dialable: true };
      if (elsewhere.has(n)) return { phone_number: n, dialable: false, reason: 'other_accounts' };
      return { phone_number: n, dialable: false, reason: known.has(n) ? 'retired' : 'not_in_inventory' };
    });
  }
  const [pinned, refused] = await Promise.all([
    phoneNumberRepository.findPinnedTenantsAmong(numbers),
    serviceCallerIdsRefused(campaign.tenant_id, campaign.account_id, campaignProvider(campaign), numbers),
  ]);
  // A pinned number is never dialled on the service's account (CR9). On the organisation's own
  // carrier account it is its own number on the wrong carrier account; on another's, not its.
  const pinnedTo = new Map<string, boolean>();
  for (const p of pinned) pinnedTo.set(p.phone_number, (pinnedTo.get(p.phone_number) ?? false) || p.tenant_id === campaign.tenant_id);
  return numbers.map((n) => {
    if (pinnedTo.has(n)) {
      return { phone_number: n, dialable: false, reason: pinnedTo.get(n) ? 'own_carrier_account' as const : 'not_in_inventory' as const };
    }
    const why = refused.get(n);
    return why ? { phone_number: n, dialable: false, reason: why } : { phone_number: n, dialable: true };
  });
}
