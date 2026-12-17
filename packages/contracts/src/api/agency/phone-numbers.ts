/**
 * The organisation's phone numbers and which accounts may use each (docs/decisions.md
 * AN1–AN16, docs/carriers.md). Super admins add, edit, retire and assign numbers to an
 * organisation; an Organisation admin decides which of its accounts may call from each
 * (Manas, 17 Dec 2026).
 *
 * A number is either for **all accounts** (no account tags: every account of the
 * organisation may use it, now and future) or **dedicated** to chosen accounts (tagged).
 * A dedicated number never appears in another account's pickers, and is never dialled by
 * another account's campaign (AN4, AN5).
 */

/** One account a dedicated number serves. */
export interface NumberAccountUse {
  account_id: string;
  account_name: string;
  /** This number is the account's default caller ID (New campaign fills it in, AN8). */
  is_default: boolean;
}

/** A campaign that has the number among its caller IDs (and is not finished). */
export interface NumberCampaignUse {
  campaign_id: string;
  campaign_name: string;
  account_id: string;
  account_name: string;
  status: string;
}

/** The live inbound route answering the number, if any. */
export interface NumberInboundRoute {
  route_id: string;
  route_name: string;
  account_id: string;
  account_name: string;
}

/**
 * One row of `GET /phone-numbers/organisation` (floor `agency.phone_numbers.manage`, a
 * seat covering the whole organisation).
 */
export interface OrganisationPhoneNumber {
  /** The organisation's assignment of the number: the id the edit routes take. */
  assignment_id: string;
  phone_number_id: string;
  phone_number: string;
  label: string | null;
  /** The carrier's key (`voicelink`, `plivo`, `twilio`, …); the UI shows its customer-facing name. */
  provider_name: string;
  /** Null: the service's own carrier account; else the organisation's own carrier account. */
  telephony_credential_id: string | null;
  /** `all`: every account may use it. `accounts`: only {@link accounts}. */
  used_by: 'all' | 'accounts';
  accounts: NumberAccountUse[];
  campaigns: NumberCampaignUse[];
  inbound_route: NumberInboundRoute | null;
  /** Whether a call to the number can reach a route at all (linked at the carrier). */
  inbound_linked: boolean;
}

export interface OrganisationPhoneNumbersResponse {
  phone_numbers: OrganisationPhoneNumber[];
}

/**
 * What to do with the inbound route on a number when its account loses the number (AN11):
 * take the number off the route, or move it to a route of an account that keeps it. Never
 * left to happen silently: without it the save is refused `inbound_route_affected`.
 */
export type NumberInboundAction =
  | { action: 'detach' }
  | { action: 'move'; route_id: string };

/**
 * `PUT /phone-numbers/organisation/:assignmentId/accounts`: who may call from the number.
 *
 * - `{ used_by: 'all' }`: every account (the tags are removed; account defaults go with them).
 * - `{ used_by: 'accounts', accounts }`: only these accounts, at least one; `is_default`
 *   makes the number that account's default caller ID (an account has at most one default:
 *   the previous one stops being its default).
 */
export type UpdateNumberAccountsBody =
  | { used_by: 'all'; inbound?: NumberInboundAction }
  | {
    used_by: 'accounts';
    accounts: Array<{ account_id: string; is_default: boolean }>;
    inbound?: NumberInboundAction;
  };

/** The 200 body: the number as the list reads it after the save. */
export interface UpdateNumberAccountsResponse {
  phone_number: OrganisationPhoneNumber;
}

/**
 * `GET /phone-numbers/organisation/:assignmentId/impact?accounts=<id>,<id>` (absent: all
 * accounts): what a save would take away, for the warning shown before it (AN10). Campaigns
 * in accounts that would lose the number, the inbound route if its account would lose it,
 * and the routes it could move to.
 */
export interface NumberAccountsImpactResponse {
  campaigns: NumberCampaignUse[];
  inbound_route: NumberInboundRoute | null;
  /** Live routes in accounts that keep the number, to move it to. */
  move_targets: Array<{ route_id: string; route_name: string; account_id: string; account_name: string }>;
}

/**
 * The `code` of a refused number edit, in `{ error, code, message }`:
 *  - `account_not_found` (400): an account that is not this organisation's;
 *  - `no_accounts` (400): "Only these accounts" with none ticked;
 *  - `default_not_ticked` (400): a default on an account that is not ticked;
 *  - `inbound_route_affected` (409): the account of the number's inbound route would lose
 *    it, and the body says nothing about the route (AN11);
 *  - `move_target_invalid` (400): the route to move to is not a live route of an account
 *    that keeps the number, or the number cannot be put on it.
 */
export const NUMBER_ACCOUNTS_ERROR_CODES = [
  'account_not_found',
  'no_accounts',
  'default_not_ticked',
  'inbound_route_affected',
  'move_target_invalid',
] as const;
export type NumberAccountsErrorCode = (typeof NUMBER_ACCOUNTS_ERROR_CODES)[number];

/**
 * A caller ID a campaign stores that it may not dial (AN6, AN7), on
 * `GET /proxy/agency/campaigns/:id/caller-id-standing`:
 *  - `other_accounts`: the number is dedicated to other accounts of the organisation;
 *  - `not_in_inventory`: the number is not one of the organisation's active numbers on the
 *    service's carrier account (enforced only when the service caller-ID check is on, AN2);
 *  - `retired`: the number is no longer usable on its carrier account;
 *  - `own_carrier_account`: the campaign dials on the service's carrier account and the number
 *    is on one of the organisation's own carrier accounts (CR9): it is dialled only by a
 *    campaign on that carrier account.
 */
export type CallerIdStandingReason = 'other_accounts' | 'not_in_inventory' | 'retired' | 'own_carrier_account';

export interface CampaignCallerIdStanding {
  phone_number: string;
  dialable: boolean;
  reason?: CallerIdStandingReason;
}

export interface CampaignCallerIdStandingResponse {
  caller_ids: CampaignCallerIdStanding[];
}
