// Twilio's callbacks for a call a CUSTOMER placed to one of a tenant's numbers linked to inbound
// (docs/twilio.md §2.10; docs/inbound.md §3, §3.1). Twilio runs the credential's TwiML App, which
// names three credential-level URLs (stored on the credential, `inbound_*_url`):
//
//  - `VoiceUrl` (our answer URL) when the call arrives (`CallSid`, `AccountSid`, `From`, `To`,
//    `Direction=inbound`, `CallStatus=ringing`); we reply with TwiML;
//  - `StatusCallback` (our hangup URL) once it ends (a terminal `CallStatus`, `CallDuration`);
//  - `VoiceFallbackUrl`, which Twilio fetches only when the answer URL fails: fixed TwiML
//    ({@link TWILIO_INBOUND_FALLBACK_TWIML}).
//
// Not `twilio.webhook.ts`'s reader: that one reads callbacks of a call WE placed. Here the answer
// callback is a call arriving, and it is OUR TwiML that answers it. From and To arrive as E.164;
// they are read with the one number rule sync uses (`plivoNumberToE164`, whose name stays: the
// mobile app mirrors it), so a caller who withheld their number (`anonymous`, a `client:` or
// `sip:` identity, or one of Twilio's keypad spellings, `TWILIO_WITHHELD_CALLERS`) is a null
// caller, never a refusal.
import { plivoNumberToE164 } from '@magick-agency/domain/plivo-number';
import { AGENCY_INBOUND_ON_HOLD_WORDS, AGENCY_INBOUND_STANDARD_WORDS } from '@magick-agency/contracts/api/agency/inbound';
import type { AgencyCallerIdVerification } from '@magick-agency/contracts/agency';
import type { CallEvent } from '../types.js';
import { TWILIO_ACCOUNT_SID, TWILIO_CALL_SID } from './twilio-ids.js';
import { xmlEscape } from './twilio.adapter.js';
import { TWILIO_TERMINAL_STATUSES } from './twilio.webhook.js';

const str = (params: Record<string, string>, key: string): string => {
  const v = params[key];
  return typeof v === 'string' ? v.trim() : '';
};

/** A whole number of seconds, or undefined for anything that is not plain digits. */
const seconds = (raw: string): number | undefined => (/^\d{1,9}$/.test(raw) ? Number(raw) : undefined);

/**
 * The numbers Twilio puts in `From` when the network passed a word for a caller who withheld
 * theirs: the word spelled on a keypad. Each reads as a phone number (+1 737 is a real US area
 * code), none is one anyone can be called back on, so each is a withheld caller: never matched to a
 * contact, never a Missed row's or a follow-up's number to redial.
 */
export const TWILIO_WITHHELD_CALLERS: ReadonlySet<string> = new Set([
  '+7378742833', // RESTRICTED
  '+2562533', // BLOCKED
  '+8656696', // UNKNOWN
  '+266696687', // ANONYMOUS
  '+86282452253', // UNAVAILABLE
]);

/** The caller as +E.164, or null when withheld or unreadable. */
function callerOf(raw: string): string | null {
  const e164 = plivoNumberToE164(raw);
  return e164 !== null && TWILIO_WITHHELD_CALLERS.has(e164) ? null : e164;
}

/**
 * Whether Twilio vouched for the caller's number (docs/security.md SEC94): its `StirVerstat`
 * answer-URL parameter, the STIR/SHAKEN verification of the call (sent only on calls that carried
 * a signature, so in practice calls from North American networks):
 *  - `TN-Validation-Passed-A`: full attestation, the originating carrier knows the caller and that
 *    they may use the number: `verified`;
 *  - any other `TN-Validation-Passed-*` (partial `-B` or gateway `-C` attestation: the carrier does
 *    not vouch for the number) and every `TN-Validation-Failed*`: `unverified`;
 *  - absent, `No-TN-Validation` (nothing was signed) or a value Twilio may add later: `unknown`.
 * Read exactly, case-insensitively and trimmed; a caller who withheld their number is `unknown`
 * whatever the parameter says (there is no number to vouch for).
 */
export function twilioCallerIdVerification(stirVerstat: string, fromE164: string | null): AgencyCallerIdVerification {
  if (fromE164 === null) return 'unknown';
  const v = stirVerstat.trim().toLowerCase();
  if (v === 'tn-validation-passed-a') return 'verified';
  if (/^tn-validation-passed-[a-z]$/.test(v) || /^tn-validation-failed(-[a-z])?$/.test(v)) return 'unverified';
  return 'unknown';
}

/** An arriving call, as the answer URL reads it. */
export interface TwilioInboundArrival {
  /** Twilio's `CallSid` (`CA…`): the spine's `provider_call_id`, the id a REST hangup and the status callback name. */
  callSid: string;
  /** `AccountSid` (`AC…`) as sent, or '' when absent or malformed. */
  accountSid: string;
  /** The caller as +E.164, or null: withheld, anonymous, a client or SIP identity, anything unreadable. */
  fromE164: string | null;
  /** The number rung as +E.164: never null on a reading that is returned. */
  toE164: string;
  /** Lower-cased `CallStatus`, or '' (informational). */
  callStatus: string;
  /** Whether Twilio vouched for `fromE164` (`StirVerstat`, {@link twilioCallerIdVerification}). */
  callerIdVerification: AgencyCallerIdVerification;
}

/** Why an answer callback cannot be read as an arriving call. */
export type TwilioInboundArrivalRefusal = 'no_call_sid' | 'no_to' | 'not_inbound';

/**
 * Read the answer URL's params. Never throws. Refused (and answered with a hangup by the route):
 * no well-formed `CallSid`, a `To` that is not a phone number (the number rung is how the call is
 * routed), or a `Direction` present and not `inbound` (an outbound call's answer posted to the
 * inbound URL is not one of ours to route).
 */
export function readTwilioInboundArrival(
  params: Record<string, string>,
): { ok: true; arrival: TwilioInboundArrival } | { ok: false; reason: TwilioInboundArrivalRefusal } {
  const callSid = str(params, 'CallSid');
  if (!TWILIO_CALL_SID.test(callSid)) return { ok: false, reason: 'no_call_sid' };
  const direction = str(params, 'Direction').toLowerCase();
  if (direction !== '' && direction !== 'inbound') return { ok: false, reason: 'not_inbound' };
  const toE164 = plivoNumberToE164(str(params, 'To'));
  if (!toE164) return { ok: false, reason: 'no_to' };
  const accountSid = str(params, 'AccountSid');
  const fromE164 = callerOf(str(params, 'From'));
  return {
    ok: true,
    arrival: {
      callSid,
      accountSid: TWILIO_ACCOUNT_SID.test(accountSid) ? accountSid : '',
      fromE164,
      toE164,
      callStatus: str(params, 'CallStatus').toLowerCase(),
      callerIdVerification: twilioCallerIdVerification(str(params, 'StirVerstat'), fromE164),
    },
  };
}

/** The status callback's params, read. */
export interface TwilioInboundHangup {
  /** `CallSid` when well-formed, else '' (the route ignores a status without one). */
  callSid: string;
  /** `AccountSid` when well-formed, else ''. */
  accountSid: string;
  /** Lower-cased `CallStatus`, or ''. */
  callStatus: string;
  /** True for a status that ends the call (`completed`, `busy`, `no-answer`, `canceled`, `failed`). */
  terminal: boolean;
  /** `CallDuration`, whole seconds: what Twilio bills. */
  durationSec?: number;
  /** `SipResponseCode` when three digits, else ''. */
  sipResponseCode: string;
}

/** Read the status URL's params. Never throws: a missing field is '' or absent. */
export function readTwilioInboundHangup(params: Record<string, string>): TwilioInboundHangup {
  const callSid = str(params, 'CallSid');
  const accountSid = str(params, 'AccountSid');
  const callStatus = str(params, 'CallStatus').toLowerCase();
  const durationSec = seconds(str(params, 'CallDuration'));
  const sip = str(params, 'SipResponseCode');
  return {
    callSid: TWILIO_CALL_SID.test(callSid) ? callSid : '',
    accountSid: TWILIO_ACCOUNT_SID.test(accountSid) ? accountSid : '',
    callStatus,
    terminal: TWILIO_TERMINAL_STATUSES.has(callStatus),
    ...(durationSec !== undefined ? { durationSec } : {}),
    sipResponseCode: /^\d{3}$/.test(sip) ? sip : '',
  };
}

/**
 * The bridge's terminal event for an inbound media leg Twilio says has ended: `hangup`, answered
 * (our TwiML answered it, so the leg was live whatever the status says), so the bridge settles it
 * `completed` with nothing sent back to the carrier. The metadata keys are the ones
 * `twilioCallbackFromEvent` reads back (the Twilio carrier module's lifecycle reader).
 */
export function twilioInboundHangupEvent(h: TwilioInboundHangup, legId: string): CallEvent {
  return {
    providerCallId: h.callSid,
    callId: legId,
    provider: 'twilio',
    eventType: 'hangup',
    timestamp: new Date(),
    direction: 'inbound',
    metadata: {
      rawEvent: 'status',
      rawCallStatus: h.callStatus,
      accountSid: h.accountSid,
      sipResponseCode: h.sipResponseCode,
      callDurationSec: h.durationSec,
      wasAnswered: true,
      dispositionStatus: 'completed',
    },
  };
}

/**
 * Spoken by Twilio itself (`<Say>`, its own text to speech), in British English, where nothing of
 * ours streams: the fallback (we are unreachable), a call with no account to stream for, and a
 * route's closed, "we'll call you back" or "all lines busy" message when the route has no
 * recording for it (docs/inbound.md §3.4). The words are our standard recordings'
 * (`AGENCY_INBOUND_STANDARD_WORDS`), as Plivo's `<Speak>` says them. The voice is Twilio's default
 * for the language (to confirm on a real account, TW30).
 */
// The contract's words use typographic apostrophes; the carrier's speech is given plain ones.
const SAY = (text: string): string => `<Say language="en-GB">${xmlEscape(text.replace(/’/g, "'"))}</Say>`;
const TWIML = (body: string): string => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;

/**
 * The fallback's TwiML: Twilio runs it when our answer URL fails (a deploy, an outage), and our
 * answer route answers with it when it cannot place a call. Static. It promises no callback: a
 * call answered by the fallback may never have reached us (docs/inbound.md §3.3).
 */
export const TWILIO_INBOUND_FALLBACK_TWIML = TWIML(`${SAY("Sorry, we can't take your call right now. Please try again shortly.")}<Hangup/>`);

/** The TwiML for a spoken answer (`seams/inbound-call-router.ts`, `InboundSpokenMessage`). */
export const TWILIO_INBOUND_SPOKEN_TWIML: Readonly<Record<'closed' | 'callback' | 'busy' | 'on_hold', string>> = Object.freeze({
  closed: TWIML(`${SAY(AGENCY_INBOUND_STANDARD_WORDS.closed)}<Hangup/>`),
  callback: TWIML(`${SAY(AGENCY_INBOUND_STANDARD_WORDS.callback)}<Hangup/>`),
  busy: TWIML(`${SAY(AGENCY_INBOUND_STANDARD_WORDS.busy)}<Hangup/>`),
  // The account on hold (docs/tenant-access.md TA9): try again later; promises nothing.
  on_hold: TWIML(`${SAY(AGENCY_INBOUND_ON_HOLD_WORDS)}<Hangup/>`),
});
