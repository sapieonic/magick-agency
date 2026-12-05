/**
 * Shared rig for the Twilio inbound suites (docs/twilio.md §2.10, TW19–TW22): a tenant's OWN
 * Twilio account through the whole server against the mock Twilio carrier (`test/mocks/twilio`).
 * Inbound's own rig, beside the outbound one: it needs no dial, only a credential created, verified
 * and synced, a number of the service's own Twilio account (TW21), and the app listening.
 *
 * Real: Postgres 5436 and this worktree's Redis db; the app (`buildApp` with a real context)
 * listening on loopback, so Twilio's callbacks reach the real webhook routes and its media socket
 * the real `pstn-stream` upgrade; the voice and agency bootstraps when asked; the bridge; the
 * credential service with a real sealer over a test keyring and the inbound service on top of it;
 * the Twilio adapter and inbound client on Twilio's fixed host.
 *
 * The one seam: the adapters reach the mock through `setTwilioTransportForTests`, whose transport
 * accepts only Twilio's API host (`carrier.offHost` must stay empty), and the credential service is
 * handed the same transport. Account ids and tokens are the mock's own (made from hashes): no
 * literal Twilio-shaped id is committed.
 *
 * A suite sets {@link TWILIO_INBOUND_ENV} in its own `vi.hoisted` (config is read at import).
 */
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { telephonyCredentialRepository } from '@magick-agency/db/repositories/telephony-credential.repository';
import { tenantRepository } from '@magick-agency/db/repositories/tenant.repository';
import { phoneNumberRepository } from '@magick-agency/db/repositories/phone-number.repository';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestRedis, flushTestRedis, getTestRedis } from '../../helpers/test-redis.js';
import { config } from '../../../src/config/index.js';
import type { AppContext } from '../../../src/app-context.js';
import { buildApp } from '../../../src/app.js';
import { ensureVoiceEngine, resetVoiceEngineForTests, startVoice } from '../../../src/bootstrap/voice.js';
import { resetAgencyRuntimeForTests, startAgency } from '../../../src/bootstrap/agency.js';
import type { WebRtcBridgeManager } from '../../../src/core/webrtc-bridge-manager.js';
import { CredentialSealer, EnvKeyringWrapper } from '../../../src/telephony/credentials/credential-sealer.js';
import { TelephonyCredentialService } from '../../../src/telephony/credentials/credential-service.js';
import { setTelephonyCredentialServiceForTests } from '../../../src/telephony/credentials/index.js';
import { setTwilioTransportForTests } from '../../../src/telephony/twilio/twilio.adapter.js';
import { MockTwilioCarrier, type MockTwilioAccount } from '../../mocks/twilio/index.js';
import { ACCOUNT, TENANT } from './plivo-rig.js';

export const TWILIO_INBOUND_ENV: Record<string, string> = {
  FF_AGENCY_DIALER: 'true',
  TWILIO_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/twilio',
  VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
  TWILIO_REQUEST_TIMEOUT_MS: '3000',
  MAX_CONCURRENT_CALLS: '100000',
  RATE_LIMIT_WEBHOOK_MAX: '1000000',
  RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
  LOG_LEVEL: 'warn',
};

export const BASE = 'https://agency.test/api/v1/webhooks/twilio';
// The tenant and account are the Plivo rig's, so its station helper (`joinAgent`) serves here too.
export { ACCOUNT, NO_RETRY, TENANT, joinAgent, type Station } from './plivo-rig.js';
export const ADMIN = '8b1d0c8e-3d0e-4c7a-8b44-1f6b0a0001ad';
/** The tenant's Twilio number (E.164, as Twilio lists it and as it is synced). */
export const TWILIO_NUMBER = '+14155550201';
/** A number of the SERVICE's own Twilio account, assigned to the tenant (TW21: never inbound). */
export const SERVICE_NUMBER = '+14155550299';

export interface TwilioInboundRig {
  app: FastifyInstance;
  origin: string;
  bridge: WebRtcBridgeManager;
  carrier: MockTwilioCarrier;
  /** The tenant's Twilio account on the mock. */
  tenantAccount: MockTwilioAccount;
  /** The service's own Twilio account on the mock (its number has no credential row). */
  serviceAccount: MockTwilioAccount;
  credentials: TelephonyCredentialService;
  /** The tenant's credential, created, verified and synced against `tenantAccount`. */
  credentialId: string;
  /** The tenant's synced number's `phone_numbers.id`. */
  numberId: string;
  /** The service number's `phone_numbers.id` (no credential: the service's account). */
  serviceNumberId: string;
  stop(): Promise<void>;
}

export function initTwilioInboundDb(): void {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 12 });
}

export async function closeTwilioInboundDb(): Promise<void> {
  await closePool();
  await closeTestPool();
  await closeTestRedis();
}

/** Fresh tables and Redis; the tenant, a super-admin, the carriers (Twilio active); the app; the credential. */
export async function startTwilioInboundRig(opts: { bootstraps?: boolean } = {}): Promise<TwilioInboundRig> {
  await truncateAll();
  await flushTestRedis();
  const pool = getTestPool();
  await pool.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Twilio tenant', 'twilio-inbound')`, [TENANT]);
  await pool.query(`INSERT INTO super_admins (id, email, password_hash, name, status) VALUES ($1, 'twilio-inbound@example.com', 'x', 'Twilio Inbound', 'active')`, [ADMIN]);
  // Twilio's row is seeded `inactive` by its migration; a deployment turns it on (docs/twilio.md).
  await pool.query(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active'), ('twilio', 'Twilio', 'active')`);
  await pool.query(
    'INSERT INTO account_settings (tenant_id, account_id, max_concurrent_calls, allow_recording) VALUES ($1, $2, 10000, true)',
    [TENANT, ACCOUNT],
  );

  let origin = '';
  const carrier = new MockTwilioCarrier({
    targetOrigin: () => origin,
    accounts: [
      { friendlyName: 'Tenant account', numbers: [{ phoneNumber: TWILIO_NUMBER, friendlyName: 'Main line' }] },
      { friendlyName: 'Service account', numbers: [{ phoneNumber: SERVICE_NUMBER }] },
    ],
  });
  const [tenantAccount, serviceAccount] = [...carrier.accounts.values()] as [MockTwilioAccount, MockTwilioAccount];
  await carrier.start();
  setTwilioTransportForTests(carrier.fetch);

  const keyring = `e2e1:${randomBytes(32).toString('base64')}`;
  const sealer = new CredentialSealer(new EnvKeyringWrapper(keyring, 'e2e1'));
  const credentials = new TelephonyCredentialService({
    repo: telephonyCredentialRepository, tenants: tenantRepository, sealer, numbers: phoneNumberRepository, fetchImpl: carrier.fetch,
  });
  setTelephonyCredentialServiceForTests(credentials);
  const created = await credentials.create({
    tenantId: TENANT, provider: 'twilio', label: 'Own Twilio', adminId: ADMIN,
    fields: { account_sid: tenantAccount.sid, auth_token: tenantAccount.authToken },
  });
  if (!created.ok) throw new Error(`credential create refused: ${JSON.stringify(created)}`);
  const synced = await credentials.syncNumbers(created.value.id, ADMIN);
  if (!synced.ok) throw new Error(`number sync refused: ${JSON.stringify(synced)}`);
  if (synced.value.sync.added.join() !== TWILIO_NUMBER) throw new Error(`number sync took the wrong numbers: ${JSON.stringify(synced.value.sync)}`);
  const numberId = (await pool.query<{ id: string }>('SELECT id FROM phone_numbers WHERE phone_number = $1', [TWILIO_NUMBER])).rows[0]!.id;

  // The service's own Twilio number: a `phone_numbers` row on the carrier with no credential,
  // assigned to the tenant (as a super-admin adds one by hand).
  const providerId = (await pool.query<{ id: string }>(`SELECT id FROM telephony_providers WHERE name = 'twilio'`)).rows[0]!.id;
  const serviceNumberId = (await pool.query<{ id: string }>(
    'INSERT INTO phone_numbers (phone_number, provider_id) VALUES ($1, $2) RETURNING id', [SERVICE_NUMBER, providerId])).rows[0]!.id;
  await pool.query('INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id, assigned_by) VALUES ($1, $2, $3)', [TENANT, serviceNumberId, ADMIN]);

  resetVoiceEngineForTests();
  await resetAgencyRuntimeForTests();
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
    app, origin, bridge, carrier, tenantAccount, serviceAccount, credentials,
    credentialId: created.value.id, numberId, serviceNumberId,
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

export async function waitFor<T>(
  what: string,
  probe: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 20_000,
  explain?: () => Promise<string> | string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${explain ? `: ${await explain()}` : ''}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
