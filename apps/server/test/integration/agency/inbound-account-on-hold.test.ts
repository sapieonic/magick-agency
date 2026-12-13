import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePool, initDbPool } from '@magick-agency/db';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS, insertTenant } from '../setup/factories.js';
import { writeTtsFile } from '../../../src/tts/tts-file-cache.js';
import { parseInboundRouteCreate } from '../../../src/agency/inbound/route-config.js';
import { AgencyInboundCallRouter } from '../../../src/agency/inbound/inbound-call-router.js';
import { agencyInboundRouteRepository, type AgencyInboundCallRecord } from '../../../src/db/repositories/agency.repository.js';
import { resetTenantAccessGate, setTenantAccessGate } from '../../../src/seams/tenant-access-gate.js';
import type { InboundCallArrival } from '../../../src/seams/inbound-call-router.js';
import type { WebRtcInboundAcceptance } from '../../../src/core/webrtc-bridge-manager.js';

/**
 * Inbound to a tenant whose account is on hold (docs/tenant-access.md TA9) on real Postgres, the
 * bridge faked and the tenant access gate set through its seam: the caller hears the on-hold
 * message (`on_hold`: try again later), spoken by the carrier (no stream, no queue, no voicemail), and the call ends `closed`
 * with a Missed row whose `closed_cause` is `account_on_hold`. The hold is checked before every
 * other closed cause, in both branches of the answer: a caller with no account (the tenant
 * default, which would otherwise be `no_route`) and a route of an account (open, out of hours with
 * a voicemail action, or with an inactive credential). Another tenant's gate reading does not
 * touch this one, and with the hold lifted the same route answers as before.
 *
 * Mutation-checked (docs/tenant-access.md §9.7): dropping the inbound check from `decide` turns these red.
 */

const X = DEFAULTS.tenantId;
const XA = DEFAULTS.accountId;
const CALLER = '+447700900123';
const pool = () => getTestPool();

let plivoId: string;
let cred: string;
let seq = 0;

async function linkedNumber(): Promise<{ id: string; e164: string }> {
  const e164 = `+1415558${String(1000 + ++seq).padStart(4, '0')}`;
  const { rows } = await pool().query<{ id: string }>(
    `INSERT INTO phone_numbers (phone_number, provider_id, telephony_credential_id, status, inbound_linked_at)
     VALUES ($1, $2, $3, 'active', now()) RETURNING id`,
    [e164, plivoId, cred]);
  await pool().query('INSERT INTO tenant_phone_assignments (tenant_id, phone_number_id) VALUES ($1, $2)', [X, rows[0]!.id]);
  return { id: rows[0]!.id, e164 };
}

async function clip(): Promise<string> {
  const hash = randomBytes(20).toString('hex');
  writeTtsFile(hash, Buffer.alloc(1600), 8000, 1);
  const { rows } = await pool().query<{ id: string }>(
    `INSERT INTO audio_files (tenant_id, account_id, name, slug, original_filename, content_type, size_bytes, s3_key,
                              pcm_audio_hash, pcm_sample_rate, pcm_channels)
     VALUES ($1, $2, $3, $3, 'clip.wav', 'audio/wav', 1, $4, $5, 8000, 1) RETURNING id`,
    [X, XA, `clip-${hash.slice(0, 8)}`, `audio/${hash}.wav`, hash]);
  return rows[0]!.id;
}

const ALWAYS = [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, start: '00:00', end: '24:00' }));

/** A route of the account answering a fresh linked number, open always, with a recording in every message slot. */
async function routedNumber(o: Record<string, unknown> = {}): Promise<string> {
  const n = await linkedNumber();
  const clips = { greeting: await clip(), callback: await clip(), closed: await clip(), busy: await clip() };
  const parsed = parseInboundRouteCreate({ name: `Route ${++seq}`, timezone: 'UTC', weekly_hours: ALWAYS, clips, ...o });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const created = await agencyInboundRouteRepository.create({ tenantId: X, accountId: XA, createdBy: null, config: parsed.config });
  if (!created.ok) throw new Error(created.reason);
  const attached = await agencyInboundRouteRepository.attachNumber({ tenantId: X, accountId: XA, routeId: created.route.id, phoneNumberId: n.id, attachedBy: null });
  if (!attached.ok) throw new Error(attached.reason);
  return n.e164;
}

const ADMITTED: WebRtcInboundAcceptance = { accepted: true, streamUrl: 'wss://agency.test/stream', maxDurationSeconds: 1800, capacity: 'admitted' };

function harness() {
  const bridge = {
    acceptInboundCall: vi.fn(async (): Promise<WebRtcInboundAcceptance> => ADMITTED),
    playClipSequenceThenHangUp: vi.fn(async (): Promise<'completed'> => 'completed'),
    stopInboundHold: vi.fn(),
    recordInboundAudio: vi.fn(async () => ({ result: 'aborted' as const, pcm16: Buffer.alloc(1600), sampleRate: 8000, seconds: 0.1 })),
    forceEndWithOutcome: vi.fn(async () => undefined),
  };
  const router = new AgencyInboundCallRouter({
    bridge: bridge as never,
    dnc: { check: async () => 'clear', checkEntry: async () => ({ result: 'clear' }) } as never,
    connect: { connector: null, enabled: async () => true, mediaWorkers: 0 },
    // A bucket, so a route whose action is voicemail would take one if the hold let it.
    voicemailStorage: { configured: () => true, upload: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) },
  });
  return { bridge, router };
}

const arrival = (toE164: string, o: Partial<InboundCallArrival> = {}): InboundCallArrival => ({
  credentialId: cred, tenantId: X, provider: 'plivo', credentialStatus: 'active',
  carrierCallId: `CA-${randomUUID()}`, fromE164: CALLER, toE164, ...o,
});

async function spine(carrierCallId: string): Promise<AgencyInboundCallRecord> {
  const { rows } = await pool().query<AgencyInboundCallRecord>('SELECT * FROM agency_inbound_calls WHERE provider_call_id = $1', [carrierCallId]);
  return rows[0]!;
}

/** The gate as the service answers it, with only `held` on hold. */
function holdTenants(...held: string[]): void {
  setTenantAccessGate({
    refusesOutbound: (t) => held.includes(t),
    refusesInbound: (t) => held.includes(t),
    allowsBackground: (t) => !held.includes(t),
  });
}

const MISSED_ON_HOLD = { state: 'ended', outcome: 'closed', follow_up_status: 'open', follow_up_reason: 'closed', closed_cause: 'account_on_hold', voicemail_key: null };

beforeAll(() => {
  initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });
});

beforeEach(async () => {
  await truncateAll();
  plivoId = (await pool().query<{ id: string }>(`INSERT INTO telephony_providers (name, display_name) VALUES ('plivo', 'Plivo') RETURNING id`)).rows[0]!.id;
  await insertTenant({ id: X });
  await pool().query(`INSERT INTO accounts (id, tenant_id, name, slug) VALUES ($1, $2, 'Acct', $3)`, [XA, X, `a-${randomUUID()}`]);
  cred = (await pool().query<{ id: string }>(
    `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'plivo', 'Main', 'MAHHHHHHHHHHHHHHHHHH') RETURNING id`, [X])).rows[0]!.id;
});

afterEach(() => {
  resetTenantAccessGate();
});

afterAll(async () => {
  // 0024's Down refuses while inbound calls exist: leave none for the down → up suites.
  await truncateAll();
  await closePool();
});

describe('inbound to a tenant whose account is on hold (TA9)', () => {
  it('no account (the tenant default): the on-hold message spoken, a Missed row with account_on_hold, not no_route', async () => {
    holdTenants(X);
    const bare = await linkedNumber();
    const { bridge, router } = harness();
    const a = arrival(bare.e164);
    expect(await router.answer(a)).toEqual({ kind: 'spoken', message: 'on_hold' });
    await router.drain();
    expect(await spine(a.carrierCallId)).toMatchObject({ ...MISSED_ON_HOLD, account_id: null });
    expect(bridge.acceptInboundCall).not.toHaveBeenCalled();
  });

  it('an open route of an account: the on-hold message spoken by the carrier, no stream, no queue; its leg ends inbound_closed', async () => {
    holdTenants(X);
    const to = await routedNumber();
    const { bridge, router } = harness();
    const a = arrival(to);
    expect(await router.answer(a)).toEqual({ kind: 'spoken', message: 'on_hold' });
    await router.drain();
    const row = await spine(a.carrierCallId);
    expect(row).toMatchObject({ ...MISSED_ON_HOLD, account_id: XA, queued_at: null, recording_requested: false });
    expect(bridge.acceptInboundCall).not.toHaveBeenCalled();
    expect(bridge.playClipSequenceThenHangUp).not.toHaveBeenCalled();
    const { rows: [leg] } = await pool().query<{ status: string; outcome: string }>('SELECT status, outcome FROM agency_calls WHERE id = $1', [row.webrtc_call_id]);
    expect(leg).toEqual({ status: 'completed', outcome: 'inbound_closed' });
  });

  it('checked before every other closed cause: out of hours with a voicemail action takes no voicemail; an inactive credential is still account_on_hold', async () => {
    holdTenants(X);
    const afterHours = await routedNumber({ weekly_hours: [], after_hours_action: 'voicemail' });
    const overflowVoicemail = await routedNumber({ overflow_action: 'voicemail' });
    const open = await routedNumber();
    const { bridge, router } = harness();
    for (const a of [arrival(afterHours), arrival(overflowVoicemail), arrival(open, { credentialStatus: 'disabled' })]) {
      expect(await router.answer(a)).toEqual({ kind: 'spoken', message: 'on_hold' });
      expect(await spine(a.carrierCallId)).toMatchObject(MISSED_ON_HOLD);
    }
    await router.drain();
    expect(bridge.acceptInboundCall).not.toHaveBeenCalled();
    expect(bridge.recordInboundAudio).not.toHaveBeenCalled();
  });

  it('another tenant on hold does not touch this one; with no hold the same route answers as before', async () => {
    holdTenants(randomUUID());
    const to = await routedNumber();
    const { router } = harness();
    const a = arrival(to);
    expect(await router.answer(a)).toMatchObject({ kind: 'stream' });
    await router.drain();
    expect(await spine(a.carrierCallId)).toMatchObject({ outcome: 'overflow', closed_cause: null });

    const bare = await linkedNumber();
    const b = arrival(bare.e164);
    expect(await router.answer(b)).toEqual({ kind: 'spoken', message: 'closed' });
    expect(await spine(b.carrierCallId)).toMatchObject({ closed_cause: 'no_route' });
  });
});
