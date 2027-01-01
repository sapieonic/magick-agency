import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Recordings of GosSIP calls (docs/gossip.md GS11), through the whole server, real Postgres and the fake
 * edge: asked for at the dial, their address stored from the signed `recording` callback, played and
 * read for analysis out of the edge's bucket, and deleted there when the call goes. The bucket is a
 * stand-in on loopback (`s3-double.ts`), not S3. The fake edge does not record, so each test sends
 * the callback itself, signed as the edge signs it.
 */
const PORT = vi.hoisted(() => {
  const port = 28190 + Number(process.env['VITEST_POOL_ID'] ?? 1);
  Object.assign(process.env, {
    FF_AGENCY_DIALER: 'true',
    GOSSIP_BASE_URL: 'http://edge.test:8080',
    GOSSIP_CONSUMER: 'agency-test',
    GOSSIP_TOKEN: 'gossip-e2e-control-token-0123456789',
    GOSSIP_CALLBACK_SECRETS: 'gossip-e2e-callback-secret-new-01234,gossip-e2e-callback-secret-old-01234',
    GOSSIP_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/gossip',
    GOSSIP_RECONNECT_WINDOW_MS: '1000',
    GOSSIP_RECORDING_BUCKET: 'edge-recordings',
    GOSSIP_RECORDING_REGION: 'ap-south-1',
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${port}`,
    AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'not-a-real-secret',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    LOG_LEVEL: 'warn',
  });
  return port;
});

import { newId, signRequest } from '@magick-comms/gossip-sdk/testing';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { eraseCustomerNumber } from '../../../src/agency/customer-erasure.js';
import { runRetentionPurge } from '../../../src/maintenance/retention-purge.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { config } from '../../../src/config/index.js';
import { createBridgeAnalysisHooks } from '../../../src/analysis/bridge-analysis-hooks.js';
import { getBridgeAnalysisHooks, setBridgeAnalysisHooks } from '../../../src/seams/bridge-analysis-hooks.js';
import { getRecordingAccessResolver } from '../../../src/telephony/recording-access.js';
import { GossipAdapter } from '../../../src/telephony/gossip/gossip.adapter.js';
import { sweepGossipRecordings } from '../../../src/telephony/gossip/gossip-recording-sweep.js';
import { setGossipSync } from '../../../src/telephony/gossip/gossip-sync-seam.js';
import { fetchRecordingBytes } from '../../../src/transcription/recording-fetcher.js';
import { signRecordingUrl } from '../../../src/utils/recording-url.js';
import {
  ACCOUNT, NUMBER, TENANT, TRUNK, attemptOf, callRow, closeGossipDb, dialled, gossipCampaign, initGossipDb, joinAgent, mediaOf,
  startGossipRig, startServer, waitFor, type GossipRig, type Station,
} from './gossip-rig.js';
import { startS3Double, type S3Double } from './s3-double.js';

let rig: GossipRig;
let s3: S3Double;
let station: Station | null = null;
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4_000, 7)]);

beforeAll(async () => { initGossipDb(); s3 = await startS3Double(PORT); });
beforeEach(async () => {
  s3.files.clear(); s3.requests.length = 0; s3.failDeletes = null;
  rig = await startGossipRig();
  setGossipSync({ requestSync: vi.fn(), handleCallback: vi.fn(() => true) });
});
afterEach(async () => {
  await station?.close();
  station = null;
  setGossipSync(null);
  await rig.stop();
});
afterAll(async () => { await s3.close(); await closeGossipDb(); });

type Call = Awaited<ReturnType<typeof dialled>>;

/** A campaign call answered and hung up by the agent, its `hangup` in. */
async function ended(over: Record<string, unknown> = { record_calls: true }) {
  const { campaignId } = await gossipCampaign(over);
  station = await joinAgent(rig, campaignId);
  const call = await dialled(rig);
  const media = mediaOf(rig, call);
  await rig.edge.answer(call.edgeCallId);
  await media.connect();
  await waitFor('the relay open', () => rig.bridge.getSession(call.callId)?.providerMediaReady);
  await getAgencyRuntime()!.dialer.hangupAttempt((await attemptOf(campaignId))!.id);
  await waitFor('the call ended', async () => (await callRow(call.callId))?.ended_at, 25_000);
  return { ...call, campaignId };
}

const keyOf = (call: { edgeCallId: string }) => `agency-test/2027/01/01/${call.edgeCallId}.wav`;
const addressOf = (call: { edgeCallId: string }) => `https://edge-recordings.s3.ap-south-1.amazonaws.com/${keyOf(call)}`;
const inBucket = (call: { edgeCallId: string }) => s3.files.has(`/edge-recordings/${keyOf(call)}`);
/** The edge uploads the file, then says so. */
async function uploaded(call: Call, over: Record<string, unknown> = {}, opts: { url?: string; secrets?: string[]; eventId?: string } = {}): Promise<number> {
  s3.files.set(`/edge-recordings/${keyOf(call)}`, WAV);
  return rig.post(signRequest({
    url: opts.url ?? call.dial.callback_urls.default,
    body: {
      event: 'recording', event_id: opts.eventId ?? newId('evt'), consumer: 'agency-test', call_id: call.edgeCallId, client_ref: call.callId,
      sequence: 9, occurred_at: new Date().toISOString(), direction: 'outbound', from: NUMBER, to: '+919812345678', trunk_id: TRUNK, sip_call_id: 'x',
      recording: {
        status: 'uploaded', bucket: 'edge-recordings', key: keyOf(call), region: 'ap-south-1', content_type: 'audio/wav', format: 'wav',
        duration_ms: 12_400, size_bytes: WAV.length, sha256: 'a'.repeat(64), started_at: new Date().toISOString(), ended_at: new Date().toISOString(), truncated: false, ...over,
      },
    },
    consumer: 'agency-test', secrets: opts.secrets ?? config.telephony.gossip.callbackSecrets,
  }));
}
const row = async (id: string) => (await getTestPool().query('SELECT recording_requested, recording_url, recording_duration_seconds FROM agency_calls WHERE id = $1', [id])).rows[0];
const waiting = async () => (await getTestPool().query('SELECT recording_url, attempts FROM gossip_recording_deletions')).rows;
const play = (call: Call, range?: string) => fetch(`${rig.origin}${signRecordingUrl({ callId: call.callId, tenantId: TENANT, accountId: ACCOUNT }).path}`, range ? { headers: { range } } : {});

describe('a recorded call', () => {
  it('is asked for at the dial, stored once, played and read for analysis out of the edge`s bucket', async () => {
    const call = await ended();
    expect(call.dial).toMatchObject({ record: true });
    expect(await row(call.callId)).toMatchObject({ recording_requested: true, recording_url: null });
    const eventId = newId('evt');
    expect([await uploaded(call, {}, { eventId }), await uploaded(call, {}, { eventId })]).toEqual([200, 200]);
    expect(await row(call.callId)).toEqual({ recording_requested: true, recording_url: addressOf(call), recording_duration_seconds: null });

    const whole = await play(call);
    expect([whole.status, whole.headers.get('content-type'), Buffer.from(await whole.arrayBuffer()).equals(WAV)]).toEqual([200, 'audio/wav', true]);
    // No signed address reaches the browser.
    expect(JSON.stringify([...whole.headers])).not.toContain('X-Amz');
    const part = await play(call, 'bytes=4-13');
    expect([part.status, part.headers.get('content-range'), (await part.arrayBuffer()).byteLength]).toEqual([206, `bytes 4-13/${WAV.length}`, 10]);

    const access = await (await getRecordingAccessResolver())({ provider: 'gossip', telephony_credential_id: null, tenant_id: TENANT });
    const read = await fetchRecordingBytes(addressOf(call), {
      maxBytes: 1e6, timeoutMs: 5_000, allowedHosts: access.allowedHosts, exactHosts: true, urlAllowed: access.urlAllowed!, signUrl: access.signUrl!,
    });
    expect(read).toMatchObject({ mimeType: 'audio/wav', bytes: WAV });
    expect(s3.requests.every((r) => r.method === 'GET' && r.signed === 'query')).toBe(true);
    expect(await sweepGossipRecordings(undefined)).toBe(0);
    expect(inBucket(call)).toBe(true);
  }, 60_000);

  it('a recording that comes days later, its call token long expired, is still taken, and runs the analysis that gave up waiting', async () => {
    const call = await ended();
    await getTestPool().query(`DELETE FROM dialer_analysis_jobs WHERE call_id = $1`, [call.callId]);
    await getTestPool().query(
      `INSERT INTO dialer_analysis_jobs (call_id, tenant_id, account_id, status, error_code)
       VALUES ($1, $2, $3, 'expired', 'RECORDING_NEVER_ARRIVED')`, [call.callId, TENANT, ACCOUNT]);
    const hooks = getBridgeAnalysisHooks();
    setBridgeAnalysisHooks(createBridgeAnalysisHooks());
    const analysis = config.dialerAnalysis;
    Object.assign(config, { dialerAnalysis: { ...analysis, enabled: true, settleSeconds: 0 } });
    const url = call.dial.callback_urls.default.replace(/token=[^&]+/, 'token=expired');
    expect(await uploaded(call, {}, { url })).toBe(200);
    expect((await row(call.callId)).recording_url).toBe(addressOf(call));
    Object.assign(config, { dialerAnalysis: analysis });
    setBridgeAnalysisHooks(hooks);
    const { rows } = await getTestPool().query('SELECT status FROM dialer_analysis_jobs WHERE call_id = $1', [call.callId]);
    expect(rows).toEqual([{ status: 'queued' }]);
  }, 60_000);

  it.each([[true], [false]])('one that comes while the call is still up is asked for again, and taken or deleted after the end (records: %s)', async (records) => {
    const { campaignId } = await gossipCampaign({ record_calls: records });
    station = await joinAgent(rig, campaignId);
    const live = { ...(await dialled(rig)), campaignId };
    const media = mediaOf(rig, live);
    await rig.edge.answer(live.edgeCallId);
    await media.connect();
    await waitFor('the relay open', () => rig.bridge.getSession(live.callId)?.providerMediaReady);
    const eventId = newId('evt');
    expect(await uploaded(live, {}, { eventId })).toBe(503);
    await getAgencyRuntime()!.dialer.hangupAttempt((await attemptOf(campaignId))!.id);
    await waitFor('the call ended', async () => (await callRow(live.callId))?.ended_at, 25_000);
    expect(await uploaded(live, {}, { eventId })).toBe(200);
    expect((await row(live.callId)).recording_url).toBe(records ? addressOf(live) : null);
    expect(await waiting()).toHaveLength(records ? 0 : 1);
  }, 60_000);

  it.each([
    ['deleted', 'DELETE FROM agency_calls WHERE id = $1'],
    ['erased in place', `UPDATE agency_calls SET analysis_status = 'deleted' WHERE id = $1`],
  ])('a call %s while its missing recording is looked up at the edge: the file is deleted', async (_how, erase) => {
    const call = await ended();
    s3.files.set(`/edge-recordings/${keyOf(call)}`, WAV);
    const lookup = vi.spyOn(GossipAdapter.prototype, 'getRecordingUrl').mockImplementation(async () => {
      await getTestPool().query(erase, [call.callId]);
      return addressOf(call);
    });
    await rig.bridge.recoverMissingRecordings({ now: Date.now() + 5 * 60_000 });
    expect(lookup).toHaveBeenCalled();
    lookup.mockRestore();
    expect(await sweepGossipRecordings(undefined)).toBe(1);
    expect(inBucket(call)).toBe(false);
  }, 60_000);

  it('one sent to the account`s own URL, as after an edge restart', async () => {
    const call = await ended();
    expect(await uploaded(call, {}, { url: `${config.telephony.gossip.webhookBaseUrl}/events` })).toBe(200);
    expect((await row(call.callId)).recording_url).toBe(addressOf(call));
  }, 60_000);

  it('a campaign that does not record asks for none, and one that arrives all the same is deleted', async () => {
    const call = await ended({ record_calls: false });
    expect(call.dial).not.toHaveProperty('record');
    expect(await uploaded(call)).toBe(200);
    expect((await row(call.callId)).recording_url).toBeNull();
    expect(await sweepGossipRecordings(undefined)).toBe(1);
    expect(inBucket(call)).toBe(false);
  }, 60_000);

  it('forged, for another call, outside our part of the bucket, or failed: nothing is stored, and nothing deleted', async () => {
    const call = await ended();
    expect(await uploaded(call, {}, { secrets: ['forged-secret-forged-secret-forged-secret'] })).toBeGreaterThanOrEqual(400);
    for (const over of [
      { bucket: 'another-bucket' }, { region: 'us-east-1' }, { key: `another/2027/01/01/${call.edgeCallId}.wav` },
      { key: 'agency-test/2027/01/01/call_01JZ8Q4W7N2M5K9T3V6X0Y1ABC.wav' },
      { status: 'failed', failure_reason: 'upload_gave_up' },
    ]) expect(await uploaded(call, over), JSON.stringify(over)).toBe(200);
    expect((await row(call.callId)).recording_url).toBeNull();
    expect(await waiting()).toEqual([]);
    expect(await sweepGossipRecordings(undefined)).toBe(0);
    expect(inBucket(call)).toBe(true);
    // The real one is still taken after them.
    expect(await uploaded(call)).toBe(200);
    expect((await row(call.callId)).recording_url).toBe(addressOf(call));
  }, 60_000);
});

describe('a recording goes with its call', () => {
  it('deleted from the bucket when the call is, and tried again until it is gone', async () => {
    const call = await ended();
    await uploaded(call);
    await getTestPool().query('DELETE FROM agency_calls WHERE id = $1', [call.callId]);
    s3.failDeletes = 403;
    expect(await sweepGossipRecordings(undefined)).toBe(0);
    expect(await waiting()).toEqual([{ recording_url: addressOf(call), attempts: 1 }]);
    expect(inBucket(call)).toBe(true);
    s3.failDeletes = null;
    expect(await sweepGossipRecordings(undefined)).toBe(0); // Not due yet.
    await getTestPool().query('UPDATE gossip_recording_deletions SET next_attempt_at = now()');
    expect(await sweepGossipRecordings(undefined)).toBe(1);
    expect(await waiting()).toEqual([]);
    expect(inBucket(call)).toBe(false);
  }, 60_000);

  it('one left waiting by a server that stopped is deleted when the next one starts, with the carrier switched off too', async () => {
    const address = addressOf({ edgeCallId: 'call_01JZ8Q4W7N2M5K9T3V6X0Y1ABC' });
    await rig.stop();
    s3.files.set(new URL(address).pathname.replace(/^/, '/edge-recordings'), WAV);
    await getTestPool().query('INSERT INTO gossip_recording_deletions (recording_url) VALUES ($1)', [address]);
    const { baseUrl } = config.telephony.gossip;
    Object.assign(config.telephony.gossip, { baseUrl: '' });
    const next = await startServer();
    try {
      await waitFor('the file deleted', async () => s3.files.size === 0 && (await waiting()).length === 0, 10_000);
    } finally {
      await next.stop();
      Object.assign(config.telephony.gossip, { baseUrl });
      rig = await startGossipRig();
    }
  }, 60_000);

  it('a customer erased while their recording was still at the edge: it is deleted when it arrives', async () => {
    const call = await ended();
    const wrapUp = `UPDATE agency_call_attempts SET state = 'ended', outcome = COALESCE(outcome, 'connected'), wrapup_ended_at = now(), ended_at = now() WHERE webrtc_call_id = $1`;
    await getTestPool().query(wrapUp, [call.callId]);
    const erased = await eraseCustomerNumber(
      { tenantId: TENANT, accountIds: [ACCOUNT], tenantWide: true }, '+919812345678', { userId: null, addToDnc: false }, async () => {});
    expect(erased.erased.call_records).toBe(1);
    expect(await waiting()).toEqual([]);
    expect(await uploaded(call)).toBe(200);
    expect(await waiting()).toHaveLength(1);
    expect(await sweepGossipRecordings(undefined)).toBe(1);
    expect(inBucket(call)).toBe(false);
  }, 60_000);

  it('the retention period takes the recording with the call', async () => {
    const call = await ended();
    await uploaded(call);
    await getTestPool().query(
      `UPDATE agency_calls SET created_at = now() - interval '400 days', ended_at = now() - interval '400 days' WHERE id = $1`, [call.callId]);
    await runRetentionPurge({ requestedBy: 'test' });
    expect(await callRow(call.callId)).toBeFalsy();
    expect(await sweepGossipRecordings(undefined)).toBe(1);
    expect(inBucket(call)).toBe(false);
  }, 60_000);
});
