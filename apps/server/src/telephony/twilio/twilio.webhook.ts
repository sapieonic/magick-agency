// Twilio's call callbacks, read into one flat shape (docs/twilio.md §2.5). Twilio POSTs
// form-encoded params to the URLs a dial names:
//
//  - `Url` (our answer callback) when the callee answers (`CallStatus=in-progress`); we reply
//    with TwiML;
//  - `StatusCallback` for the events the dial asked for: `ringing`, then one terminal status
//    (`completed`, `busy`, `no-answer`, `canceled`, `failed`). Twilio does not promise their
//    order: `SequenceNumber` is kept for the log line;
//  - the `<Recording recordingStatusCallback>` (or the Recordings API's
//    `RecordingStatusCallback`) when a recording is ready.
//
// Answering-machine detection (docs/twilio.md TW11, amended): a dial that asked for it
// synchronously has Twilio's verdict as `AnsweredBy` on the answer callback. `machine_*` and
// `fax` are read as a machine (`machine`); `human`, `unknown` (the timeout reached) and none are
// a person, so a doubtful call reaches an agent rather than being dropped.
//
// The terminal vocabulary is the bridge's one (`CarrierTerminalOutcome`). A recording's URL is
// never read off the callback: the URL we store is built from its validated ids
// (`twilioRecordingUrl`), and only for the account the call was placed on
// (`TwilioAdapter.recordingUrlFromCallback`).
import type { CallEvent } from '../types.js';
import type { CarrierTerminalOutcome } from '../carrier-module.js';
import { TWILIO_ACCOUNT_SID, TWILIO_CALL_SID, TWILIO_RECORDING_SID, twilioRecordingUrl } from './twilio-ids.js';

export type TwilioCallbackKind = 'answer' | 'status' | 'recording';

/** Every terminal `CallStatus` Twilio reports on a status callback. */
export const TWILIO_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'completed', 'busy', 'no-answer', 'canceled', 'failed',
]);

export interface NormalizedTwilioCallback {
  kind: TwilioCallbackKind;
  /** `CallSid` when it is a Call SID (`CA…`), else ''. The id hangup and status reads take. */
  callSid: string;
  /** `AccountSid` when it is an Account SID (`AC…`), else ''. */
  accountSid: string;
  /** Lower-cased `CallStatus`, or ''. */
  callStatus: string;
  /** `SipResponseCode` when digits, else ''. */
  sipResponseCode: string;
  /** `CallDuration`, whole seconds: the carrier's own duration of the call. */
  callDurationSec?: number;
  /** `SequenceNumber` as sent (the order Twilio meant), digits only. */
  sequenceNumber?: string;
  /** `RecordingSid` when it is a Recording SID (`RE…`), else '' (recording callbacks). */
  recordingSid: string;
  /** Lower-cased `RecordingStatus`, or '' (recording callbacks). */
  recordingStatus: string;
  /** `RecordingDuration`, whole seconds (recording callbacks). */
  recordingDurationSec?: number;
  /** True iff this callback says the callee answered: the answer callback, or `in-progress`. */
  wasAnswered: boolean;
  /** True iff `AnsweredBy` names a machine (`machine_start`, `machine_end_*`) or a fax. */
  machine: boolean;
}

const str = (params: Record<string, string>, key: string): string => {
  const v = params[key];
  return typeof v === 'string' ? v.trim() : '';
};

/** A whole number of seconds, or undefined for anything that is not plain digits. */
const seconds = (raw: string): number | undefined => (/^\d{1,9}$/.test(raw) ? Number(raw) : undefined);

/**
 * Read a callback's params. Never throws: a missing or malformed field is '' or absent.
 *
 * `wasAnswered` is the answer callback (`CallStatus=in-progress`, what Twilio sends when it
 * fetches our answer URL), an `in-progress` status, or a `completed` call with a non-zero
 * `CallDuration` (Twilio's `completed` is a call that was answered and ended; a duration says it
 * ran), as Plivo's reader takes a `completed` with a duration. A `completed` with no duration
 * is not taken as answered on its own: the bridge folds in its own answer anchor, and one
 * nobody was seen to answer settles `failed` ({@link classifyTwilioOutcome}).
 */
export function normalizeTwilioCallback(kind: TwilioCallbackKind, params: Record<string, string>): NormalizedTwilioCallback {
  const callStatus = str(params, 'CallStatus').toLowerCase();
  const callSid = str(params, 'CallSid');
  const accountSid = str(params, 'AccountSid');
  const recordingSid = str(params, 'RecordingSid');
  const sip = str(params, 'SipResponseCode');
  const sequence = str(params, 'SequenceNumber');
  const callDurationSec = seconds(str(params, 'CallDuration'));
  const recordingDurationSec = kind === 'recording' ? seconds(str(params, 'RecordingDuration')) : undefined;
  return {
    kind,
    callSid: TWILIO_CALL_SID.test(callSid) ? callSid : '',
    accountSid: TWILIO_ACCOUNT_SID.test(accountSid) ? accountSid : '',
    callStatus,
    sipResponseCode: /^\d{3}$/.test(sip) ? sip : '',
    ...(callDurationSec !== undefined ? { callDurationSec } : {}),
    ...(/^\d{1,9}$/.test(sequence) ? { sequenceNumber: sequence } : {}),
    recordingSid: kind === 'recording' && TWILIO_RECORDING_SID.test(recordingSid) ? recordingSid : '',
    recordingStatus: kind === 'recording' ? str(params, 'RecordingStatus').toLowerCase() : '',
    ...(recordingDurationSec !== undefined ? { recordingDurationSec } : {}),
    wasAnswered: kind === 'answer' || callStatus === 'in-progress'
      || (callStatus === 'completed' && (callDurationSec ?? 0) > 0),
    machine: isTwilioMachineVerdict(str(params, 'AnsweredBy')),
  };
}

/**
 * Whether an `AnsweredBy` value names a machine: `machine_start`, the `machine_end_*` of
 * `DetectMessageEnd`, or `fax` (not a customer either). `human`, `unknown` and anything else are not.
 */
export function isTwilioMachineVerdict(answeredBy: string): boolean {
  const v = answeredBy.trim().toLowerCase();
  return v.startsWith('machine_') || v === 'fax';
}

/**
 * The URL to store for a recording callback, built by us (§2.8), or null: only a `completed`
 * recording, with a well-formed Recording SID, on the account `accountSid` (the account the call
 * was placed on, which the caller knows; the callback's own `AccountSid` must name it). The
 * callback's `RecordingUrl` is never read.
 */
export function twilioRecordingUrlFromCallback(n: NormalizedTwilioCallback, accountSid: string): string | null {
  if (n.kind !== 'recording' || n.recordingStatus !== 'completed') return null;
  if (!n.accountSid || n.accountSid !== accountSid || !n.recordingSid) return null;
  return twilioRecordingUrl(accountSid, n.recordingSid);
}

/**
 * Classify a terminal callback. An answered call (the callback's own answer, a `completed` with a
 * duration, or the bridge's anchor folded in by the caller) is `completed`; otherwise Twilio's own
 * `CallStatus` names the outcome. `failed`, any status Twilio does not document, and a `completed`
 * nobody was seen to answer are `failed`, the outcome the raw cause, as Plivo's are: in Twilio's
 * terms `completed` means the callee answered, so such a call was picked up and never put through
 * here (its answer callback refused or lost), not one nobody reached. `rawCause` is `CallStatus`
 * with `SipResponseCode` when sent (`busy|486`): diagnostics only, with the code itself as
 * `sipCode`.
 *
 * No `unreachable` here (SO1), deliberately: Twilio's status callback carries no hang-up cause,
 * only `CallStatus` (which has no such value) and `SipResponseCode`, and a SIP code alone cannot
 * tell an off phone from one that rang out (VoiceLink told us it sends 480 for both; nothing shows
 * what Twilio sends; docs/carriers.md, "Outcome mapping"). Nothing in this repo shows Twilio separating them, so
 * such a call keeps whatever its `CallStatus` says, and its SIP code is stored (0102).
 */
export function classifyTwilioOutcome(n: NormalizedTwilioCallback): CarrierTerminalOutcome {
  const rawCause = [n.callStatus, n.sipResponseCode].filter(Boolean).join('|');
  const out = (status: CarrierTerminalOutcome['status'], outcome: string): CarrierTerminalOutcome =>
    ({ status, outcome, rawCause, sipCode: n.sipResponseCode });
  if (n.wasAnswered) return out('completed', 'remote_hangup');
  switch (n.callStatus) {
    case 'no-answer':
      return out('no_answer', 'no_answer');
    case 'busy':
      return out('busy', 'busy');
    case 'canceled':
      return out('canceled', 'canceled');
    default:
      return out('failed', rawCause || 'telephony_error');
  }
}

/**
 * The lifecycle event a callback drives, or null when it drives none:
 *
 *   answer callback                                 → answer (the anchor)
 *   status `ringing`                                → ringing
 *   status `queued`, `initiated`, `in-progress`     → none
 *   terminal status                                 → hangup, its classification as `dispositionStatus`
 *   a recording callback, or a status Twilio does not document → none
 *
 * A `ringing` that arrives after the answer changes nothing: the bridge only moves a call that
 * is still `initiating` to `ringing`.
 */
export function twilioCallEvent(n: NormalizedTwilioCallback, callId: string): CallEvent | null {
  if (n.kind === 'recording') return null;
  let eventType: CallEvent['eventType'];
  let terminal = false;
  if (n.kind === 'answer') {
    eventType = 'answer';
  } else if (n.callStatus === 'ringing') {
    eventType = 'ringing';
  } else if (TWILIO_TERMINAL_STATUSES.has(n.callStatus)) {
    terminal = true;
    eventType = 'hangup';
  } else {
    return null;
  }
  const disposition = terminal ? classifyTwilioOutcome(n) : undefined;
  return {
    providerCallId: n.callSid,
    callId,
    provider: 'twilio',
    eventType,
    timestamp: new Date(),
    direction: 'outbound',
    metadata: {
      rawEvent: n.kind,
      rawCallStatus: n.callStatus,
      accountSid: n.accountSid,
      sipResponseCode: n.sipResponseCode,
      callDurationSec: n.callDurationSec,
      sequenceNumber: n.sequenceNumber,
      wasAnswered: n.wasAnswered,
      ...(n.machine ? { answeredByMachine: true } : {}),
      ...(disposition ? { dispositionStatus: disposition.status } : {}),
    },
  };
}

/**
 * The callback a {@link twilioCallEvent} event was made from, read back off its metadata (the
 * bridge is handed the event, not the params). Never throws: a field the event does not carry is
 * '' or absent, as in {@link normalizeTwilioCallback}.
 */
export function twilioCallbackFromEvent(event: CallEvent): NormalizedTwilioCallback {
  const m = (event.metadata ?? {}) as Record<string, unknown>;
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  const kind: TwilioCallbackKind = m['rawEvent'] === 'answer' || m['rawEvent'] === 'recording' ? m['rawEvent'] : 'status';
  const callDurationSec = typeof m['callDurationSec'] === 'number' ? m['callDurationSec'] : undefined;
  const providerCallId = typeof event.providerCallId === 'string' ? event.providerCallId : '';
  return {
    kind,
    callSid: TWILIO_CALL_SID.test(providerCallId) ? providerCallId : '',
    accountSid: text(m['accountSid']),
    callStatus: text(m['rawCallStatus']),
    sipResponseCode: text(m['sipResponseCode']),
    ...(callDurationSec !== undefined ? { callDurationSec } : {}),
    ...(text(m['sequenceNumber']) ? { sequenceNumber: text(m['sequenceNumber']) } : {}),
    recordingSid: '',
    recordingStatus: '',
    wasAnswered: m['wasAnswered'] === true,
    machine: m['answeredByMachine'] === true,
  };
}

/** Which callback a param set is, when the route does not say: a recording, else a status. */
export function inferTwilioCallbackKind(params: Record<string, string>): TwilioCallbackKind {
  return str(params, 'RecordingSid') || str(params, 'RecordingStatus') ? 'recording' : 'status';
}
