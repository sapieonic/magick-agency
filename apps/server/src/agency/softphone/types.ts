/**
 * The soft-phone runtime's refusals and actor (docs/softphone.md §4, §6): what
 * `AgencyRuntime.softphone` answers instead of throwing.
 *
 * **Every refusal's `code` is an `AgencySoftphoneErrorCode`** (pinned below at
 * compile time), and its other fields are already the WIRE names of the refusal
 * body that code is narrowed to (`AgencySoftphoneDncListedRefusal`,
 * `AgencySoftphoneOutsideHoursRefusal`, …), so the public API layer answers
 * `{ error, message, ...refusal }` with the HTTP status the contract names beside
 * the code (`errors.ts`). No HTTP here, and no RBAC: the API layer vouches for the
 * actor's flags as it does for `on_behalf`.
 */
import type {
  AgencyCallingHoursLimit,
  AgencyCallingWindow,
  AgencyCallingWindowTimezoneSource,
  AgencyDestinationRefusalReason,
  AgencyManualCall,
  AgencySoftphoneDispositionInvalidRefusal,
  AgencySoftphoneDncListedRefusal,
  AgencySoftphoneErrorCode,
} from '@magick-agency/contracts/agency';
import type { TenantAccessErrorCode } from '@magick-agency/contracts/errors';
import { TENANT_ACCESS_REFUSAL_MESSAGE } from '@magick-agency/contracts/api/platform/tenant-access';
import type { CallFieldIssue } from './call-fields.js';
import { promiseRefusalMessage } from '../disposition.js';

/** Who is acting, and where, as the public API layer resolved and vouched for it. */
export interface SoftphoneActor {
  /** The request's tenant and account: every session and call is scoped to both. */
  tenantId: string;
  accountId: string;
  /** The authenticated user (`agent_user_id`). */
  userId: string;
  /**
   * The API layer has checked `agency.supervise`. On a call, it lets the actor act
   * on another agent's call (`on_behalf`); on `placeCall`, it lets them tag any
   * campaign of the account rather than only the ones they are staffed on.
   */
  supervise: boolean;
}

/** The refusal a soft-phone operation answers, by code. */
export type SoftphoneRefusal =
  | { code: 'session_not_found' }
  | { code: 'wrong_session_kind' }
  | { code: 'not_on_softphone' }
  | { code: 'invalid_number' }
  | { code: 'caller_id_not_allowed'; allowed_codes: string[] }
  | { code: 'campaign_not_taggable' }
  /** The account's "Every call must belong to a campaign" is on and the dial names none (docs/call-log.md §5). */
  | { code: 'campaign_required' }
  | { code: 'override_note_invalid'; details: CallFieldIssue[] }
  | { code: 'fields_invalid'; details: CallFieldIssue[] }
  | { code: 'contact_in_flight'; campaign_id: string; contact_id: string }
  /** SEC7: another call to this number in this account is live; one dial per number at a time. */
  | { code: 'customer_being_called' }
  | { code: 'contact_assigned_elsewhere' }
  /** The number is on an inbound call to the account (docs/inbound.md §5.4, MC4). */
  | { code: 'customer_on_inbound_call'; inbound_call_id: string }
  /**
   * The return from the soft phone (`setAvailableGuarded`) on a session that holds an inbound call
   * owing its outcome (docs/inbound.md §6): the inbound family's code, as the campaign session
   * routes answer the soft phone's `manual_call_live`.
   */
  | { code: 'inbound_call_live'; inbound_call_id: string }
  | {
    code: 'outside_calling_hours';
    window: AgencyCallingWindow;
    timezone_source: AgencyCallingWindowTimezoneSource;
    next_open_at: string | null;
    /** SEC11: the tenant's calling ceiling, read in `window.timezone`. */
    ceiling: { start: string; end: string };
    /** SEC11: which closed it, the window or the ceiling. */
    limit: AgencyCallingHoursLimit;
    /** SEC13: whether this caller may place it with `overrides.hours_note` (a supervisor, inside the ceiling). */
    overridable: boolean;
  }
  /** SEC13: an hours note from someone who may not call outside the window (only a supervisor may). */
  | { code: 'hours_override_not_allowed' }
  /** SEC14, SEC15: the number's country may not be called, or it is in a blocked range. No override. */
  | { code: 'destination_not_allowed'; reason: AgencyDestinationRefusalReason; calling_code: string | null }
  | { code: 'dnc_listed'; entry: AgencySoftphoneDncListedRefusal['entry'] }
  /** SEC1: on the DNC list, and the actor may not call it anyway (a supervisor must). */
  | { code: 'dnc_override_not_allowed'; entry: AgencySoftphoneDncListedRefusal['entry'] }
  /** SEC3: the actor has used their DNC overrides for the window. */
  | { code: 'dnc_override_limit_reached'; limit: number; window_hours: number }
  | { code: 'dnc_unavailable' }
  | { code: 'manual_call_live'; call: AgencyManualCall }
  | { code: 'outcome_pending'; call: AgencyManualCall }
  | { code: 'concurrency_limit' }
  | { code: 'station_unavailable' }
  | { code: 'dial_failed' }
  | { code: 'carrier_account_unavailable' }
  /**
   * The tenant's account is on hold: the bridge's bottom guard refused the dial
   * (docs/tenant-access.md TA6), or the return from the soft phone would end a started break
   * as `available` (TA51). The tenant access family's code, not a soft-phone one. The API
   * layer answers it 423 with `TenantAccessRefusalBody`, as the request gate does.
   */
  | { code: 'tenant_read_only' }
  | { code: 'call_not_found' }
  | { code: 'call_settled'; call: AgencyManualCall }
  | {
    code: 'disposition_invalid';
    /** Which rule refused: the code is not in the catalog, or its note / callback is missing or invalid. */
    reason: AgencySoftphoneDispositionInvalidRefusal['reason'];
    /** `unknown_code`: the codes the call's catalog accepts. */
    allowed_codes?: string[];
  };

// Every refusal code is a contract code (the reverse is not required: the API
// layer owns `softphone_disabled`, `session_on_campaign`, `session_on_softphone`
// and `settings_invalid`). Two come from other families: `inbound_call_live` (inbound) and
// `tenant_read_only` (tenant access).
type _UnlistedRefusal = Exclude<
  SoftphoneRefusal['code'],
  AgencySoftphoneErrorCode | 'inbound_call_live' | TenantAccessErrorCode
>;
const _everyRefusalIsAContractCode: _UnlistedRefusal extends never ? true : _UnlistedRefusal = true;
void _everyRefusalIsAContractCode;

/**
 * `campaign_required` on a dial, as an app that does not know the code shows it (docs/call-log.md
 * §5: an older build still offers "Not logged to a campaign").
 */
export const CAMPAIGN_REQUIRED_DIAL_MESSAGE =
  'Choose a campaign before you dial. Every call in this account must belong to a campaign.';

/** `campaign_required` on an inbound call's outcome (the inbound routes answer the same code). */
export const CAMPAIGN_REQUIRED_OUTCOME_MESSAGE =
  'Choose a campaign before you save the outcome. Every call in this account must belong to a campaign.';

/** An operation's answer. */
export type SoftphoneResult<T> = ({ ok: true } & T) | { ok: false; refusal: SoftphoneRefusal };

/** `HH:MM` (24-hour, `24:00` allowed) as the apps say a time: `8:00 AM`, `7:00 PM`, `12:00 AM` for midnight. */
export function clock(hhmm: string): string {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  const hour = h % 24;
  const suffix = hour < 12 ? 'AM' : 'PM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

/** The floor copy for each refusal — the `message` a client that does not know the code can show. */
export function softphoneRefusalMessage(refusal: SoftphoneRefusal): string {
  switch (refusal.code) {
    case 'session_not_found': return 'That session is not your live session.';
    case 'wrong_session_kind': return 'This action is not available on this kind of session.';
    case 'not_on_softphone': return 'Switch to the soft phone before dialling.';
    case 'invalid_number': return 'That is not a dialable phone number.';
    case 'caller_id_not_allowed': return 'That caller ID is not allowed for this call.';
    case 'campaign_not_taggable': return 'You cannot log a call to that campaign.';
    case 'campaign_required': return CAMPAIGN_REQUIRED_DIAL_MESSAGE;
    case 'override_note_invalid': return 'An override note must be 10 to 500 characters.';
    case 'fields_invalid': return 'Some call details are invalid.';
    case 'contact_in_flight': return 'A campaign call to this contact is in progress.';
    case 'customer_being_called': return 'This customer is being called right now. Try again when that call ends.';
    case 'contact_assigned_elsewhere': return 'This number belongs to another agent on this campaign.';
    case 'customer_on_inbound_call': return 'This customer is on a call to us right now.';
    case 'inbound_call_live': return 'Save the outcome of your inbound call first.';
    case 'outside_calling_hours':
      return refusal.limit === 'ceiling'
        ? `Calls can only be made between ${clock(refusal.ceiling.start)} and ${clock(refusal.ceiling.end)} in the customer's local time.`
        : 'The calling hours are closed for this number.';
    case 'hours_override_not_allowed': return 'Only a supervisor can call outside the calling hours.';
    case 'destination_not_allowed':
      return refusal.reason === 'blocked_range'
        ? 'This number is in a premium or international network range that cannot be called.'
        : `Your organisation cannot call numbers in this country${refusal.calling_code ? ` (+${refusal.calling_code})` : ''}.`;
    case 'dnc_listed': return 'This number is on the Do Not Call list.';
    case 'dnc_override_not_allowed': return 'This number is on the Do Not Call list. Only a supervisor can call it.';
    case 'dnc_override_limit_reached': return `You have called ${refusal.limit} numbers on the Do Not Call list in the last ${refusal.window_hours} hours, the most allowed. Ask a supervisor to place this call.`;
    case 'dnc_unavailable': return 'The Do Not Call list could not be checked. Try again shortly.';
    case 'manual_call_live': return 'You have a soft-phone call in progress or awaiting its outcome.';
    case 'outcome_pending': return 'Save the outcome of your last call before dialling again.';
    case 'concurrency_limit': return 'All lines are busy. Try again shortly.';
    case 'station_unavailable': return 'Your station is not connected.';
    case 'dial_failed': return 'That could not be done just now. Nothing was dialled or changed; try again.';
    case 'tenant_read_only': return TENANT_ACCESS_REFUSAL_MESSAGE;
    case 'carrier_account_unavailable': return 'The carrier account this caller ID is on cannot place calls: it needs attention. Nothing was dialled. Contact support, or use another caller ID.';
    case 'call_not_found': return 'Call not found.';
    case 'call_settled': return 'This call\'s outcome is already saved or has lapsed.';
    // A promise refusal says what to do (PT8): an app that predates the promise shows it as it is.
    case 'disposition_invalid': return promiseRefusalMessage(refusal.reason) ?? 'That outcome cannot be saved as submitted.';
    default: return 'The request was refused.';
  }
}
