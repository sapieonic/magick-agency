/**
 * Shared rig for the GosSIP suites (docs/gossip.md §4–§7): calls on our own SIP edge through the
 * whole server.
 *
 * Real: Postgres 5436 and this worktree's Redis db; the app (`buildApp`, a real context) listening
 * on loopback, so the edge's callbacks reach the real routes and its media socket the real
 * `pstn-stream` upgrade; the voice and agency bootstraps; the bridge; the provider registry and
 * `GossipAdapter`; the trunk lookup; the signature checks and the Redis callback stores.
 *
 * The edge is the client library's own fake (`FakeEdge`: its control API, over a `fetch` in the
 * process, and its signed callbacks) plus {@link EdgeMedia}, a real WebSocket client that signs its
 * upgrade as the edge does. Both sign the public URL and send to the loopback server, as a proxy
 * in front of a deployment would. A suite sets {@link GOSSIP_E2E_ENV} in its own `vi.hoisted`.
 */
import WebSocket from 'ws';
import { GossipClient } from '@magick-comms/gossip-sdk';
import { FakeEdge, newId, signRequest, type SignedRequest } from '@magick-comms/gossip-sdk/testing';
import type { FastifyInstance } from 'fastify';
import { getPool } from '@magick-agency/db';
import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { config } from '../../../src/config/index.js';
import type { AppContext } from '../../../src/app-context.js';
import { buildApp } from '../../../src/app.js';
import { ensureVoiceEngine, resetVoiceEngineForTests, startVoice } from '../../../src/bootstrap/voice.js';
import { getAgencyRuntime, resetAgencyRuntimeForTests, startAgency } from '../../../src/bootstrap/agency.js';
import type { WebRtcBridgeManager } from '../../../src/core/webrtc-bridge-manager.js';
import { GOSSIP_DIAL_TIMEOUT_MS, setGossipClientForTests } from '../../../src/telephony/gossip/gossip-edge.js';
import { resetGossipUpgradeNoncesForTests } from '../../../src/telephony/gossip/gossip.media.js';
import { insertAgencyCampaign, insertAgencyContact } from '../agency/agency-factories.js';
import { alawFrame, isLoudAlaw } from '../../mocks/voicelink/audio-pattern.js';
import { ACCOUNT, NO_RETRY, OTHER_TENANT, TENANT, waitFor } from './plivo-rig.js';

export { ACCOUNT, OTHER_TENANT, TENANT, waitFor };
export { attemptOf, callRow, campaignRow, closePlivoDb as closeGossipDb, initPlivoDb as initGossipDb } from './plivo-rig.js';
export { joinAgent, joinSoftphone, openStation, type Station } from './twilio-rig.js';

export const GOSSIP_E2E_ENV: Record<string, string> = {
  FF_AGENCY_DIALER: 'true',
  GOSSIP_BASE_URL: 'http://edge.test:8080',
  GOSSIP_CONSUMER: 'agency-test',
  GOSSIP_TOKEN: 'gossip-e2e-control-token-0123456789',
  GOSSIP_CALLBACK_SECRETS: 'gossip-e2e-callback-secret-new-01234,gossip-e2e-callback-secret-old-01234',
  GOSSIP_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/gossip',
  GOSSIP_RECONNECT_WINDOW_MS: '1000',
  VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
  MAX_CONCURRENT_CALLS: '100000',
  RATE_LIMIT_WEBHOOK_MAX: '1000000',
  RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
  LOG_LEVEL: 'warn',
};

/** Our number on the shared trunk, as the inventory writes it. */
export const NUMBER = '+918035550100';
/** Active and the tenant's, but on no trunk. */
export const NUMBER_NO_TRUNK = '+918035550101';
export const TRUNK = '0c9d7a52-52b1-4f35-9a53-6f8f1e6a7001';
export const TRUNK_CONFIG = {
  host: '203.0.113.10', transport: 'udp', auth: { mode: 'ip' }, number_format: 'e164_plus',
  caller_id_header: 'from', max_channels: 10, cps: 5,
} as const;

export interface GossipRig {
  app: FastifyInstance;
  origin: string;
  bridge: WebRtcBridgeManager;
  edge: FakeEdge;
  /** What each callback was answered, oldest first. */
  answers: Array<{ url: string; event: string; status: number }>;
  /** Awaited before each callback is sent: a callback still on its way. */
  onDeliver: ((event: string) => Promise<void> | void) | null;
  /** Send a signed request (the public URL) to the server; its status. */
  post(request: SignedRequest): Promise<number>;
  stop(): Promise<void>;
}

/** A trunk row and a number on it. `tenantId` reserves the trunk. */
export async function insertTrunk(id: string, over: { tenantId?: string | null; enabled?: boolean } = {}): Promise<void> {
  await getTestPool().query(
    `INSERT INTO gossip_trunks (id, label, tenant_id, enabled, config, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $1, $1)`,
    [id, `Trunk ${id.slice(-4)}`, over.tenantId ?? null, over.enabled ?? true, JSON.stringify(TRUNK_CONFIG)],
  );
}

/** An active number on the carrier's service account, on `trunkId`, assigned to `tenantId` (null: to nobody). */
export async function insertNumber(phone: string, trunkId: string | null, tenantId: string | null = TENANT, status = 'active'): Promise<string> {
  const { rows: [pn] } = await getTestPool().query<{ id: string }>(
    `INSERT INTO phone_numbers (phone_number, provider_id, status, gossip_trunk_id)
     SELECT $1, id, $3, $2 FROM telephony_providers WHERE name = 'gossip' RETURNING id`, [phone, trunkId, status]);
  if (tenantId) await getTestPool().query('INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) VALUES ($1, $2)', [tenantId, pn!.id]);
  return pn!.id;
}

/** Fresh tables: the tenants, the carriers and the account's settings. */
export async function seedGossipTenant(): Promise<void> {
  await truncateAll();
  const pool = getTestPool();
  await pool.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Edge tenant', 'gossip-e2e'), ($2, 'Other tenant', 'gossip-e2e-other')`, [TENANT, OTHER_TENANT]);
  await pool.query(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active'), ('gossip', 'GosSIP', 'active')`);
  await pool.query(
    'INSERT INTO account_settings (tenant_id, account_id, max_concurrent_calls, allow_recording) VALUES ($1, $2, 10000, true)', [TENANT, ACCOUNT]);
}

/** Fresh tables and Redis, the shared trunk and our two numbers. */
export async function seedGossip(): Promise<void> {
  await seedGossipTenant();
  await flushTestRedis();
  await insertTrunk(TRUNK);
  await insertNumber(NUMBER, TRUNK);
  await insertNumber(NUMBER_NO_TRUNK, null);
}

export async function startGossipRig(opts: { carrierRouteHint?: string } = {}): Promise<GossipRig> {
  await seedGossip();
  let origin = '';
  const answers: GossipRig['answers'] = [];
  const post = async (request: SignedRequest): Promise<number> => {
    const url = new URL(request.url);
    const res = await fetch(`${origin}${url.pathname}${url.search}`, {
      method: request.method, headers: request.headers, ...(request.method === 'POST' ? { body: request.body } : {}),
    });
    await res.arrayBuffer();
    return res.status;
  };
  const { gossip } = config.telephony;
  const edge = new FakeEdge({
    consumer: gossip.consumer, token: gossip.token, secrets: [...gossip.callbackSecrets],
    callbackUrl: `${gossip.webhookBaseUrl}/events`,
    deliver: async (request) => {
      const { event } = JSON.parse(request.body) as { event: string };
      await rig.onDeliver?.(event);
      const status = await post(request);
      answers.push({ url: request.url, event, status });
      return status;
    },
  });
  edge.setTrunk(TRUNK, TRUNK_CONFIG as never);
  setGossipClientForTests(new GossipClient({
    baseUrl: gossip.baseUrl, token: gossip.token, dialTimeoutMs: GOSSIP_DIAL_TIMEOUT_MS, fetch: edge.fetch,
  }), gossip);
  const server = await startServer(opts);
  origin = server.origin;
  const rig: GossipRig = {
    ...server, edge, answers, post, onDeliver: null,
    async stop() {
      await server.stop();
      await edge.close();
      setGossipClientForTests(null);
    },
  };
  return rig;
}

/** The app and its engines, listening on loopback; the carrier's client is the caller's to set. */
export async function startServer(
  opts: { carrierRouteHint?: string; port?: number } = {},
): Promise<Pick<GossipRig, 'app' | 'origin' | 'bridge' | 'stop'>> {
  resetGossipUpgradeNoncesForTests();
  resetVoiceEngineForTests();
  await resetAgencyRuntimeForTests();
  if (opts.carrierRouteHint) ensureVoiceEngine(getTestRedis(), { carrierRouteHint: opts.carrierRouteHint });
  const ctx: AppContext = { config, pool: getPool(), redis: getTestRedis() };
  const app = await buildApp({ ctx });
  await app.listen({ port: opts.port ?? 0, host: '127.0.0.1' });
  const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const bridge = ensureVoiceEngine(getTestRedis()).bridge;
  const stops = [await startVoice(ctx), await startAgency(ctx)];

  return {
    app, origin, bridge,
    async stop() {
      for (const stop of stops.reverse()) await stop();
      await bridge.gracefulShutdown();
      await app.close();
      resetVoiceEngineForTests();
      await resetAgencyRuntimeForTests();
    },
  };
}

/** A running campaign on the carrier with one contact. */
export async function gossipCampaign(over: Record<string, unknown> = {}, destination = '+919812345678'): Promise<{ campaignId: string; contactId: string }> {
  const campaign = await insertAgencyCampaign({
    tenant_id: TENANT, account_id: ACCOUNT, status: 'running', wrapup_seconds: 0,
    disposition_catalog: JSON.stringify([]), retry_policy: JSON.stringify(NO_RETRY),
    telephony_provider: 'gossip', telephony_credential_id: null, caller_ids: [NUMBER], record_calls: true,
    ...over,
  });
  const contact = await insertAgencyContact(campaign.id as string, {
    tenant_id: TENANT, account_id: ACCOUNT, phone_e164: destination, source_row_number: 1,
  });
  return { campaignId: campaign.id as string, contactId: contact.id as string };
}

/** What a dial asked of the edge. */
export interface GossipDial {
  to: string; from: string; trunk_id: string; stream_url: string; client_ref: string;
  callback_urls: { default: string }; ring_timeout_s: number; max_duration_s: number;
}

/** The dial requests the edge got. */
export function dials(edge: FakeEdge): GossipDial[] {
  return edge.requests.filter((r) => r.method === 'POST' && r.path === '/v1/calls').map((r) => r.body as GossipDial);
}

/** The hang-ups the edge was asked for, by its call id. */
export function hangups(edge: FakeEdge): string[] {
  return edge.requests.filter((r) => r.method === 'DELETE').map((r) => r.path.split('/').pop()!);
}

/** The first dial, once it has reached the edge, with the edge's own id for it. */
export async function dialled(rig: GossipRig, nth = 0): Promise<{ dial: GossipDial; edgeCallId: string; callId: string }> {
  await waitFor('the dial at the edge', () => rig.edge.callIds.length > nth && dials(rig.edge).length > nth);
  const dial = dials(rig.edge)[nth]!;
  const edgeCallId = rig.edge.callIds[nth]!;
  await waitFor('the dial`s answer kept', () => rig.bridge.getSession(dial.client_ref)?.providerCallId === edgeCallId);
  return { dial, edgeCallId, callId: dial.client_ref };
}

/** The status an upgrade was refused with. */
export class UpgradeRefused extends Error {
  constructor(readonly status: number) { super(`upgrade refused with ${status}`); }
}

/** The edge's side of one call's audio: its sockets, one after another, over the real network. */
export class EdgeMedia {
  ws: WebSocket | null = null;
  /** Every frame we sent it, on every socket. */
  readonly frames: Array<Record<string, unknown>> = [];
  readonly closes: number[] = [];
  readonly streamId = `str_${newId('call').slice(5)}`;
  private sent = 0;

  constructor(
    private readonly origin: string,
    readonly streamUrl: string,
    private readonly edgeCallId: string,
    /** Who signs; the config's account when left out. */
    private readonly signer: { consumer: string; secrets: readonly string[] } = {
      consumer: config.telephony.gossip.consumer, secrets: config.telephony.gossip.callbackSecrets,
    },
  ) {}

  /** A signed upgrade for the call's stream URL. */
  sign(over: Partial<Parameters<typeof signRequest>[0]> = {}): Record<string, string> {
    return signRequest({
      method: 'GET', url: this.streamUrl, ...this.signer, ...over,
    }).headers;
  }

  /** Open a socket; rejects with {@link UpgradeRefused} when it is refused. */
  async open(headers: Record<string, string> = this.sign()): Promise<WebSocket> {
    const url = new URL(this.streamUrl);
    const ws = new WebSocket(`${this.origin.replace('http', 'ws')}${url.pathname}${url.search}`, ['gossip.media.v1'], { headers });
    ws.on('message', (raw) => this.frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    ws.on('close', (code) => this.closes.push(code));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('unexpected-response', (_req, res) => { reject(new UpgradeRefused(res.statusCode ?? 0)); ws.terminate(); });
      ws.on('error', reject);
    });
    this.ws = ws;
    return ws;
  }

  start(over: Record<string, unknown> = {}): void {
    this.send({
      event: 'start', stream_id: this.streamId, call_id: this.edgeCallId,
      media_format: { encoding: 'audio/x-alaw', sample_rate: 8000, channels: 1 }, ...over,
    });
  }

  /** Connect and start, as the edge does at the answer; again with `resumed` after a drop. */
  async connect(resumed = false): Promise<void> {
    await this.open();
    this.start(resumed ? { resumed: true } : {});
  }

  send(frame: Record<string, unknown>): void { this.ws!.send(JSON.stringify(frame)); }

  /** The customer speaks: one 20 ms frame per bit, loud or quiet. */
  speak(pattern: readonly boolean[]): void {
    for (const loud of pattern) this.send({ event: 'media', payload: alawFrame(this.sent++, loud).toString('base64') });
  }

  /** The audio frames the customer was sent, loud or quiet. */
  heard(): boolean[] {
    return this.frames.filter((f) => f['event'] === 'media').map((f) => isLoudAlaw(Buffer.from(f['payload'] as string, 'base64')));
  }
}

export function mediaOf(rig: GossipRig, call: { dial: GossipDial; edgeCallId: string }): EdgeMedia {
  return new EdgeMedia(rig.origin, call.dial.stream_url, call.edgeCallId);
}

/** The agent app's station for a session: A-law, 20 ms a binary message, both ways. */
export async function openPhone(rig: GossipRig, sessionId: string): Promise<{ ws: WebSocket; media: Buffer[] }> {
  const { token } = await getAgencyRuntime()!.tokens.mint(sessionId);
  const ws = new WebSocket(`${rig.origin.replace('http', 'ws')}/proxy/agency/station/${sessionId}?token=${token}&client=mobile&media=alaw8`);
  const media: Buffer[] = [];
  let ready = false;
  ws.on('message', (raw, binary) => {
    if (binary) media.push(raw as Buffer);
    else ready ||= (JSON.parse(raw.toString()) as { event?: string }).event === 'ready';
  });
  await waitFor('the phone ready', () => ready);
  return { ws, media };
}
