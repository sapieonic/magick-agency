/**
 * The soft phone's pre-dial (docs/softphone.md §4.1 step 2; rulings SP1, SP2, SP6).
 *
 * In order, cheapest first, and none of it dials:
 *
 *  1. Override notes, when given: `SOFTPHONE_OVERRIDE_NOTE_MIN`–`_MAX` characters
 *     after trimming, else `override_note_invalid`. Checked up front — a note is
 *     USED only when its refusal would otherwise fire, but a malformed one is
 *     refused whether or not it would have been needed.
 *  2. The number: a bracketed trunk `(0)` after the country code dropped
 *     (`+44 (0)20…`), then `normalizePhoneToE164` with the default region (the
 *     ingest's normaliser), then the dial-time canonical form (`normalizeE164`), else
 *     `invalid_number`.
 *     Then where it goes (docs/security.md SEC14, SEC15): a number in a blocked
 *     international-network or premium range, or in a country the tenant may not call, is
 *     `destination_not_allowed` with its calling code, no override. The bridge refuses such a
 *     leg too (SEC12); this answers first, in words.
 *  3. The caller ID, in the allowed set: tagged, the campaign's `caller_ids`
 *     (`usableCallerIds`, the pacing engine's definition); untagged, the account's
 *     assigned numbers (`findAvailableForAccount`). Not allowed → `caller_id_not_allowed`
 *     with the set. Tagged, the dial paths' one rule picks the number, the request (if any)
 *     as its sticky (`resolveCallerId`, DN4; see `selectCallerId`). Untagged: the request,
 *     else the settings' `default_caller_id` when it is still allowed, else the account's
 *     default number (the first of `findAvailableForAccount`, which orders `is_default`
 *     first). Tagged, the roster match
 *     is READ before this step (it names the owner), but its refusal is still answered
 *     after this one, in step 4's place; a match that step 4 refuses (`in_flight`) names no
 *     owner here.
 *  4. The roster guard: one live call per number across the ACCOUNT (decisions MC4),
 *     tagged or not. Tagged: the match on the tag (`findForManualMatch`): any match
 *     `in_flight` refuses `contact_in_flight`, no override; else the oldest `pending`
 *     match is the one to claim, else the oldest match is linked. Then, tagged too, the
 *     number `in_flight` on ANY campaign of the account (`findInFlightForAccount`: a
 *     retry child's parent, another roster carrying the number) refuses
 *     `contact_in_flight` naming THAT campaign and contact, no override; nothing is
 *     claimed. Untagged: that account-wide read alone, and nothing is claimed or linked
 *     (SP6 settles tagged calls only). Only `in_flight` is refused, as on the tag: a
 *     number `connected` elsewhere (bridged, or in wrap-up) is not. These are reads,
 *     not locks: a pacing claim of another row of the number can still land between
 *     them and step 3's claim (decisions §5, "Soft phone vs one live call per number
 *     across the account", which holds both open questions).
 *     Then the number on an INBOUND call to the account (live, or bridged and owing its
 *     outcome: docs/inbound.md §5.4, IQ19) refuses `customer_on_inbound_call`, no override,
 *     tagged or not.
 *     Then, tagged on a `strict` campaign (contact assignment): a picked contact
 *     assigned to another agent refuses `contact_assigned_elsewhere`, no override,
 *     unless the actor supervises (`SoftphoneActor.supervise`). The pool and the
 *     caller's own contacts are fine, and so is any contact of a `pool` or
 *     `preferred` campaign: the soft phone is a manual dial by number, and only
 *     `strict` promises an agent that nobody else calls their contacts.
 *  5. The calling window, tagged OR untagged (docs/security.md SEC11, SEC13; SP2 superseded in
 *     part): tagged, the campaign's, in the matched contact's timezone, else the campaign default
 *     (`resolveCallingWindow`); untagged, the account's own window in its zone
 *     (`resolveAccountCallingWindow`). Either is intersected with the tenant's calling ceiling
 *     (SEC10). Closed → `outside_calling_hours` with the window, the ceiling, which of them
 *     closed it (`limit`), whether this caller may override it (`overridable`) and the next
 *     opening. `hours_note` places it only when the CEILING is open and the actor supervises: an
 *     agent's note is `hours_override_not_allowed`, and outside the ceiling no note helps (the
 *     refusal again, `overridable: false`). A window that cannot be evaluated (an unusable
 *     timezone) is closed with no next opening, and its ceiling cannot be read either: not
 *     overridable (fail closed).
 *  6. DNC: `DncRegistry.checkEntry`, one read. Tagged: tenant, account and the tag,
 *     as the tag's own dials check. Untagged: tenant, account, and a campaign-scoped
 *     entry of ANY campaign of the account (the default scope of an agent's station
 *     mark, which an untagged call would otherwise never meet). A hit is
 *     `dnc_override_not_allowed` with the entry when the actor may not override it (SEC1:
 *     not a supervisor, and the settings' `agents_may_override_dnc` off), note or no note;
 *     else `dnc_listed` with the entry unless `dnc_note` overrides it. A lookup failure
 *     is `dnc_unavailable` and is NEVER overridable (fail closed, SP1). The per-person cap on
 *     overrides (SEC3) is counted in `placeCall`'s transaction, not here.
 *
 * Then what the dial uses: recording (the tag's `record_calls`, else the settings', under the
 * account's `allow_recording`: the bridge applies the same ceiling to the media leg, and the
 * manual call's `recording_requested` is what its readers see, the soft phone's "Recording" badge
 * and customer history's "Recording expired" among them) and the analysis profile (the tag's, else the settings', else null — the
 * analysis hook falls back to the account default).
 */
import {
  SOFTPHONE_OVERRIDE_NOTE_MAX,
  SOFTPHONE_OVERRIDE_NOTE_MIN,
  type AgencySoftphoneSettings,
} from '@magick-agency/contracts/agency';
import type { AgencyCampaignRecord, AgencyContactRecord } from '../../db/models/agency.model.js';
import { normalizePhoneToE164 } from '../../utils/phone-normalizer.js';
import { normalizeE164, type DncRegistry } from '../dnc-registry.js';
import {
  ceilingState,
  callingWindowState,
  nextWindowOpen,
  resolveAccountCallingWindow,
  resolveCallingWindow,
  type AccountCallingWindow,
  type CallingCeiling,
} from '../calling-hours.js';
import { checkDestination, type AllowedCallingCodes } from '../../dialling-policy/destinations.js';
import {
  NO_DEDICATED_CALLER_IDS,
  resolveCallerId,
  usableCallerIds,
  type DedicatedCallerIds,
} from '../pacing/caller-id-pool.js';
import { trimmedNoteWithin } from '../contact-overrides.js';
import type { SoftphoneRefusal } from './types.js';

/** What the dial uses, once every gate has passed. */
export interface ManualDialPlan {
  destinationE164: string;
  callerId: string;
  /** The roster contact to claim (when `pending`) or link; null when untagged or no match. */
  contact: AgencyContactRecord | null;
  /**
   * SP1: the trimmed note and the entry it overrode; `by` is why the actor could (SEC1):
   * `supervisor` (`agency.supervise`) or `agent` (the account lets agents override).
   */
  dncOverride: { note: string; entryId: string; by: DncOverrideAllowedBy } | null;
  /** SP2: the trimmed note. */
  hoursOverrideNote: string | null;
  /** SEC12: the zone the call's window and ceiling were read in, for the bridge's own ceiling check. */
  windowTimezone: string;
  /**
   * SEC12: the call's window as step 5 read it, for the refusal the soft phone answers when the
   * bridge's own ceiling check refuses the leg after all (a policy changed between the two).
   */
  window: {
    window: { start: string; end: string; days: number[]; timezone: string };
    timezone_source: 'contact' | 'campaign_default' | 'account_default';
    ceiling: CallingCeiling;
  };
  recordingRequested: boolean;
  analysisProfileId: string | null;
}

export interface ManualPredialInput {
  tenantId: string;
  accountId: string;
  /** As typed. */
  to: unknown;
  /** Digits, no `+` (`defaultPhoneCountryCode()`). */
  defaultCountryCode: string;
  requestedCallerId?: unknown;
  /** The tag, already resolved and checked taggable; null = untagged. */
  tag: AgencyCampaignRecord | null;
  /** Untagged calls: the account's assigned numbers, default first. */
  accountNumbers: readonly string[];
  settings: AgencySoftphoneSettings;
  /** The account's recording ceiling (`allow_recording`; unset or unreadable is false). */
  allowRecording: boolean;
  overrides?: { dnc_note?: unknown; hours_note?: unknown } | null;
  now: Date;
  /**
   * Who is dialling: the owner check of a `strict` tag (step 4) reads both, and an hours note
   * (step 5) is a supervisor's only (SEC13).
   */
  actor: { userId: string; supervise: boolean };
  /** The tenant's dialling policy (SEC10, SEC14): its calling ceiling and the countries it may call. */
  policy: { callingCeiling: CallingCeiling; allowedCallingCodes: AllowedCallingCodes };
  /** Untagged calls: the account's own calling window (`agency_call_settings`, SEC13). */
  accountWindow: AccountCallingWindow;
}

export interface ManualPredialDeps {
  dnc: Pick<DncRegistry, 'checkEntry'>;
  findRosterMatches: (campaignId: string, phoneE164: string) => Promise<AgencyContactRecord[]>;
  /**
   * The number's oldest contact `in_flight` on any campaign of the account, or null.
   * Asked for every dial: untagged it is the whole roster guard; tagged it follows the
   * tag's own match (step 4).
   */
  findInFlightInAccount: (phoneE164: string) => Promise<AgencyContactRecord | null>;
  /**
   * The account's inbound call from this number that keeps it busy (live, or bridged and owing
   * its outcome; docs/inbound.md §5.4), or null. Asked for every dial, after the roster reads.
   */
  findBusyInboundInAccount: (phoneE164: string) => Promise<{ id: string } | null>;
  /**
   * Tagged calls: the tag's dedicated caller IDs (`agency_campaign_agent_caller_ids`, DN4), as the
   * dial paths read them (`DedicatedCallerIdCache.read`, cached per campaign).
   */
  findDedicatedCallerIds: (campaignId: string) => Promise<DedicatedCallerIds>;
}

type Refused = { ok: false; refusal: SoftphoneRefusal };

/** SEC1: why an actor may call through a DNC entry. */
export type DncOverrideAllowedBy = 'supervisor' | 'agent';

/**
 * SEC1 (docs/security.md §1.1): who may call a number on the DNC list from the soft phone. A
 * supervisor (`agency.supervise`) always may; anyone else only while the account's soft-phone
 * settings say agents may (`agents_may_override_dnc`, off by default). Null: nobody here may.
 */
export function dncOverrideAllowedBy(
  actor: { supervise: boolean },
  settings: Pick<AgencySoftphoneSettings, 'agents_may_override_dnc'>,
): DncOverrideAllowedBy | null {
  if (actor.supervise) return 'supervisor';
  return settings.agents_may_override_dnc === true ? 'agent' : null;
}

/**
 * An override note: absent → null; out of bounds → the refusal; else the trimmed text.
 * The bounds count CHARACTERS (code points), as `ck_agency_manual_call_*_override`'s
 * `char_length` does: `.length` counts UTF-16 units, so an emoji would count twice and a
 * note the database refuses (a 9-character one that reads as 10) could pass here.
 */
export function validateOverrideNote(
  raw: unknown,
  field: 'dnc_note' | 'hours_note',
): { ok: true; note: string | null } | Refused {
  if (raw === undefined || raw === null) return { ok: true, note: null };
  const note = trimmedNoteWithin(raw, SOFTPHONE_OVERRIDE_NOTE_MIN, SOFTPHONE_OVERRIDE_NOTE_MAX);
  if (note === null) {
    return {
      ok: false,
      refusal: {
        code: 'override_note_invalid',
        details: [{
          path: `overrides.${field}`,
          message: `must be ${SOFTPHONE_OVERRIDE_NOTE_MIN}–${SOFTPHONE_OVERRIDE_NOTE_MAX} characters`,
        }],
      },
    };
  }
  return { ok: true, note };
}

/**
 * The trunk prefix written in brackets after a country code — `+44 (0)20 7946 0018` —
 * which is dialled only from inside the country. Read literally it is a digit of the
 * number (`+4402079460018`, a wrong call), so it is dropped. Only a bracketed `0`
 * DIRECTLY after a `+` and the country code's 1–3 digits: nothing else is touched.
 */
const TRUNK_AFTER_COUNTRY_CODE = /^(\s*\+\s*\d{1,3})\s*\(\s*0\s*\)/;

/**
 * The dialled number, normalised as the roster stores numbers; null when not dialable.
 * A soft-phone-local pre-step drops a bracketed trunk `(0)` after the country code
 * ({@link TRUNK_AFTER_COUNTRY_CODE}); the shared `normalizePhoneToE164` (roster ingest)
 * is unchanged.
 */
export function normalizeDialledNumber(to: unknown, defaultCountryCode: string): string | null {
  if (typeof to !== 'string') return null;
  const local = normalizePhoneToE164(to.replace(TRUNK_AFTER_COUNTRY_CODE, '$1 '), { defaultCountryCode });
  return normalizeE164(local);
}

/**
 * Step 3: the allowed set and the caller ID the dial uses (DN4). Tagged, the allowed set is
 * always the tag's usable caller IDs: a requested number outside it is refused
 * (`caller_id_not_allowed` with the set). An in-set request goes through the dial paths' one
 * rule (`resolveCallerId`) as its `sticky`: the matched contact's owner's (`ownerUserId`)
 * dedicated number while the tag still has it, whatever was requested; else the requested
 * number while it is in the rotation; else the rotation's pick. So another agent's dedicated
 * number is never dialled for a contact that is not theirs, whichever client sent it (the
 * mobile app sends the tag's first caller ID by default, a console redial resends the old
 * one), and the response's `caller_id` reports what was dialled. With nothing requested, the
 * same rule without a sticky. Untagged: the account's numbers, the request or the settings'
 * default, else the first.
 */
export function selectCallerId(input: {
  tag: AgencyCampaignRecord | null;
  accountNumbers: readonly string[];
  settingsDefault: string | null;
  requested: unknown;
  dedicated?: DedicatedCallerIds;
  ownerUserId?: string | null;
}): { ok: true; callerId: string } | Refused {
  const dedicated = input.dedicated ?? NO_DEDICATED_CALLER_IDS;
  const usable = input.tag ? usableCallerIds(input.tag) : null;
  const allowed = usable
    ?? input.accountNumbers.filter((n) => typeof n === 'string' && n.trim().length > 0).map((n) => n.trim());
  const refuse: Refused = { ok: false, refusal: { code: 'caller_id_not_allowed', allowed_codes: [...allowed] } };
  let requested: string | null = null;
  if (input.requested !== undefined && input.requested !== null && input.requested !== '') {
    if (typeof input.requested !== 'string') return refuse;
    requested = input.requested.trim();
    if (!allowed.includes(requested)) return refuse;
  }
  if (usable) {
    const picked = resolveCallerId({ usable, dedicated, ownerUserId: input.ownerUserId, offset: 0, sticky: requested });
    return picked ? { ok: true, callerId: picked } : refuse;
  }
  if (requested) return { ok: true, callerId: requested };
  if (input.settingsDefault && allowed.includes(input.settingsDefault)) {
    return { ok: true, callerId: input.settingsDefault };
  }
  return allowed[0] ? { ok: true, callerId: allowed[0] } : refuse;
}

/**
 * The carrier account a soft-phone call is placed on, once its caller ID is chosen.
 *
 *  - Tagged: the campaign's carrier and its pinned credential (null: the service's own
 *    account), whatever the caller ID: the tag's caller IDs are that credential's numbers.
 *  - Untagged: the chosen caller ID's own number decides. A number synced from a tenant's
 *    carrier account dials on that credential; a number of the service's own carrier
 *    dials with none. A caller ID that is not among the account's numbers (not reachable:
 *    `selectCallerId` allows only those) names nothing, and the bridge's default applies.
 */
export function softphoneCarrier(
  tag: Pick<AgencyCampaignRecord, 'telephony_provider' | 'telephony_credential_id'> | null,
  accountNumbers: ReadonlyArray<{ phone_number?: string | null; provider_name?: string | null; telephony_credential_id?: string | null }>,
  callerId: string,
): { provider?: string; telephonyCredentialId?: string | null } {
  if (tag) return { provider: tag.telephony_provider, telephonyCredentialId: tag.telephony_credential_id ?? null };
  const number = accountNumbers.find((n) => typeof n.phone_number === 'string' && n.phone_number.trim() === callerId);
  if (!number?.provider_name) return {};
  return { provider: number.provider_name, telephonyCredentialId: number.telephony_credential_id ?? null };
}

/**
 * Step 4's rule over the matches (oldest first, as `findForManualMatch` answers):
 * any `in_flight` refuses; else the oldest `pending`; else the oldest.
 */
export function pickRosterContact(
  campaignId: string,
  matches: readonly AgencyContactRecord[],
): { ok: true; contact: AgencyContactRecord | null } | Refused {
  const inFlight = matches.find((c) => c.state === 'in_flight');
  if (inFlight) {
    return { ok: false, refusal: { code: 'contact_in_flight', campaign_id: campaignId, contact_id: inFlight.id } };
  }
  return { ok: true, contact: matches.find((c) => c.state === 'pending') ?? matches[0] ?? null };
}

/**
 * Step 4's owner check: the tag is `strict` and the contact belongs to another agent,
 * and the actor does not supervise. A contact in the pool (no owner) or the caller's
 * own is not refused; neither is any contact of a `pool` or `preferred` campaign.
 */
export function assignedElsewhere(
  tag: Pick<AgencyCampaignRecord, 'assignment_mode'>,
  contact: Pick<AgencyContactRecord, 'assigned_user_id'> | null,
  actor: { userId: string; supervise: boolean },
): boolean {
  if (tag.assignment_mode !== 'strict' || actor.supervise) return false;
  const owner = contact?.assigned_user_id ?? null;
  return owner !== null && owner !== actor.userId;
}

export async function runManualPredial(
  input: ManualPredialInput,
  deps: ManualPredialDeps,
): Promise<{ ok: true; plan: ManualDialPlan } | Refused> {
  // 1. Notes.
  const dncNote = validateOverrideNote(input.overrides?.dnc_note, 'dnc_note');
  if (!dncNote.ok) return dncNote;
  const hoursNote = validateOverrideNote(input.overrides?.hours_note, 'hours_note');
  if (!hoursNote.ok) return hoursNote;

  // 2. The number.
  const destinationE164 = normalizeDialledNumber(input.to, input.defaultCountryCode);
  if (!destinationE164) return { ok: false, refusal: { code: 'invalid_number' } };
  // Where it goes (SEC14, SEC15): no override.
  const destination = checkDestination(destinationE164, input.policy.allowedCallingCodes);
  if (!destination.ok) {
    return { ok: false, refusal: { code: 'destination_not_allowed', reason: destination.reason, calling_code: destination.callingCode } };
  }

  // Tagged: the roster match and the tag's dedicated caller IDs, read together. The match's
  // owner decides step 3's caller ID (DN4); its refusal is answered in step 4's place.
  let picked: ReturnType<typeof pickRosterContact> | null = null;
  let dedicated: DedicatedCallerIds = NO_DEDICATED_CALLER_IDS;
  if (input.tag) {
    const [matches, map] = await Promise.all([
      deps.findRosterMatches(input.tag.id, destinationE164),
      deps.findDedicatedCallerIds(input.tag.id),
    ]);
    picked = pickRosterContact(input.tag.id, matches);
    dedicated = map;
  }

  // 3. The caller ID.
  const caller = selectCallerId({
    tag: input.tag,
    accountNumbers: input.accountNumbers,
    settingsDefault: input.settings.default_caller_id,
    requested: input.requestedCallerId,
    dedicated,
    ownerUserId: picked?.ok ? picked.contact?.assigned_user_id ?? null : null,
  });
  if (!caller.ok) return caller;

  // 4. The roster guard: the tag's match first (it names the tag's own live contact),
  // then the number live on ANY campaign of the account, tagged or not (MC4).
  let contact: AgencyContactRecord | null = null;
  if (picked) {
    if (!picked.ok) return picked;
    contact = picked.contact;
  }
  const live = await deps.findInFlightInAccount(destinationE164);
  if (live) {
    // Tagged, this is a sibling campaign's contact (the tag's own was refused above,
    // or went in flight between the two reads, which refuses all the same).
    return { ok: false, refusal: { code: 'contact_in_flight', campaign_id: live.campaign_id, contact_id: live.id } };
  }
  // The customer is on an inbound call to the account (IQ19): one live call per number holds for
  // their own call too, so the soft phone does not ring them over it. No override.
  const inbound = await deps.findBusyInboundInAccount(destinationE164);
  if (inbound) return { ok: false, refusal: { code: 'customer_on_inbound_call', inbound_call_id: inbound.id } };
  if (input.tag && assignedElsewhere(input.tag, contact, input.actor)) {
    return { ok: false, refusal: { code: 'contact_assigned_elsewhere' } };
  }

  // 5. The calling window, tagged or not, under the tenant's ceiling (SEC11, SEC13).
  const step5 = callingWindowStep(input, contact, hoursNote.note);
  if (!step5.ok) return step5;
  const hoursOverrideNote = step5.overrideNote;

  // 6. DNC. Fails closed, and the failure has no override.
  let dncOverride: ManualDialPlan['dncOverride'] = null;
  const dnc = await deps.dnc.checkEntry(
    input.tenantId,
    destinationE164,
    input.tag
      ? { accountId: input.accountId, campaignId: input.tag.id }
      : { accountId: input.accountId, everyCampaignOfAccount: true },
  );
  if (dnc.result === 'unavailable') return { ok: false, refusal: { code: 'dnc_unavailable' } };
  if (dnc.result === 'unverifiable') return { ok: false, refusal: { code: 'invalid_number' } };
  if (dnc.result === 'suppressed') {
    const entry = {
      id: dnc.entry.id,
      scope: dnc.entry.scope,
      reason: dnc.entry.reason,
      created_at: dnc.entry.created_at.toISOString(),
    };
    // SEC1: an actor who may not override is told so, note or no note: a supervisor must call.
    const by = dncOverrideAllowedBy(input.actor, input.settings);
    if (by === null) return { ok: false, refusal: { code: 'dnc_override_not_allowed', entry } };
    if (dncNote.note === null) return { ok: false, refusal: { code: 'dnc_listed', entry } };
    dncOverride = { note: dncNote.note, entryId: dnc.entry.id, by };
  }

  return {
    ok: true,
    plan: {
      destinationE164,
      callerId: caller.callerId,
      contact,
      dncOverride,
      hoursOverrideNote,
      windowTimezone: step5.timezone,
      window: step5.window,
      recordingRequested: input.allowRecording
        && (input.tag ? input.tag.record_calls === true : input.settings.record_calls === true),
      analysisProfileId: manualAnalysisProfileId(input.tag, input.settings),
    },
  };
}

/**
 * Step 5 (SEC11, SEC13): the call's window, under the tenant's calling ceiling. Open → no note
 * used. Closed only by the window (the ceiling open) → a supervisor's note places it; an agent's
 * note is `hours_override_not_allowed`. Closed by the ceiling, or unreadable → refused whatever
 * note came: nothing widens the ceiling.
 */
function callingWindowStep(
  input: ManualPredialInput,
  contact: AgencyContactRecord | null,
  note: string | null,
): { ok: true; overrideNote: string | null; timezone: string; window: ManualDialPlan['window'] } | Refused {
  const ceiling = input.policy.callingCeiling;
  const window = input.tag
    ? resolveCallingWindow(input.tag, { timezone: contact?.timezone ?? null }, ceiling)
    : resolveAccountCallingWindow(input.accountWindow, ceiling);
  const read: ManualDialPlan['window'] = {
    window: { start: window.start, end: window.end, days: [...window.days], timezone: window.timezone },
    timezone_source: window.timezoneSource,
    ceiling: { start: ceiling.start, end: ceiling.end },
  };
  if (callingWindowState(window, input.now) === 'open') return { ok: true, overrideNote: null, timezone: window.timezone, window: read };
  const limit = ceilingState(window, input.now) === 'open' ? 'window' as const : 'ceiling' as const;
  const overridable = limit === 'window' && input.actor.supervise;
  if (note !== null) {
    if (overridable) return { ok: true, overrideNote: note, timezone: window.timezone, window: read };
    if (limit === 'window') return { ok: false, refusal: { code: 'hours_override_not_allowed' } };
  }
  const next = nextWindowOpen(window, input.now);
  return {
    ok: false,
    refusal: {
      code: 'outside_calling_hours',
      window: { start: window.start, end: window.end, days: [...window.days], timezone: window.timezone },
      timezone_source: window.timezoneSource,
      next_open_at: next ? next.toISOString() : null,
      ceiling: { start: ceiling.start, end: ceiling.end },
      limit,
      overridable,
    },
  };
}

/**
 * The analysis profile a soft-phone call is summarised with (docs/softphone.md §4.1
 * step 4): the tag's, else the soft-phone settings', else null (the account default,
 * the analysis hook's fallback). The dial stores it and the bootstrap shows it, by this
 * one rule.
 */
export function manualAnalysisProfileId(
  tag: { analysis_profile_id: string | null } | null,
  settings: { analysis_profile_id: string | null },
): string | null {
  return tag?.analysis_profile_id ?? settings.analysis_profile_id ?? null;
}
