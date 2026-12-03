import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Live call listening on Twilio (docs/listening.md §4, docs/twilio.md §2.4), through the whole
 * server against the mock Twilio carrier (`twilio-rig.ts`): the customer's leg is Twilio's μ-law
 * stream (the tap transcodes it with its own codec, as Plivo's) and the agent's leg `pcm16`, which
 * it encodes. An outbound dialler call, on a tenant's own Twilio account and on the service's own:
 * both legs reach the listener tagged, as 161-byte messages, and the call's end ends the listen.
 * Inbound calls on Twilio are TW-E's.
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
const fb = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: fb.verifyIdToken }));

import { randomUUID } from 'node:crypto';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { closedRow, openListener, type ListenClient } from '../../helpers/listen-client.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import {
  ACCOUNT, TENANT, TWILIO_E2E_ENV, closeTwilioDb, initTwilioDb, joinAgent, startTwilioRig, twilioCampaign, waitFor,
  type TwilioRig,
} from './twilio-rig.js';

const pool = () => getTestPool();

interface User { id: string; uid: string }

async function supervisorUser(): Promise<User> {
  const id = randomUUID();
  const uid = `fb-sup-${id.slice(0, 8)}`;
  await pool().query('INSERT INTO users (id, firebase_uid, email) VALUES ($1, $2, $3)', [id, uid, `${uid}@example.test`]);
  await pool().query(`INSERT INTO memberships (user_id, tenant_id, account_id, role) VALUES ($1, $2, $3, 'account_admin')`, [id, TENANT, ACCOUNT]);
  return { id, uid };
}

async function listenFlagOn(): Promise<void> {
  await pool().query(`INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $2, 'Main', 'main') ON CONFLICT (id) DO NOTHING`, [ACCOUNT, TENANT]);
  await pool().query(
    `INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value)
     VALUES ('agency_live_listen_enabled', 'account', $1, $2, 'true'::jsonb)`, [TENANT, ACCOUNT]);
  await getFeatureFlagService().invalidate({ tenantId: TENANT });
}

function http(who: User, method: 'GET' | 'POST', url: string) {
  return rig!.app.inject({ method, url, headers: { authorization: `Bearer tok:${who.uid}`, 'x-tenant-id': TENANT, 'x-account-id': ACCOUNT } });
}

async function listen(who: User, callId: string): Promise<ListenClient> {
  const res = await http(who, 'POST', `/proxy/agency/live-calls/${callId}/listen`);
  expect(res.statusCode, res.body).toBe(201);
  const l = openListener(rig!.origin, res.json() as { listen_id: string; ws_url: string });
  await waitFor('ready', () => l.frames.some((f) => f['event'] === 'ready'));
  return l;
}

let rig: TwilioRig | null = null;
let supervisor: User;

beforeAll(() => {
  expect(env).toEqual(TWILIO_E2E_ENV);
  initTwilioDb();
  fb.verifyIdToken.mockImplementation(async (token: string) => {
    if (!token.startsWith('tok:')) throw new Error('bad token');
    const uid = token.slice(4);
    return { uid, email: `${uid}@example.test`, email_verified: true };
  });
});
afterAll(closeTwilioDb);

describe('listening on Twilio: an outbound dialler call', () => {
  let hangUp = false;
  beforeEach(async () => {
    hangUp = false;
    rig = await startTwilioRig();
    await listenFlagOn();
    supervisor = await supervisorUser();
  });
  afterEach(async () => {
    hangUp = true;
    await rig?.carrier.settled();
    await rig?.stop();
    rig = null;
  });

  it.each(['tenant', 'service'] as const)('on the %s account: the μ-law customer and the pcm16 agent reach the listener as tagged frames; the call`s end ends the listen', async (account) => {
    const r = rig!;
    r.carrier.setScript(() => ({
      name: 'listen-outbound',
      steps: [
        { do: 'ring' },
        { do: 'answer' },
        { do: 'connect' },
        { do: 'start' },
        { do: 'mediaBackground', pattern: Array.from({ length: 50 }, (_, i) => i % 2 === 0) },
        { do: 'waitFor', until: (c) => hangUp || c.hungUpByApi, what: 'the test to hang up', timeoutMs: 60_000 },
        { do: 'hangup', status: 'completed' },
      ],
    }));
    const { campaignId } = await twilioCampaign(r, { account });
    const station = await joinAgent(r, campaignId);
    const attempt = await waitFor('bridged', async () => {
      const { rows } = await pool().query<{ id: string; webrtc_call_id: string | null; state: string }>(
        'SELECT id, webrtc_call_id, state FROM agency_call_attempts WHERE campaign_id = $1', [campaignId]);
      return rows[0]?.state === 'bridged' && rows[0].webrtc_call_id ? rows[0] : null;
    }, 30_000);
    const row = (await http(supervisor, 'GET', '/proxy/agency/live-calls')).json().calls[0];
    expect(row).toMatchObject({ call_id: attempt.webrtc_call_id, origin: 'campaign', correlation_id: attempt.id, listenable: true });
    const l = await listen(supervisor, attempt.webrtc_call_id!);
    const talker = setInterval(() => station.talk(1), 20);
    try {
      await waitFor('both legs', () => l.legs.customer >= 10 && l.legs.agent >= 10, 15_000, () => JSON.stringify(l.legs));
    } finally {
      clearInterval(talker);
    }
    expect(l.legs.odd).toBe(0);
    hangUp = true;
    await waitFor('the listen ended', () => l.closed);
    expect(l.closed?.code).toBe(1000);
    expect(l.frames.at(-1)).toEqual({ event: 'ended', reason: 'call_ended' });
    const session = await closedRow(pool(), { callId: attempt.webrtc_call_id! });
    expect(session).toMatchObject({ origin: 'campaign', correlation_id: attempt.id, end_reason: 'call_ended' });
    await station.close();
  }, 60_000);
});
