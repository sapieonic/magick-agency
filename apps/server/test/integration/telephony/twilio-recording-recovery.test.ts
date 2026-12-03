import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A Twilio recording whose callback never came (docs/twilio.md TW31), end to end through the real
 * server against the mock Twilio carrier with its recording callbacks dropped (as one Twilio does
 * not retry after our 5xx): the call ends with no recording URL; the bridge's recovery pass, once
 * the callback has had its time, asks Twilio for the call's recordings on the account the call was
 * placed on and stores the URL we build, through the callback's own path. On the tenant's own
 * account and on the service's; a second pass changes nothing; a revoked credential is skipped;
 * a call whose callback came, or that recorded nothing, is never asked about: its callback takes
 * it out of the queue. One pass drains every due call on Redis, page after page. The inbound
 * leg's recovery is in `twilio-inbound-connect-bridge.test.ts`.
 */

const { env } = vi.hoisted(() => {
  const e = {
    FF_AGENCY_DIALER: 'true',
    TWILIO_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/twilio',
    TWILIO_ACCOUNT_SID: `AC${'5a'.repeat(16)}`,
    TWILIO_AUTH_TOKEN: '5e'.repeat(16),
    TWILIO_CALLS_PER_SECOND: '100',
    TWILIO_REQUEST_TIMEOUT_MS: '3000',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    SUPER_ADMIN_JWT_SECRET: 'twilio-e2e-super-admin-secret-01',
    LOG_LEVEL: 'warn',
  };
  Object.assign(process.env, e);
  return { env: e };
});

import { randomUUID } from 'node:crypto';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { config } from '../../../src/config/index.js';
import {
  RECORDING_RECOVERY_BATCH, RECORDING_RECOVERY_MAX_AGE_MS, RECORDING_RECOVERY_MIN_AGE_MS, RecordingRecoveryQueue,
} from '../../../src/core/bridge/recording-recovery.js';
import { getTestRedis } from '../../helpers/test-redis.js';
import type { TwilioCallScript } from '../../mocks/twilio/index.js';
import {
  ADMIN, SERVICE_NUMBER, SERVICE_SID, TWILIO_E2E_ENV, attemptOf, callRow, closeTwilioDb, initTwilioDb, joinAgent,
  startTwilioRig, twilioCampaign, waitFor, type Station, type TwilioRig,
} from './twilio-rig.js';

const TERMINAL = new Set(['completed', 'no_answer', 'busy', 'canceled', 'failed']);

let rig: TwilioRig | null = null;
let station: Station | null = null;

beforeAll(() => {
  expect(env).toEqual(TWILIO_E2E_ENV);
  initTwilioDb();
});
beforeEach(async () => {
  rig = await startTwilioRig();
  rig.carrier.setAutoRecordingCallbacks(false);
});
afterEach(async () => {
  await station?.close();
  station = null;
  await rig?.carrier.settled();
  await rig?.stop();
  rig = null;
  vi.restoreAllMocks();
});
afterAll(closeTwilioDb);

/** The URL we build for a recording on an account (§2.8). */
const builtRecordingUrl = (accountSid: string, recordingSid: string) =>
  `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${recordingSid}.mp3`;

/** When the recovery may first ask about a call that ended a moment ago. */
const due = () => Date.now() + RECORDING_RECOVERY_MIN_AGE_MS + 1_000;

/** The bridge's queue on this run's Redis, read as the sweep reads it. */
const queue = () => new RecordingRecoveryQueue(getTestRedis(), config.redis.keyPrefix);
/** Every call in the queue due at `due()`. */
const queued = () => queue().due(due(), 10_000);

const PATTERN = Array.from({ length: 10 }, (_, i) => i % 2 === 0);

function answeredScript(): TwilioCallScript {
  return {
    name: 'answered, the agent hangs up',
    steps: [
      { do: 'ring' },
      { do: 'answer' },
      { do: 'connect' },
      { do: 'start' },
      { do: 'media', pattern: PATTERN },
      { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 20_000 },
    ],
  };
}

/** A recorded campaign call answered and hung up by the agent, its recording callback lost; its row once terminal. */
async function recordedCallEnded(r: TwilioRig, account: 'tenant' | 'service') {
  r.carrier.setScript(() => answeredScript());
  const { campaignId } = await twilioCampaign(r, { account });
  station = await joinAgent(r, campaignId);
  const call = await waitFor('the dial reached the carrier', () => r.carrier.callOrder[0]);
  const attempt = await waitFor('the attempt', async () => {
    const a = await attemptOf(campaignId);
    return a?.webrtc_call_id ? a : null;
  });
  const callId = call.callId;
  const s = station;
  await waitFor('the customer heard by the agent', () => s.media.length >= PATTERN.length, 20_000);
  expect(await getAgencyRuntime()!.dialer.hangupAttempt(attempt.id)).toBe(true);
  await r.carrier.settled();
  const row = await waitFor(`call ${callId} terminal`, async () => {
    const x = await callRow(callId);
    return x && TERMINAL.has(x.status) && x.ended_at ? x : null;
  }, 20_000);
  // Twilio finished the recording; its callback never reached us.
  expect(call.recordings).toHaveLength(1);
  expect(call.recordings[0]).toMatchObject({ status: 'completed', posted: null });
  expect(call.callbacks.filter((c) => c.to === 'recording')).toEqual([]);
  expect(row).toMatchObject({ status: 'completed', recording_url: null, provider_call_id: call.sid });
  const { rows: [asked] } = await getTestPool().query<{ recording_requested: boolean }>('SELECT recording_requested FROM agency_calls WHERE id = $1', [callId]);
  expect(asked).toEqual({ recording_requested: true });
  return { campaignId, call, callId, recordingSid: call.recordings[0]!.sid };
}

describe('a Twilio recording whose callback never came (TW31)', () => {
  it('on the tenant`s own account: not asked about before the callback`s time; then fetched on that account and stored; a second pass changes nothing', async () => {
    const r = rig!;
    const { call, callId, recordingSid } = await recordedCallEnded(r, 'tenant');

    // Too soon: the callback may still come.
    expect(await r.bridge.recoverMissingRecordings()).toBe(0);
    expect(r.carrier.requestsTo('list_call_recordings')).toEqual([]);

    expect(await r.bridge.recoverMissingRecordings({ now: due() })).toBe(1);
    const asked = r.carrier.requestsTo('list_call_recordings');
    expect(asked.map((q) => ({ status: q.status, authorized: q.authorized, accountSid: q.accountSid, id: q.id })))
      .toEqual([{ status: 200, authorized: true, accountSid: r.tenant.sid, id: call.sid }]);
    const stored = await callRow(callId);
    expect(stored).toMatchObject({ recording_url: builtRecordingUrl(r.tenant.sid, recordingSid), provider_call_id: call.sid });

    // Once stored, never asked about again; the row is left as it is.
    expect(await r.bridge.recoverMissingRecordings({ now: due() })).toBe(0);
    expect(r.carrier.requestsTo('list_call_recordings')).toHaveLength(1);
    expect(await callRow(callId)).toEqual(stored);
  }, 60_000);

  it('on the service`s own account: fetched on the service`s account', async () => {
    const r = rig!;
    const { rows: [provider] } = await getTestPool().query<{ id: string }>(`SELECT id FROM telephony_providers WHERE name = 'twilio'`);
    const added = await r.app.inject({
      method: 'POST', url: '/super-admin/phone-numbers', headers: r.superAdmin,
      payload: { phone_number: SERVICE_NUMBER, provider_id: provider!.id, max_concurrent_calls: 10, label: 'Service line' },
    });
    expect(added.statusCode, added.body).toBe(201);
    const { call, callId, recordingSid } = await recordedCallEnded(r, 'service');

    expect(await r.bridge.recoverMissingRecordings({ now: due() })).toBe(1);
    expect(r.carrier.requestsTo('list_call_recordings').map((q) => [q.accountSid, q.id, q.status])).toEqual([[SERVICE_SID, call.sid, 200]]);
    expect(await callRow(callId)).toMatchObject({ telephony_credential_id: null, recording_url: builtRecordingUrl(SERVICE_SID, recordingSid) });
    expect(await r.bridge.recoverMissingRecordings({ now: due() })).toBe(0);
    expect(r.carrier.requestsTo('list_call_recordings')).toHaveLength(1);
  }, 60_000);

  it('a call whose credential was revoked is skipped: nothing asked, nothing stored, dropped once past its time', async () => {
    const r = rig!;
    const { campaignId, callId } = await recordedCallEnded(r, 'tenant');
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'stopped' WHERE id = $1`, [campaignId]);
    expect(await r.credentials.revoke(r.credentialId, ADMIN)).toMatchObject({ ok: true });

    expect(await r.bridge.recoverMissingRecordings({ now: due() })).toBe(0);
    expect(await r.bridge.recoverMissingRecordings({ now: Date.now() + RECORDING_RECOVERY_MAX_AGE_MS + 1_000 })).toBe(0);
    expect(r.carrier.requestsTo('list_call_recordings')).toEqual([]);
    expect((await callRow(callId))?.recording_url).toBeNull();
  }, 60_000);

  it('a recording whose callback came is never asked about: the pass drops the call', async () => {
    const r = rig!;
    r.carrier.setAutoRecordingCallbacks(true);
    r.carrier.setScript(() => answeredScript());
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const call = await waitFor('the dial reached the carrier', () => r.carrier.callOrder[0]);
    const attempt = await waitFor('the attempt', async () => {
      const a = await attemptOf(campaignId);
      return a?.webrtc_call_id ? a : null;
    });
    const s = station;
    await waitFor('the customer heard by the agent', () => s.media.length >= PATTERN.length, 20_000);
    expect(await getAgencyRuntime()!.dialer.hangupAttempt(attempt.id)).toBe(true);
    await r.carrier.settled();
    const stored = await waitFor('the recording stored by its callback', async () => {
      const x = await callRow(call.callId);
      return x?.recording_url ? x : null;
    }, 20_000);
    expect(call.statusesFor('recording')).toEqual([200]);
    // The call ended with no URL and was noted; its callback took it out again.
    expect(await queued()).toEqual([]);

    expect(await r.bridge.recoverMissingRecordings({ now: due() })).toBe(0);
    expect(r.carrier.requestsTo('list_call_recordings')).toEqual([]);
    expect(await callRow(call.callId)).toEqual(stored);
  }, 60_000);

  it('one pass drains every due call, more than a page: none is left to age out unasked', async () => {
    const r = rig!;
    const { call, callId, recordingSid } = await recordedCallEnded(r, 'tenant');
    await waitFor('the call noted for recovery', async () => ((await queued()).includes(callId) ? true : null));
    // Calls noted earlier with no row left: dropped as they are looked at, ahead of ours.
    const stale = Array.from({ length: 2 * RECORDING_RECOVERY_BATCH + 7 }, () => randomUUID());
    for (const [i, id] of stale.entries()) await queue().add(id, Date.now() - 60_000 - i);
    expect(await queued()).toHaveLength(stale.length + 1);

    expect(await r.bridge.recoverMissingRecordings({ now: due() })).toBe(1);
    expect(r.carrier.requestsTo('list_call_recordings').map((q) => q.id)).toEqual([call.sid]);
    expect((await callRow(callId))?.recording_url).toBe(builtRecordingUrl(r.tenant.sid, recordingSid));
    expect(await queued()).toEqual([]);
  }, 60_000);

  it('the queue on Redis pages after the calls a pass kept, oldest first', async () => {
    const q = queue();
    const now = Date.now();
    for (const [id, ago] of [['c', 3], ['a', 5], ['b', 4], ['d', 3], ['e', 2.5]] as const) await q.add(id, now - ago * 60_000);
    expect(await q.due(now, 10)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(await q.due(now, 2, 2)).toEqual(['c', 'd']);
    expect(await q.due(now, 2, 4)).toEqual(['e']);
    await q.remove('a');
    expect(await q.due(now, 2, 1)).toEqual(['c', 'd']);
  });

  it('a call never answered recorded nothing and is never asked about', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({ name: 'busy', steps: [{ do: 'ring' }, { do: 'hangup', status: 'busy' }] }));
    const { campaignId } = await twilioCampaign(r);
    station = await joinAgent(r, campaignId);
    const call = await waitFor('the dial reached the carrier', () => r.carrier.callOrder[0]);
    await call.done;
    await r.carrier.settled();
    await waitFor('the row ended', async () => {
      const x = await callRow(call.callId);
      return x && TERMINAL.has(x.status) && x.ended_at ? x : null;
    }, 20_000);

    expect(await r.bridge.recoverMissingRecordings({ now: due() })).toBe(0);
    expect(r.carrier.requestsTo('list_call_recordings')).toEqual([]);
  }, 60_000);
});
