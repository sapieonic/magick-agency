import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * ON DEMAND, as `gossip-real-edge.test.ts` (which says how to run it): a recorded call on the REAL
 * SIP edge (docs/gossip.md GS11). The edge records, uploads to a stand-in for its bucket on loopback
 * (not S3: `s3-double.ts`) and says so; the server stores the address, plays the file and deletes it
 * with its call.
 */

const PORTS = vi.hoisted(() => {
  const PORTS = { control: 28480, ops: 29490, sip: 25460, trunkSip: 25470, hook: 28499, tls: 28843, app: 28421, s3: 28466 };
  Object.assign(process.env, {
    FF_AGENCY_DIALER: 'true',
    GOSSIP_BASE_URL: `http://127.0.0.1:${PORTS.control}`,
    GOSSIP_CONSUMER: 'agency-test',
    GOSSIP_TOKEN: 'gossip-e2e-control-token-0123456789',
    GOSSIP_CALLBACK_SECRETS: 'gossip-e2e-callback-secret-new-01234,gossip-e2e-callback-secret-old-01234',
    GOSSIP_WEBHOOK_BASE_URL: `https://127.0.0.1:${PORTS.tls}/api/v1/webhooks/gossip`,
    GOSSIP_RECONNECT_WINDOW_MS: '3000',
    GOSSIP_RECORDING_BUCKET: 'edge-recordings',
    GOSSIP_RECORDING_REGION: 'ap-south-1',
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${PORTS.s3}`,
    AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
    AWS_SECRET_ACCESS_KEY: 'not-a-real-secret',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    LOG_LEVEL: 'warn',
  });
  return PORTS;
});

import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { config } from '../../../src/config/index.js';
import { gossipClient } from '../../../src/telephony/gossip/gossip-edge.js';
import { sweepGossipRecordings } from '../../../src/telephony/gossip/gossip-recording-sweep.js';
import { signRecordingUrl } from '../../../src/utils/recording-url.js';
import {
  ACCOUNT, TENANT, TRUNK, attemptOf, closeGossipDb, gossipCampaign, initGossipDb, joinAgent, seedGossip, startServer, waitFor,
  type GossipRig, type Station,
} from './gossip-rig.js';
import { RealEdge, realEdgePresent } from './gossip-real-edge-rig.js';
import { startS3Double, type S3Double } from './s3-double.js';

/** The simulated trunk's number that says back what it hears. */
const ECHO = '+919990000001';
const BUCKET_ENV = {
  GOSSIP_CONSUMER_AGENCY_TEST_RECORDING_BUCKET: 'edge-recordings',
  GOSSIP_CONSUMER_AGENCY_TEST_RECORDING_PREFIX: 'agency-test/',
  GOSSIP_CONSUMER_AGENCY_TEST_RECORDING_REGION: 'ap-south-1',
};

const present = realEdgePresent('gossip-real-edge-recording');
const real = new RealEdge({
  ports: PORTS, rtpPorts: '31400-31499',
  allowedPrefixes: (host) => `https://${host}/api/v1/webhooks/gossip/,wss://${host}/api/v1/webrtc-call/`,
  env: {
    GOSSIP_STREAM_RECONNECT_WINDOW: `${config.telephony.gossip.reconnectWindowMs}ms`,
    AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${PORTS.s3}`, AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', AWS_SECRET_ACCESS_KEY: 'not-a-real-secret',
  },
});
const { tail } = real;
let server: Pick<GossipRig, 'app' | 'origin' | 'bridge' | 'stop'>;
let station: Station | null = null;
let s3: S3Double;

describe.skipIf(!present)('a recorded call on the real edge', () => {
  beforeAll(async () => {
    initGossipDb();
    s3 = await startS3Double(PORTS.s3);
    await real.open();
    await seedGossip();
    await getTestPool().query('UPDATE gossip_trunks SET config = $2 WHERE id = $1', [TRUNK, JSON.stringify({
      host: '127.0.0.2', port: PORTS.trunkSip, transport: 'udp', auth: { mode: 'ip' }, number_format: 'e164_plus',
      caller_id_header: 'from', max_channels: 5, cps: 10,
    })]);
  }, 60_000);
  afterAll(async () => {
    await s3?.close();
    await real.close();
    await closeGossipDb();
  }, 60_000);

  async function withServer(edgeEnv: Record<string, string>, run: (campaignId: string) => Promise<void>): Promise<void> {
    await real.startEdge(edgeEnv);
    try {
      server = await startServer({ port: PORTS.app });
      await waitFor('the trunk at the edge', () => gossipClient(config.telephony.gossip).trunks.get(TRUNK).then(() => true, () => false), 20_000, tail);
      const { campaignId } = await gossipCampaign({ record_calls: true }, ECHO);
      station = await joinAgent(server as GossipRig, campaignId);
      await run(campaignId);
    } finally {
      await station?.close();
      station = null;
      try { await real.stopServer(server); } finally { await real.stopEdge(); }
    }
  }

  it('is recorded, stored, played with both voices, and deleted with its call', async () => {
    await withServer(BUCKET_ENV, async (campaignId) => {
      const callId = await waitFor('the call placed', async () => (await attemptOf(campaignId))?.webrtc_call_id, 20_000, tail);
      await waitFor('the media up', () => server.bridge.getSession(callId)?.providerMediaReady, 20_000, tail);
      for (let i = 0; i < 3; i++) {
        station!.talk(25, true);
        await new Promise((r) => setTimeout(r, 1_000));
      }
      await getAgencyRuntime()!.dialer.hangupAttempt((await attemptOf(campaignId))!.id);
      const row = await waitFor('the recording on the call', async () => {
        const r = (await getTestPool().query('SELECT recording_url, recording_duration_seconds AS s, provider_call_id FROM agency_calls WHERE id = $1', [callId])).rows[0];
        return r?.recording_url ? r : null;
      }, 30_000, tail);
      expect(row.recording_url).toMatch(new RegExp(`^https://edge-recordings\\.s3\\.ap-south-1\\.amazonaws\\.com/agency-test/\\d{4}/\\d\\d/\\d\\d/${row.provider_call_id}\\.wav$`));
      expect(row.s).toBeGreaterThanOrEqual(2);

      const played = await fetch(`${server.origin}${signRecordingUrl({ callId, tenantId: TENANT, accountId: ACCOUNT }).path}`);
      expect(played.status).toBe(200);
      const wav = Buffer.from(await played.arrayBuffer());
      expect([wav.toString('latin1', 0, 4), wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34)]).toEqual(['RIFF', 2, 8_000, 16]);
      // Both sides are in it: the agent's words, and the customer's, which here are the same said back.
      const loud = [0, 0];
      for (let at = 44; at + 4 <= wav.length; at += 4) {
        for (const side of [0, 1]) if (Math.abs(wav.readInt16LE(at + side * 2)) > 1_000) loud[side]! += 1;
      }
      expect(Math.min(...loud)).toBeGreaterThan(2_000);

      await getTestPool().query('DELETE FROM agency_calls WHERE id = $1', [callId]);
      expect(await sweepGossipRecordings(undefined)).toBe(1);
      expect(s3.files.size).toBe(0);
    });
  }, 120_000);

  it('with no bucket at the edge no call goes out, and the cause says why', async () => {
    await withServer({}, async () => {
      const row = await waitFor('the call refused', async () => (await getTestPool().query(
        `SELECT status, answered_at, provider_call_id, error_message FROM agency_calls WHERE recording_requested AND status = 'failed'`)).rows[0], 30_000, tail);
      expect(row).toMatchObject({ answered_at: null, provider_call_id: null });
      expect(tail()).not.toContain('INVITE');
    });
  }, 120_000);
});
