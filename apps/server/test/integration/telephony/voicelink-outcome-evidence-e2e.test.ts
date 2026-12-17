import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the carrier said, kept on the call, and a switched-off phone kept apart from busy and no
 * answer (0102, docs/decisions.md SO1–SO3). A campaign on the tenant's own VoiceLink login dials
 * one contact through the real server, bridge and routes; the mock carrier posts the terminal
 * webhook a script names (`voicelink-tenant-rig.ts` says what is real).
 *
 *  (a) a busy call keeps the carrier's cause and SIP code on its row: before 0102 only an
 *      unanswered `failed` kept any (in `error_message`), so a Busy row could not say what the
 *      carrier sent;
 *  (b) so does a no-answer call, and a bare SIP 480 with cause 19 stays `no_answer`;
 *  (c) a call the carrier says is to a switched-off phone (cause 20 with SIP 480) settles
 *      `unreachable` on the row and the attempt, and the contact is routed by the outcome's own
 *      default retry rule (SO2: 120 minutes, two calls in all), not busy's 15-minute one.
 */

const { env } = vi.hoisted(() => {
  const e = {
    FF_AGENCY_DIALER: 'true',
    VOICELINK_WEBHOOK_BASE_URL: 'https://agency.test/api/v1/webhooks/voicelink',
    VOICELINK_USERNAME: 'mock-vl-user',
    VOICELINK_PASSWORD: 'mock-vl-password',
    VOICELINK_LOGIN_TIMEOUT_MS: '3000',
    VOICELINK_ADD_LEAD_TIMEOUT_MS: '3000',
    MAX_CONCURRENT_CALLS: '100000',
    RATE_LIMIT_WEBHOOK_MAX: '1000000',
    RATE_LIMIT_CARRIER_MEDIA_MAX: '1000000',
    LOG_LEVEL: 'warn',
  };
  Object.assign(process.env, e);
  return { env: e };
});

import { WEBRTC_NON_TERMINAL_STATUSES, type WebRtcCallStatus } from '@magick-agency/db/models/agency-call.model';
import { getTestPool } from '../../../../../packages/db/test/helpers/test-db.js';
import { AGENCY_UNANSWERED_RETRY_DEFAULTS } from '@magick-agency/contracts/agency';
import { carrierScripts } from '../../mocks/voicelink/index.js';
import { attemptOf, joinAgent, waitFor, type Station } from './plivo-rig.js';
import {
  VOICELINK_TENANT_E2E_ENV, closeVoicelinkTenantDb, initVoicelinkTenantDb, startVoicelinkTenantRig, voicelinkCampaign,
  type VoicelinkTenantRig,
} from './voicelink-tenant-rig.js';

/** Settled: any status but the live ones (`WEBRTC_NON_TERMINAL_STATUSES`), so a new terminal status is covered. */
const isTerminal = (status: string): boolean => !WEBRTC_NON_TERMINAL_STATUSES.includes(status as WebRtcCallStatus);

let rig: VoicelinkTenantRig | null = null;
const stations: Station[] = [];

beforeAll(() => {
  expect(env).toEqual(VOICELINK_TENANT_E2E_ENV);
  initVoicelinkTenantDb();
});
beforeEach(async () => { rig = await startVoicelinkTenantRig(); });
afterEach(async () => {
  for (const s of stations.splice(0)) await s.close();
  await rig?.carrier.settled();
  await rig?.stop();
  rig = null;
  vi.restoreAllMocks();
});
afterAll(closeVoicelinkTenantDb);

interface EvidenceRow {
  status: string;
  error_message: string | null;
  carrier_hangup_cause: string | null;
  carrier_sip_code: string | null;
}

/** Dial one contact with `script` on the carrier, and read back its terminal call row and attempt. */
async function dialWith(script: carrierScripts.ScriptedOutcome, opts: { retryPolicy?: Record<string, unknown> } = {}) {
  const r = rig!;
  r.carrier.setScript(() => script.script);
  const { campaignId, contactId } = await voicelinkCampaign(r);
  if (opts.retryPolicy) {
    await getTestPool().query('UPDATE agency_campaigns SET retry_policy = $2 WHERE id = $1', [campaignId, JSON.stringify(opts.retryPolicy)]);
  }
  stations.push(await joinAgent(r, campaignId));
  await r.carrier.waitForCalls(1);
  await r.carrier.settled();
  const callId = await waitFor('the attempt placed', async () => (await attemptOf(campaignId))?.webrtc_call_id ?? null);
  const row = await waitFor(`call ${callId} terminal`, async () => {
    const { rows } = await getTestPool().query<EvidenceRow & { ended_at: Date | null }>(
      'SELECT status, error_message, carrier_hangup_cause, carrier_sip_code, ended_at FROM agency_calls WHERE id = $1', [callId]);
    const got = rows[0];
    return got && isTerminal(got.status) && got.ended_at ? got : null;
  }, 20_000);
  const attempt = await waitFor('the attempt ended', async () => {
    const a = await attemptOf(campaignId);
    return a?.state === 'ended' && a.outcome ? a : null;
  });
  return { row, attempt, contactId };
}

describe('the carrier`s cause on every call, and a switched-off phone (0102, SO1)', () => {
  it('(a) a busy call keeps the carrier`s cause and SIP code, and is no error', async () => {
    const { row, attempt } = await dialWith(carrierScripts.busy());
    expect(row).toMatchObject({
      status: 'busy',
      error_message: null,
      carrier_hangup_cause: 'ended|user busy|17 - user busy',
      carrier_sip_code: '486',
    });
    expect(attempt.outcome).toBe('busy');
  }, 60_000);

  it('(b) a no-answer call keeps them too, and a bare 480 with cause 19 stays no answer', async () => {
    const { row, attempt } = await dialWith(carrierScripts.noAnswer());
    expect(row).toMatchObject({
      status: 'no_answer',
      error_message: null,
      carrier_hangup_cause: 'no answer|ended|user alerting, no answer|19 - user alerting, no answer',
      carrier_sip_code: '480',
    });
    expect(attempt.outcome).toBe('no_answer');
  }, 60_000);

  it('(c) a switched-off phone the carrier names is `unreachable`, retried on its own gentle default', async () => {
    const before = Date.now();
    // An empty policy: every outcome falls back to the server's defaults (`DEFAULT_RETRY_POLICY`).
    const { row, attempt, contactId } = await dialWith(carrierScripts.switchedOff(), { retryPolicy: {} });
    expect(row).toMatchObject({
      status: 'unreachable',
      error_message: null,
      carrier_hangup_cause: 'no answer|failed|480 temporarily unavailable|20 - subscriber absent',
      carrier_sip_code: '480',
    });
    expect(attempt.outcome).toBe('unreachable');

    const rule = AGENCY_UNANSWERED_RETRY_DEFAULTS.unreachable;
    expect(rule).toEqual({ delay_minutes: 120, max_attempts: 2 });
    const contact = await waitFor('the contact routed', async () => {
      const { rows } = await getTestPool().query<{ state: string; attempt_count: number; last_outcome: string | null; next_attempt_at: Date | null }>(
        'SELECT state, attempt_count, last_outcome, next_attempt_at FROM agency_contacts WHERE id = $1', [contactId]);
      return rows[0]?.state === 'pending' && rows[0].last_outcome === 'unreachable' ? rows[0] : null;
    });
    // Charged to the customer's ledger (one of two calls used), and due again in 120 minutes:
    // busy's default would have been 15.
    expect(contact.attempt_count).toBe(1);
    const dueInMinutes = (contact.next_attempt_at!.getTime() - before) / 60_000;
    expect(dueInMinutes).toBeGreaterThan(rule.delay_minutes - 1);
    expect(dueInMinutes).toBeLessThan(rule.delay_minutes + 1);
  }, 60_000);
});
