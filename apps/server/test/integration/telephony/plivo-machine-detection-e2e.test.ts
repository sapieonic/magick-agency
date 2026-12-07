import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Answering-machine detection on a tenant's own Plivo account, end to end (docs/predictive.md
 * stage 8): the pacing loop dials a power campaign with `machine_detection` on through the real
 * bridge and `PlivoAdapter`; the mock Plivo carrier answers with its verdict on the answer
 * callback (synchronous detection). `plivo-rig.ts` says what is real (everything in the call path).
 *
 *  (a) a machine: the create-call asked for detection (`machine_detection=true`, 4000 ms, no
 *      `machine_detection_url`); the answer callback is answered with the hangup XML and the call
 *      is hung up by its id; the attempt is `machine`, never answered, bridged or abandoned; the
 *      reserved agent is back to available with nothing to write up; the contact is retried on
 *      the customer's ledger (two hours) with its automatic outcome; the guardrail's window and
 *      the brake's counts hold no answer and no abandon; the campaign keeps running;
 *  (b) a person (`Machine=false`): answered and bridged as any call;
 *  (c) a verdict on a call that never asked for detection is not acted on;
 *  (d) a campaign without the check sends no detection.
 */

const { env } = vi.hoisted(() => {
  const e = {
    FF_AGENCY_DIALER: 'true',
    PLIVO_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/plivo',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    PLIVO_REQUEST_TIMEOUT_MS: '3000',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    LOG_LEVEL: 'warn',
  };
  Object.assign(process.env, e);
  return { env: e };
});

import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { getAgencyRuntime } from '../../../src/bootstrap/agency.js';
import { PLIVO_HANGUP_XML } from '../../../src/telephony/plivo/plivo.adapter.js';
import { agencyAbandonmentRepository } from '../../../src/db/repositories/agency.repository.js';
import { agencyPredictiveBrakeRepository } from '../../../src/db/repositories/agency/predictive-brake.repository.js';
import type { PlivoCall } from '../../mocks/plivo/index.js';
import {
  PLIVO_E2E_ENV, attemptOf, callRow, campaignRow, closePlivoDb, initPlivoDb, joinAgent, plivoCampaign,
  startPlivoRig, waitFor, type PlivoRig, type Station,
} from './plivo-rig.js';

let rig: PlivoRig | null = null;
let station: Station | null = null;

beforeAll(() => {
  expect(env).toEqual(PLIVO_E2E_ENV);
  initPlivoDb();
});
beforeEach(async () => { rig = await startPlivoRig(); });
afterEach(async () => {
  await station?.close();
  station = null;
  await rig?.carrier.settled();
  await rig?.stop();
  rig = null;
  vi.restoreAllMocks();
});
afterAll(closePlivoDb);

async function placed(r: PlivoRig, campaignId: string): Promise<{ call: PlivoCall; attemptId: string; callId: string }> {
  const call = await waitFor('the dial reached the carrier', () => r.carrier.callOrder[0]);
  const attempt = await waitFor('the attempt', async () => {
    const a = await attemptOf(campaignId);
    return a?.webrtc_call_id ? a : null;
  });
  return { call, attemptId: attempt.id, callId: call.callId };
}

async function attemptFacts(attemptId: string) {
  const { rows } = await getTestPool().query<Record<string, unknown>>(
    `SELECT a.state, a.outcome, a.answered_at, a.bridged_at, a.abandon_reason, a.auto_disposition_code,
            c.state AS contact_state, c.attempt_count, c.our_fault_attempts,
            EXTRACT(EPOCH FROM (c.next_attempt_at - now())) / 60 AS wait_min
       FROM agency_call_attempts a JOIN agency_contacts c ON c.id = a.contact_id WHERE a.id = $1`, [attemptId]);
  return rows[0]!;
}

const CATALOG = JSON.stringify([{ code: 'retry_later', label: 'Retry later' }]);

describe('answering-machine detection on the tenant`s own Plivo account', () => {
  it('(a) a machine: hung up at the verdict, `machine`, the agent released, never answered or abandoned', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({
      name: 'machine',
      steps: [
        { do: 'ring' },
        { do: 'answer', machine: true },
        { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 20_000 },
      ],
    }));
    const { campaignId } = await plivoCampaign(r, '+919812345678', {
      machine_detection: true,
      disposition_catalog: CATALOG,
      outcome_dispositions: JSON.stringify({ machine: 'retry_later' }),
      // The customer's ledger by the default machine rule: NO_RETRY names no `machine`.
    });
    station = await joinAgent(r, campaignId);
    const { call, attemptId, callId } = await placed(r, campaignId);

    // The dial asked for synchronous detection, at most four seconds.
    const [dial] = r.carrier.requestsTo('create_call');
    expect(dial!.body).toMatchObject({ machine_detection: 'true', machine_detection_time: 4000 });
    expect(dial!.body).not.toHaveProperty('machine_detection_url');

    await r.carrier.settled();
    // The answer callback carried the verdict and was answered with the hangup XML; the call
    // was hung up by the id it named.
    expect(call.errors).toEqual([]);
    expect(call.callbacks.find((c) => c.to === 'answer')).toMatchObject({ status: 200, body: PLIVO_HANGUP_XML });
    expect(call.hungUpByApi).toBe(true);
    expect(call.streamUrl).toBeNull();

    const facts = await waitFor('the attempt settled', async () => {
      const f = await attemptFacts(attemptId);
      return f['state'] === 'ended' && f['contact_state'] !== 'in_flight' && f['auto_disposition_code'] !== null ? f : null;
    });
    expect(facts).toMatchObject({
      outcome: 'machine', answered_at: null, bridged_at: null, abandon_reason: null,
      auto_disposition_code: 'retry_later', contact_state: 'pending', attempt_count: 1, our_fault_attempts: 0,
    });
    expect(Number(facts['wait_min'])).toBeGreaterThan(115);
    const row = await callRow(callId);
    expect(row).toMatchObject({ status: 'completed', outcome: 'machine', answered_at: null });

    // The agent reserved for the dial is back in the pool, with nothing owed.
    const runtime = getAgencyRuntime()!;
    await waitFor('the agent back to available', async () => (await runtime.agents.get(station!.sessionId))?.state === 'available');
    expect(station!.frames.some((f) => f['event'] === 'bridged')).toBe(false);
    const released = station!.frames.filter((f) => f['event'] === 'released');
    expect(released.length).toBeGreaterThan(0);
    for (const f of released) expect(f['requires_disposition']).toBe(false);

    // Not answered, not abandoned: the guardrail's window and the brake's counts hold nothing.
    expect((await agencyAbandonmentRepository.window24h()).filter((w) => w.campaign_id === campaignId)).toEqual([]);
    const brake = await agencyPredictiveBrakeRepository.counts([{ id: campaignId, timezone: null }]);
    expect(brake.get(campaignId)).toEqual({ today: { answered: 0, abandoned: 0 }, lastMinute: { answered: 0, abandoned: 0 } });
    expect((await campaignRow(campaignId)).status).toBe('running');
  });

  it('(b) a person: answered and put through to the agent as any call', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({
      name: 'person',
      steps: [
        { do: 'ring' },
        { do: 'answer', machine: false },
        { do: 'connect' },
        { do: 'start' },
        { do: 'media', pattern: Array.from({ length: 10 }, () => true) },
        { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 20_000 },
      ],
    }));
    const { campaignId } = await plivoCampaign(r, '+919812345678', { machine_detection: true });
    station = await joinAgent(r, campaignId);
    const { call, attemptId } = await placed(r, campaignId);
    await waitFor('the bridge', async () => (await attemptFacts(attemptId))['bridged_at'] !== null);
    expect(call.callbacks.find((c) => c.to === 'answer')!.body).toContain('<Stream');
    expect(await getAgencyRuntime()!.dialer.hangupAttempt(attemptId)).toBe(true);
    await r.carrier.settled();
    const facts = await waitFor('the attempt ended', async () => {
      const f = await attemptFacts(attemptId);
      return f['state'] === 'ended' ? f : null;
    });
    expect(facts['outcome']).toBe('connected');
    expect(facts['answered_at']).not.toBeNull();
  });

  it('(c) a machine verdict on a call that never asked for detection changes nothing: answered as any call', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({
      name: 'unasked verdict',
      steps: [
        { do: 'ring' },
        { do: 'answer', machine: true },
        { do: 'connect' },
        { do: 'start' },
        { do: 'media', pattern: Array.from({ length: 10 }, () => true) },
        { do: 'waitFor', until: (c) => c.hungUpByApi, what: 'our REST hangup', timeoutMs: 20_000 },
      ],
    }));
    const { campaignId } = await plivoCampaign(r);
    station = await joinAgent(r, campaignId);
    const { call, attemptId } = await placed(r, campaignId);
    await waitFor('the bridge', async () => (await attemptFacts(attemptId))['bridged_at'] !== null);
    expect(call.callbacks.find((c) => c.to === 'answer')!.body).toContain('<Stream');
    expect(await getAgencyRuntime()!.dialer.hangupAttempt(attemptId)).toBe(true);
    await r.carrier.settled();
    const facts = await waitFor('the attempt ended', async () => {
      const f = await attemptFacts(attemptId);
      return f['state'] === 'ended' ? f : null;
    });
    expect(facts['outcome']).toBe('connected');
  });

  it('(d) a campaign without the check sends no detection', async () => {
    const r = rig!;
    r.carrier.setScript(() => ({ name: 'rings out', steps: [{ do: 'ring' }, { do: 'hangup', status: 'no-answer' }] }));
    const { campaignId } = await plivoCampaign(r);
    station = await joinAgent(r, campaignId);
    await placed(r, campaignId);
    await r.carrier.settled();
    const [dial] = r.carrier.requestsTo('create_call');
    expect(Object.keys(dial!.body as Record<string, unknown>).filter((k) => k.startsWith('machine_detection'))).toEqual([]);
  });
});
