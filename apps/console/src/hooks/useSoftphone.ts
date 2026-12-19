import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  dispositionManualCall,
  getSoftphoneBootstrap,
  hangupManualCall,
  listManualCalls,
  markManualCallDnc,
  placeManualCall,
  updateManualCall,
  type SoftphoneDncListedRefusal,
  type SoftphoneOutsideHoursRefusal,
  type SoftphoneRefusal,
  type SoftphoneResult,
} from '../api/softphone';
import {
  trackAgencySoftphoneCallPlaced,
  trackAgencySoftphoneCallRefused,
  trackAgencySoftphoneDncMarked,
  trackAgencySoftphoneHangup,
  trackAgencySoftphoneOutcomeSaved,
  trackAgencySoftphoneOverrideConfirmed,
} from '../analytics/events';
import { resyncCatalog } from '../utils/agencyCatalogSync';
import {
  EMPTY_DISPOSITION_FORM,
  blockReason,
  buildSubmitPayload,
  type DispositionBlockReason,
  type DispositionFormState,
} from '../utils/agencyDispositionForm';
import { STATION_BLOCK_COPY, STATION_COPY } from '../utils/agency/stationCopy';
import { SIDE_COPY } from '../utils/agency/sideViewCopy';
import type { NotesStatus } from '../utils/agencyNotes';
import {
  appendDialKey,
  deleteLastDialChar,
  dialBlockReason,
  formatDialNumber,
  normalisePastedNumber,
  normaliseTypedNumber,
  sanitiseDialInput,
  type DialBlockReason,
} from '../utils/softphone/phoneInput';
import {
  isCallLive,
  isCallUnsettled,
  newerCall,
  softphonePhase,
  type SoftphonePhase,
} from '../utils/softphone/callState';
import {
  cleanFieldValues,
  sameFieldValues,
  validateCallFieldValues,
  type CallFieldValue,
} from '../utils/softphone/callFields';
import {
  describeDncRefusal,
  describeHoursRefusal,
  withOverride,
  type OverrideDescription,
  type OverrideKind,
} from '../utils/softphone/overrides';
import { destinationRefusalLine, hoursRefusalLine, refusalCopy, SOFTPHONE_REFUSAL_COPY } from '../utils/softphone/refusalCopy';
import { RingbackTone } from '../utils/softphone/ringback';
import type { ServerClock } from './useServerClock';
import { useLatestRef } from './useLatestRef';
import { useCallNotesAutosave, type NotesSaveSettled } from './useCallNotesAutosave';
import type { StationConnection } from './agencyStation/types';
import { useTenantAccess } from '../contexts/TenantAccessContext';
import { ON_HOLD_CONTROL_HINT } from '../utils/tenantAccessCopy';
import type { AgencyDisposition } from '../types/agency';
import type {
  AgencyCallField,
  AgencyCallFieldValues,
  AgencyManualCall,
  AgencyManualCallOverridesRequest,
  AgencySoftphoneBootstrap,
  AgencySoftphoneCampaign,
} from '../types/softphone';

/**
 * The soft phone's state machine, on top of a station connection someone else
 * owns (`docs/softphone.md` §7).
 *
 * ── Two hosts, one hook ──────────────────────────────────────────────────────
 * `/dialer/phone` opens a soft-phone session and connects the station socket for
 * it; the campaign station, switched to the soft phone (SP7), keeps its own
 * session and socket. Either way the socket, the microphone and the playback
 * belong to the HOST — this hook never opens a socket or touches `getUserMedia`.
 * It reads the host's `manual_call` frames and connection, calls the soft-phone
 * routes, and hands the host's audio the one thing it cannot know: the call.
 *
 * ── Finish mode ───────────────────────────────────────────────────────────────
 * With `agency_softphone_enabled` turned off, an agent mid-call (or owing an
 * outcome) must still be able to end it: the server keeps the routes that
 * FINISH work open and refuses the ones that start it. So `finishOnly` — the
 * host says the flag is off (`startAllowed: false`), the bootstrap says so
 * (`softphone_enabled: false`), or a dial was refused `softphone_disabled` —
 * removes the dial pad and every way to start a call (typing, paste, redial,
 * Enter) and leaves the call, hang-up, the outcome and the notes as they are.
 *
 * ── Frames are the authority ─────────────────────────────────────────────────
 * The call on screen is the newest copy from three sources — the `manual_call`
 * frame, the HTTP answers (`POST /calls`, the hang-up, the outcome, the PATCH),
 * and `GET /bootstrap` on load and after every reconnect — compared by
 * `newerCall`, the frame winning a tie. A reconnect re-reads the bootstrap
 * because a call that settled while the socket was away sends no frame into the
 * new one: the bootstrap's `call: null` is what retires the copy we still hold.
 */

export interface SoftphoneAudio {
  muted: boolean;
  sending: boolean;
  toggleMute: () => void;
  /** Resume both audio contexts — called from the Call click, the one sure user gesture. */
  resume: () => void;
}

export interface UseSoftphoneOptions {
  tenantId: string | undefined;
  accountId: string | undefined;
  /** The agent's own user id: scopes the recent-calls list to them, supervisor or not. */
  userId: string | null;
  /** The live session the calls are placed from. */
  sessionId: string | null;
  connection: StationConnection;
  /** `UseAgencyStationResult.manualCall`. */
  frameCall: AgencyManualCall | null;
  clock: ServerClock;
  audio: SoftphoneAudio;
  /** Log calls to this campaign by default (the station's campaign, SP7; a Missed call's campaign). */
  presetCampaignId?: string | null;
  /**
   * Fill the pad with this number once the soft phone is ready, as a redial does: the Call
   * button takes focus and nothing is dialled until the agent presses it. A Missed inbound
   * call's Call back (`utils/softphone/prefill.ts`). Ignored while a call is live or owes its
   * outcome, and in finish mode.
   */
  presetNumber?: string | null;
  /**
   * The Missed inbound call `presetNumber` is the Call back of (`docs/call-log.md`, CL1). Sent
   * with the first dial of that number so the call is linked to the missed call; dropped once
   * the agent changes the number on the pad (the server checks the same thing).
   */
  presetCallbackOf?: string | null;
  /**
   * The user may save a call to any work of the account that is running (`agency.supervise`):
   * with none to choose from, the pad says there is none, not "ask your supervisor".
   */
  supervises?: boolean;
  /** Which host this is, for copy and analytics. */
  surface: 'softphone_page' | 'station';
  /** The agent's cue volume (0–100), for the ringback. */
  cueVolume?: number;
  /** False holds every request (a host still opening its session). */
  enabled?: boolean;
  /**
   * False when the host knows the soft phone is turned off for the account (its
   * flag map): finish mode from the start. See the module note.
   */
  startAllowed?: boolean;
  /** Injectable for tests. */
  ringback?: RingbackTone;
}

export interface OverridePrompt {
  kind: OverrideKind;
  description: OverrideDescription;
  /** The overrides already given in this dial — kept when the second refusal arrives. */
  overrides: AgencyManualCallOverridesRequest;
  refusal: SoftphoneDncListedRefusal | SoftphoneOutsideHoursRefusal;
}

export type SaveBlock = DispositionBlockReason | 'call_live' | 'fields_required';

/** Why Save cannot save yet, in the station's words (AS15). */
export const SAVE_BLOCK_COPY: Record<SaveBlock, string> = {
  ...STATION_BLOCK_COPY,
  call_live: SIDE_COPY.saveOpensAfterCall,
  fields_required: SIDE_COPY.fillCallDetails,
};

export const SOFTPHONE_MUTED_AT_ANSWER_COPY = SIDE_COPY.mutedAtAnswer;

export const SOFTPHONE_NOTES_DISABLED_COPY = SIDE_COPY.notesOpenOnCall;

/** Finish mode with a call on screen: what still works, and what does not. */
export const SOFTPHONE_FINISH_CALL_COPY = SIDE_COPY.finishCallFull;
/** Finish mode with nothing left to finish, by host: the way out is theirs. */
export const SOFTPHONE_FINISH_IDLE_COPY: Record<UseSoftphoneOptions['surface'], string> = {
  softphone_page: SIDE_COPY.finishIdlePage,
  station: SIDE_COPY.finishIdle,
};
export const SOFTPHONE_PAD_DISABLED_COPY = SIDE_COPY.padOpensOnAnswer;

export interface SoftphoneState {
  bootstrap: AgencySoftphoneBootstrap | null;
  bootstrapError: string | null;
  reloadBootstrap: () => void;

  /** The session's unsettled call (live, or ended and owing an outcome), or null. */
  call: AgencyManualCall | null;
  phase: SoftphonePhase;
  /** The last call that finished, for the Ready rail. */
  lastCall: AgencyManualCall | null;

  /**
   * The soft phone is turned off for the account: only what finishes a call
   * works (see the module note). `finishNotice` says so, for the dial column.
   */
  finishOnly: boolean;
  finishNotice: string | null;

  // ── Dial pad ──
  number: string;
  numberDisplay: string;
  setNumber: (raw: string) => void;
  pressKey: (key: string) => void;
  backspace: () => void;
  pasteNumber: (raw: string) => void;
  dialBlock: DialBlockReason | null;
  canDial: boolean;
  /** Why Call is unavailable beyond the number itself (not connected, a call in progress). */
  dialUnavailableReason: string | null;
  /**
   * The tenant's account is on hold (docs/tenant-access.md TA4): Call stays faded with
   * `ON_HOLD_CONTROL_HINT` as its reason and title, and nothing is dialled. A call already on
   * goes on and is saved as usual.
   */
  onHold: boolean;
  placing: boolean;
  dialError: string | null;
  dial: () => void;

  // ── Log to / caller ID ──
  taggableCampaigns: AgencySoftphoneCampaign[];
  /** The account asks for a work on every call (`docs/call-log.md` §5): none is not a choice. */
  campaignRequired: boolean;
  /** `campaignRequired` and nothing to save a call to: the pad gives way to what to do about it. */
  noWorkToDial: boolean;
  /** What that card says: an agent asks their supervisor; a supervisor is told no work is running. */
  noWorkCopy: { title: string; body: string | null };
  /** A line under "Save this call to": why it was left empty; null when there is nothing to say. */
  setupNote: string | null;
  /** The draft's tag before dialling; the call's tag once dialled. */
  tagCampaignId: string | null;
  setTagCampaignId: (id: string | null) => void;
  /** The campaign the screen is about: the call's tag, else the draft's. */
  campaign: AgencySoftphoneCampaign | null;
  callerIdOptions: string[];
  /**
   * The number the call goes (or went) from: the call's own once placed. Before
   * that, `null` for a tagged draft on Automatic (`callerIdAutomatic`): the
   * request carries no `caller_id` and the server picks (DN4).
   */
  callerId: string | null;
  /**
   * Whether "Automatic" is offered, and is the choice while `callerId` is null: a
   * tagged draft with caller IDs to pick from. Untagged calls have no Automatic.
   */
  callerIdAutomatic: boolean;
  /** A number from `callerIdOptions`, or `null` for Automatic. */
  setCallerId: (id: string | null) => void;
  /** Whether the tag and caller ID may still change (nothing dialled yet). */
  setupEditable: boolean;

  // ── Call details ──
  fields: AgencyCallField[];
  fieldValues: AgencyCallFieldValues;
  setFieldValue: (key: string, value: CallFieldValue) => void;
  fieldErrors: Record<string, string>;

  // ── Outcome ──
  catalog: AgencyDisposition[];
  form: DispositionFormState;
  setForm: (next: DispositionFormState, method?: 'number_key' | 'click') => void;
  padEnabled: boolean;
  padDisabledReason: string | null;
  padRejection: string | null;
  saveBlockAt: (now: number) => SaveBlock | null;
  saving: boolean;
  saveOutcome: () => void;

  // ── Notes ──
  notes: string;
  setNotes: (value: string) => void;
  notesEnabled: boolean;
  notesStatus: NotesStatus;

  // ── Call controls ──
  hangup: () => void;
  hangupFailure: string | null;
  /** What Mute acts on now: the ringback while the customer's phone rings, else the microphone. */
  muteTarget: 'ring' | 'mic';
  /** Whether that target is muted. */
  muted: boolean;
  /** The microphone's mute, whatever Mute acts on now (the header's Muted pill). */
  micMuted: boolean;
  muteEnabled: boolean;
  toggleMute: () => void;
  dncConfirmOpen: boolean;
  openDnc: () => void;
  cancelDnc: () => void;
  confirmDnc: () => void;
  dncInFlight: boolean;
  dncOutcome: string | null;
  dncFailure: string | null;
  dncEnabled: boolean;

  // ── Overrides ──
  overridePrompt: OverridePrompt | null;
  overrideSubmitting: boolean;
  overrideError: string | null;
  confirmOverride: (note: string) => void;
  cancelOverride: () => void;

  // ── Recent calls ──
  recent: AgencyManualCall[];
  recentLoading: boolean;
  recentError: string | null;
  redial: (call: AgencyManualCall) => void;
  /** Moves when the Call button should take focus (a redial filled the pad). */
  focusCallToken: number;

  /**
   * Assertive: the direct result of something the agent just pressed, or the one
   * thing they must know before speaking. The call's state is the rail's polite
   * region (`SoftphoneRail`), so there is no second polite copy of it here.
   */
  announcement: string;
}

const RECENT_LIMIT = 8;

function callKey(call: AgencyManualCall): string {
  return `${call.id}@${call.updated_at}`;
}

function noteBucket(note: string): 'under_50' | '50_200' | 'over_200' {
  const n = note.trim().length;
  if (n < 50) return 'under_50';
  if (n <= 200) return '50_200';
  return 'over_200';
}

export function useSoftphone(options: UseSoftphoneOptions): SoftphoneState {
  const {
    tenantId,
    accountId,
    userId,
    sessionId,
    connection,
    frameCall,
    clock,
    audio,
    presetCampaignId = null,
    presetNumber = null,
    presetCallbackOf = null,
    supervises = false,
    surface,
    cueVolume = 70,
    enabled = true,
    startAllowed = true,
  } = options;

  const ringbackRef = useRef<RingbackTone | null>(options.ringback ?? null);
  if (ringbackRef.current === null) ringbackRef.current = new RingbackTone();
  const ringback = ringbackRef.current;

  // ── Bootstrap ─────────────────────────────────────────────────────────────
  const [bootstrap, setBootstrap] = useState<AgencySoftphoneBootstrap | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [httpCall, setHttpCall] = useState<AgencyManualCall | null>(null);
  /** Snapshots a bootstrap said are over (`call: null`), so a frame copy held from before is retired. */
  const [staleKeys, setStaleKeys] = useState<ReadonlySet<string>>(() => new Set());
  const bootstrapSeq = useRef(0);
  const heldCallRef = useRef<AgencyManualCall | null>(null);

  const adoptCall = useCallback((call: AgencyManualCall | null | undefined) => {
    if (!call) return;
    setHttpCall((current) => newerCall(current, call));
  }, []);

  const loadBootstrap = useCallback(() => {
    if (!enabled || !tenantId || !accountId) return;
    const seq = ++bootstrapSeq.current;
    // What we hold at the moment we ask: if the answer says there is no call, THIS
    // snapshot is the one it contradicts. A newer frame arriving meanwhile has a
    // different key and survives.
    const heldAtAsk = heldCallRef.current;
    getSoftphoneBootstrap(tenantId, accountId)
      .then((next) => {
        if (seq !== bootstrapSeq.current) return;
        setBootstrap(next);
        setBootstrapError(null);
        if (next.call) {
          adoptCall(next.call);
        } else if (heldAtAsk && isCallUnsettled(heldAtAsk)) {
          setStaleKeys((current) => new Set([...current, callKey(heldAtAsk)]));
        }
      })
      .catch((err: unknown) => {
        if (seq !== bootstrapSeq.current) return;
        setBootstrapError(SIDE_COPY.softphoneDidNotLoad);
      });
  }, [enabled, tenantId, accountId, adoptCall]);

  useEffect(() => {
    loadBootstrap();
  }, [loadBootstrap]);

  /** A reconnect (not the first open) re-reads the bootstrap — see the module note. */
  const everOpenRef = useRef(false);
  const prevConnectionRef = useRef<StationConnection>(connection);
  useEffect(() => {
    const prev = prevConnectionRef.current;
    prevConnectionRef.current = connection;
    if (connection !== 'open') return;
    if (everOpenRef.current && prev !== 'open') loadBootstrap();
    everOpenRef.current = true;
  }, [connection, loadBootstrap]);

  // ── The call ──────────────────────────────────────────────────────────────
  const live = (candidate: AgencyManualCall | null) =>
    candidate && !staleKeys.has(callKey(candidate)) ? candidate : null;
  const newest = newerCall(live(frameCall), live(httpCall));
  const call = isCallUnsettled(newest) ? newest : null;
  heldCallRef.current = newest;
  const phase = softphonePhase(call);

  // ── Draft ─────────────────────────────────────────────────────────────────
  const [number, setNumberState] = useState('');
  const [tagDraft, setTagDraft] = useState<string | null>(null);
  const [callerDraft, setCallerDraft] = useState<string | null>(null);
  const [fieldValues, setFieldValues] = useState<AgencyCallFieldValues>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [notes, setNotesState] = useState('');
  const [form, setFormState] = useState<DispositionFormState>(EMPTY_DISPOSITION_FORM);
  const [catalogOverride, setCatalogOverride] = useState<{ callId: string; catalog: AgencyDisposition[] } | null>(null);
  const [padRejection, setPadRejection] = useState<string | null>(null);
  /** A line under "Save this call to": why it was left empty (a redial of a call saved to no work). */
  const [setupNote, setSetupNote] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);
  const [dialError, setDialError] = useState<string | null>(null);
  const [overridePrompt, setOverridePrompt] = useState<OverridePrompt | null>(null);
  const [overrideError, setOverrideError] = useState<string | null>(null);
  const [hangupFailure, setHangupFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dncConfirmOpen, setDncConfirmOpen] = useState(false);
  const [dncInFlight, setDncInFlight] = useState(false);
  const [dncOutcome, setDncOutcome] = useState<string | null>(null);
  const [dncFailure, setDncFailure] = useState<string | null>(null);
  const [recent, setRecent] = useState<AgencyManualCall[]>([]);
  const [recentLoading, setRecentLoading] = useState(true);
  const [recentError, setRecentError] = useState<string | null>(null);
  const [lastCall, setLastCall] = useState<AgencyManualCall | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [focusCallToken, setFocusCallToken] = useState(0);
  const entryRef = useRef<'typed' | 'pasted' | 'redial' | 'inbound_callback'>('typed');
  const selectionMethodRef = useRef<'number_key' | 'click'>('click');
  const presetAppliedRef = useRef(false);

  const taggableCampaigns = useMemo(() => bootstrap?.taggable_campaigns ?? [], [bootstrap]);
  /**
   * The account's "Every call must belong to a campaign" (`docs/call-log.md` §5): the pad offers
   * no "Not in any work", asks for one, and keeps Call off until one is chosen. The server
   * refuses a dial without one whatever the pad does (`campaign_required`).
   */
  const campaignRequired = bootstrap?.campaign_required === true;
  /** Nothing the agent could save a call to: with the setting on they cannot dial at all. */
  const noWorkToDial = campaignRequired && bootstrap !== null && taggableCampaigns.length === 0;
  const fields = useMemo(() => bootstrap?.call_fields ?? [], [bootstrap]);
  /**
   * Whether the field set is known. Until the bootstrap lands, `fields` is `[]`
   * because nothing has said what it is — not because the account has none — and
   * `fields` on the wire REPLACES the stored values (`cleanFieldValues`). So no
   * request carries `fields` before this is true: the server keeps what it holds
   * when the key is absent, and the values come back to the form when the set
   * arrives (the re-hydration below).
   */
  const fieldsKnown = bootstrap !== null;
  const fieldSetRef = useLatestRef({ known: fieldsKnown, fields });
  /** The agent typed into a call field since the call's values were last taken from the server. */
  const fieldsTouchedRef = useRef(false);
  /** The agent edited the notes on this call (so blank on screen means cleared, not never typed). */
  const notesTouchedRef = useRef(false);

  // The station's campaign, preselected once the list that can confirm it arrives.
  useEffect(() => {
    if (presetAppliedRef.current || !bootstrap || !presetCampaignId) return;
    presetAppliedRef.current = true;
    if (bootstrap.taggable_campaigns.some((c) => c.campaign_id === presetCampaignId)) setTagDraft(presetCampaignId);
  }, [bootstrap, presetCampaignId]);

  /** A dial refused `softphone_disabled`: the flag went off under an open page. */
  const [disabledSeen, setDisabledSeen] = useState(false);
  const finishOnly = !startAllowed || bootstrap?.softphone_enabled === false || disabledSeen;
  const finishNotice = finishOnly ? (call ? SOFTPHONE_FINISH_CALL_COPY : SOFTPHONE_FINISH_IDLE_COPY[surface]) : null;

  const setupEditable = call === null && !placing && !finishOnly;
  const tagCampaignId = call ? (call.tag?.campaign_id ?? null) : tagDraft;
  // A placed call's campaign may no longer be taggable (completed, the agent unstaffed):
  // bootstrap still describes it as `call_campaign`, so its outcomes stay its own.
  const callCampaign = call?.tag && bootstrap?.call_campaign?.campaign_id === call.tag.campaign_id
    ? bootstrap.call_campaign
    : null;
  const campaign = tagCampaignId
    ? (taggableCampaigns.find((c) => c.campaign_id === tagCampaignId) ?? (call ? callCampaign : null))
    : null;
  const callerIdOptions = useMemo(
    () => (tagDraft ? (taggableCampaigns.find((c) => c.campaign_id === tagDraft)?.caller_ids ?? []) : (bootstrap?.untagged.caller_ids ?? [])),
    [tagDraft, taggableCampaigns, bootstrap],
  );
  const draftCampaign = tagDraft ? (taggableCampaigns.find((c) => c.campaign_id === tagDraft) ?? null) : null;
  /**
   * A tagged call defaults to Automatic (`null`): no `caller_id` on the request,
   * and the server dials from the matched contact's owner's dedicated number,
   * else the campaign's rotation (DN2–DN4). Only a number the agent picked is
   * sent. Untagged calls keep the account's default.
   */
  const defaultCallerId = draftCampaign
    ? null
    : (bootstrap?.untagged.default_caller_id && callerIdOptions.includes(bootstrap.untagged.default_caller_id)
        ? bootstrap.untagged.default_caller_id
        : (callerIdOptions[0] ?? null));
  const draftCallerId = callerDraft && callerIdOptions.includes(callerDraft) ? callerDraft : defaultCallerId;
  const callerId = call ? call.caller_id : draftCallerId;
  const callerIdAutomatic = call === null && draftCampaign !== null && callerIdOptions.length > 0;

  const tagCatalog: AgencyDisposition[] = call?.tag
    ? (taggableCampaigns.find((c) => c.campaign_id === call.tag!.campaign_id)?.disposition_catalog
      ?? callCampaign?.disposition_catalog
      ?? bootstrap?.untagged.disposition_catalog
      ?? [])
    : (bootstrap?.untagged.disposition_catalog ?? []);
  // A promise needs a roster contact this call claimed (PT13): on a tagged call with none (the
  // number is not on the list, or its contact is closed and only linked) the server refuses it
  // (`promise_needs_contact`), so the pad does not offer it.
  const noClaimedContact = call !== null && call.contact?.claimed !== true;
  const baseCatalog = useMemo(
    () => (noClaimedContact && tagCatalog.some((e) => e.requires_promise)
      ? tagCatalog.filter((e) => !e.requires_promise)
      : tagCatalog),
    [noClaimedContact, tagCatalog],
  );
  const catalog = call && catalogOverride?.callId === call.id ? catalogOverride.catalog : baseCatalog;

  // ── A call arriving, and a call settling ─────────────────────────────────
  const hydratedForRef = useRef<string | null>(null);
  const prevCallRef = useRef<AgencyManualCall | null>(null);
  useEffect(() => {
    const prev = prevCallRef.current;
    prevCallRef.current = call;
    if (call && hydratedForRef.current !== call.id) {
      hydratedForRef.current = call.id;
      fieldsTouchedRef.current = false;
      notesTouchedRef.current = false;
      setRingMuted(false);
      // A call we did not place from this screen (a reload, a reconnect, a second
      // window): take what the server holds. One we placed already matches the draft.
      // (Before the field set is known this compares against nothing; the
      // re-hydration below takes the server's values when the set arrives.)
      setFieldValues((current) => (sameFieldValues(fields, current, call.fields) ? current : { ...call.fields }));
      setNotesState((current) => (current.trim() === '' ? (call.notes ?? '') : current));
      setNumberState((current) => current || call.destination_e164);
      setFormState({ ...EMPTY_DISPOSITION_FORM, selectedCode: call.disposition_code });
      setPadRejection(null);
      setHangupFailure(null);
      setDncOutcome(null);
      setDncFailure(null);
      setDialError(null);
    }
    if (!call && prev) {
      // Settled (outcome saved, lapsed, or an unanswered call closed): back to Ready.
      hydratedForRef.current = null;
      fieldsTouchedRef.current = false;
      notesTouchedRef.current = false;
      setRingMuted(false);
      setLastCall(newest && newest.id === prev.id ? newest : prev);
      setNumberState('');
      setFieldValues({});
      setFieldErrors({});
      setNotesState('');
      setFormState(EMPTY_DISPOSITION_FORM);
      setCatalogOverride(null);
      setPadRejection(null);
      setHangupFailure(null);
      setCallerDraft(null);
      entryRef.current = 'typed';
      resetStamps();
      clearSaveState();
      loadRecent();
    }
    // `newest` is read for the settled copy only; the effect is keyed on the call.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call?.id, call === null]);

  // A number handed in (a Missed call's Call back), filled like a redial once the bootstrap
  // can say whether a call is still on this soft phone, and never dialled. A call that is live
  // or owes its outcome keeps the screen: the number waits until it settles, and is filled then.
  // Declared after the settle effect above, which empties the pad, so it fills the emptied pad.
  const presetNumberAppliedRef = useRef(false);
  // The Missed call the number on the pad is the Call back of, with the number as it was
  // filled: the link goes with a dial only while the pad still holds that number (CL1).
  const callbackOfRef = useRef<{ inboundCallId: string; number: string } | null>(null);
  useEffect(() => {
    if (presetNumberAppliedRef.current || !bootstrap || !presetNumber || finishOnly) return;
    if (call !== null) return;
    presetNumberAppliedRef.current = true;
    entryRef.current = 'inbound_callback';
    const filled = sanitiseDialInput(presetNumber);
    callbackOfRef.current = presetCallbackOf ? { inboundCallId: presetCallbackOf, number: filled } : null;
    setNumberState(filled);
    setFocusCallToken((n) => n + 1);
    // The missed call was saved to no work, or to one that cannot be chosen here: with every
    // call needing one, the box is empty and says why, as after a redial.
    const tagOk = presetCampaignId !== null && bootstrap.taggable_campaigns.some((c) => c.campaign_id === presetCampaignId);
    if (bootstrap.campaign_required === true && !tagOk) setSetupNote(SIDE_COPY.redialNoWork);
  }, [bootstrap, presetNumber, presetCallbackOf, presetCampaignId, call, finishOnly]);

  /**
   * The field set arriving after the call (a reload where the `manual_call` frame
   * beats `GET /bootstrap`, or the station's SP7 path, whose bootstrap only starts
   * once the session reads as on the soft phone): the form was hydrated against
   * no fields, so take the server's values again — unless the agent has typed
   * into a field since, which is newer than any copy we hold.
   */
  const callForFieldsRef = useLatestRef(call);
  const fieldsWereKnownRef = useRef(fieldsKnown);
  useEffect(() => {
    const wasKnown = fieldsWereKnownRef.current;
    fieldsWereKnownRef.current = fieldsKnown;
    if (wasKnown || !fieldsKnown) return;
    const current = callForFieldsRef.current;
    if (!current || fieldsTouchedRef.current) return;
    setFieldValues({ ...current.fields });
  }, [fieldsKnown, callForFieldsRef]);

  // ── Recent calls ──────────────────────────────────────────────────────────
  const recentSeq = useRef(0);
  const loadRecent = useCallback(() => {
    if (!enabled || !tenantId || !accountId) return;
    const seq = ++recentSeq.current;
    setRecentLoading(true);
    listManualCalls({ limit: RECENT_LIMIT, ...(userId ? { agent_user_id: userId } : {}) }, tenantId, accountId)
      .then((page) => {
        if (seq !== recentSeq.current) return;
        setRecent(page.rows);
        setRecentError(null);
      })
      .catch((err: unknown) => {
        if (seq !== recentSeq.current) return;
        setRecentError(SIDE_COPY.recentDidNotLoad);
      })
      .finally(() => {
        if (seq === recentSeq.current) setRecentLoading(false);
      });
  }, [enabled, tenantId, accountId, userId]);

  useEffect(() => {
    loadRecent();
  }, [loadRecent]);

  // ── Ringback ──────────────────────────────────────────────────────────────
  /**
   * The ring has its own mute. While the customer's phone rings, Mute silences
   * the ringback and nothing else: before, it went to the microphone, whose mute
   * is applied the moment the stream opens — so an agent who quietened the ring
   * greeted the customer muted. The microphone's mute is the host's, and is
   * offered once audio is flowing.
   */
  const [ringMuted, setRingMuted] = useState(false);
  useEffect(() => {
    ringback.setVolume(cueVolume);
  }, [ringback, cueVolume]);
  useEffect(() => {
    ringback.setMuted(ringMuted);
  }, [ringback, ringMuted]);
  useEffect(() => {
    if (phase === 'ringing') ringback.start();
    else ringback.stop();
  }, [ringback, phase]);
  useEffect(() => () => ringback.close(), [ringback]);

  // ── Announcements ─────────────────────────────────────────────────────────
  /** Answered with the microphone muted: the one thing the agent must know before they speak. */
  const answeredPhaseRef = useRef<SoftphonePhase>(phase);
  useEffect(() => {
    const prev = answeredPhaseRef.current;
    answeredPhaseRef.current = phase;
    if (phase === 'on_call' && prev !== 'on_call' && audio.muted) setAnnouncement(SOFTPHONE_MUTED_AT_ANSWER_COPY);
    // Keyed on the phase: the mute state is read at the moment the call is answered.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // ── Dial ──────────────────────────────────────────────────────────────────
  const finishOnlyRef = useLatestRef(finishOnly);
  const setNumber = useCallback((raw: string) => {
    if (finishOnlyRef.current) return;
    entryRef.current = 'typed';
    setNumberState(normaliseTypedNumber(sanitiseDialInput(raw)));
    setDialError(null);
  }, []);
  const pressKey = useCallback((key: string) => {
    if (finishOnlyRef.current) return;
    entryRef.current = 'typed';
    setNumberState((current) => appendDialKey(current, key));
    setDialError(null);
  }, []);
  const backspace = useCallback(() => setNumberState((current) => deleteLastDialChar(current)), []);
  const countryCode = bootstrap?.default_country_code ?? '+91';
  const pasteNumber = useCallback(
    (raw: string) => {
      if (finishOnlyRef.current) return;
      entryRef.current = 'pasted';
      setNumberState(normalisePastedNumber(raw, countryCode));
      setDialError(null);
    },
    [countryCode],
  );

  const dialBlock = dialBlockReason(number);
  const { readOnly: onHold } = useTenantAccess();
  const dialUnavailableReason = finishNotice ?? (
    // Before the call's own reasons: on hold, no call starts (TA4), but one already on finishes.
    onHold && !call
      ? ON_HOLD_CONTROL_HINT
      : connection !== 'open'
        ? SIDE_COPY.notConnected
        : !bootstrap || !sessionId
          ? SIDE_COPY.loading
          : call
            ? phase === 'outcome'
              ? SOFTPHONE_REFUSAL_COPY.outcome_pending
              : SIDE_COPY.callGoingOn
            // Before the numbers: with no work chosen the list of numbers is not the call's own.
            : noWorkToDial
              ? SIDE_COPY.noRunningWorkTitle
              : campaignRequired && tagDraft === null
                ? SIDE_COPY.chooseWorkHint
                : callerIdOptions.length === 0
                  ? SIDE_COPY.noCallerId
                  : null);
  const canDial = dialUnavailableReason === null && dialBlock === null && !placing;

  /**
   * One dial in flight, held in a ref and not only in `placing`: two presses that
   * land before React renders the first one's "Calling…" (a double-click, Enter
   * on top of a click) both read the `placing` of the render before, and each
   * would place a call to the customer.
   */
  const placingRef = useRef(false);
  const place = useCallback(
    async (overrides: AgencyManualCallOverridesRequest) => {
      if (!sessionId || !tenantId || !accountId || placingRef.current) return;
      placingRef.current = true;
      setPlacing(true);
      setDialError(null);
      setOverrideError(null);
      const cleanFields = cleanFieldValues(fields, fieldValues);
      const callbackOf = callbackOfRef.current && callbackOfRef.current.number === number
        ? callbackOfRef.current.inboundCallId
        : null;
      const result = await placeManualCall(
        {
          session_id: sessionId,
          to: number,
          ...(draftCallerId ? { caller_id: draftCallerId } : {}),
          campaign_id: tagDraft,
          ...(Object.keys(cleanFields).length > 0 ? { fields: cleanFields } : {}),
          ...(overrides.dnc_note || overrides.hours_note ? { overrides } : {}),
          ...(callbackOf ? { callback_of_inbound_call_id: callbackOf } : {}),
        },
        tenantId,
        accountId,
      );
      placingRef.current = false;
      setPlacing(false);
      if (result.ok) {
        // One call back per press of Call back: a later dial from this pad is its own call.
        callbackOfRef.current = null;
        setOverridePrompt(null);
        adoptCall(result.value);
        trackAgencySoftphoneCallPlaced({
          tagged: Boolean(tagDraft),
          overrides:
            overrides.dnc_note && overrides.hours_note
              ? 'both'
              : overrides.dnc_note
                ? 'dnc'
                : overrides.hours_note
                  ? 'hours'
                  : 'none',
          entry: entryRef.current,
          surface,
        });
        return;
      }
      // Read through the ref: this runs after an await, and the refusal must be
      // judged against the screen as it is now (an override dialog opened meanwhile).
      handleDialRefusalRef.current(result.refusal, overrides);
    },
    [sessionId, tenantId, accountId, number, draftCallerId, tagDraft, fields, fieldValues, surface, adoptCall],
  );

  const handleDialRefusal = (refusal: SoftphoneRefusal, overrides: AgencyManualCallOverridesRequest) => {
    trackAgencySoftphoneCallRefused({ code: refusal.code, tagged: Boolean(tagDraft) });
    const campaignName = draftCampaign?.campaign_name ?? null;
    switch (refusal.code) {
      case 'dnc_listed':
        setOverridePrompt({
          kind: 'dnc',
          refusal,
          overrides,
          // As dialled: a number typed without a country code is read in the
          // account's (the "+91" chip beside the field), so say it with it.
          description: describeDncRefusal(refusal, {
            number: number.startsWith('+') ? number : `${countryCode}${number}`,
            campaignName,
          }),
        });
        return;
      case 'outside_calling_hours':
        if (refusal.overridable === false || refusal.limit === 'ceiling') {
          // SEC11, SEC13: no "Call anyway" for this caller (the ceiling, or an agent).
          setOverridePrompt(null);
          setDialError(hoursRefusalLine(refusal));
          return;
        }
        setOverridePrompt({
          kind: 'hours',
          refusal,
          overrides,
          description: describeHoursRefusal(refusal, { campaignName }),
        });
        return;
      case 'override_note_invalid':
        if (overridePromptRef.current) setOverrideError(SOFTPHONE_REFUSAL_COPY.override_note_invalid);
        else setDialError(SOFTPHONE_REFUSAL_COPY.override_note_invalid);
        return;
      case 'outcome_pending':
      case 'manual_call_live':
        setOverridePrompt(null);
        adoptCall(refusal.call);
        setDialError(SOFTPHONE_REFUSAL_COPY[refusal.code]);
        return;
      case 'contact_in_flight':
        setOverridePrompt(null);
        setDialError(SOFTPHONE_REFUSAL_COPY.contact_in_flight);
        return;
      case 'destination_not_allowed':
        setOverridePrompt(null);
        setDialError(destinationRefusalLine(refusal));
        return;
      case 'fields_invalid':
        // The details typed before Call are on screen: mark the ones the server
        // named (`fields.<key>` or `<key>`) rather than leave the agent to hunt.
        setOverridePrompt(null);
        if (refusal.details?.length) setFieldErrors(fieldErrorsFromDetails(refusal.details));
        setDialError(SOFTPHONE_REFUSAL_COPY.fields_invalid);
        return;
      case 'softphone_disabled':
        // Turned off under an open page: finish mode, and the bootstrap says the rest.
        setOverridePrompt(null);
        setDisabledSeen(true);
        setAnnouncement(SOFTPHONE_FINISH_IDLE_COPY[surface]);
        loadBootstrap();
        return;
      case 'caller_id_not_allowed':
      case 'campaign_not_taggable':
      // The account began asking for a work on every call under an open page.
      case 'campaign_required':
        setOverridePrompt(null);
        setDialError(SOFTPHONE_REFUSAL_COPY[refusal.code]);
        // What may be called from, and logged to, has changed under us: re-read it.
        loadBootstrap();
        return;
      default:
        setOverridePrompt(null);
        setDialError(refusalCopy(refusal));
    }
  };

  const handleDialRefusalRef = useLatestRef(handleDialRefusal);
  const overridePromptRef = useLatestRef(overridePrompt);

  const dial = useCallback(() => {
    if (!canDial) return;
    // The one sure user gesture before the ring: unlock the ringback and resume
    // the playback context now, or the ring and the customer's voice may be
    // refused by the browser's autoplay policy later.
    ringback.unlock();
    audio.resume();
    void place({});
  }, [canDial, ringback, audio, place]);

  const confirmOverride = useCallback(
    (note: string) => {
      if (!overridePrompt || placing) return;
      trackAgencySoftphoneOverrideConfirmed({ kind: overridePrompt.kind, note_length_bucket: noteBucket(note) });
      void place(withOverride(overridePrompt.overrides, overridePrompt.kind, note));
    },
    [overridePrompt, placing, place],
  );
  const cancelOverride = useCallback(() => {
    if (placing) return;
    setOverridePrompt(null);
    setOverrideError(null);
  }, [placing]);

  // ── Tag and caller ID ─────────────────────────────────────────────────────
  const setTagCampaignId = useCallback(
    (id: string | null) => {
      if (!setupEditable) return;
      setTagDraft(id);
      setSetupNote(null);
      // The caller-ID set belongs to the tag; a pick from the old set would be refused.
      setCallerDraft(null);
      setDialError(null);
    },
    [setupEditable],
  );
  const setCallerId = useCallback(
    (id: string | null) => {
      if (!setupEditable) return;
      setCallerDraft(id);
    },
    [setupEditable],
  );

  // ── Fields and notes, autosaved onto the live call ───────────────────────
  const draftRef = useRef({ fieldValues, notes });
  draftRef.current = { fieldValues, notes };

  const sendDraft = useCallback(
    (target: AgencyManualCall) => {
      if (!tenantId || !accountId) return null;
      const { fieldValues: values, notes: text } = draftRef.current;
      // Read at send time, not from the render that armed the timer: a save armed
      // before the field set arrived may fire after it.
      const fieldSet = fieldSetRef.current;
      return updateManualCall(
        target.id,
        // Notes alone until the field set is known: `fields` would replace the stored values.
        fieldSet.known ? { fields: cleanFieldValues(fieldSet.fields, values), notes: text } : { notes: text },
        tenantId,
        accountId,
      );
    },
    [tenantId, accountId, fieldSetRef],
  );
  const settleDraft = useCallback(
    (result: SoftphoneResult<AgencyManualCall>): NotesSaveSettled => {
      if (result.ok) {
        adoptCall(result.value);
        return { ok: true, updatedAt: result.value.updated_at };
      }
      const refusal = result.refusal;
      if (refusal.code === 'fields_invalid' && refusal.details) {
        setFieldErrors(fieldErrorsFromDetails(refusal.details));
      }
      const terminal = refusal.code === 'call_settled' || refusal.code === 'call_not_found';
      return { ok: false, terminal, retry: !terminal && refusal.code !== 'fields_invalid' };
    },
    [adoptCall],
  );
  const {
    status: notesStatusLine,
    scheduleSave,
    cancelSave,
    markKeystroke,
    resetStamps,
    clearSaveState,
  } = useCallNotesAutosave({ call, notes, send: sendDraft, settle: settleDraft });

  const setFieldValue = useCallback(
    (key: string, value: CallFieldValue) => {
      fieldsTouchedRef.current = true;
      setFieldValues((current) => ({ ...current, [key]: value }));
      setFieldErrors((current) => {
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
      scheduleSave();
    },
    [scheduleSave],
  );

  const setNotes = useCallback(
    (value: string) => {
      setNotesState(value);
      notesTouchedRef.current = true;
      markKeystroke();
      scheduleSave();
    },
    [markKeystroke, scheduleSave],
  );

  const notesEnabled = call !== null;

  // ── Outcome ───────────────────────────────────────────────────────────────
  const padEnabled = phase === 'on_call' || phase === 'outcome';
  const setForm = useCallback((next: DispositionFormState, method: 'number_key' | 'click' = 'click') => {
    selectionMethodRef.current = method;
    setFormState(next);
    setPadRejection(null);
  }, []);

  const fullForm = useMemo(() => ({ ...form, notes }), [form, notes]);
  const requiredMissing = useMemo(
    () => Object.keys(validateCallFieldValues(fields, fieldValues, { requireFilled: true })).length > 0,
    [fields, fieldValues],
  );
  const saveBlockAt = useCallback(
    (now: number): SaveBlock | null => {
      const formBlock = blockReason(catalog, fullForm, now);
      if (formBlock === 'no_selection') return 'no_selection';
      if (phase !== 'outcome') return 'call_live';
      if (formBlock) return formBlock;
      if (requiredMissing) return 'fields_required';
      return null;
    },
    [catalog, fullForm, phase, requiredMissing],
  );

  const saveOutcome = useCallback(async () => {
    const target = call;
    if (!target || saving || !tenantId || !accountId) return;
    const now = clock.now();
    const fieldProblems = validateCallFieldValues(fields, fieldValues, { requireFilled: true });
    if (Object.keys(fieldProblems).length > 0) {
      setFieldErrors(fieldProblems);
      setAnnouncement(SAVE_BLOCK_COPY.fields_required);
      return;
    }
    if (saveBlockAt(now) !== null) return;
    const payload = buildSubmitPayload(catalog, fullForm, now);
    if (!payload) return;
    cancelSave();
    setSaving(true);
    setPadRejection(null);
    const cleaned = cleanFieldValues(fields, fieldValues);
    /*
      Notes the agent cleared go as `''`: the debounced PATCH that would have
      cleared them was cancelled just above, and an absent `notes` keeps the
      stored text (`recordDisposition`'s `COALESCE`, which keeps it for NULL only).
      Untouched blank notes stay absent, so a save never clears what another
      window wrote.
    */
    const notesField = payload.notes ? { notes: payload.notes } : notesTouchedRef.current ? { notes: '' } : {};
    const result = await dispositionManualCall(
      target.id,
      {
        code: payload.disposition_code,
        ...notesField,
        ...(payload.callback_at ? { callback_at: payload.callback_at } : {}),
        ...(payload.promise_date ? { promise_date: payload.promise_date } : {}),
        ...(payload.promise_amount ? { promise_amount: payload.promise_amount } : {}),
        // Absent until the field set is known: the server then keeps (and checks) the stored values.
        ...(fieldsKnown ? { fields: cleaned } : {}),
      },
      tenantId,
      accountId,
    );
    setSaving(false);
    if (result.ok) {
      adoptCall(result.value.call);
      setAnnouncement(SIDE_COPY.savedAnnounce);
      trackAgencySoftphoneOutcomeSaved({
        tagged: Boolean(target.tag),
        selection_method: selectionMethodRef.current,
        field_count: Object.keys(cleaned).length,
        has_callback: Boolean(payload.callback_at),
        has_promise: Boolean(payload.promise_date),
      });
      return;
    }
    const refusal = result.refusal;
    if (refusal.code === 'disposition_invalid' && refusal.allowed_codes?.length) {
      setCatalogOverride({ callId: target.id, catalog: resyncCatalog(catalog, refusal.allowed_codes) });
      setPadRejection(STATION_COPY.catalogChanged);
    } else if (refusal.code === 'fields_invalid') {
      if (refusal.details) setFieldErrors(fieldErrorsFromDetails(refusal.details));
      setPadRejection(SOFTPHONE_REFUSAL_COPY.fields_invalid);
    } else if (refusal.code === 'call_settled') {
      // Saved already (another window, a supervisor on our behalf): the server's
      // view of the call is what retires it here.
      setPadRejection(SOFTPHONE_REFUSAL_COPY.call_settled);
      loadBootstrap();
    } else {
      setPadRejection(refusalCopy(refusal));
    }
    setAnnouncement(SIDE_COPY.notSaved(refusalCopy(refusal)));
  }, [call, saving, tenantId, accountId, clock, fields, fieldsKnown, fieldValues, saveBlockAt, catalog, fullForm, adoptCall, loadBootstrap, cancelSave]);

  // ── Hang up ───────────────────────────────────────────────────────────────
  const hangup = useCallback(async () => {
    const target = call;
    if (!target || !isCallLive(target) || !tenantId || !accountId) return;
    setHangupFailure(null);
    const result = await hangupManualCall(target.id, tenantId, accountId);
    trackAgencySoftphoneHangup({
      state: target.state as 'queued' | 'dialing' | 'ringing' | 'answered' | 'bridged',
      accepted: result.ok,
    });
    if (result.ok) {
      adoptCall(result.value);
      return;
    }
    if (result.refusal.code === 'call_settled' || result.refusal.code === 'call_not_found') {
      loadBootstrap();
      return;
    }
    setHangupFailure(`${SIDE_COPY.endCallFailed} ${refusalCopy(result.refusal)}`);
  }, [call, tenantId, accountId, adoptCall, loadBootstrap]);

  // ── Mute ──────────────────────────────────────────────────────────────────
  const phaseRef = useLatestRef(phase);
  const { toggleMute: toggleMicMute } = audio;
  const toggleMute = useCallback(() => {
    if (phaseRef.current === 'ringing') setRingMuted((current) => !current);
    else toggleMicMute();
  }, [phaseRef, toggleMicMute]);

  // ── Mark DNC ──────────────────────────────────────────────────────────────
  const dncEnabled = call !== null && (phase === 'on_call' || phase === 'outcome' || phase === 'ringing');
  const openDnc = useCallback(() => {
    if (!dncEnabled || dncInFlight) return;
    setDncFailure(null);
    setDncConfirmOpen(true);
  }, [dncEnabled, dncInFlight]);
  const cancelDnc = useCallback(() => {
    if (dncInFlight) return;
    setDncConfirmOpen(false);
  }, [dncInFlight]);
  const confirmDnc = useCallback(async () => {
    const target = call;
    if (!target || !tenantId || !accountId) return;
    setDncInFlight(true);
    const result = await markManualCallDnc(target.id, undefined, tenantId, accountId);
    setDncInFlight(false);
    setDncConfirmOpen(false);
    trackAgencySoftphoneDncMarked({ tagged: Boolean(target.tag), accepted: result.ok });
    if (result.ok) {
      setDncOutcome(SIDE_COPY.stoppedCalls);
      setAnnouncement(SIDE_COPY.stoppedCalls);
      return;
    }
    const text = `${SIDE_COPY.stopFailed} ${refusalCopy(result.refusal)}`;
    setDncFailure(text);
    setAnnouncement(text);
  }, [call, tenantId, accountId]);

  // ── Redial ────────────────────────────────────────────────────────────────
  const redial = useCallback(
    (from: AgencyManualCall) => {
      if (call !== null || placing || finishOnly) return;
      entryRef.current = 'redial';
      setNumberState(sanitiseDialInput(from.destination_e164));
      const tagId = from.tag?.campaign_id ?? null;
      const tagOk = tagId === null || taggableCampaigns.some((c) => c.campaign_id === tagId);
      const nextTag = tagOk ? tagId : null;
      setTagDraft(nextTag);
      // The call it repeats was saved to no work, or to one that can no longer be chosen: with
      // every call needing one, the box is left empty and says why.
      setSetupNote(campaignRequired && nextTag === null ? SIDE_COPY.redialNoWork : null);
      // The number it went from, tagged or not: a redial goes out from the same number
      // (as WR7's wrap-up redial). On a tagged call the server still dials from the
      // contact's agent number when it has one (DN4), whatever is sent, and from the
      // rotation instead of a number since dedicated to another agent. A number the
      // campaign no longer has falls back to the default (`draftCallerId`'s check).
      setCallerDraft(from.caller_id);
      setDialError(null);
      setFocusCallToken((n) => n + 1);
    },
    [call, placing, finishOnly, taggableCampaigns, campaignRequired],
  );

  return {
    bootstrap,
    bootstrapError,
    reloadBootstrap: loadBootstrap,
    call,
    phase,
    lastCall,
    finishOnly,
    finishNotice,
    number,
    numberDisplay: formatDialNumber(number),
    setNumber,
    pressKey,
    backspace,
    pasteNumber,
    dialBlock,
    canDial,
    dialUnavailableReason,
    onHold,
    placing,
    dialError,
    dial,
    taggableCampaigns,
    campaignRequired,
    noWorkToDial,
    noWorkCopy: supervises
      ? { title: SIDE_COPY.noRunningWorkAnywhere, body: null }
      : { title: SIDE_COPY.noRunningWorkTitle, body: SIDE_COPY.noRunningWorkBody },
    setupNote,
    tagCampaignId,
    setTagCampaignId,
    campaign,
    callerIdOptions: call ? [call.caller_id] : callerIdOptions,
    callerId,
    callerIdAutomatic,
    setCallerId,
    setupEditable,
    fields,
    fieldValues,
    setFieldValue,
    fieldErrors,
    catalog,
    form,
    setForm,
    padEnabled,
    padDisabledReason: padEnabled ? null : SOFTPHONE_PAD_DISABLED_COPY,
    padRejection,
    saveBlockAt,
    saving,
    saveOutcome: () => void saveOutcome(),
    notes,
    setNotes,
    notesEnabled,
    notesStatus: notesStatusLine,
    hangup: () => void hangup(),
    hangupFailure,
    muteTarget: phase === 'ringing' ? 'ring' : 'mic',
    muted: phase === 'ringing' ? ringMuted : audio.muted,
    micMuted: audio.muted,
    muteEnabled: audio.sending || phase === 'ringing',
    toggleMute,
    dncConfirmOpen,
    openDnc,
    cancelDnc,
    confirmDnc: () => void confirmDnc(),
    dncInFlight,
    dncOutcome,
    dncFailure,
    dncEnabled,
    overridePrompt,
    overrideSubmitting: placing && overridePrompt !== null,
    overrideError,
    confirmOverride,
    cancelOverride,
    recent,
    recentLoading,
    recentError,
    redial,
    focusCallToken,
    announcement,
  };
}

/** `fields_invalid` details (`fields.<key>` or `<key>`) → errors by field key. */
export function fieldErrorsFromDetails(details: Array<{ path: string; message: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { path, message } of details) {
    const key = path.replace(/^fields[.[]/, '').replace(/\]$/, '');
    out[key] = message;
  }
  return out;
}
