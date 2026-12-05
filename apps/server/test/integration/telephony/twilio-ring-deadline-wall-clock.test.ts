import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The ring deadline on a Twilio call whose callbacks are lost (docs/twilio.md §2.5), end to end on
 * real time: Twilio's `Timeout` (5 s here, `TWILIO_RING_TIMEOUT_SECONDS`, its floor) plus the
 * bridge's 30 s margin, about 35 s of waiting, so this file runs in the wall-clock lane
 * (`vitest.config.integration.ts`). `twilio-rig.ts` says what is real (everything in the call path).
 *
 * Three calls at once, on the tenant's own account:
 *  - the callee never answers and Twilio ends the call `no-answer`, but its terminal callback is
 *    lost: at the deadline the bridge reads the call from Twilio (`GET …/Calls/{sid}.json`) and
 *    settles it `no_answer` as Twilio ended it, sending nothing;
 *  - Twilio ends the call `completed` with no duration (picked up, never put through here) and
 *    every callback after the ring is lost: at the deadline it is settled as its terminal callback
 *    would settle it (`twilioLifecycle.classifyEndedState`): `failed`, not `no_answer`;
 *  - every callback after the ring is lost and Twilio still rings it: at the deadline the call is
 *    ended `no_answer` and hung up by its SID (Twilio ends it `canceled`).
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
    TWILIO_RING_TIMEOUT_SECONDS: '5',
  };
  Object.assign(process.env, e);
  return { env: e };
});

import type { TwilioCallScript } from '../../mocks/twilio/index.js';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  TWILIO_E2E_ENV, attemptOf, callRow, closeTwilioDb, initTwilioDb, joinAgent, startTwilioRig, twilioCampaign, waitFor,
  type Station, type TwilioRig,
} from './twilio-rig.js';

const LOST_TERMINAL = '+919812345601';
const STILL_RINGING = '+919812345602';
const LOST_COMPLETED = '+919812345603';

/** The terminal error a row was written with (`callRow` does not read it). */
async function errorOf(id: string): Promise<{ error_code: string | null; error_message: string | null } | undefined> {
  const { rows } = await getTestPool().query<{ error_code: string | null; error_message: string | null }>(
    'SELECT error_code, error_message FROM agency_calls WHERE id = $1', [id]);
  return rows[0];
}

let rig: TwilioRig | null = null;
const stations: Station[] = [];

beforeAll(() => {
  expect(env).toEqual({ ...TWILIO_E2E_ENV, TWILIO_RING_TIMEOUT_SECONDS: '5' });
  initTwilioDb();
});
beforeEach(async () => { rig = await startTwilioRig(); });
afterEach(async () => {
  for (const s of stations.splice(0)) await s.close();
  await rig?.carrier.settled();
  await rig?.stop();
  rig = null;
});
afterAll(closeTwilioDb);

describe('a Twilio call whose callbacks are lost is ended soon after its ring timeout', () => {
  it('a lost terminal is settled as Twilio`s callback would settle it, nothing sent; a call still ringing is hung up by its SID', async () => {
    const r = rig!;
    r.carrier.setScript((dial): TwilioCallScript => {
      if (dial.To === LOST_TERMINAL) {
        return {
          name: 'no answer, its terminal callback lost',
          steps: [{ do: 'ring' }, { do: 'wait', ms: 5_000 }, { do: 'hangup', status: 'no-answer', callback: false }],
        };
      }
      if (dial.To === LOST_COMPLETED) {
        return {
          name: 'completed with no duration, its terminal callback lost',
          steps: [{ do: 'ring' }, { do: 'wait', ms: 5_000 }, { do: 'hangup', status: 'completed', callback: false }],
        };
      }
      return {
        name: 'rings on, every callback after the ring lost',
        steps: [{ do: 'ring' }, { do: 'waitForEnd', timeoutMs: 60_000 }],
      };
    });
    const lost = await twilioCampaign(r, { destination: LOST_TERMINAL });
    const ringing = await twilioCampaign(r, { destination: STILL_RINGING });
    const completed = await twilioCampaign(r, { destination: LOST_COMPLETED });
    stations.push(
      await joinAgent(r, lost.campaignId), await joinAgent(r, ringing.campaignId), await joinAgent(r, completed.campaignId),
    );
    await r.carrier.waitForCalls(3);
    const startedAt = Date.now();
    const lostCall = r.carrier.callOrder.find((c) => c.request.To === LOST_TERMINAL)!;
    const ringingCall = r.carrier.callOrder.find((c) => c.request.To === STILL_RINGING)!;
    const completedCall = r.carrier.callOrder.find((c) => c.request.To === LOST_COMPLETED)!;
    expect(r.carrier.requestsTo('create_call').map((q) => q.body['Timeout'])).toEqual(['5', '5', '5']);

    // Held past Twilio's own timeout: the deadline is 5 + 30 s.
    await waitFor('Twilio ended the first call', () => lostCall.ended, 15_000);
    await waitFor('Twilio ended the third call', () => completedCall.ended, 15_000);
    expect((await callRow(lostCall.callId))?.ended_at).toBeNull();
    expect((await callRow(ringingCall.callId))?.ended_at).toBeNull();
    expect((await callRow(completedCall.callId))?.ended_at).toBeNull();

    const lostRow = await waitFor('the lost terminal settled', async () => {
      const row = await callRow(lostCall.callId);
      return row?.ended_at ? row : null;
    }, 45_000);
    const ringingRow = await waitFor('the ringing call ended', async () => {
      const row = await callRow(ringingCall.callId);
      return row?.ended_at ? row : null;
    }, 10_000);
    const completedRow = await waitFor('the lost completed settled', async () => {
      const row = await callRow(completedCall.callId);
      return row?.ended_at ? row : null;
    }, 10_000);
    expect(Date.now() - startedAt).toBeGreaterThan(25_000);
    await r.carrier.settled();

    // As Twilio's terminal callbacks would have settled them (`classifyTwilioOutcome`).
    expect(lostRow).toMatchObject({ status: 'no_answer', outcome: 'no_answer', answered_at: null });
    expect(await errorOf(lostCall.callId)).toEqual({ error_code: null, error_message: null });
    expect(completedRow).toMatchObject({ status: 'failed', outcome: 'completed', answered_at: null });
    expect(await errorOf(completedCall.callId)).toEqual({ error_code: 'TELEPHONY_ERROR', error_message: 'completed' });
    // So its attempt is a `failed` one, never on the no-answer retries.
    await waitFor('the completed call`s attempt settled', async () => (await attemptOf(completed.campaignId))?.outcome === 'failed', 10_000);
    expect(r.carrier.requestsTo('get_call').map((q) => q.id))
      .toEqual(expect.arrayContaining([lostCall.sid, ringingCall.sid, completedCall.sid]));
    expect(r.carrier.requestsTo('update_call').map((q) => [q.id, q.body['Status']])).toEqual([[ringingCall.sid, 'completed']]);
    expect(ringingRow).toMatchObject({ status: 'no_answer', outcome: 'ring_deadline_passed', answered_at: null });
    expect(ringingCall.status).toBe('canceled');
    expect(lostCall.statusCallbackSequence).toEqual(['ringing']);
    expect(completedCall.statusCallbackSequence).toEqual(['ringing']);
    expect(r.bridge.getActiveCount()).toBe(0);
  }, 90_000);
});
