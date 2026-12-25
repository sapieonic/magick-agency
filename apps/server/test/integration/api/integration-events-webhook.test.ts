import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The link's signing secret and MagickVoice's signed events, through the whole stack on real
 * Postgres (docs/integrations.md MV106–MV118): the secret's routes (the gates, the seal, the
 * fingerprint, a replace and its grace, removal, Disconnect erasing it, the audit), then the
 * receiver at `POST /api/v1/webhooks/<provider>/:linkId` with deliveries signed as MagickVoice signs
 * them: a good event applies; a replay is a 2xx no-op; a tampered, expired or wrongly signed one is
 * refused; another account's link cannot move this account's run; forward only; an automation's
 * finish; an early event delivered again; the previous secret in its grace.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'integration-events-webhook-secret-01234567';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));

import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  drainAudits, headersFor, seedFloor, startLoadApp, stopLoadApp, verifyTestToken,
  type Actor, type LoadApp, type TenantFloor,
} from '../load/load-harness.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { config } from '../../../src/config/index.js';
import { CredentialSealer, EnvKeyringWrapper } from '../../../src/telephony/credentials/credential-sealer.js';
import {
  FakeIntegrationTransport,
  setIntegrationSealerForTests,
  setIntegrationTransportForTests,
} from '../../../src/agency/integrations/index.js';
import { signedDelivery } from '../../../src/agency/integrations/fake-integration-transport.js';

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

const KEY_A = `mvk_live_${'a1'.repeat(20)}`;
const KEY_O = `mvk_live_${'d4'.repeat(20)}`;
const SECRET = 'whsec_agency_first_0000000000000000';
const NEXT = 'whsec_agency_second_000000000000000';
const OTHER_SECRET = 'whsec_other_tenant_00000000000000000';
const PATH = '/integrations/magickvoice';
const BASE = 'https://agency.example.com';
const RECEIVER_PATH = '/api/v1/webhooks/magickvoice';

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
const fake = new FakeIntegrationTransport();
const sealer = new CredentialSealer(new EnvKeyringWrapper(`t1:${randomBytes(32).toString('base64')}`, 't1'));
const admin = () => floor.supervisors[0]!;
const agent = () => floor.agents[0]!;
let savedBase: string | undefined;

function request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, actor: Actor, body?: unknown, on: TenantFloor = floor) {
  return loaded.app.inject({
    method,
    url: `/proxy/agency${url}`,
    headers: headersFor(actor, on, body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

const putSecret = (secret: string, actor: Actor = admin(), on: TenantFloor = floor) => request('PUT', `${PATH}/signing-secret`, actor, { signing_secret: secret }, on);

async function setFlag(on: TenantFloor, value: boolean) {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_automations_enabled' AND tenant_id = $1`, [on.tenant]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value) VALUES ('agency_automations_enabled', 'tenant', $1, NULL, $2::jsonb)`,
    [on.tenant, JSON.stringify(value)]);
  await getFeatureFlagService().invalidate({ tenantId: on.tenant });
}

async function connect(on: TenantFloor, key: string): Promise<string> {
  const res = await request('POST', PATH, on.supervisors[0]!, { api_key: key }, on);
  expect(res.statusCode).toBe(201);
  return res.json().link.id as string;
}

async function audits(action: string) {
  await drainAudits();
  const { rows } = await q('SELECT details FROM platform_audit_log WHERE action = $1 AND tenant_id = $2 ORDER BY created_at', [action, floor.tenant]);
  return rows as Array<{ details: Record<string, unknown> }>;
}

/** A run of `on`'s first campaign, as the worker leaves one MagickVoice accepted. */
async function run(on: TenantFloor, over: { status?: string; action?: 'whatsapp_template' | 'run_automation'; externalId?: string | null; nextCheck?: boolean } = {}) {
  const action = over.action ?? 'whatsapp_template';
  const { rows } = await q(
    `INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind, transition_at, payload,
                                     status, external_id, sent_at, finished_at, next_check_at, claimed_at)
     VALUES ($1, $2, $3, 'r1', '{}'::jsonb, 'campaign.stopped', 'campaign', $4, now(), '{}'::jsonb, $5::varchar, $6,
             CASE WHEN $5::varchar IN ('pending', 'sending') THEN NULL ELSE now() END, CASE WHEN $5::varchar IN ('pending', 'sending') THEN NULL ELSE now() END,
             CASE WHEN $7::boolean THEN now() + interval '1 minute' ELSE NULL END, CASE WHEN $5::varchar = 'sending' THEN now() ELSE NULL END)
     RETURNING id::text AS id`,
    [on.tenant, on.account, on.campaigns[0], action, over.status ?? 'sent', over.externalId === undefined ? 'msg_1' : over.externalId,
      over.nextCheck ?? (action === 'whatsapp_template' && (over.status ?? 'sent') === 'sent')],
  );
  return rows[0]!.id as string;
}

async function runRow(id: string) {
  const { rows } = await q(`SELECT status, reason, detail, external_id, next_check_at, delivered_at, read_at, finished_at, sent_at, send_unclear
                              FROM agency_action_runs WHERE id = $1`, [id]);
  return rows[0] as Record<string, unknown>;
}

/**
 * A run never recorded sent, as the worker leaves one (MV113 amended): `begun` a send was made under
 * its key (`key_ref` set; `unclear` its answer was not definite), `pending` again (a backoff), its
 * worker gone (`sending`, the lease lapsed), or closed with no answer (`failed`, MV81's key replaced).
 */
async function unsentRun(on: TenantFloor, over: {
  status: 'pending' | 'sending' | 'failed'; action?: 'whatsapp_template' | 'run_automation'; begun?: boolean; unclear?: boolean; reason?: string | null;
}) {
  const id = await run(on, { status: over.status === 'failed' ? 'pending' : over.status, action: over.action, externalId: null, nextCheck: false });
  await q(`UPDATE agency_action_runs
              SET status = $2::varchar, key_ref = CASE WHEN $3::boolean THEN 'link_1:1' ELSE NULL END, send_unclear = $4::boolean,
                  tries = CASE WHEN $3::boolean THEN 1 ELSE 0 END, reason = $5, sent_at = NULL,
                  claimed_at = CASE WHEN $2::varchar = 'sending' THEN now() - interval '10 minutes' ELSE claimed_at END,
                  finished_at = CASE WHEN $2::varchar = 'failed' THEN now() ELSE NULL END
            WHERE id = $1`,
    [id, over.status, over.begun ?? true, over.unclear ?? (over.begun ?? true), over.reason === undefined ? 'timeout' : over.reason]);
  return id;
}

function event(runId: string, over: Record<string, unknown> = {}) {
  return {
    id: `evt_${randomUUID()}`, type: 'message.delivered', version: 1, occurred_at: new Date().toISOString(), account_id: 'acc_1',
    idempotency_key: `run_${runId}`, data: { message_id: 'msg_1', to: '+919800000001' }, ...over,
  };
}

function deliver(linkId: string, body: unknown, secret: string | string[] = SECRET, opts: { timestampSec?: number; rawBody?: string } = {}) {
  const d = signedDelivery(body, secret, opts);
  return loaded.app.inject({ method: 'POST', url: `${RECEIVER_PATH}/${linkId}`, headers: d.headers, payload: d.rawBody });
}

async function eventRows(linkId: string) {
  const { rows } = await q('SELECT event_id, event_type, result FROM agency_integration_events WHERE link_id = $1 ORDER BY received_at', [linkId]);
  return rows as Array<{ event_id: string; event_type: string; result: string }>;
}

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  setIntegrationTransportForTests(fake);
  setIntegrationSealerForTests(sealer);
  savedBase = config.agency.magickvoice.webhookBaseUrl;
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = (await seedFloor({ tenants: 2, agentsPerTenant: 1, supervisorsPerTenant: 1, campaignsPerTenant: 1 })) as [TenantFloor, TenantFloor];
});

beforeEach(async () => {
  fake.reset();
  // Both links on the same MagickVoice account: the account check alone cannot tell them apart.
  fake.setIdentity(KEY_A, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' } });
  fake.setIdentity(KEY_O, { integration: { id: 'int_2', name: 'Other link' }, account: { id: 'acc_1', name: 'Collections' } });
  setIntegrationSealerForTests(sealer);
  (config.agency.magickvoice as { webhookBaseUrl?: string }).webhookBaseUrl = BASE;
  await q('DELETE FROM agency_action_runs');
  await q('DELETE FROM agency_integration_links');
  await drainAudits();
  await q(`DELETE FROM platform_audit_log WHERE action LIKE 'agency_integration.%'`);
  await setFlag(floor, true);
  await setFlag(other, true);
});

afterAll(async () => {
  (config.agency.magickvoice as { webhookBaseUrl?: string }).webhookBaseUrl = savedBase;
  setIntegrationTransportForTests(null);
  setIntegrationSealerForTests(undefined);
  await stopLoadApp(loaded);
});

describe('the signing secret routes (MV106–MV110)', () => {
  it('an agent is refused 403; PUT needs the flag, DELETE never does', async () => {
    await connect(floor, KEY_A);
    expect((await putSecret(SECRET, agent())).statusCode).toBe(403);
    expect((await request('DELETE', `${PATH}/signing-secret`, agent())).statusCode).toBe(403);
    await setFlag(floor, false);
    const off = await putSecret(SECRET);
    expect(off.statusCode).toBe(403);
    expect(off.json().code).toBe('feature_disabled');
    await setFlag(floor, true);
    expect((await putSecret(SECRET)).statusCode).toBe(200);
    await setFlag(floor, false);
    expect((await request('DELETE', `${PATH}/signing-secret`, admin())).statusCode).toBe(200);
  });

  it('saves it sealed: the link answers its fingerprint and the receiver URL, never the secret, in the response, the row or the audit', async () => {
    const linkId = await connect(floor, KEY_A);
    const before = (await request('GET', PATH, admin())).json().link;
    expect(before.webhook).toEqual({ receiver_url: `${BASE}${RECEIVER_PATH}/${linkId}`, secret: null, previous_secret_until: null });
    const res = await putSecret(SECRET);
    expect(res.statusCode).toBe(200);
    const link = res.json().link;
    expect(link.webhook.secret).toEqual({ fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/), set_at: expect.any(String) });
    expect(res.body).not.toContain(SECRET);
    const { rows } = await q('SELECT * FROM agency_integration_links WHERE id = $1', [linkId]);
    expect(JSON.stringify(rows[0], (_k, v) => (Buffer.isBuffer(v) ? v.toString('latin1') : v))).not.toContain(SECRET);
    expect(rows[0]).toMatchObject({ webhook_secret_version: 1, webhook_secret_fingerprint: link.webhook.secret.fingerprint });
    const [audit] = await audits('agency_integration.signing_secret_set');
    expect(audit!.details).toMatchObject({ signing_secret_fingerprint: link.webhook.secret.fingerprint, signing_secret_version: 1 });
    expect(JSON.stringify(audit)).not.toContain(SECRET);
  });

  it('refuses a secret of the wrong shape (400) and a link that does not exist (404)', async () => {
    expect((await putSecret(SECRET)).json().code).toBe('integration_not_found');
    await connect(floor, KEY_A);
    const bad = await putSecret('short one');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('integration_signing_secret_invalid');
  });

  it('a replace keeps the old secret for 24 hours (audited with its grace); remove erases both; a second remove is 404', async () => {
    await connect(floor, KEY_A);
    const first = (await putSecret(SECRET)).json().link;
    const replaced = (await putSecret(NEXT)).json().link;
    const until = Date.parse(replaced.webhook.previous_secret_until);
    expect(until - Date.now()).toBeGreaterThan(23.9 * 3600 * 1000);
    expect((await audits('agency_integration.signing_secret_replaced'))[0]!.details).toMatchObject({
      signing_secret_version: 2, previous_fingerprint: first.webhook.secret.fingerprint,
    });
    const removed = await request('DELETE', `${PATH}/signing-secret`, admin());
    expect(removed.json().link.webhook).toMatchObject({ secret: null, previous_secret_until: null });
    expect((await audits('agency_integration.signing_secret_removed')).map((a) => a.details.signing_secret_fingerprint)).toEqual([replaced.webhook.secret.fingerprint]);
    const again = await request('DELETE', `${PATH}/signing-secret`, admin());
    expect(again.statusCode).toBe(404);
    expect(again.json().code).toBe('integration_signing_secret_not_found');
  });

  it('Disconnect erases the secrets with the key', async () => {
    const linkId = await connect(floor, KEY_A);
    await putSecret(SECRET);
    await putSecret(NEXT);
    expect((await request('DELETE', PATH, admin())).statusCode).toBe(204);
    const { rows } = await q('SELECT webhook_secret_ciphertext, webhook_previous_secret_ciphertext FROM agency_integration_links WHERE id = $1', [linkId]);
    expect(rows[0]).toEqual({ webhook_secret_ciphertext: null, webhook_previous_secret_ciphertext: null });
  });

  it('with no public base configured the receiver URL is null', async () => {
    (config.agency.magickvoice as { webhookBaseUrl?: string }).webhookBaseUrl = undefined;
    await connect(floor, KEY_A);
    expect((await request('GET', PATH, admin())).json().link.webhook.receiver_url).toBeNull();
  });
});

describe('the receiver (MV111–MV116)', () => {
  async function linked(): Promise<string> {
    const linkId = await connect(floor, KEY_A);
    expect((await putSecret(SECRET)).statusCode).toBe(200);
    return linkId;
  }

  it('a good delivery moves the run forward and records the event; delivered keeps the check, read ends it', async () => {
    const linkId = await linked();
    const id = await run(floor);
    const res = await deliver(linkId, event(id));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });
    expect(await runRow(id)).toMatchObject({ status: 'delivered', delivered_at: expect.any(Date), next_check_at: expect.any(Date) });
    expect(await deliver(linkId, event(id, { type: 'message.read' }))).toMatchObject({ statusCode: 200 });
    expect(await runRow(id)).toMatchObject({ status: 'read', read_at: expect.any(Date), next_check_at: null });
    expect((await eventRows(linkId)).map((e) => [e.event_type, e.result])).toEqual([['message.delivered', 'applied'], ['message.read', 'applied']]);
  });

  it('a replay of one event id is a 200 that changes nothing', async () => {
    const linkId = await linked();
    const id = await run(floor);
    const e = event(id, { type: 'message.failed', data: { message_id: 'msg_1', failure: { code: 'recipient_unavailable' } } });
    expect((await deliver(linkId, e)).statusCode).toBe(200);
    const after = await runRow(id);
    expect(after).toMatchObject({ status: 'failed', reason: 'message_recipient_unavailable', next_check_at: null });
    // Put the run back by hand: a replay must not apply again.
    await q(`UPDATE agency_action_runs SET status = 'sent', reason = NULL WHERE id = $1`, [id]);
    const again = await deliver(linkId, e);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ received: true, duplicate: true });
    expect(await runRow(id)).toMatchObject({ status: 'sent', reason: null });
    expect(await eventRows(linkId)).toHaveLength(1);
  });

  it('tampered, expired, future, wrongly signed or unsigned: 401, one body, nothing moved or recorded; an unknown link 404', async () => {
    const linkId = await linked();
    const id = await run(floor);
    const e = event(id);
    const good = signedDelivery(e, SECRET);
    const answers = [
      await loaded.app.inject({ method: 'POST', url: `${RECEIVER_PATH}/${linkId}`, headers: good.headers, payload: good.rawBody.replace('msg_1', 'msg_9') }),
      await deliver(linkId, e, SECRET, { timestampSec: Math.floor(Date.now() / 1000) - 301 }),
      await deliver(linkId, e, SECRET, { timestampSec: Math.floor(Date.now() / 1000) + 301 }),
      await deliver(linkId, e, OTHER_SECRET),
      await loaded.app.inject({ method: 'POST', url: `${RECEIVER_PATH}/${linkId}`, headers: { 'content-type': 'application/json' }, payload: good.rawBody }),
    ];
    for (const a of answers) expect(a.statusCode).toBe(401);
    expect(new Set(answers.map((a) => a.body)).size).toBe(1);
    expect(await runRow(id)).toMatchObject({ status: 'sent' });
    expect(await eventRows(linkId)).toEqual([]);
    expect((await deliver(randomUUID(), e)).statusCode).toBe(404);
    expect((await deliver('not-a-uuid', e)).statusCode).toBe(404);
  });

  it("no secret saved: 401; another MagickVoice account's event: 403", async () => {
    const linkId = await connect(floor, KEY_A);
    const id = await run(floor);
    expect((await deliver(linkId, event(id))).statusCode).toBe(401);
    await putSecret(SECRET);
    expect((await deliver(linkId, event(id, { account_id: 'acc_elsewhere' }))).statusCode).toBe(403);
    expect(await runRow(id)).toMatchObject({ status: 'sent' });
  });

  it("another account's link cannot move this account's run, even with the same MagickVoice account", async () => {
    await linked();
    const otherLink = await connect(other, KEY_O);
    expect((await putSecret(OTHER_SECRET, other.supervisors[0]!, other)).statusCode).toBe(200);
    const id = await run(floor);
    const res = await deliver(otherLink, event(id), OTHER_SECRET);
    expect(res.statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'sent' });
    expect((await eventRows(otherLink)).map((e) => e.result)).toEqual(['unknown_run']);
  });

  it('a run with another MagickVoice message id is not moved by this message\'s event', async () => {
    const linkId = await linked();
    const id = await run(floor, { externalId: 'msg_other' });
    expect((await deliver(linkId, event(id))).statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'sent' });
  });

  it('forward only, by the status check\'s rule: read is never moved back, delivered never fails', async () => {
    const linkId = await linked();
    const read = await run(floor, { status: 'read', nextCheck: false });
    expect((await deliver(linkId, event(read))).statusCode).toBe(200);
    expect(await runRow(read)).toMatchObject({ status: 'read' });
    const delivered = await run(floor, { status: 'delivered' });
    expect((await deliver(linkId, event(delivered, { type: 'message.failed', data: { message_id: 'msg_1', failure: { code: 'provider_error' } } }))).statusCode).toBe(200);
    expect(await runRow(delivered)).toMatchObject({ status: 'delivered', reason: null });
    expect((await eventRows(linkId)).map((e) => e.result)).toEqual(['unchanged', 'unchanged']);
  });

  it('an event that beats the worker\'s write is 503 with Retry-After, recorded nowhere, and applied when delivered again', async () => {
    const linkId = await linked();
    const id = await run(floor, { status: 'sending', externalId: null, nextCheck: false });
    const e = event(id);
    const early = await deliver(linkId, e);
    expect(early.statusCode).toBe(503);
    expect(early.headers['retry-after']).toBe('30');
    expect(await eventRows(linkId)).toEqual([]);
    await q(`UPDATE agency_action_runs SET status = 'sent', external_id = 'msg_1', sent_at = now() WHERE id = $1`, [id]);
    expect((await deliver(linkId, e)).statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'delivered' });
  });

  it('an event naming a pending run whose send is unclear records the send it proves landed: out of the queue, followed (MV113 amended)', async () => {
    const linkId = await linked();
    const id = await unsentRun(floor, { status: 'pending' });
    const res = await deliver(linkId, event(id));
    expect(res.statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({
      status: 'delivered', reason: null, external_id: 'msg_1', send_unclear: false,
      sent_at: expect.any(Date), finished_at: expect.any(Date), delivered_at: expect.any(Date), next_check_at: expect.any(Date),
    });
    expect((await eventRows(linkId)).map((e) => e.result)).toEqual(['applied']);
    // Never claimed again: it is no longer waiting, so no second message goes.
    const { rows } = await q(`SELECT count(*)::int AS n FROM agency_action_runs WHERE id = $1 AND status IN ('pending', 'sending')`, [id]);
    expect(rows[0].n).toBe(0);
    // The next event moves it forward as any sent run.
    expect((await deliver(linkId, event(id, { type: 'message.read' }))).statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'read', next_check_at: null });
  });

  it("a landed send's times are the event's occurred_at, never later than now: a late event does not look recent (MV113 amended)", async () => {
    const linkId = await linked();
    const late = await unsentRun(floor, { status: 'pending' });
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
    expect((await deliver(linkId, event(late, { type: 'message.read', occurred_at: twoHoursAgo.toISOString() }))).statusCode).toBe(200);
    const row = await runRow(late);
    expect(row).toMatchObject({ status: 'read' });
    for (const col of ['sent_at', 'delivered_at', 'read_at'] as const) expect((row[col] as Date).getTime(), col).toBe(twoHoursAgo.getTime());
    // An event dated ahead of the server's clock is clamped to now.
    const ahead = await unsentRun(floor, { status: 'pending', action: 'run_automation' });
    const before = Date.now();
    expect((await deliver(linkId, event(ahead, {
      type: 'automation_run.finished', occurred_at: new Date(Date.now() + 3600_000).toISOString(),
      data: { id: 'mvrun_9', automation_id: 'auto_1', status: 'succeeded', error: null, finished_at: null },
    }))).statusCode).toBe(200);
    const done = await runRow(ahead);
    expect(done).toMatchObject({ status: 'delivered' });
    for (const col of ['sent_at', 'delivered_at'] as const) {
      expect((done[col] as Date).getTime(), col).toBeGreaterThanOrEqual(before - 1000);
      expect((done[col] as Date).getTime(), col).toBeLessThanOrEqual(Date.now() + 1000);
    }
  });

  it('a pending run tried before whose last answer was definite is recorded too: an earlier try may be the one that landed', async () => {
    const linkId = await linked();
    const id = await unsentRun(floor, { status: 'pending', unclear: false, reason: 'rate_limited' });
    expect((await deliver(linkId, event(id, { type: 'message.sent' }))).statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'sent', reason: null, external_id: 'msg_1', next_check_at: expect.any(Date) });
  });

  it('a sending run whose lease lapsed (its worker gone) is recorded; one inside its lease is still 503', async () => {
    const linkId = await linked();
    const lapsed = await unsentRun(floor, { status: 'sending' });
    expect((await deliver(linkId, event(lapsed, { type: 'message.read' }))).statusCode).toBe(200);
    expect(await runRow(lapsed)).toMatchObject({ status: 'read', read_at: expect.any(Date), delivered_at: expect.any(Date), next_check_at: null, send_unclear: false });
    const inLease = await run(floor, { status: 'sending', externalId: null, nextCheck: false });
    expect((await deliver(linkId, event(inLease))).statusCode).toBe(503);
  });

  it('a failure event records the landed send as failed, with its reason', async () => {
    const linkId = await linked();
    const id = await unsentRun(floor, { status: 'pending' });
    expect((await deliver(linkId, event(id, { type: 'message.failed', data: { message_id: 'msg_1', failure: { code: 'recipient_unavailable' } } }))).statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'failed', reason: 'message_recipient_unavailable', next_check_at: null, sent_at: expect.any(Date) });
  });

  it('a run closed failed while its send was unclear (MV81: the key replaced) is corrected by the event that proves it landed', async () => {
    const linkId = await linked();
    const id = await unsentRun(floor, { status: 'failed', reason: 'key_rotated_after_unclear_send' });
    expect((await deliver(linkId, event(id))).statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'delivered', reason: null, detail: null, external_id: 'msg_1', send_unclear: false });
    expect((await eventRows(linkId)).map((e) => e.result)).toEqual(['applied']);
  });

  it('a run no send was ever begun for: no genuine event can name it, so 200 unknown_run and nothing moved', async () => {
    const linkId = await linked();
    const id = await unsentRun(floor, { status: 'pending', begun: false, reason: null });
    expect((await deliver(linkId, event(id))).statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'pending', external_id: null, sent_at: null });
    expect((await eventRows(linkId)).map((e) => e.result)).toEqual(['unknown_run']);
  });

  it("a run_automation run waiting after an unclear start takes the finish's outcome directly", async () => {
    const linkId = await linked();
    const ok = await unsentRun(floor, { status: 'pending', action: 'run_automation' });
    const cancelled = await unsentRun(floor, { status: 'failed', action: 'run_automation', reason: 'key_rotated_after_unclear_send' });
    const finished = (runId: string, mv: string, status: string) => event(runId, {
      type: 'automation_run.finished', data: { id: mv, automation_id: 'auto_1', status, error: null, finished_at: new Date().toISOString() },
    });
    expect((await deliver(linkId, finished(ok, 'mvrun_7', 'succeeded'))).statusCode).toBe(200);
    expect((await deliver(linkId, finished(cancelled, 'mvrun_8', 'cancelled'))).statusCode).toBe(200);
    expect(await runRow(ok)).toMatchObject({ status: 'delivered', reason: null, external_id: 'mvrun_7', sent_at: expect.any(Date), next_check_at: null, send_unclear: false });
    expect(await runRow(cancelled)).toMatchObject({ status: 'cancelled', reason: 'automation_cancelled', external_id: 'mvrun_8' });
  });

  it('an automation that did nothing (cancelled, event_not_accepted or conditions_not_met) says why on its run (MV149)', async () => {
    const linkId = await linked();
    const notListening = await unsentRun(floor, { status: 'pending', action: 'run_automation' });
    const noMatch = await unsentRun(floor, { status: 'pending', action: 'run_automation' });
    const cancelledWith = (runId: string, mv: string, code: string) => event(runId, {
      type: 'automation_run.finished',
      data: { id: mv, automation_id: 'auto_1', status: 'cancelled', error: { code, message: 'MagickVoice text' }, finished_at: new Date().toISOString(), event_name: 'call.dispositioned' },
    });
    expect((await deliver(linkId, cancelledWith(notListening, 'mvrun_11', 'event_not_accepted'))).statusCode).toBe(200);
    expect((await deliver(linkId, cancelledWith(noMatch, 'mvrun_12', 'conditions_not_met'))).statusCode).toBe(200);
    expect(await runRow(notListening)).toMatchObject({ status: 'cancelled', reason: 'automation_event_not_accepted', external_id: 'mvrun_11' });
    expect(await runRow(noMatch)).toMatchObject({ status: 'cancelled', reason: 'automation_conditions_not_met', external_id: 'mvrun_12' });
  });

  it("an automation's finish sets its run's outcome: succeeded completed, failed with its code", async () => {
    const linkId = await linked();
    const ok = await run(floor, { action: 'run_automation', externalId: 'mvrun_1' });
    const bad = await run(floor, { action: 'run_automation', externalId: 'mvrun_2' });
    const finished = (runId: string, runIdMv: string, status: string, error: unknown = null) => event(runId, {
      type: 'automation_run.finished', data: { id: runIdMv, automation_id: 'auto_1', status, error, finished_at: new Date().toISOString() },
    });
    expect((await deliver(linkId, finished(ok, 'mvrun_1', 'succeeded'))).statusCode).toBe(200);
    expect((await deliver(linkId, finished(bad, 'mvrun_2', 'failed', { code: 'step_failed', message: 'x' }))).statusCode).toBe(200);
    expect(await runRow(ok)).toMatchObject({ status: 'delivered', reason: null, delivered_at: expect.any(Date) });
    expect(await runRow(bad)).toMatchObject({ status: 'failed', reason: 'automation_failed', detail: 'The MagickVoice automation failed (step_failed)' });
    // A message event never reaches an automation's run.
    const third = await run(floor, { action: 'run_automation', externalId: 'msg_1' });
    expect((await deliver(linkId, event(third))).statusCode).toBe(200);
    expect(await runRow(third)).toMatchObject({ status: 'sent' });
  });

  it("an automation's finish takes its steps, and is looked at once more only when it sent something (MV169, MV170)", async () => {
    const linkId = await linked();
    const step = { index: 0, step_id: 's', kind: 'send', channel: 'email', status: 'sent', error_code: null, blank: null, connection_name: 'Acme mail', template_name: null };
    const finished = async (n: number, status: string, steps: unknown) => {
      const id = await run(floor, { action: 'run_automation', externalId: `mvrun_${n}` });
      await q(`UPDATE agency_action_runs SET waiting_until = now() + interval '1 day', wait_looks = 1 WHERE id = $1`, [id]);
      expect((await deliver(linkId, event(id, {
        type: 'automation_run.finished',
        data: { id: `mvrun_${n}`, automation_id: 'auto_1', status, error: null, finished_at: new Date().toISOString(), ...(steps === undefined ? {} : { steps, waiting_until: null }) },
      }))).statusCode).toBe(200);
      return (await q(`SELECT status, steps, waiting_until, round(extract(epoch FROM next_check_at - now()) / 60)::int AS look_in FROM agency_action_runs WHERE id = $1`, [id])).rows[0];
    };
    expect(await finished(21, 'succeeded', [step])).toMatchObject({ status: 'delivered', steps: [{ index: 0, status: 'sent' }], waiting_until: null, look_in: 15 });
    expect(await finished(22, 'succeeded', [{ ...step, status: 'failed', error_code: 'recipient_missing' }])).toMatchObject({ status: 'delivered', look_in: null });
    expect(await finished(23, 'succeeded', undefined)).toMatchObject({ status: 'delivered', steps: null, waiting_until: null, look_in: null });
    // Only a completed run may be followed (0083's CHECK): one that failed is not, whatever it sent.
    expect(await finished(24, 'failed', [step])).toMatchObject({ status: 'failed', steps: [{ status: 'sent' }], look_in: null });
  });

  it('a second Replace inside the grace keeps only the secret it replaced: the first is refused at once (MV110 amended)', async () => {
    const linkId = await linked();
    await putSecret(NEXT);
    await putSecret('whsec_agency_third_0000000000000000');
    const id = await run(floor);
    expect((await deliver(linkId, event(id), SECRET)).statusCode).toBe(401);
    expect((await deliver(linkId, event(id), NEXT)).statusCode).toBe(200);
  });

  it('after a Replace secret, a delivery signed with the old secret is accepted in its grace, and refused after it', async () => {
    const linkId = await linked();
    await putSecret(NEXT);
    const id = await run(floor);
    expect((await deliver(linkId, event(id), SECRET)).statusCode).toBe(200);
    await q(`UPDATE agency_integration_links SET webhook_previous_secret_until = now() - interval '1 second' WHERE id = $1`, [linkId]);
    expect((await deliver(linkId, event(id, { type: 'message.read' }), SECRET)).statusCode).toBe(401);
    expect((await deliver(linkId, event(id, { type: 'message.read' }), NEXT)).statusCode).toBe(200);
  });

  it('a disconnected link is 404, as an unknown one: nothing moved or recorded', async () => {
    const linkId = await linked();
    const id = await run(floor);
    expect((await request('DELETE', PATH, admin())).statusCode).toBe(204);
    const res = await deliver(linkId, event(id));
    expect(res.statusCode).toBe(404);
    expect(await runRow(id)).toMatchObject({ status: 'sent' });
    expect(await eventRows(linkId)).toEqual([]);
  });

  it('a signed delivery sent as text/plain is 401: only the JSON bytes are kept, so nothing else verifies', async () => {
    const linkId = await linked();
    const id = await run(floor);
    const d = signedDelivery(event(id), SECRET);
    const res = await loaded.app.inject({
      method: 'POST', url: `${RECEIVER_PATH}/${linkId}`, headers: { ...d.headers, 'content-type': 'text/plain' }, payload: d.rawBody,
    });
    expect(res.statusCode).toBe(401);
    expect(await runRow(id)).toMatchObject({ status: 'sent' });
  });

  it('the signature is over the exact bytes received: a pretty-printed body with non-ASCII text verifies and applies', async () => {
    const linkId = await linked();
    const id = await run(floor);
    const e = event(id, { data: { message_id: 'msg_1', to: '+919800000001', note: 'Ravi — ₹1,25,000 पहुँचा' } });
    const rawBody = JSON.stringify(e, null, 2);
    const res = await deliver(linkId, null, SECRET, { rawBody });
    expect(res.statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'delivered' });
    // The same event compacted is other bytes: its own signature, never this one's.
    const d = signedDelivery(null, SECRET, { rawBody });
    const tampered = await loaded.app.inject({ method: 'POST', url: `${RECEIVER_PATH}/${linkId}`, headers: d.headers, payload: JSON.stringify(e) });
    expect(tampered.statusCode).toBe(401);
  });

  it('a signed body that is not an event is 400; a type this build does not know, or a key not of a run, is a 200 that records nothing (MV123 amended)', async () => {
    const linkId = await linked();
    expect((await deliver(linkId, null, SECRET, { rawBody: '{"nope":true}' })).statusCode).toBe(400);
    expect((await deliver(linkId, { ...event(randomUUID()), type: 'ai_session.ended', data: {} })).statusCode).toBe(200);
    expect((await deliver(linkId, { ...event(randomUUID()), idempotency_key: 'someone-elses-key' })).statusCode).toBe(200);
    expect((await deliver(linkId, { ...event(randomUUID()), idempotency_key: null })).statusCode).toBe(200);
    expect(await eventRows(linkId)).toEqual([]);
  });
});
