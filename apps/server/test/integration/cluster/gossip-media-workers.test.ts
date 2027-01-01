import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { closePool, initDbPool } from '@magick-agency/db';
import { FakeEdge } from '@magick-comms/gossip-sdk/testing';
import { TEST_DB_URL, closeTestPool, getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestRedis, flushTestRedis } from '../../helpers/test-redis.js';
import { startClusterServer, type ClusterServer } from '../../helpers/cluster-server.js';
import { ClusterFloor } from '../../helpers/cluster-floor.js';
import { slotFor } from '../../../src/cluster/roles.js';
import {
  ACCOUNT, EdgeMedia, GOSSIP_E2E_ENV, NUMBER, TENANT, TRUNK, TRUNK_CONFIG, callRow, dials, gossipCampaign, hangups, insertNumber, insertTrunk,
  seedGossipTenant, waitFor, type GossipDial,
} from '../telephony/gossip-rig.js';

/*
 * GosSIP with media workers (docs/gossip.md §6, §7; docs/scaling.md §2, §3): the real server entry
 * as a primary and two forked workers, against the client library's fake edge on a real port. The
 * worker that owns the agent dials; the edge's callbacks are verified in the primary and run in
 * that worker; its media socket is handed over by the primary unread and verified there, once, the
 * reconnect too. Then the worker is killed.
 */

const SECRETS = GOSSIP_E2E_ENV['GOSSIP_CALLBACK_SECRETS']!.split(',');
const CONSUMER = GOSSIP_E2E_ENV['GOSSIP_CONSUMER']!;

let edge: FakeEdge;
let edgeUrl: string;
let server: ClusterServer;
let floor: ClusterFloor;
let answers: Array<{ url: string; status: number }>;

beforeAll(() => { initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 }); });
afterEach(async () => {
  await floor?.close();
  if (server?.child.exitCode === null) await server.stop();
  await edge?.close();
}, 120_000);
afterAll(async () => { await closePool(); await closeTestPool(); await closeTestRedis(); });

const startServer = async (): Promise<ClusterServer> => startClusterServer({
  ...GOSSIP_E2E_ENV, GOSSIP_BASE_URL: edgeUrl, MEDIA_WORKERS: '2', TELEPHONY_ENABLED_PROVIDERS: '',
  // Long enough that only the reconnect, not the wait's end, can keep the call.
  GOSSIP_RECONNECT_WINDOW_MS: '3000', RATE_LIMIT_STATION_MAX: '1000000', LOG_LEVEL: process.env['CLUSTER_TEST_LOG_LEVEL'] ?? 'warn',
});
const workerPid = async (slot: number): Promise<number> => (await server.detail()).processes!.find((p) => p?.role === 'media' && p.slot === slot)!.pid;

/** `onDial` runs with the dial at the edge and the call not placed yet. */
async function start(onDial?: (call: GossipDial) => Promise<void>): Promise<{
  call: GossipDial; edgeCallId: string; slot: number; media: EdgeMedia; heard: () => number; contactId: string;
}> {
  await seedGossipTenant();
  await flushTestRedis();
  await insertTrunk(TRUNK);
  await insertNumber(NUMBER, TRUNK);
  const { campaignId, contactId } = await gossipCampaign({ retry_policy: JSON.stringify({ failed: { max_attempts: 9, delay_minutes: 0 } }) });
  answers = [];
  edge = new FakeEdge({
    consumer: CONSUMER, token: GOSSIP_E2E_ENV['GOSSIP_TOKEN']!, secrets: SECRETS,
    callbackUrl: `${GOSSIP_E2E_ENV['GOSSIP_WEBHOOK_BASE_URL']}/events`,
    deliver: async (request) => {
      const url = new URL(request.url);
      const res = await fetch(`${server.origin}${url.pathname}${url.search}`, { method: 'POST', headers: request.headers, body: request.body });
      answers.push({ url: request.url, status: res.status });
      return res.status;
    },
  });
  edge.setTrunk(TRUNK, TRUNK_CONFIG as never);
  if (onDial) edge.onRequest = async (req) => { if (req.method === 'POST' && req.path === '/v1/calls') await onDial(req.body as GossipDial); };
  edgeUrl = await edge.listen();
  server = await startServer();
  floor = new ClusterFloor(server.origin);
  const agent = await floor.join({ tenantId: TENANT, accountId: ACCOUNT, campaignId, agentUserId: '7a1d0c8e-3d0e-4c7a-8b44-000000000001' });
  floor.startPings();
  const call = await waitFor('the dial', () => dials(edge)[0], 30_000, () => server.output.slice(-20).join('\n'));
  const edgeCallId = await waitFor('the call placed', () => edge.callIds[0]);
  return {
    call, edgeCallId, contactId, slot: slotFor(agent.sessionId, 2), heard: () => agent.heard,
    media: new EdgeMedia(server.origin, call.stream_url, edgeCallId, { consumer: CONSUMER, secrets: SECRETS }),
  };
}

const SPEECH = Array.from({ length: 25 }, () => true);

describe('GosSIP with media workers: the real server as a primary and two workers', () => {
  it('callbacks, the media socket and its reconnect all reach the worker that dialled', async () => {
    const { call, edgeCallId, slot, media, heard } = await start();
    expect(call.stream_url).toMatch(new RegExp(`&w=${slot}$`));
    expect(call.callback_urls.default).toMatch(new RegExp(`&w=${slot}$`));

    await edge.answer(edgeCallId);
    // Verified over the public URL in the primary, its call token in the worker.
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    const headers = media.sign();
    await media.open(headers);
    media.start();
    await waitFor('the relay open and the customer heard', () => { media.speak([true]); return heard() > 0; });
    // The primary did not spend the nonce, the worker did.
    await expect(media.open(headers)).rejects.toMatchObject({ status: 401 });
    await expect(media.open({})).rejects.toMatchObject({ status: 401 });

    media.ws!.terminate();
    await media.connect(true);
    const before = heard();
    await waitFor('the customer heard after the reconnect', () => { media.speak([true]); return heard() - before > 20; });
    await new Promise((r) => setTimeout(r, 6_000));
    expect((await callRow(call.client_ref))!.ended_at).toBeNull();
    expect(hangups(edge)).toEqual([]);

    await edge.end(edgeCallId, { status: 'completed', reason: null, ended_by: 'remote' });
    expect(await waitFor('terminal', async () => { const r = await callRow(call.client_ref); return r?.ended_at ? r : null; })).toMatchObject({ status: 'completed' });
    expect(answers.every((a) => a.status === 200)).toBe(true);
  }, 180_000);

  it('the worker killed mid-call: its attempt is closed, its socket is refused, and the edge`s late hang-up is answered 200', async () => {
    const { call, edgeCallId, slot, media, heard } = await start();
    await edge.answer(edgeCallId);
    await media.connect();
    media.speak(SPEECH);
    await waitFor('the customer heard', () => { media.speak([true]); return heard() > 0; });
    process.kill(await workerPid(slot), 'SIGKILL');
    await waitFor('the socket gone', () => media.closes.length > 0);
    // Refused with HTTP whether the worker is away or back without the call.
    await expect(media.open()).rejects.toMatchObject({ status: expect.any(Number) });
    await waitFor('the attempt closed', async () => {
      const { rows } = await getTestPool().query<{ n: number }>(`SELECT count(*)::int AS n FROM agency_call_attempts WHERE state <> 'ended'`);
      return rows[0]!.n === 0;
    }, 40_000);
    await edge.end(edgeCallId, { status: 'completed', reason: null, ended_by: 'remote' });
    expect(answers.at(-1)!.status).toBe(200);
    // Late data only: the stale-call reap ends a dead worker's row, as on every carrier.
    expect((await callRow(call.client_ref))!.provider_call_id).toBe(edgeCallId);
  }, 180_000);

  it('the edge restarts with a phone ringing: the worker ends its call at once', async () => {
    const { call } = await start();
    await waitFor('the dial returned', async () => (await callRow(call.client_ref))?.provider_call_id);
    edge.restart();
    expect(await edge.sendEdgeStarted()).toBe(200);
    expect(await waitFor('terminal', async () => { const r = await callRow(call.client_ref); return r?.ended_at ? r : null; }, 5_000))
      .toMatchObject({ status: 'failed', outcome: 'service_shutdown' });
  }, 180_000);

  it.each([
    ['its media worker', async (call: GossipDial) => { process.kill(await workerPid(Number(new URL(call.stream_url).searchParams.get('w'))), 'SIGKILL'); }],
    ['the whole server', async () => {
      const pids = (await server.detail()).processes!.flatMap((p) => (p ? [p.pid] : []));
      for (const pid of new Set([server.child.pid!, ...pids])) process.kill(pid, 'SIGKILL');
    }],
  ])('%s killed between the dial and its answer: one attempt charged, no second call, and the phone hung up when it answers', async (who, kill) => {
    let killed = 0;
    const { call, edgeCallId, contactId } = await start(async (call) => { if (killed++ === 0) await kill(call); });
    if (who === 'the whole server') server = await startServer();
    const contact = await waitFor('the contact settled', async () => {
      const { rows: [c] } = await getTestPool().query<{ state: string; attempt_count: number; our_fault_attempts: number; wait_s: number }>(
        `SELECT state, attempt_count, our_fault_attempts, extract(epoch FROM next_attempt_at - now())::float8 AS wait_s FROM agency_contacts WHERE id = $1`, [contactId]);
      return c!.state !== 'in_flight' ? c : null;
    }, 60_000);
    expect(contact).toMatchObject({ state: 'pending', attempt_count: 1, our_fault_attempts: 0 });
    expect(contact!.wait_s).toBeGreaterThan(14 * 60);
    // The person answers a phone nobody is behind.
    await edge.answer(edgeCallId);
    const media = new EdgeMedia(server.origin, call.stream_url, edgeCallId, { consumer: CONSUMER, secrets: SECRETS });
    await expect(media.open()).rejects.toMatchObject({ status: expect.any(Number) });
    await waitFor('the hang-up at the edge', () => hangups(edge).includes(edgeCallId), 15_000);
    expect(dials(edge)).toHaveLength(1);
  }, 180_000);
});
