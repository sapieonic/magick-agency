/**
 * Shared rig for the Twilio end-to-end suites (docs/twilio.md §2, §4 TW-D): a call on a tenant's
 * OWN Twilio account or on the service's own (TW3), through the whole server against the mock
 * Twilio carrier (`test/mocks/twilio`).
 *
 * Real: Postgres 5436 and this worktree's Redis db; the app (`buildApp` with a real context)
 * listening on loopback, so Twilio's callbacks reach the real webhook routes and its media
 * socket the real `pstn-stream/<token>` upgrade; the voice and agency bootstraps (the pacing loop
 * dials); the bridge; the provider registry and `TwilioAdapter` on both account modes; the
 * credential service with a real sealer over a test keyring, the tenants' credentials created,
 * verified and their numbers synced against the mock. Nothing in the call path is faked.
 *
 * The one seam: the adapters reach the mock through `setTwilioTransportForTests`, whose transport
 * accepts only Twilio's fixed API host (`carrier.offHost` must stay empty), and the credential
 * service is handed the same transport. The recording proxy fetches with the global `fetch`:
 * {@link routeTwilioFetch} sends its requests for Twilio's host to the mock, and every other one
 * to the real `fetch`.
 *
 * One mock carrier holds three accounts: the service's own (from env, {@link SERVICE_SID}), the
 * tenant's and another tenant's. A suite sets {@link TWILIO_E2E_ENV} in its own `vi.hoisted`
 * (config is read at import), and checks it equals this one.
 */
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { signTestSuperAdminToken } from '../../helpers/super-admin-token.js';
import { getPool } from '@magick-agency/db';
import { telephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import { tenantRepository } from '@magick-agency/db/repositories/tenant.repository';
import { phoneNumberRepository } from '@magick-agency/db/repositories/phone-number.repository';
import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { config } from '../../../src/config/index.js';
import type { AppContext } from '../../../src/app-context.js';
import { buildApp } from '../../../src/app.js';
import { ensureVoiceEngine, resetVoiceEngineForTests, startVoice } from '../../../src/bootstrap/voice.js';
import { getAgencyRuntime, resetAgencyRuntimeForTests, startAgency } from '../../../src/bootstrap/agency.js';
import { agencyAgentSessionRepository } from '../../../src/db/repositories/agency.repository.js';
import { AGENT_LEASE_MS } from '../../../src/agency/agent-state-machine.js';
import type { WebRtcBridgeManager } from '../../../src/core/webrtc-bridge-manager.js';
import { CredentialSealer, EnvKeyringWrapper } from '../../../src/telephony/credentials/credential-sealer.js';
import { TelephonyCredentialService } from '../../../src/telephony/credentials/credential-service.js';
import { setTelephonyCredentialServiceForTests } from '../../../src/telephony/credentials/index.js';
import { setTwilioTransportForTests } from '../../../src/telephony/twilio/twilio.adapter.js';
import { insertAgencyCampaign, insertAgencyContact } from '../agency/agency-factories.js';
import { MockTwilioCarrier, TWILIO_API_BASE, type MockTwilioAccount } from '../../mocks/twilio/index.js';
import { pcm16kFrame } from '../../mocks/voicelink/audio-pattern.js';
import { ACCOUNT, ADMIN, NO_RETRY, OTHER_TENANT, TENANT, waitFor } from './plivo-rig.js';

export { ACCOUNT, ADMIN, NO_RETRY, OTHER_TENANT, TENANT };
export {
  attemptOf, callRow, campaignRow, closePlivoDb as closeTwilioDb, initPlivoDb as initTwilioDb,
} from './plivo-rig.js';
export { waitFor };

/** The service's own Twilio account (env), built from pieces: no literal SID in the tree. */
export const SERVICE_SID = `AC${'5a'.repeat(16)}`;
export const SERVICE_TOKEN = '5e'.repeat(16);

export const TWILIO_E2E_ENV: Record<string, string> = {
  FF_AGENCY_DIALER: 'true',
  TWILIO_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/twilio',
  TWILIO_ACCOUNT_SID: SERVICE_SID,
  TWILIO_AUTH_TOKEN: SERVICE_TOKEN,
  TWILIO_CALLS_PER_SECOND: '100',
  TWILIO_REQUEST_TIMEOUT_MS: '3000',
  VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
  MAX_CONCURRENT_CALLS: '100000',
  RATE_LIMIT_WEBHOOK_MAX: '1000000',
  RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
  SUPER_ADMIN_JWT_SECRET: 'twilio-e2e-super-admin-secret-01',
  LOG_LEVEL: 'warn',
};

/** The tenant's Twilio number, synced onto its credential. */
export const TENANT_NUMBER = '+14155550101';
/** A number the tenant's account lists but that names another account (skipped by the sync). */
export const FOREIGN_NUMBER = '+14155550102';
/** The service account's number: dialled from as a hand-added number (no credential), or not in the inventory at all. */
export const SERVICE_NUMBER = '+14155550201';
/** The other tenant's number. */
export const OTHER_NUMBER = '+14155550909';

export interface TwilioRig {
  app: FastifyInstance;
  origin: string;
  bridge: WebRtcBridgeManager;
  /** Every account below lives on this one mock. */
  carrier: MockTwilioCarrier;
  service: MockTwilioAccount;
  tenant: MockTwilioAccount;
  other: MockTwilioAccount;
  credentials: TelephonyCredentialService;
  /** The tenant's credential id, created, verified and synced against `tenant`. */
  credentialId: string;
  otherCredentialId: string;
  /** A super-admin's `authorization` header for `/super-admin/*`. */
  superAdmin: { authorization: string };
  stop(): Promise<void>;
}

/**
 * The global `fetch` with its requests for Twilio's API host sent to the mock carrier: what the
 * recording proxy (`utils/recording-proxy.ts`, which uses the global `fetch`) reaches. Every
 * other request goes to the real `fetch` (the mock's own loopback hop included). Returns the
 * URLs for Twilio's host that went through it, in order.
 */
export function routeTwilioFetch(carrier: MockTwilioCarrier): { twilioUrls: string[] } {
  const real = globalThis.fetch;
  const seen = { twilioUrls: [] as string[] };
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!url.startsWith(`${TWILIO_API_BASE}/`)) return real(input, init);
    seen.twilioUrls.push(url);
    return carrier.fetch(url, init);
  });
  return seen;
}

/** Fresh tables and Redis; the tenants, a super-admin, the carriers; the app; credentials. */
export async function startTwilioRig(opts: {
  /** Build the voice engine as media worker `slot` would (its URLs carry the slot), before the app. */
  carrierRouteHint?: string;
  /** Boot voice and agency (`startVoice`, `startAgency`): the pacing loop dials. Default true. */
  bootstraps?: boolean;
} = {}): Promise<TwilioRig> {
  await truncateAll();
  await flushTestRedis();
  const pool = getTestPool();
  await pool.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Twilio tenant', 'twilio-e2e'), ($2, 'Other tenant', 'twilio-e2e-other')`, [TENANT, OTHER_TENANT]);
  await pool.query(`INSERT INTO super_admins (id, email, password_hash, name, status) VALUES ($1, 'twilio-e2e@example.com', 'x', 'Twilio E2E', 'active')`, [ADMIN]);
  await pool.query(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active'), ('plivo', 'Plivo', 'active'), ('twilio', 'Twilio', 'active')`);
  await pool.query(
    'INSERT INTO account_settings (tenant_id, account_id, max_concurrent_calls, allow_recording) VALUES ($1, $2, 10000, true)',
    [TENANT, ACCOUNT],
  );

  let origin = '';
  const carrier = new MockTwilioCarrier({
    targetOrigin: () => origin,
    // As Twilio does: a From that is not one of the account's numbers is refused (21210).
    callerIds: 'owned',
    accounts: [{ sid: SERVICE_SID, authToken: SERVICE_TOKEN, friendlyName: 'Service', numbers: [{ phoneNumber: SERVICE_NUMBER }] }],
  });
  const service = carrier.account(SERVICE_SID);
  const tenant = carrier.addAccount({ friendlyName: 'Tenant', numbers: [{ phoneNumber: TENANT_NUMBER, friendlyName: 'Main line' }] });
  // Listed under the tenant's account but naming the other one (a subaccount's): never synced.
  carrier.addNumber(tenant.sid, { phoneNumber: FOREIGN_NUMBER, accountSid: `AC${'0f'.repeat(16)}` });
  const other = carrier.addAccount({ friendlyName: 'Other', numbers: [{ phoneNumber: OTHER_NUMBER }] });
  await carrier.start();
  setTwilioTransportForTests(carrier.fetch);

  const keyring = `e2e1:${randomBytes(32).toString('base64')}`;
  const sealer = new CredentialSealer(new EnvKeyringWrapper(keyring, 'e2e1'));
  const credentials = new TelephonyCredentialService({
    repo: telephonyCredentialRepository, tenants: tenantRepository, sealer, numbers: phoneNumberRepository, fetchImpl: carrier.fetch,
  });
  setTelephonyCredentialServiceForTests(credentials);
  const created = await credentials.create({
    tenantId: TENANT, provider: 'twilio', label: 'Main', adminId: ADMIN,
    fields: { account_sid: tenant.sid, auth_token: tenant.authToken },
  });
  if (!created.ok) throw new Error(`credential create refused: ${JSON.stringify(created)}`);
  const synced = await credentials.syncNumbers(created.value.id, ADMIN);
  if (!synced.ok) throw new Error(`number sync refused: ${JSON.stringify(synced)}`);
  const { sync } = synced.value;
  if (sync.added.join() !== TENANT_NUMBER || sync.skipped.map((x) => `${x.number}:${x.reason}`).join() !== `${FOREIGN_NUMBER}:other_account`) {
    throw new Error(`number sync took the wrong numbers: ${JSON.stringify(sync)}`);
  }
  const otherCreated = await credentials.create({
    tenantId: OTHER_TENANT, provider: 'twilio', label: 'Theirs', adminId: ADMIN,
    fields: { account_sid: other.sid, auth_token: other.authToken },
  });
  if (!otherCreated.ok) throw new Error(`other credential create refused: ${JSON.stringify(otherCreated)}`);

  resetVoiceEngineForTests();
  await resetAgencyRuntimeForTests();
  if (opts.carrierRouteHint) ensureVoiceEngine(getTestRedis(), { carrierRouteHint: opts.carrierRouteHint });
  const ctx: AppContext = { config, pool: getPool(), redis: getTestRedis() };
  const app = await buildApp({ ctx });
  await app.listen({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const bridge = ensureVoiceEngine(getTestRedis()).bridge;
  const stops: Array<() => Promise<void>> = [];
  if (opts.bootstraps !== false) {
    stops.push(await startVoice(ctx));
    stops.push(await startAgency(ctx));
  }

  return {
    app, origin, bridge, carrier, service, tenant, other, credentials,
    credentialId: created.value.id, otherCredentialId: otherCreated.value.id,
    superAdmin: {
      authorization: `Bearer ${signTestSuperAdminToken({ sub: ADMIN, email: 'twilio-e2e@example.com' }, process.env['SUPER_ADMIN_JWT_SECRET']!)}`,
    },
    async stop() {
      for (const stop of stops.reverse()) await stop();
      await carrier.stop();
      await bridge.gracefulShutdown();
      await app.close();
      setTwilioTransportForTests(null);
      setTelephonyCredentialServiceForTests(null);
      resetVoiceEngineForTests();
      await resetAgencyRuntimeForTests();
    },
  };
}

/**
 * A campaign on Twilio with one contact: on the tenant's credential (the default), or on the
 * service's own account (`account: 'service'`, no credential). Running unless `over` says not.
 */
export async function twilioCampaign(
  rig: TwilioRig,
  opts: { account?: 'tenant' | 'service'; destination?: string; callerIds?: string[]; over?: Record<string, unknown> } = {},
): Promise<{ campaignId: string; contactId: string }> {
  const serviceAccount = opts.account === 'service';
  const campaign = await insertAgencyCampaign({
    tenant_id: TENANT, account_id: ACCOUNT, status: 'running', wrapup_seconds: 0,
    disposition_catalog: JSON.stringify([]), retry_policy: JSON.stringify(NO_RETRY),
    telephony_provider: 'twilio', telephony_credential_id: serviceAccount ? null : rig.credentialId,
    caller_ids: opts.callerIds ?? [serviceAccount ? SERVICE_NUMBER : TENANT_NUMBER], record_calls: true,
    ...opts.over,
  });
  const contact = await insertAgencyContact(campaign.id as string, {
    tenant_id: TENANT, account_id: ACCOUNT, phone_e164: opts.destination ?? '+919812345678', source_row_number: 1,
  });
  return { campaignId: campaign.id as string, contactId: contact.id as string };
}

export interface Station {
  sessionId: string;
  ws: WebSocket;
  frames: Array<Record<string, unknown>>;
  /** PCM16 payloads of the `media` frames the station heard. */
  media: Buffer[];
  /** Send `n` 20 ms PCM16 frames up to the bridge (the agent talking), loud or quiet. */
  talk(n: number, loud?: boolean): void;
  close(): Promise<void>;
}

/** Open the real station socket for a session and wait for its `ready`. */
export async function openStation(rig: Pick<TwilioRig, 'origin'>, sessionId: string): Promise<Station> {
  const runtime = getAgencyRuntime()!;
  const { token } = await runtime.tokens.mint(sessionId);
  const port = new URL(rig.origin).port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/proxy/agency/station/${sessionId}?token=${token}`);
  const station: Station = {
    sessionId,
    ws,
    frames: [],
    media: [],
    talk(n, loud = true) {
      for (let i = 0; i < n; i++) {
        ws.send(JSON.stringify({ event: 'media', media: { payload: pcm16kFrame(i, loud).toString('base64') } }));
      }
    },
    close: () => new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once('close', () => resolve());
      ws.close();
    }),
  };
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
    if (frame['event'] === 'media') station.media.push(Buffer.from((frame['media'] as { payload: string }).payload, 'base64'));
    else station.frames.push(frame);
  });
  await waitFor('station ready', () => station.frames.some((f) => f['event'] === 'ready'));
  return station;
}

let agentSeq = 0;
const agentUserId = (): string => {
  agentSeq += 1;
  return `9c2e0d1f-4e1f-4d8b-9c55-${String(agentSeq).padStart(12, '0')}`;
};

/** An agent joins `campaignId`, opens the real station socket and goes available. */
export async function joinAgent(rig: Pick<TwilioRig, 'origin'>, campaignId: string): Promise<Station> {
  const runtime = getAgencyRuntime()!;
  const join = await agencyAgentSessionRepository.joinOrRehydrate({
    tenantId: TENANT, accountId: ACCOUNT, campaignId, agentUserId: agentUserId(), replicaId: runtime.replicaId,
  });
  if (!join.ok) throw new Error('join refused');
  const station = await openStation(rig, join.session.id);
  runtime.wrapup.cancel(station.sessionId, 'agent_returned');
  await runtime.agents.set(station.sessionId, 'available', { leaseMs: AGENT_LEASE_MS.available });
  await agencyAgentSessionRepository.setState(station.sessionId, 'available');
  return station;
}

/** An agent on the soft phone (no campaign session): its session, its station and its user id. */
export async function joinSoftphone(rig: Pick<TwilioRig, 'origin'>): Promise<{ station: Station; userId: string }> {
  const runtime = getAgencyRuntime()!;
  const userId = agentUserId();
  const join = await agencyAgentSessionRepository.joinSoftphone({ tenantId: TENANT, accountId: ACCOUNT, agentUserId: userId, replicaId: runtime.replicaId });
  if (!join.ok) throw new Error('soft-phone join refused');
  return { station: await openStation(rig, join.session.id), userId };
}

/** The `agency_calls` row of a soft-phone call. */
export async function softphoneLegOf(manualCallId: string): Promise<string | null> {
  const { rows } = await getTestPool().query<{ id: string }>('SELECT id FROM agency_calls WHERE manual_call_id = $1', [manualCallId]);
  return rows[0]?.id ?? null;
}
