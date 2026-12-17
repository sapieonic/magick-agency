/**
 * The Twilio carrier fixture (`src/telephony/twilio/twilio-carrier.fixture.json`) pins how
 * Twilio's callbacks are read: for every entry, the normalised shape, the lifecycle event, the
 * terminal classification and the recording URL we build. It also asserts the fixture covers
 * every terminal status Twilio documents and every callback kind, so a new status cannot be
 * handled without an entry.
 *
 * The fixture holds placeholders, not ids ($ACCOUNT_SID, $CALL_SID, $RECORDING_SID): a
 * Twilio-shaped id in a committed file is refused by secret scanning. They are filled in here.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyTwilioOutcome,
  inferTwilioCallbackKind,
  normalizeTwilioCallback,
  twilioCallEvent,
  twilioCallbackFromEvent,
  twilioRecordingUrlFromCallback,
  TWILIO_TERMINAL_STATUSES,
  type TwilioCallbackKind,
} from '../../../../src/telephony/twilio/twilio.webhook.js';
import { twilioLifecycle } from '../../../../src/telephony/twilio/twilio.media.js';

interface FixtureEntry {
  name: string;
  source: string;
  kind: TwilioCallbackKind;
  answered?: boolean;
  params: Record<string, string>;
  normalized: Record<string, unknown>;
  event: { eventType: string; providerCallId: string; dispositionStatus: string | null } | null;
  classification: { status: string; outcome: string; rawCause: string; sipCode: string } | null;
  recordingUrl?: string | null;
}

const ACCOUNT_SID = `AC${'0f'.repeat(16)}`;
const CALL_SID = `CA${'1e'.repeat(16)}`;
const RECORDING_SID = `RE${'2d'.repeat(16)}`;

const fill = <T>(v: T): T => JSON.parse(
  JSON.stringify(v)
    .replaceAll('$ACCOUNT_SID', ACCOUNT_SID)
    .replaceAll('$CALL_SID', CALL_SID)
    .replaceAll('$RECORDING_SID', RECORDING_SID),
) as T;

const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../src/telephony/twilio');
const raw = readFileSync(resolve(SRC_DIR, 'twilio-carrier.fixture.json'), 'utf8');
const entries = fill((JSON.parse(raw) as { entries: FixtureEntry[] }).entries);

const isTerminal = (e: FixtureEntry) => e.kind === 'status' && TWILIO_TERMINAL_STATUSES.has(String(e.normalized['callStatus']));

describe('Twilio carrier fixture', () => {
  it('is well-formed: unique names, a source on every entry, and no Twilio-shaped id written in it', () => {
    expect(entries.length).toBeGreaterThan(0);
    expect(new Set(entries.map((e) => e.name)).size).toBe(entries.length);
    for (const e of entries) expect(e.source.length, e.name).toBeGreaterThan(0);
    expect(raw).not.toMatch(/\b(AC|CA|RE|MZ|PN|AP|SK)[0-9a-fA-F]{32}\b/);
  });

  it('covers every terminal status Twilio documents, every kind, and statuses that drive nothing', () => {
    expect([...TWILIO_TERMINAL_STATUSES].sort()).toEqual(['busy', 'canceled', 'completed', 'failed', 'no-answer']);
    const statuses = new Set(entries.filter((e) => e.kind === 'status').map((e) => String(e.normalized['callStatus'])));
    for (const s of TWILIO_TERMINAL_STATUSES) expect(statuses, s).toContain(s);
    for (const s of ['ringing', 'queued', 'initiated', 'in-progress']) expect(statuses, s).toContain(s);
    const kinds = new Set(entries.map((e) => e.kind));
    expect([...kinds].sort()).toEqual(['answer', 'recording', 'status']);
    // `completed` both ways: talked on (a duration, or the bridge's anchor) and with no answer
    // seen, which Twilio's `completed` says was picked up: `failed`, as Plivo's (never `no_answer`).
    const completed = entries.filter((e) => e.normalized['callStatus'] === 'completed');
    expect(completed.map((e) => e.classification?.status).sort()).toEqual(['completed', 'failed']);
    // Every classification status the bridge knows appears.
    const classified = new Set(entries.map((e) => e.classification?.status).filter(Boolean));
    expect([...classified].sort()).toEqual(['busy', 'canceled', 'completed', 'failed', 'no_answer']);
  });

  describe.each(entries.map((e) => [e.name, e] as const))('%s', (_name, e) => {
    const n = normalizeTwilioCallback(e.kind, e.params);

    it('normalises to the pinned shape', () => {
      expect(n).toEqual(e.normalized);
    });

    it('drives the pinned lifecycle event', () => {
      const event = twilioCallEvent(n, 'call-1');
      if (e.event === null) {
        expect(event).toBeNull();
        return;
      }
      expect(event).not.toBeNull();
      expect(event!.eventType).toBe(e.event.eventType);
      expect(event!.providerCallId).toBe(e.event.providerCallId);
      expect(event!.provider).toBe('twilio');
      expect(event!.callId).toBe('call-1');
      const meta = event!.metadata as Record<string, unknown>;
      if (e.event.dispositionStatus === null) expect(meta).not.toHaveProperty('dispositionStatus');
      else expect(meta['dispositionStatus']).toBe(e.event.dispositionStatus);
    });

    it('the lifecycle reads a machine verdict exactly when AnsweredBy names a machine or a fax', () => {
      const event = twilioCallEvent(n, 'call-1');
      if (!event) return;
      const by = e.params['AnsweredBy'] ?? '';
      expect(twilioLifecycle.readEvent(event).answeredByMachine === true).toBe(by.startsWith('machine_') || by === 'fax');
      // Still the answer event: the bridge decides what a verdict does.
      if (e.kind === 'answer') expect(event.eventType).toBe('answer');
    });

    it('classifies as pinned (terminal statuses only), through the bridge lifecycle too', () => {
      if (e.classification === null) {
        expect(isTerminal(e)).toBe(false);
        return;
      }
      expect(isTerminal(e)).toBe(true);
      const answered = e.answered ?? n.wasAnswered;
      expect(classifyTwilioOutcome({ ...n, wasAnswered: answered })).toEqual(e.classification);
      // The bridge reads the event back off its metadata: the same verdict.
      const event = twilioCallEvent(n, 'call-1')!;
      const read = twilioLifecycle.readEvent(event);
      expect(read.carrierCallId).toBe(CALL_SID);
      expect(read.wasAnswered).toBe(n.wasAnswered);
      expect(read.classify(answered)).toEqual(e.classification);
      expect(twilioCallbackFromEvent(event)).toEqual({ ...n, recordingSid: '', recordingStatus: '' });
    });

    it('the ring deadline, reading the same state off the call resource, settles it as this callback does', () => {
      // `getCallStatus` gives the call resource's `status` and `duration`: what this callback
      // carries as `CallStatus` and `CallDuration` (no SIP code). An entry whose answer only the
      // bridge's anchor shows (`answered`) has no ring deadline: it runs only with no anchor.
      if (e.classification === null || e.answered !== undefined) return;
      const duration = n.callDurationSec;
      const verdict = twilioLifecycle.classifyEndedState!({ status: n.callStatus, ...(duration !== undefined ? { duration } : {}) });
      const sip = n.sipResponseCode;
      const expected = sip
        ? classifyTwilioOutcome({ ...n, sipResponseCode: '' })
        : e.classification;
      expect(verdict).toEqual(expected);
      expect(verdict?.status).toBe(e.classification.status);
    });

    if (e.kind === 'recording') {
      it('is inferred as a recording callback and builds the pinned URL on its own account only', () => {
        expect(inferTwilioCallbackKind(e.params)).toBe('recording');
        expect(twilioRecordingUrlFromCallback(n, ACCOUNT_SID)).toBe(e.recordingUrl ?? null);
        expect(twilioRecordingUrlFromCallback(n, `AC${'9a'.repeat(16)}`)).toBeNull();
      });
    } else if (e.kind === 'status') {
      it('is inferred as a status callback', () => {
        expect(inferTwilioCallbackKind(e.params)).toBe('status');
      });
    }
  });
});

describe('normalizeTwilioCallback on malformed params', () => {
  it('drops ids that are not Twilio SIDs, a non-3-digit SIP code and non-digit durations; never throws', () => {
    const n = normalizeTwilioCallback('status', {
      CallSid: 'CA../../Accounts', AccountSid: `AC${'0f'.repeat(16)}x`, CallStatus: ' BUSY ',
      SipResponseCode: '48', CallDuration: '-1', SequenceNumber: '1e3',
    });
    expect(n).toEqual({
      kind: 'status', callSid: '', accountSid: '', callStatus: 'busy', sipResponseCode: '',
      recordingSid: '', recordingStatus: '', wasAnswered: false, machine: false,
    });
    expect(normalizeTwilioCallback('recording', {}).recordingSid).toBe('');
  });

  it('an undocumented status is failed with its raw cause, and drives no event', () => {
    const n = normalizeTwilioCallback('status', { CallSid: CALL_SID, CallStatus: 'exploded' });
    expect(classifyTwilioOutcome(n)).toEqual({ status: 'failed', outcome: 'exploded', rawCause: 'exploded', sipCode: '' });
    expect(twilioCallEvent(n, 'c')).toBeNull();
    expect(classifyTwilioOutcome(normalizeTwilioCallback('status', {})).outcome).toBe('telephony_error');
  });

  it('a recording callback with a malformed Recording SID builds no URL', () => {
    const n = normalizeTwilioCallback('recording', {
      AccountSid: ACCOUNT_SID, RecordingSid: `RE${'2d'.repeat(15)}`, RecordingStatus: 'completed',
    });
    expect(twilioRecordingUrlFromCallback(n, ACCOUNT_SID)).toBeNull();
  });
});
