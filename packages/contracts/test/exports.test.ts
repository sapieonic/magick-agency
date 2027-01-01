import { describe, expect, it } from 'vitest';
import * as Root from '../src/index';
import { AgencyApi, PlatformApi } from '../src/index';
import {
  AGENCY_ABANDON_REASONS,
  AGENCY_CAMPAIGN_MIN_RATE_DENOMINATOR,
  AGENCY_COLLECTIONS_STARTER_CATALOG,
  AGENCY_DEFAULT_DISPOSITION_CATALOG,
  AGENCY_DEFAULT_DISPOSITION_RETRY,
  AGENCY_DEFAULT_OUR_FAULT_REDIAL_DELAY_MINUTES,
  AGENCY_OUR_FAULT_REDIAL_BOUND,
  AGENCY_OUR_FAULT_RETRY_DEFAULT,
  AGENCY_UNANSWERED_RETRY_DEFAULTS,
  AGENCY_ROSTER_MIN_RATE_DENOMINATOR,
  AGENCY_STATION_ALAW8_FRAME_BYTES,
  AGENCY_STATION_ALAW8_MAX_FRAME_BYTES,
  AGENCY_WS_MAX_MESSAGE_BYTES,
  AGENCY_STATION_CLOSE,
  AGENCY_CLIENT_KINDS,
  AGENCY_STATION_MEDIA_FORMATS,
  DEVICE_AWAY_BREAK_REASON,
  DEVICE_AWAY_BREAK_REASON_LABEL,
  DEVICE_AWAY_RETURN_GRACE_MS,
  RESERVED_BREAK_REASONS,
  RESERVED_BREAK_REASON_LABELS,
  AGENCY_CAMPAIGN_STATS_FIELDS,
  AGENCY_STATS_ROUTE_FIELDS,
  AGENCY_INBOUND_ACCEPT_GRACE_MS,
  AGENCY_INBOUND_OFFER_CHANNELS,
  AGENCY_INBOUND_RING_DECLINE_REASONS,
  AGENCY_INBOUND_RING_MAX_MISSES,
  AGENCY_INBOUND_RING_MS,
  AGENCY_INBOUND_RING_RESULTS,
  AGENCY_PUSH_FAILURE_REASONS,
  AGENCY_PUSH_PLATFORMS,
  AGENCY_RING_OFF_REASONS,
  AGENCY_RING_PUSH_TYPES,
  AGENCY_CALL_ORIGINS,
  AGENCY_LISTEN_CLOSE,
  AGENCY_LISTEN_END_CLOSE,
  AGENCY_LISTEN_END_REASONS,
  AGENCY_LISTEN_FRAME_BYTES,
  AGENCY_LISTEN_IDLE_TIMEOUT_MS,
  AGENCY_LISTEN_LEG,
  AGENCY_LISTEN_MESSAGE_BYTES,
  AGENCY_LISTEN_PING_INTERVAL_MS,
  AGENCY_LISTEN_RECONNECT_WINDOW_MS,
} from '../src/agency';
import {
  AGENCY_CALL_FIELD_TYPES,
  AGENCY_MANUAL_CALL_DISPOSITION_SOURCES,
  AGENCY_MANUAL_CALL_END_REASONS,
  AGENCY_MANUAL_CALL_OUTCOMES,
  AGENCY_MANUAL_CALL_STATES,
  AGENCY_OVERRIDE_NOTE_MAX,
  AGENCY_OVERRIDE_NOTE_MIN,
  AGENCY_SESSION_KINDS,
  SOFTPHONE_BREAK_REASON,
  SOFTPHONE_BREAK_REASON_LABEL,
  SOFTPHONE_CALL_FIELDS_MAX,
  SOFTPHONE_CALL_FIELD_KEY_MAX,
  SOFTPHONE_CALL_FIELD_KEY_PATTERN,
  SOFTPHONE_OUTCOME_LAPSE_MS,
  SOFTPHONE_OVERRIDE_NOTE_MAX,
  SOFTPHONE_OVERRIDE_NOTE_MIN,
  type AgencyAttemptOutcome,
  type AgencyAttemptState,
  type AgencyManualCallOutcome,
  type AgencyManualCallState,
  type AgencySessionStateResponse,
  type AgencyStationMediaFormat,
  type AgencyStationManualCallFrame,
  type AgencyStationServerFrame,
} from '../src/agency';
import { ACCOUNT_NAME_MAX_LENGTH, CREATE_ACCOUNT_ERROR_CODES, SESSION_ENDED_CODES, SESSION_REFUSAL_CODES } from '../src/api/platform/auth';
import { MEMBER_ACCESS_ERROR_CODES, type MemberAccessErrorCode } from '../src/api/platform/team';
import {
  TELEPHONY_CREDENTIAL_ERROR_CODES,
  TELEPHONY_CREDENTIAL_MAX_CONCURRENT_CALLS,
  type TelephonyCredentialErrorCode,
} from '../src/api/platform/super-admin-telephony-credentials';
import { GOSSIP_TRUNK_ERROR_CODES, type GossipTrunkErrorCode } from '../src/api/platform/super-admin-gossip-trunks';
import { PIN_PHONE_NUMBER_ERROR_CODES, type PinPhoneNumberErrorCode } from '../src/api/platform/super-admin';
import type { Equals } from './type-equals';

// The list is exactly the union (the runtime list's own guard covers the other side).
const _credentialCodesExact: Equals<(typeof TELEPHONY_CREDENTIAL_ERROR_CODES)[number], TelephonyCredentialErrorCode> = true;
void _credentialCodesExact;
const _pinCodesExact: Equals<(typeof PIN_PHONE_NUMBER_ERROR_CODES)[number], PinPhoneNumberErrorCode> = true;
void _pinCodesExact;
const _gossipTrunkCodesExact: Equals<(typeof GOSSIP_TRUNK_ERROR_CODES)[number], GossipTrunkErrorCode> = true;
void _gossipTrunkCodesExact;

// The soft phone (docs/softphone.md). Its state and outcome vocabularies are the attempt's,
// so the station and the soft phone cannot disagree about a word; the frame is in both
// server-frame unions; a session-state answer may name no campaign (a soft-phone session).
const _manualStateIsAttempt: Equals<AgencyManualCallState, AgencyAttemptState> = true;
const _manualOutcomeIsAttempt: Equals<AgencyManualCallOutcome, AgencyAttemptOutcome> = true;
const _frameInUnion: Equals<Extract<AgencyStationServerFrame, { event: 'manual_call' }>, AgencyStationManualCallFrame> = true;
const _consoleFrameInUnion: Equals<
  Extract<AgencyApi.AgencyStationServerFrame, { event: 'manual_call' }>,
  AgencyStationManualCallFrame
> = true;
const _sessionCampaignNullable: Equals<AgencySessionStateResponse['campaign_id'], string | null> = true;
void [_manualStateIsAttempt, _manualOutcomeIsAttempt, _frameInUnion, _consoleFrameInUnion, _sessionCampaignNullable];

describe('package surface', () => {
  it('exposes the two API layers as namespaces', () => {
    expect(typeof AgencyApi).toBe('object');
    expect(typeof PlatformApi).toBe('object');
    expect(AgencyApi.RETRY_NO_OUTCOME).toBe(Root.RETRY_NO_OUTCOME);
  });

  it('does not export the removed billing shapes at the root', () => {
    // Type-only in the dialer runtime, so absence is asserted by `pnpm lint` (they are not
    // declared); the runtime surface must not have grown a stand-in either.
    for (const name of ['AgencyAttemptBatchSettlementPayload', 'AGENCY_CORE_STALL_CODES']) {
      expect(Root).not.toHaveProperty(name);
    }
  });

  it('keeps the runtime rosters intact', () => {
    expect(AGENCY_ABANDON_REASONS).toHaveLength(5);
    for (const field of AGENCY_STATS_ROUTE_FIELDS) {
      expect(AGENCY_CAMPAIGN_STATS_FIELDS[field]).toBe(true);
    }
  });

  it('declares the stats bucket units once, at the root', () => {
    expect([...Root.STATS_BUCKET_UNITS]).toEqual(['day', 'week', 'month']);
  });

  it('declares the six station close codes once (SNAPSHOT, written out by hand)', () => {
    expect(AGENCY_STATION_CLOSE).toEqual({
      TOKEN_REJECTED: 4401,
      SESSION_GONE: 4404,
      HEARTBEAT_TIMEOUT: 4408,
      SUPERSEDED: 4409,
      INVALID_UPGRADE: 1008,
      INTERNAL_ERROR: 1011,
    });
    // The console layer re-exports the same object rather than a copy that could drop a code.
    expect(AgencyApi.AGENCY_STATION_CLOSE).toBe(AGENCY_STATION_CLOSE);
  });

  it('declares the station media formats and the alaw8 framing once (SNAPSHOT, written out by hand)', () => {
    // The list is exactly the union, default first.
    const exact: Equals<(typeof AGENCY_STATION_MEDIA_FORMATS)[number], AgencyStationMediaFormat> = true;
    void exact;
    expect([...AGENCY_STATION_MEDIA_FORMATS]).toEqual(['pcm16', 'alaw8']);
    // 20 ms of A-law at 8 kHz, and a 1 s ceiling that is a whole number of frames.
    expect(AGENCY_STATION_ALAW8_FRAME_BYTES).toBe(160);
    expect(AGENCY_STATION_ALAW8_MAX_FRAME_BYTES).toBe(8000);
    expect(AGENCY_STATION_ALAW8_MAX_FRAME_BYTES % AGENCY_STATION_ALAW8_FRAME_BYTES).toBe(0);
    // The server's default WebSocket message bound, which clients size their frames under.
    expect(AGENCY_WS_MAX_MESSAGE_BYTES).toBe(65_536);
    expect(AGENCY_WS_MAX_MESSAGE_BYTES).toBeGreaterThan(AGENCY_STATION_ALAW8_MAX_FRAME_BYTES);
  });

  it('declares the session refusals agency answers with', () => {
    expect([...SESSION_REFUSAL_CODES]).toEqual(['email_unverified', 'no_membership']);
  });

  it('declares the codes of a sign-in the server ended (SEC21–SEC24; SNAPSHOT, written out by hand)', () => {
    expect([...SESSION_ENDED_CODES]).toEqual(['session_revoked', 'session_too_old']);
  });

  it('declares the account-create refusals, distinct (SNAPSHOT, written out by hand)', () => {
    expect([...CREATE_ACCOUNT_ERROR_CODES]).toEqual(['account_name_taken', 'tenant_wide_membership_required']);
    expect(new Set(CREATE_ACCOUNT_ERROR_CODES).size).toBe(CREATE_ACCOUNT_ERROR_CODES.length);
    // The server's schema and both UIs' inputs read this one number (decision AA2).
    expect(ACCOUNT_NAME_MAX_LENGTH).toBe(100);
  });

  it('declares the account-access refusals, distinct (SNAPSHOT, written out by hand; AX4–AX9)', () => {
    expect([...MEMBER_ACCESS_ERROR_CODES]).toEqual([
      'own_access',
      'owner_access_fixed',
      'role_not_manageable',
      'agents_only',
      'outside_your_account',
      'account_not_found',
      'no_accounts',
      'access_changed',
    ]);
    expect(new Set(MEMBER_ACCESS_ERROR_CODES).size).toBe(MEMBER_ACCESS_ERROR_CODES.length);
    // Two-sided: every listed code is in the union, and every union member is listed.
    const listed: readonly MemberAccessErrorCode[] = MEMBER_ACCESS_ERROR_CODES;
    const all: Record<MemberAccessErrorCode, true> = Object.fromEntries(listed.map((c) => [c, true])) as Record<MemberAccessErrorCode, true>;
    expect(Object.keys(all)).toHaveLength(8);
  });

  it('declares the telephony credential refusals, distinct (SNAPSHOT, written out by hand)', () => {
    expect([...TELEPHONY_CREDENTIAL_ERROR_CODES]).toEqual([
      'credential_store_unavailable',
      'secret_unavailable',
      'unknown_provider',
      'invalid_input',
      'tenant_not_found',
      'not_found',
      'duplicate_account',
      'duplicate_label',
      'carrier_rejected',
      'carrier_unreachable',
      'version_conflict',
      'invalid_transition',
      'in_use',
      'credential_not_active',
      'too_many_numbers',
      'inbound_enabled',
      'inbound_not_enabled',
      'inbound_numbers_linked',
      'inbound_previous_token_in_use',
      'inbound_unconfigured',
      'phone_number_not_found',
      'phone_number_not_linkable',
      'phone_number_not_linked',
      'carrier_number_missing',
      'carrier_refused',
      'account_ref_reserved',
      'inbound_not_supported',
    ]);
    expect(new Set(TELEPHONY_CREDENTIAL_ERROR_CODES).size).toBe(TELEPHONY_CREDENTIAL_ERROR_CODES.length);
  });

  it('declares the SIP trunk refusals, distinct (SNAPSHOT, written out by hand)', () => {
    expect([...GOSSIP_TRUNK_ERROR_CODES]).toEqual([
      'gossip_not_configured',
      'credential_store_unavailable',
      'invalid_input',
      'tenant_not_found',
      'trunk_not_found',
      'duplicate_label',
      'password_required',
      'trunk_changed',
      'trunk_in_use',
      'trunk_required',
      'trunk_not_allowed',
      'trunk_reserved',
      'phone_number_not_found',
      'phone_number_deleted',
    ]);
    expect(new Set(GOSSIP_TRUNK_ERROR_CODES).size).toBe(GOSSIP_TRUNK_ERROR_CODES.length);
  });

  it('bounds a carrier account\'s own concurrency cap as the account limits are bounded (CR13)', () => {
    expect(TELEPHONY_CREDENTIAL_MAX_CONCURRENT_CALLS).toBe(1000);
  });

  it('declares the refusals of moving a service number onto a tenant`s account, distinct (SNAPSHOT, written out by hand)', () => {
    expect([...PIN_PHONE_NUMBER_ERROR_CODES]).toEqual([
      'phone_number_not_found',
      'phone_number_not_active',
      'phone_number_already_pinned',
      'carrier_numbers_not_pinned_by_hand',
      'telephony_credential_not_found',
      'telephony_credential_not_active',
      'phone_number_assigned_elsewhere',
      'phone_number_in_use',
    ]);
    expect(new Set(PIN_PHONE_NUMBER_ERROR_CODES).size).toBe(PIN_PHONE_NUMBER_ERROR_CODES.length);
  });

  it('declares the campaign config defaults once (SNAPSHOT, written out by hand)', () => {
    // The server seeds and clamps with these and the console previews them; a
    // change here changes both, so it is a deliberate contract change.
    expect(AGENCY_DEFAULT_DISPOSITION_CATALOG).toEqual([
      { code: 'voicemail', label: 'Voicemail', retry: { delay_minutes: 240, max_attempts: 2 } },
      { code: 'callback', label: 'Callback', requires_datetime: true },
      { code: 'do_not_call', label: 'Do not call', suppress: true },
    ]);
    expect(AGENCY_DEFAULT_DISPOSITION_CATALOG[0].retry).toBe(AGENCY_DEFAULT_DISPOSITION_RETRY);
    expect(AGENCY_OUR_FAULT_REDIAL_BOUND).toBe(3);
    expect(AGENCY_DEFAULT_OUR_FAULT_REDIAL_DELAY_MINUTES).toBe(5);
    expect(AGENCY_OUR_FAULT_RETRY_DEFAULT).toEqual({ delay_minutes: 5, max_attempts: 3 });
    // Frozen all the way down: no consumer can rewrite a default for the process.
    expect(Object.isFrozen(AGENCY_DEFAULT_DISPOSITION_CATALOG)).toBe(true);
    for (const entry of AGENCY_DEFAULT_DISPOSITION_CATALOG) expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(AGENCY_DEFAULT_DISPOSITION_RETRY)).toBe(true);
    expect(Object.isFrozen(AGENCY_OUR_FAULT_RETRY_DEFAULT)).toBe(true);
    // The server's DEFAULT_RETRY_POLICY rows for a call nobody picked up, and New campaign's "(default)".
    expect(AGENCY_UNANSWERED_RETRY_DEFAULTS).toEqual({
      no_answer: { delay_minutes: 60, max_attempts: 3 },
      busy: { delay_minutes: 15, max_attempts: 4 },
      unreachable: { delay_minutes: 120, max_attempts: 2 },
      failed: { delay_minutes: 120, max_attempts: 2 },
    });
    expect(Object.isFrozen(AGENCY_UNANSWERED_RETRY_DEFAULTS)).toBe(true);
    for (const row of Object.values(AGENCY_UNANSWERED_RETRY_DEFAULTS)) expect(Object.isFrozen(row)).toBe(true);
    // The console wire layer re-exports the same objects rather than copies.
    expect(AgencyApi.AGENCY_DEFAULT_DISPOSITION_CATALOG).toBe(AGENCY_DEFAULT_DISPOSITION_CATALOG);
    expect(AgencyApi.AGENCY_OUR_FAULT_RETRY_DEFAULT).toBe(AGENCY_OUR_FAULT_RETRY_DEFAULT);
  });

  it('declares the Collections starter set once (AS4; SNAPSHOT, written out by hand)', () => {
    // New campaign offers it; the server's validators pass it (its own test). A change here is a
    // deliberate contract change: the six outcomes and their words are the station's (AS15).
    expect(AGENCY_COLLECTIONS_STARTER_CATALOG).toEqual([
      { code: 'will_pay', label: 'Will pay', is_success: true, requires_promise: true, icon: 'rupee' },
      { code: 'callback', label: 'Call later', requires_datetime: true, icon: 'clock' },
      { code: 'no_one_spoke', label: 'No one spoke', retry: { delay_minutes: 240, max_attempts: 2 }, icon: 'phone_missed' },
      { code: 'refused', label: 'Refused', requires_note: true, icon: 'thumbs_down' },
      { code: 'wrong_number', label: 'Wrong number', terminal: true, icon: 'wrong_number' },
      { code: 'do_not_call', label: "Don't call again", suppress: true, icon: 'stop' },
    ]);
    expect(Object.isFrozen(AGENCY_COLLECTIONS_STARTER_CATALOG)).toBe(true);
    for (const entry of AGENCY_COLLECTIONS_STARTER_CATALOG) expect(Object.isFrozen(entry)).toBe(true);
    expect(AgencyApi.AGENCY_COLLECTIONS_STARTER_CATALOG).toBe(AGENCY_COLLECTIONS_STARTER_CATALOG);
  });

  it('declares the soft-phone constants and vocabularies once (SNAPSHOT, written out by hand)', () => {
    expect(SOFTPHONE_BREAK_REASON).toBe('soft_phone');
    expect(SOFTPHONE_BREAK_REASON_LABEL).toBe('Soft phone');
    expect(SOFTPHONE_OVERRIDE_NOTE_MIN).toBe(10);
    expect(SOFTPHONE_OVERRIDE_NOTE_MAX).toBe(500);
    // The my-contacts calling-hours note shares the soft phone's bounds.
    expect([AGENCY_OVERRIDE_NOTE_MIN, AGENCY_OVERRIDE_NOTE_MAX]).toEqual([SOFTPHONE_OVERRIDE_NOTE_MIN, SOFTPHONE_OVERRIDE_NOTE_MAX]);
    expect(SOFTPHONE_CALL_FIELDS_MAX).toBe(20);
    expect(SOFTPHONE_CALL_FIELD_KEY_MAX).toBe(50);
    expect(SOFTPHONE_OUTCOME_LAPSE_MS).toBe(30 * 60_000);
    for (const key of ['amount', 'loan_id', 'a1']) expect(SOFTPHONE_CALL_FIELD_KEY_PATTERN.test(key), key).toBe(true);
    for (const key of ['Amount', '1st', '_x', 'loan-id', '']) expect(SOFTPHONE_CALL_FIELD_KEY_PATTERN.test(key), key).toBe(false);
    expect([...AGENCY_SESSION_KINDS]).toEqual(['campaign', 'softphone']);
    expect([...AGENCY_MANUAL_CALL_STATES]).toEqual(['queued', 'dialing', 'ringing', 'answered', 'bridged', 'ended']);
    expect([...AGENCY_MANUAL_CALL_OUTCOMES]).toEqual([
      'connected', 'no_answer', 'busy', 'unreachable', 'failed', 'machine', 'invalid', 'abandoned', 'agent_disconnected', 'orphaned', 'canceled',
    ]);
    expect([...AGENCY_MANUAL_CALL_END_REASONS]).toEqual([
      'completed', 'no_answer', 'busy', 'unreachable', 'failed', 'invalid', 'agent_disconnected',
      'agent_hangup', 'remote_hangup', 'supervisor_released', 'orphaned',
    ]);
    expect([...AGENCY_MANUAL_CALL_DISPOSITION_SOURCES]).toEqual(['campaign', 'softphone']);
    expect([...AGENCY_CALL_FIELD_TYPES]).toEqual(['text', 'number', 'choice', 'boolean', 'date']);
    // The console wire layer re-exports the same values rather than copies.
    expect(AgencyApi.SOFTPHONE_BREAK_REASON).toBe(SOFTPHONE_BREAK_REASON);
    expect(AgencyApi.AGENCY_MANUAL_CALL_STATES).toBe(AGENCY_MANUAL_CALL_STATES);
    expect(AgencyApi.SOFTPHONE_CALL_FIELD_KEY_PATTERN).toBe(SOFTPHONE_CALL_FIELD_KEY_PATTERN);
  });

  it('declares the reserved break codes and the client kinds once (SNAPSHOT)', () => {
    expect(DEVICE_AWAY_BREAK_REASON).toBe('device_away');
    expect(DEVICE_AWAY_BREAK_REASON_LABEL).toBe('Away (app in background)');
    expect([...RESERVED_BREAK_REASONS]).toEqual(['soft_phone', 'device_away', 'phone_call', 'away_ring']);
    expect(RESERVED_BREAK_REASON_LABELS).toEqual({
      soft_phone: 'Soft phone', device_away: 'Away (app in background)', phone_call: 'On a phone call',
      away_ring: 'Away · rings for inbound',
    });
    // IQ51, IQ58: the app's own pauses, each run by the device-away rules.
    expect([...AgencyApi.APP_PAUSE_BREAK_REASONS]).toEqual(['device_away', 'phone_call', 'away_ring']);
    expect(AgencyApi.PHONE_CALL_BREAK_REASON).toBe('phone_call');
    expect(AgencyApi.AWAY_RING_BREAK_REASON).toBe('away_ring');
    expect(AgencyApi.AWAY_RING_BREAK_REASON_LABEL).toBe('Away · rings for inbound');
    // IQ50: the app's return grace, which the server's could-take count shares.
    expect(DEVICE_AWAY_RETURN_GRACE_MS).toBe(30_000);
    expect(Object.isFrozen(RESERVED_BREAK_REASON_LABELS)).toBe(true);
    expect([...AGENCY_CLIENT_KINDS]).toEqual(['web', 'mobile']);
    // The console wire layer re-exports the same values rather than copies.
    expect(AgencyApi.DEVICE_AWAY_BREAK_REASON).toBe(DEVICE_AWAY_BREAK_REASON);
    expect(AgencyApi.RESERVED_BREAK_REASON_LABELS).toBe(RESERVED_BREAK_REASON_LABELS);
  });

  it('declares Mode B\'s ring constants and vocabularies once (SNAPSHOT, IQ59, IQ62, IQ66)', () => {
    expect(AGENCY_INBOUND_RING_MS).toBe(20_000);
    expect(AGENCY_INBOUND_ACCEPT_GRACE_MS).toBe(15_000);
    expect(AGENCY_INBOUND_RING_MAX_MISSES).toBe(2);
    expect([...AGENCY_INBOUND_OFFER_CHANNELS]).toEqual(['station', 'push']);
    expect([...AGENCY_INBOUND_RING_RESULTS]).toEqual([
      'answered', 'declined', 'expired', 'accept_lapsed', 'busy_on_phone', 'push_failed', 'caller_left',
      'answered_elsewhere', 'cancelled',
    ]);
    expect([...AGENCY_INBOUND_RING_DECLINE_REASONS]).toEqual(['declined', 'busy_on_phone']);
    expect([...AGENCY_PUSH_PLATFORMS]).toEqual(['android', 'ios']);
    expect([...AGENCY_PUSH_FAILURE_REASONS]).toEqual(['unregistered', 'invalid', 'rate_limited', 'unavailable', 'unconfigured']);
    expect([...AGENCY_RING_PUSH_TYPES]).toEqual(['ring', 'ring_cancel', 'ring_off', 'test_ring']);
    expect([...AGENCY_RING_OFF_REASONS]).toEqual(['ring_missed', 'revoked', 'opted_out', 'flag_off', 'max_age', 'taken_over', 'left']);
    // The decline reasons are ring results too (a decline is recorded as its own reason).
    for (const r of AGENCY_INBOUND_RING_DECLINE_REASONS) expect(AGENCY_INBOUND_RING_RESULTS).toContain(r);
    // The console wire layer re-exports the same values rather than copies.
    expect(AgencyApi.AGENCY_INBOUND_RING_MS).toBe(AGENCY_INBOUND_RING_MS);
    expect(AgencyApi.AGENCY_INBOUND_OFFER_CHANNELS).toBe(AGENCY_INBOUND_OFFER_CHANNELS);
  });

  it('declares live listening\'s vocabularies, wire format and close codes once (SNAPSHOT, docs/listening.md)', () => {
    expect([...AGENCY_CALL_ORIGINS]).toEqual(['campaign', 'manual', 'inbound']);
    expect([...AGENCY_LISTEN_END_REASONS]).toEqual([
      'call_ended', 'listener_stopped', 'listener_disconnected', 'permission_revoked', 'superseded',
      'send_backlog', 'tap_error', 'server_shutdown', 'server_restarted', 'access_unverified',
    ]);
    expect(new Set(AGENCY_LISTEN_END_REASONS).size).toBe(AGENCY_LISTEN_END_REASONS.length);
    // One tag byte, then one 20 ms frame of the station's A-law.
    expect(AGENCY_LISTEN_LEG).toEqual({ customer: 1, agent: 2 });
    expect(AGENCY_LISTEN_FRAME_BYTES).toBe(AGENCY_STATION_ALAW8_FRAME_BYTES);
    expect(AGENCY_LISTEN_MESSAGE_BYTES).toBe(161);
    expect(AGENCY_LISTEN_MESSAGE_BYTES).toBeLessThan(AGENCY_WS_MAX_MESSAGE_BYTES);
    // Three missed pings end the session; the console reconnects for 15 s.
    expect(AGENCY_LISTEN_PING_INTERVAL_MS).toBe(10_000);
    expect(AGENCY_LISTEN_IDLE_TIMEOUT_MS).toBe(3 * AGENCY_LISTEN_PING_INTERVAL_MS);
    expect(AGENCY_LISTEN_RECONNECT_WINDOW_MS).toBe(15_000);
    expect(AGENCY_LISTEN_CLOSE).toEqual({
      NORMAL: 1000,
      GOING_AWAY: 1001,
      TOKEN_REJECTED: 4401,
      FORBIDDEN: 4403,
      CALL_GONE: 4404,
      HEARTBEAT_TIMEOUT: 4408,
      SUPERSEDED: 4409,
      LIMIT: 4429,
      INVALID_UPGRADE: 1008,
      INTERNAL_ERROR: 1011,
      ACCESS_UNVERIFIED: 4503,
    });
    expect(new Set(Object.values(AGENCY_LISTEN_CLOSE)).size).toBe(Object.keys(AGENCY_LISTEN_CLOSE).length);
    // Every reason sent on a socket has its close code; `server_restarted` is written to rows only.
    expect(AGENCY_LISTEN_END_CLOSE).toEqual({
      call_ended: 1000,
      listener_stopped: 1000,
      listener_disconnected: 4408,
      permission_revoked: 4403,
      superseded: 4409,
      send_backlog: 4408,
      tap_error: 1011,
      server_shutdown: 1001,
      access_unverified: 4503,
    });
    expect(Object.keys(AGENCY_LISTEN_END_CLOSE).sort())
      .toEqual(AGENCY_LISTEN_END_REASONS.filter((r) => r !== 'server_restarted').sort());
    // The console wire layer re-exports the same values rather than copies.
    expect(AgencyApi.AGENCY_LISTEN_CLOSE).toBe(AGENCY_LISTEN_CLOSE);
    expect(AgencyApi.AGENCY_LISTEN_END_REASONS).toBe(AGENCY_LISTEN_END_REASONS);
    expect(AgencyApi.AGENCY_LISTEN_LEG).toBe(AGENCY_LISTEN_LEG);
    expect(AgencyApi.AGENCY_CALL_ORIGINS).toBe(AGENCY_CALL_ORIGINS);
  });

  it('declares both rate floors, side by side and different on purpose', () => {
    // 20 is the server's roster floor (served as `rates_reportable`); 25 is the
    // console's campaign floor. Whether they should agree is an open product call.
    expect(AGENCY_ROSTER_MIN_RATE_DENOMINATOR).toBe(20);
    expect(AGENCY_CAMPAIGN_MIN_RATE_DENOMINATOR).toBe(25);
    expect(AgencyApi.AGENCY_CAMPAIGN_MIN_RATE_DENOMINATOR).toBe(AGENCY_CAMPAIGN_MIN_RATE_DENOMINATOR);
  });
});
