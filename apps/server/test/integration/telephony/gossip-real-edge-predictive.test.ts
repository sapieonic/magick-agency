import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * ON DEMAND: predictive dialling on the REAL SIP edge and its simulated trunk (docs/gossip.md GS9),
 * as `gossip-real-edge.test.ts` runs the calls: phones ring ahead of the agents, a customer nobody
 * could take is sent the clip as real audio, a surplus ring is cancelled at the trunk, a small
 * trunk fills up without stopping the campaign, and a list of sixty is worked through by ten agents.
 */
const PORTS = vi.hoisted(() => {
  const PORTS = { control: 28280, ops: 29290, sip: 25260, trunkSip: 25270, hook: 28299, tls: 28643, app: 28221 };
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
import { TRUNK, campaignRow, closeGossipDb, initGossipDb, seedGossip, startServer, waitFor, type GossipRig, type Station } from './gossip-rig.js';
import { RETRY, attemptsOf, away, climbTo, predictiveCampaign, quiet, release, seat, stateOf, type AttemptRow } from './gossip-predictive-rig.js';
import { RealEdge, realEdgePresent } from './gossip-real-edge-rig.js';

/** The simulated trunk's numbers: these two ring on (the second for 8 s); any other answers after a second. */
const RINGS_ON = '+919990000006';
const RINGS_8S = '+919990000003';

const present = realEdgePresent('gossip-real-edge-predictive');

interface TrunkCall { to: string; state: string; canceled: boolean; ended: boolean; ended_by?: string; rtp: { packets_recv: number; last_audio?: string } }

const CHANNELS = 40;
const real = new RealEdge({
  ports: PORTS, rtpPorts: '32000-32199',
  allowedPrefixes: (host) => `https://${host}/api/v1/webhooks/gossip/,wss://${host}/api/v1/webrtc-call/`,
  env: {
    GOSSIP_STREAM_RECONNECT_WINDOW: `${config.telephony.gossip.reconnectWindowMs}ms`,
    GOSSIP_GLOBAL_CHANNELS: String(CHANNELS), GOSSIP_CONSUMER_AGENCY_TEST_MAX_CHANNELS: String(CHANNELS), GOSSIP_CONSUMER_AGENCY_TEST_CPS: '20',
  },
});
const { tail } = real;
let server: Pick<GossipRig, 'app' | 'origin' | 'bridge' | 'stop'>;
let stations: Station[] = [];
/** The trunk keeps every call it saw; a test reads those after its own start. */
let seen = 0;

async function trunkCalls(): Promise<TrunkCall[]> {
  const body = await (await fetch(`http://127.0.0.1:${PORTS.hook}/calls`)).json() as TrunkCall[] | { calls: TrunkCall[] };
  return Array.isArray(body) ? body : body.calls;
}
const ours = async (): Promise<TrunkCall[]> => (await trunkCalls()).slice(seen);

async function start(trunk: { max_channels: number; cps: number }): Promise<void> {
  await getTestPool().query('UPDATE gossip_trunks SET config = $2 WHERE id = $1', [TRUNK, JSON.stringify({
    host: '127.0.0.2', port: PORTS.trunkSip, transport: 'udp', auth: { mode: 'ip' }, number_format: 'e164_plus', caller_id_header: 'from', ...trunk,
  })]);
  await real.startEdge();
  server = await startServer({ port: PORTS.app });
  await waitFor('the trunk at the edge', () => gossipClient(config.telephony.gossip).trunks.get(TRUNK).then(() => true, () => false), 20_000, tail);
}
async function floor(agents: number, numbers: readonly string[], over: Record<string, unknown> = {}): Promise<string> {
  const campaignId = await predictiveCampaign(numbers.length, { retry_policy: RETRY, ...over }, (n) => numbers[n]!);
  stations = await seat(server, campaignId, agents);
  await climbTo(campaignId, 2);
  await release(campaignId);
  return campaignId;
}
const answering = (n: number): string[] => Array.from({ length: n }, (_, i) => `+9198765${String(43_000 + i)}`);
const hangUp = (a: AttemptRow): Promise<unknown> => getAgencyRuntime()!.dialer.hangupAttempt(a.id);

describe.skipIf(!present)('predictive dialling on the real edge', () => {
  beforeAll(async () => { initGossipDb(); await real.open(); }, 60_000);
  beforeEach(async () => { await seedGossip(); seen = (await trunkCalls()).length; }, 60_000);
  afterEach(async () => {
    for (const s of stations) await s.close();
    stations = [];
    try { await real.stopServer(server); } finally { await real.stopEdge(); }
  }, 60_000);
  afterAll(async () => { await real.close(); await closeGossipDb(); }, 60_000);

  it('one agent, two people pick up: one is connected, the other is sent the clip and hung up on', async () => {
    await start({ max_channels: 20, cps: 10 });
    const campaignId = await floor(1, answering(2));
    // Who was sent sound: the edge sends silence (one byte, over and over) whenever we send nothing.
    const heard = new Set<string>();
    const listen = setInterval(() => {
      void ours().then((l) => { for (const c of l) if (new Set(c.rtp.last_audio?.match(/../g)).size > 1) heard.add(c.to.replace('+', '')); }, () => undefined);
    }, 50);
    const rows = await waitFor('one connected, one told sorry', async () => {
      const list = await attemptsOf(campaignId);
      // The contact is charged just after the attempt's row is closed.
      return list.some((a) => a.state === 'bridged') && list.some((a) => a.outcome === 'abandoned' && a.attempt_count > 0) ? list : null;
    }, 30_000, tail).finally(() => clearInterval(listen));
    const [bridged, sorry] = [rows.find((a) => a.state === 'bridged')!, rows.find((a) => a.outcome === 'abandoned')!];
    expect(bridged.reserved_agent_id).toBe(stations[0]!.sessionId);
    expect(sorry).toMatchObject({ answered: true, reserved_agent_id: null, attempt_count: 1 });
    const atTrunk = (phone: string) => ours().then((l) => l.find((c) => c.to.replace('+', '') === phone.replace('+', ''))!);
    // Hung up by us, after at least the clip's 400 ms of audio (20 ms packets).
    await waitFor('the line down', async () => (await atTrunk(sorry.phone)).ended_by === 'peer', 10_000, tail);
    expect([...heard]).toEqual([sorry.phone.replace('+', '')]);
    expect((await atTrunk(sorry.phone)).rtp.packets_recv).toBeGreaterThanOrEqual(18);
    expect(await atTrunk(bridged.phone)).toMatchObject({ state: 'answered', ended: false });
    await hangUp(bridged);
    await waitFor('and the other', async () => (await atTrunk(bridged.phone)).ended_by === 'peer', 10_000, tail);
  }, 90_000);

  it('both agents leave with two phones ringing: one stops ringing at the trunk, uncharged', async () => {
    await start({ max_channels: 20, cps: 10 });
    const campaignId = await floor(2, [RINGS_8S, RINGS_ON]);
    // Nobody free: the brake leaves one to ring, for whoever is back first (PR11).
    await waitFor('two ringing', async () => (await ours()).filter((c) => c.state === 'ringing').length === 2, 15_000, tail);
    for (const s of stations) await away(s);
    await waitFor('one cancelled', async () => (await ours()).some((c) => c.canceled), 10_000, tail);
    const a = await waitFor('settled', async () => (await attemptsOf(campaignId)).find((x) => x.outcome === 'canceled'), 10_000, tail);
    expect(a).toMatchObject({ answered: false, attempt_count: 0, our_fault_attempts: 0, contact_state: 'pending' });
    expect((await ours()).filter((c) => c.canceled)).toHaveLength(1);
  }, 90_000);

  it('a trunk of three lines and four agents: three are called at once, no dial is refused, and a free line is used at once', async () => {
    await start({ max_channels: 3, cps: 10 });
    const campaignId = await floor(4, answering(9));
    await waitFor('three connected', async () => (await attemptsOf(campaignId)).filter((a) => a.state === 'bridged').length === 3, 30_000, tail);
    await quiet(2_000);
    expect((await ours()).filter((c) => !c.ended)).toHaveLength(3);
    expect(await attemptsOf(campaignId)).toHaveLength(3);
    for (const a of (await attemptsOf(campaignId)).filter((x) => x.state === 'bridged')) await hangUp(a);
    await waitFor('more connected', async () => (await attemptsOf(campaignId)).filter((a) => a.answered).length > 3, 5_000, tail);
    expect((await campaignRow(campaignId)).status).toBe('running');
  }, 150_000);

  it('ten agents work through sixty people: each is called once, and has one agent or the clip', async () => {
    await start({ max_channels: CHANNELS, cps: 20 });
    const campaignId = await floor(10, answering(60));
    const { pacing } = getAgencyRuntime()!;
    let most = 0;
    const twice: string[] = [];
    await waitFor('the list done', async () => {
      const rows = await attemptsOf(campaignId);
      const live = rows.filter((a) => a.state !== 'ended');
      most = Math.max(most, live.length);
      const agents = live.filter((a) => a.state === 'bridged').map((a) => a.reserved_agent_id);
      if (new Set(agents).size !== agents.length) twice.push(JSON.stringify(agents));
      for (const a of live.filter((x) => x.state === 'bridged')) await hangUp(a);
      await pacing.runPredictiveCadence();
      return rows.length >= 60 && live.length === 0;
    }, 120_000, tail);
    const rows = await attemptsOf(campaignId);
    expect(twice).toEqual([]);
    expect(most).toBeGreaterThan(10);
    expect(rows.filter((a) => a.answered)).toHaveLength(60);
    for (const a of rows) {
      if (a.outcome === 'abandoned') expect(a.reserved_agent_id).toBeNull();
      else expect(a.reserved_agent_id).not.toBeNull();
    }
    const calls = await ours();
    expect(calls).toHaveLength(60);
    expect(new Set(calls.map((c) => c.to)).size).toBe(60);
    await waitFor('every line down', async () => (await ours()).every((c) => c.ended), 15_000, tail);
    expect(await Promise.all(stations.map(stateOf))).not.toContain('on_call');
    process.stdout.write(`[real edge] 60 people, 10 agents: ${rows.filter((a) => a.outcome === 'abandoned').length} heard the clip, at most ${most} calls at once\n`);
  }, 180_000);
});
