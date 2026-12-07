import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Answering-machine detection on a tenant's own Twilio account, end to end (docs/predictive.md
 * stage 8, docs/twilio.md TW11 amended): the pacing loop dials a power campaign with
 * `machine_detection` on through the real bridge and `TwilioAdapter`; the mock Twilio carrier holds
 * the answer callback for its verdict (synchronous AMD) and sends it as `AnsweredBy`.
 * `twilio-rig.ts` says what is real.
 *
 *  (a) a machine (`machine_start`): the create-call asked for `MachineDetection=Enable` with a
 *      4 s timeout and no `AsyncAmd`; the answer is the hangup TwiML; the attempt is `machine`,
 *      never answered, bridged or abandoned; the reserved agent is back to available;
 *  (b) `unknown` (the timeout reached) is a person: answered and put through, never dropped.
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

import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { TWILIO_HANGUP_TWIML } from '../../../src/telephony/twilio/twilio.adapter.js';
import { agencyAbandonmentRepository } from '../../../src/db/repositories/agency.repository.js';
import type { TwilioCall } from '../../mocks/twilio/index.js';
import {
  TWILIO_E2E_ENV, attemptOf, callRow, closeTwilioDb, initTwilioDb, joinAgent, startTwilioRig, twilioCampaign, waitFor,
  type Station, type TwilioRig,
} from './twilio-rig.js';

let rig: TwilioRig | null = null;
let station: Station | null = null;

beforeAll(() => {
  expect(env).toEqual(TWILIO_E2E_ENV);
  initTwilioDb();
});
beforeEach(async () => { rig = await startTwilioRig(); });
afterEach(async () => {
  await station?.close();
  station = null;
  await rig?.carrier.settled();
  await rig?.stop();
  rig = null;
  vi.restoreAllMocks();
});
afterAll(closeTwilioDb);

async function placed(r: TwilioRig, campaignId: string): Promise<{ call: TwilioCall; attemptId: string; callId: string }> {
  const call = await waitFor('the dial reached the carrier', () => r.carrier.callOrder[0]);
  const attempt = await waitFor('the attempt', async () => {
    const a = await attemptOf(campaignId);
    return a?.webrtc_call_id ? a : null;
  });
  return { call, attemptId: attempt.id, callId: call.callId };
}

async function attemptFacts(attemptId: string) {
  const { rows } = await getTestPool().query<Record<string, unknown>>(
    `SELECT a.state, a.outcome, a.answered_at, a.bridged_at, a.abandon_reason, c.state AS contact_state, c.attempt_count
       FROM agency_call_attempts a JOIN agency_contacts c ON c.id = a.contact_id WHERE a.id = $1`, [attemptId]);
  return rows[0]!;
}

describe('answering-machine detection on the tenant`s own Twilio account', () => {
  it('(a) a machine: the hangup TwiML at the verdict, `machine`, the agent released, never answered or abandoned', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({ name: 'machine', steps: [{ do: 'ring' }, { do: 'answer', machine: 'machine_start' }] }));
    const { campaignId } = await twilioCampaign(r, { over: { machine_detection: true } });
    station = await joinAgent(r, campaignId);
    const { call, attemptId, callId } = await placed(r, campaignId);

    // The create-call's form as the mock read it.
    const params = call.request.params;
    expect(params['MachineDetection']).toBe('Enable');
    expect(params['MachineDetectionTimeout']).toBe('4');
    expect(params['AsyncAmd']).toBeUndefined();

    const facts = await waitFor('the attempt settled', async () => {
      const f = await attemptFacts(attemptId);
      return f['state'] === 'ended' && f['contact_state'] !== 'in_flight' ? f : null;
    });
    await r.carrier.settled();
    expect(call.errors).toEqual([]);
    expect(call.callbacks.find((c) => c.to === 'answer')).toMatchObject({ status: 200, body: TWILIO_HANGUP_TWIML });
    expect(call.streamUrl).toBeNull();
    expect(facts).toMatchObject({
      outcome: 'machine', answered_at: null, bridged_at: null, abandon_reason: null, contact_state: 'pending', attempt_count: 1,
    });
    expect(await callRow(callId)).toMatchObject({ status: 'completed', outcome: 'machine', answered_at: null });
    await waitFor('the agent back to available', async () => (await getAgencyRuntime()!.agents.get(station!.sessionId))?.state === 'available');
    expect(station!.frames.some((f) => f['event'] === 'bridged')).toBe(false);
    expect((await agencyAbandonmentRepository.window24h()).filter((w) => w.campaign_id === campaignId)).toEqual([]);
  });

  it('(b) `unknown` (the timeout reached) is a person: answered and put through', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({
      name: 'unknown',
      steps: [
        { do: 'ring' },
        { do: 'answer', machine: 'unknown' },
        { do: 'connect' },
        { do: 'start' },
        { do: 'media', pattern: Array.from({ length: 10 }, () => true) },
        { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 20_000 },
      ],
    }));
    const { campaignId } = await twilioCampaign(r, { over: { machine_detection: true } });
    station = await joinAgent(r, campaignId);
    const { call, attemptId } = await placed(r, campaignId);
    await waitFor('the bridge', async () => (await attemptFacts(attemptId))['bridged_at'] !== null);
    expect(call.callbacks.find((c) => c.to === 'answer')!.body).toContain('<Stream');
    expect(await getAgencyRuntime()!.dialer.hangupAttempt(attemptId)).toBe(true);
    const facts = await waitFor('the attempt ended', async () => {
      const f = await attemptFacts(attemptId);
      return f['state'] === 'ended' ? f : null;
    });
    expect(facts['outcome']).toBe('connected');
  });
});
