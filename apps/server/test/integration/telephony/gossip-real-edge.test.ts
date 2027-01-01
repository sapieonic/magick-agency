import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ON DEMAND: calls on the REAL SIP edge and its simulated trunk (docs/gossip.md §9), as separate
 * processes, with the whole server in this one. Needs both binaries, by env:
 *
 *   GOSSIP_EDGE_BIN=<edge> GOSSIP_SIMTRUNK_BIN=<simulated trunk> \
 *     pnpm exec vitest run -c vitest.config.integration.ts test/integration/telephony/gossip-real-edge.test.ts
 *
 * Without them every case is skipped. The edge reaches the server as in a deployment, over TLS at
 * the public URL it signs: a small TLS front here, with a certificate made for the run (`openssl`).
 * What each called number does is the simulated trunk's own numbering plan.
 */

const PORTS = vi.hoisted(() => {
  const PORTS = { control: 28080, ops: 29090, sip: 25060, trunkSip: 25070, hook: 28099, tls: 28443, app: 28021 };
  Object.assign(process.env, {
    FF_AGENCY_DIALER: 'true',
    GOSSIP_BASE_URL: `http://127.0.0.1:${PORTS.control}`,
    GOSSIP_CONSUMER: 'agency-test',
    GOSSIP_TOKEN: 'gossip-e2e-control-token-0123456789',
    GOSSIP_CALLBACK_SECRETS: 'gossip-e2e-callback-secret-new-01234,gossip-e2e-callback-secret-old-01234',
    GOSSIP_WEBHOOK_BASE_URL: `https://127.0.0.1:${PORTS.tls}/api/v1/webhooks/gossip`,
    GOSSIP_RECONNECT_WINDOW_MS: '3000',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    LOG_LEVEL: 'warn',
  });
  return PORTS;
});

import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { config } from '../../../src/config/index.js';
import { gossipClient } from '../../../src/telephony/gossip/gossip-edge.js';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { bits, isLoudPcm16 } from '../../mocks/voicelink/audio-pattern.js';
import {
  NUMBER, TRUNK, attemptOf, callRow, closeGossipDb, gossipCampaign, initGossipDb, joinAgent, seedGossip, startServer, waitFor,
  type GossipRig, type Station,
} from './gossip-rig.js';
import { RealEdge, realEdgePresent } from './gossip-real-edge-rig.js';

/** The simulated trunk's numbers. */
const ECHO = '+919990000001';
const BUSY = '+919990000002';
const NO_ANSWER = '+919990000003';
const RINGS_ON = '+919990000006';
const FAR_END_HANGS_UP = '+919990000007';
const NOT_A_NUMBER = '+919990000015';

const present = realEdgePresent('gossip-real-edge');

interface TrunkCall { id: string; to: string; from: string; state: string; canceled: boolean; ended: boolean; ended_by?: string; rtp: { packets_recv: number } }

const real = new RealEdge({
  ports: PORTS, rtpPorts: '31000-31099',
  allowedPrefixes: (host) => `https://${host}/api/v1/webhooks/gossip/,wss://${host}/api/v1/webrtc-call/`,
  env: { GOSSIP_STREAM_RECONNECT_WINDOW: `${config.telephony.gossip.reconnectWindowMs}ms` },
});
const { tail } = real;
let server: Pick<GossipRig, 'app' | 'origin' | 'bridge' | 'stop'>;
let station: Station | null = null;

/** The calls the trunk saw to `to`, newest last. */
async function atTrunk(to: string): Promise<TrunkCall | undefined> {
  const body = await (await fetch(`http://127.0.0.1:${PORTS.hook}/calls`)).json() as TrunkCall[] | { calls: TrunkCall[] };
  return (Array.isArray(body) ? body : body.calls).filter((c) => c.to.replace('+', '') === to.replace('+', '')).at(-1);
}

describe.skipIf(!present)('calls on the real edge', () => {
  beforeAll(async () => {
    initGossipDb();
    await real.open();
  }, 60_000);
  beforeEach(async () => {
    await seedGossip();
    await getTestPool().query('UPDATE gossip_trunks SET config = $2 WHERE id = $1', [TRUNK, JSON.stringify({
      host: '127.0.0.2', port: PORTS.trunkSip, transport: 'udp', auth: { mode: 'ip' }, number_format: 'e164_plus',
      caller_id_header: 'from', max_channels: 5, cps: 10,
    })]);
    await real.startEdge();
    server = await startServer({ port: PORTS.app });
    await trunkPushed();
  }, 60_000);
  afterEach(async () => {
    await station?.close();
    station = null;
    try { await real.stopServer(server); } finally { await real.stopEdge(); }
  }, 60_000);
  afterAll(async () => {
    await real.close();
    await closeGossipDb();
  }, 60_000);

  /** The server's own sync has given the edge its trunk. */
  const trunkPushed = () => waitFor('the trunk at the edge', () => gossipClient(config.telephony.gossip).trunks.get(TRUNK).then(() => true, () => false), 20_000, tail);

  async function dial(to: string): Promise<{ campaignId: string; callId: string }> {
    const { campaignId } = await gossipCampaign({}, to);
    station = await joinAgent(server as GossipRig, campaignId);
    const callId = await waitFor('the call placed', async () => (await attemptOf(campaignId))?.webrtc_call_id, 20_000, tail);
    return { campaignId, callId };
  }
  async function live(to = ECHO): Promise<{ campaignId: string; callId: string }> {
    const call = await dial(to);
    await waitFor('the media up', () => server.bridge.getSession(call.callId)?.providerMediaReady, 20_000, tail);
    return call;
  }
  /** The echo number says back what it hears: the agent's words reach the customer and the customer's the agent. */
  async function echoed(): Promise<void> {
    const s = station!;
    await waitFor('the agent hears themselves back', async () => {
      const from = s.media.length;
      s.talk(25, true);
      await new Promise((r) => setTimeout(r, 900));
      s.talk(25, false);
      await new Promise((r) => setTimeout(r, 900));
      const heard = bits(s.media.slice(from).map(isLoudPcm16));
      return /1{15,}/.test(heard) && /0{5,}/.test(heard);
    }, 20_000, () => `${s.media.length} frames\n${tail()}`);
  }
  const ended = (callId: string, ms = 30_000) => waitFor('the call terminal', async () => {
    const row = await callRow(callId);
    return row?.ended_at ? row : null;
  }, ms, tail);
  const outcome = (campaignId: string) => waitFor('the attempt closed', async () => (await attemptOf(campaignId))?.outcome, 30_000, tail);
  const hangUp = async (campaignId: string): Promise<void> => { await getAgencyRuntime()!.dialer.hangupAttempt((await attemptOf(campaignId))!.id); };

  it('answered: audio goes both ways, and the agent hangs up', async () => {
    const { campaignId, callId } = await live();
    await echoed();
    expect(await atTrunk(ECHO)).toMatchObject({ from: NUMBER, state: 'answered' });
    await hangUp(campaignId);
    expect(await ended(callId)).toMatchObject({ status: 'completed' });
    await waitFor('the customer`s phone down', async () => (await atTrunk(ECHO))?.ended_by === 'peer', 10_000, tail);
  }, 90_000);

  it('the customer hangs up', async () => {
    const { callId } = await live(FAR_END_HANGS_UP);
    const row = await ended(callId);
    expect(row).toMatchObject({ status: 'completed' });
    expect(row.answered_at).not.toBeNull();
    expect(await atTrunk(FAR_END_HANGS_UP)).toMatchObject({ ended_by: 'trunk' });
  }, 90_000);

  it.each([
    ['busy', BUSY, 'busy', 'busy'],
    ['not answered', NO_ANSWER, 'no_answer', 'no_answer'],
  ])('%s', async (_what, to, status, result) => {
    const { campaignId, callId } = await dial(to);
    expect(await ended(callId)).toMatchObject({ status, answered_at: null });
    expect(await outcome(campaignId)).toBe(result);
  }, 90_000);

  it('refused before it rang: the dial`s own answer ends it (GS12)', async () => {
    const { campaignId, callId } = await dial(NOT_A_NUMBER);
    expect(await ended(callId)).toMatchObject({ status: 'failed', answered_at: null });
    expect(await outcome(campaignId)).toBe('invalid');
  }, 90_000);

  it('the agent gives up while it rings: the customer`s phone stops', async () => {
    const { campaignId, callId } = await dial(RINGS_ON);
    await waitFor('ringing at the trunk', async () => (await atTrunk(RINGS_ON))?.state === 'ringing', 10_000, tail);
    await hangUp(campaignId);
    expect((await ended(callId)).answered_at).toBeNull();
    await waitFor('the ring cancelled', async () => (await atTrunk(RINGS_ON))?.canceled, 10_000, tail);
  }, 90_000);

  it('the media socket drops: the edge opens it again, the call goes on, audio both ways (GS14)', async () => {
    const { campaignId, callId } = await live();
    await echoed();
    const first = server.bridge.getSession(callId)!.pstnWs!;
    first.terminate();
    await waitFor('another socket, started', () => {
      const s = server.bridge.getSession(callId);
      return s && s.pstnWs !== first && s.providerMediaReady;
    }, 10_000, tail);
    await echoed();
    expect((await callRow(callId))!.ended_at).toBeNull();
    expect((await atTrunk(ECHO))!.ended).toBe(false);
    await hangUp(campaignId);
    await ended(callId);
  }, 90_000);

  it('a callback secret the edge does not share: the person who picked up is an abandoned call', async () => {
    const { callbackSecrets } = config.telephony.gossip;
    config.telephony.gossip.callbackSecrets = ['a-callback-secret-the-edge-has-not-0123'];
    try {
      const { campaignId, callId } = await dial(ECHO);
      await waitFor('the edge hung up on them', async () => (await atTrunk(ECHO))?.ended_by === 'peer', 20_000, tail);
      expect(server.bridge.getSession(callId)).toMatchObject({ answeredAt: null, endHandled: false });
      // Nothing the edge says is taken, so it is learnt at the ring deadline.
      expect(await ended(callId, 90_000)).toMatchObject({ status: 'completed', outcome: 'edge_lost' });
      const { rows: [row] } = await getTestPool().query('SELECT carrier_hangup_cause AS cause FROM agency_calls WHERE id = $1', [callId]);
      expect(row.cause).toContain('stream_unavailable');
      expect(await outcome(campaignId)).toBe('abandoned');
    } finally {
      config.telephony.gossip.callbackSecrets = callbackSecrets;
    }
  }, 150_000);

  it('the edge is killed in the middle: the call ends here once the wait is over, the agent is free, and the next one goes out once it is back', async () => {
    const { callId } = await live();
    await real.stopEdge();
    const row = await ended(callId, 40_000);
    expect(row).toMatchObject({ status: 'completed' });
    await waitFor('the agent free', async () => (await getAgencyRuntime()!.agents.get(station!.sessionId))?.state !== 'on_call', 10_000);
    // Started again it knows no trunk; it says so on `/events` and is given them, and calls go out.
    await station!.close();
    station = null;
    await real.startEdge();
    await trunkPushed();
    const next = await live();
    await echoed();
    await hangUp(next.campaignId);
    expect(await ended(next.callId)).toMatchObject({ status: 'completed' });
  }, 150_000);
});
