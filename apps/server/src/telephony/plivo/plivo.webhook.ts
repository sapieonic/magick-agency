// Plivo's call callbacks, read into one flat shape. Plivo POSTs form-encoded params to
// three URLs we hand it per dial:
//
//  - `answer_url` when the callee answers (`CallStatus=in-progress`); we reply with XML;
//  - `ring_url` and `hangup_url` (both our status URL): `CallStatus=ringing`, then one
//    terminal status: completed | busy | failed | timeout | no-answer | cancel;
//  - the `<Record callbackUrl>` when a session recording is ready (`RecordUrl`, …), or the
//    Record API's `callback_url` (`record_url`, …) for a recording started on a live call.
//
// Answering-machine detection (docs/predictive.md stage 8, `docs/carriers.md` "Answering-machine
// detection"): a dial that asked for it (`machine_detection=true`, no `machine_detection_url`,
// so detection is synchronous) has Plivo's verdict as `Machine=true` on the answer callback (and,
// per Plivo's older docs, on the hangup callback). It is read into `machine`; the bridge acts on
// it only for a call that asked.
//
// The terminal vocabulary is VoiceLink's (`VoicelinkOutcome`), so the bridge settles both
// carriers' terminals the same way.
import type { CallEvent } from '../types.js';
import type { VoicelinkOutcome } from '../voicelink/voicelink.webhook.js';

export type PlivoCallbackKind = 'answer' | 'status' | 'recording';

/** Every terminal `CallStatus` Plivo reports on its hangup callback. */
export const PLIVO_TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'completed', 'busy', 'failed', 'timeout', 'no-answer', 'cancel',
]);

export interface NormalizedPlivoCallback {
  kind: PlivoCallbackKind;
  /** Plivo's `CallUUID`, or ''. The id hangup, CDR and recording lookups take. */
  callUuid: string;
  /** Plivo's `RequestUUID` (the create-call's `request_uuid`), or ''. */
  requestUuid: string;
  /** Lower-cased `CallStatus`, or ''. */
  callStatus: string;
  /** `HangupCauseName`, else `HangupCause`, or ''. */
  hangupCause: string;
  hangupCauseCode: string;
  /** `HangupSource` (Caller, Callee, Plivo, API Request, Error, …), or ''. */
  hangupSource: string;
  /** `Duration`, whole seconds. */
  durationSec?: number;
  /** `AnswerTime` as Plivo sent it (non-empty only). */
  answeredAt?: string;
  /** `EndTime` as Plivo sent it (non-empty only). */
  endedAt?: string;
  /** `RecordUrl`, or the Record API's `record_url` (recording callbacks). */
  recordingUrl?: string;
  /** `RecordingID`, or `recording_id` (recording callbacks). */
  recordingId?: string;
  /** `RecordingDuration`, or `recording_duration`, whole seconds (recording callbacks). */
  recordingDurationSec?: number;
  /** True iff the callee answered. */
  wasAnswered: boolean;
  /**
   * True iff Plivo's answering-machine detection said a machine answered (`Machine=true`, any
   * case). Absent or anything else (`false`) is a person, or no verdict: never a machine.
   */
  machine: boolean;
}

const str = (params: Record<string, string>, key: string): string => {
  const v = params[key];
  return typeof v === 'string' ? v.trim() : '';
};

/** A whole number of seconds, or undefined for anything that is not plain digits. */
const seconds = (raw: string): number | undefined => (/^\d+$/.test(raw) ? Number(raw) : undefined);

/** A real instant: parses, and is not epoch 0 (a zero-value placeholder). */
const isRealInstant = (raw: string): boolean => {
  if (raw === '') return false;
  const t = Date.parse(raw);
  return Number.isFinite(t) && t > 0;
};

/**
 * Read a callback's params. Never throws: a missing field is '' or absent.
 *
 * `wasAnswered`: an answer callback (`in-progress`), or an `AnswerTime` that is a real
 * instant, or a `completed` call with a non-zero `Duration` or `BillDuration`. A
 * `completed` with none of those is not taken as answered: reading it so would settle a
 * call nobody picked up as a success.
 */
export function normalizePlivoCallback(kind: PlivoCallbackKind, params: Record<string, string>): NormalizedPlivoCallback {
  const callStatus = str(params, 'CallStatus').toLowerCase();
  const answerTime = str(params, 'AnswerTime');
  const endTime = str(params, 'EndTime');
  const durationSec = seconds(str(params, 'Duration'));
  const billSec = seconds(str(params, 'BillDuration'));
  // A recording callback comes in two shapes: the `<Record>` element's (`RecordUrl`, …) and the
  // Record API's (`record_url`, …; unverified until P0, `plivo-inbound.wire.ts`). Either is read.
  const recordingParam = (xml: string, api: string): string => str(params, xml) || (kind === 'recording' ? str(params, api) : '');
  const recordingUrl = recordingParam('RecordUrl', 'record_url');
  const recordingId = recordingParam('RecordingID', 'recording_id');
  const recordingDurationSec = seconds(recordingParam('RecordingDuration', 'recording_duration'));
  const wasAnswered = callStatus === 'in-progress'
    || isRealInstant(answerTime)
    || (callStatus === 'completed' && ((durationSec ?? 0) > 0 || (billSec ?? 0) > 0));
  return {
    kind,
    callUuid: recordingParam('CallUUID', 'call_uuid'),
    requestUuid: str(params, 'RequestUUID'),
    callStatus,
    hangupCause: str(params, 'HangupCauseName') || str(params, 'HangupCause'),
    hangupCauseCode: str(params, 'HangupCauseCode'),
    hangupSource: str(params, 'HangupSource'),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(answerTime ? { answeredAt: answerTime } : {}),
    ...(endTime ? { endedAt: endTime } : {}),
    ...(recordingUrl ? { recordingUrl } : {}),
    ...(recordingId ? { recordingId } : {}),
    ...(recordingDurationSec !== undefined ? { recordingDurationSec } : {}),
    wasAnswered,
    machine: str(params, 'Machine').toLowerCase() === 'true',
  };
}

/**
 * Classify a terminal callback. An answered call is `completed`; otherwise Plivo's own
 * `CallStatus` names the outcome. `failed` (and a `completed` nobody answered, and any
 * status Plivo does not document) is `failed`, its outcome the raw cause.
 *
 * No `unreachable` here (SO1), deliberately: nothing in this repo (the carrier fixture, its
 * docs) shows what Plivo sends for a switched-off or unreachable phone (`HangupCause`,
 * `HangupCauseName`, `HangupCauseCode`), and a guessed string would either never match or match
 * the wrong call. Such a call keeps whatever its `CallStatus` says. The cause is still stored on
 * the call (`rawCause`, 0102), so a live capture can show the value to add here. `sipCode` is ''
 * because Plivo's callbacks as read here carry no SIP code.
 */
export function classifyPlivoOutcome(n: NormalizedPlivoCallback): VoicelinkOutcome {
  const rawCause = [n.callStatus, n.hangupCause, n.hangupCauseCode, n.hangupSource]
    .filter(Boolean)
    .join('|')
    .toLowerCase();
  const out = (status: VoicelinkOutcome['status'], outcome: string): VoicelinkOutcome =>
    ({ status, outcome, rawCause, sipCode: '' });
  if (n.wasAnswered) return out('completed', 'remote_hangup');
  switch (n.callStatus) {
    case 'no-answer':
    case 'timeout':
      return out('no_answer', 'no_answer');
    case 'busy':
      return out('busy', 'busy');
    case 'cancel':
      return out('canceled', 'canceled');
    default:
      break;
  }
  // A failed call whose cause says the callee turned it down reads as VoiceLink's does.
  const cause = n.hangupCause.toLowerCase();
  if (cause.includes('reject') || cause.includes('declin')) {
    return out('canceled', 'canceled');
  }
  return out('failed', rawCause || 'telephony_error');
}

/**
 * The lifecycle event a callback drives, or null when it drives none (a recording
 * callback, or a status Plivo does not document):
 *
 *   answer callback                       → answer
 *   status `ringing`                      → ringing
 *   status `in-progress`                  → answer
 *   terminal status, answered             → hangup
 *   terminal status, not answered         → error
 *
 * A terminal event carries the classification as `dispositionStatus` (and the carrier's
 * wording as `dispositionCause`), as VoiceLink's events do.
 */
export function plivoCallEvent(n: NormalizedPlivoCallback, callId: string): CallEvent | null {
  if (n.kind === 'recording') return null;
  let eventType: CallEvent['eventType'];
  let terminal = false;
  if (n.kind === 'answer' || n.callStatus === 'in-progress') {
    eventType = 'answer';
  } else if (n.callStatus === 'ringing') {
    eventType = 'ringing';
  } else if (PLIVO_TERMINAL_STATUSES.has(n.callStatus)) {
    terminal = true;
    eventType = n.wasAnswered ? 'hangup' : 'error';
  } else {
    return null;
  }
  const disposition = terminal ? classifyPlivoOutcome(n) : undefined;
  return {
    providerCallId: n.callUuid,
    callId,
    provider: 'plivo',
    eventType,
    timestamp: new Date(),
    direction: 'outbound',
    metadata: {
      rawEvent: n.kind,
      rawCallStatus: n.callStatus,
      requestUuid: n.requestUuid,
      hangupCause: n.hangupCause,
      hangupCauseCode: n.hangupCauseCode,
      hangupSource: n.hangupSource,
      answeredAt: n.answeredAt,
      endedAt: n.endedAt,
      durationSec: n.durationSec,
      recordingUrl: n.recordingUrl,
      wasAnswered: n.wasAnswered,
      ...(n.machine ? { answeredByMachine: true } : {}),
      ...(disposition
        ? {
            dispositionStatus: disposition.status,
            ...(n.hangupCause ? { dispositionCause: n.hangupCause } : {}),
          }
        : {}),
    },
  };
}

/**
 * The callback a {@link plivoCallEvent} event was made from, read back off its metadata
 * (the bridge is handed the event, not the params). Never throws: a field the event does
 * not carry is '' or absent, as in {@link normalizePlivoCallback}. No `recordingId`: only a
 * status or answer callback becomes an event, and neither carries one (a recording callback
 * goes to the bridge as its URL, `handleCarrierRecording`).
 */
export function plivoCallbackFromEvent(event: CallEvent): NormalizedPlivoCallback {
  const m = (event.metadata ?? {}) as Record<string, unknown>;
  const text = (v: unknown): string => (typeof v === 'string' ? v : '');
  const kind: PlivoCallbackKind = m['rawEvent'] === 'answer' || m['rawEvent'] === 'recording' ? m['rawEvent'] : 'status';
  const durationSec = typeof m['durationSec'] === 'number' ? m['durationSec'] : undefined;
  return {
    kind,
    callUuid: typeof event.providerCallId === 'string' ? event.providerCallId : '',
    requestUuid: text(m['requestUuid']),
    callStatus: text(m['rawCallStatus']),
    hangupCause: text(m['hangupCause']),
    hangupCauseCode: text(m['hangupCauseCode']),
    hangupSource: text(m['hangupSource']),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(text(m['answeredAt']) ? { answeredAt: text(m['answeredAt']) } : {}),
    ...(text(m['endedAt']) ? { endedAt: text(m['endedAt']) } : {}),
    ...(text(m['recordingUrl']) ? { recordingUrl: text(m['recordingUrl']) } : {}),
    wasAnswered: m['wasAnswered'] === true,
    machine: m['answeredByMachine'] === true,
  };
}

/** Which callback a param set is, when the route does not say: a recording, else a status. */
export function inferPlivoCallbackKind(params: Record<string, string>): PlivoCallbackKind {
  if (str(params, 'RecordUrl') || str(params, 'RecordingID') || str(params, 'record_url') || str(params, 'recording_id')) return 'recording';
  return 'status';
}
