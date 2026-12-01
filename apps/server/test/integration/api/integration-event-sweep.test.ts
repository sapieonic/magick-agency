import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The events sweep and the status check as its fallback, on real Postgres through the whole app
 * (docs/integrations.md MV120–MV127): a link connected and signed through its routes, MagickVoice's
 * events on the fake, pushed to the receiver and read by the sweep. The sweep applies an event the
 * receiver never had; a pushed and a polled copy of one event apply once, whichever comes first; the
 * cursor moves only past applied events and outlives the sweep; an event about a send in flight is
 * not lost; a cursor MagickVoice no longer has starts again and is counted; two links are isolated;
 * the flag off or a broken link holds the sweep; the status check thinned while events flow, its
 * bound and hard stop; a started automation's fallback look.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'integration-event-sweep-secret-0123456789';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));

import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import { headersFor, seedFloor, startLoadApp, stopLoadApp, verifyTestToken, type LoadApp, type TenantFloor } from '../load/load-harness.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { CredentialSealer, EnvKeyringWrapper } from '../../../src/telephony/credentials/credential-sealer.js';
import {
  FakeIntegrationTransport,
  getIntegrationLinkService,
  setIntegrationSealerForTests,
  setIntegrationTransportForTests,
} from '../../../src/agency/integrations/index.js';
import { signedDelivery } from '../../../src/agency/integrations/fake-integration-transport.js';
import { defaultLinkEventDeps } from '../../../src/agency/integrations/integration-event-receiver.js';
import { IntegrationEventSweep, eventsFreshSeconds } from '../../../src/agency/integrations/integration-event-sweep.js';
import { MAGICKVOICE_PROVIDER } from '../../../src/agency/integrations/integration-link-service.js';
import { ActionRunStatusCheck } from '../../../src/agency/integrations/action-run-status-check.js';
import { STATUS_CHECK_MAX_LOOKS } from '../../../src/agency/integrations/action-run-status.js';
import { automationsEnabled } from '../../../src/agency/integrations/gate.js';
import { agencyIntegrationLinkRepository } from '../../../src/db/repositories/agency.repository.js';
import type { IntegrationEvent } from '../../../src/agency/integrations/integration-transport.js';

/** The floor's link scope, for the events-flowing read. */
const FLOOR_LINK = () => ({ tenantId: floor.tenant, accountId: floor.account, provider: MAGICKVOICE_PROVIDER });

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

const KEY_A = `mvk_live_${'a1'.repeat(20)}`;
const KEY_O = `mvk_live_${'d4'.repeat(20)}`;
const SECRET = 'whsec_agency_first_0000000000000000';
const PATH = '/integrations/magickvoice';
const RECEIVER_PATH = '/api/v1/webhooks/magickvoice';

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
const fake = new FakeIntegrationTransport();
const sealer = new CredentialSealer(new EnvKeyringWrapper(`t1:${randomBytes(32).toString('base64')}`, 't1'));

async function setFlag(on: TenantFloor, value: boolean) {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = 'agency_automations_enabled' AND tenant_id = $1`, [on.tenant]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value) VALUES ('agency_automations_enabled', 'tenant', $1, NULL, $2::jsonb)`,
    [on.tenant, JSON.stringify(value)]);
  await getFeatureFlagService().invalidate({ tenantId: on.tenant });
}

function request(method: 'POST' | 'PUT', url: string, on: TenantFloor, body: unknown) {
  return loaded.app.inject({
    method, url: `/proxy/agency${url}`,
    headers: headersFor(on.supervisors[0]!, on, { 'content-type': 'application/json' }), payload: JSON.stringify(body),
  });
}

async function connect(on: TenantFloor, key: string, secret: string | null = null): Promise<string> {
  const res = await request('POST', PATH, on, { api_key: key });
  expect(res.statusCode).toBe(201);
  if (secret) expect((await request('PUT', `${PATH}/signing-secret`, on, { signing_secret: secret })).statusCode).toBe(200);
  return res.json().link.id as string;
}

/** A run MagickVoice took under its key, recorded sent as the worker leaves it; and MagickVoice's own id for it. */
async function startedRun(on: TenantFloor, key = KEY_A, over: { nextCheck?: boolean } = {}): Promise<{ id: string; mvRun: string }> {
  const { rows } = await q(
    `INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind, transition_at, payload,
                                     status, external_id, sent_at, finished_at, key_ref, tries, next_check_at)
     VALUES ($1, $2, $3, 'r1', '{}'::jsonb, 'campaign.stopped', 'campaign', 'run_automation', clock_timestamp(), '{}'::jsonb, 'sent', 'pending_id',
             now(), now(), 'link:1', 1, CASE WHEN $4::boolean THEN now() - interval '1 second' ELSE NULL END)
     RETURNING id::text AS id`,
    [on.tenant, on.account, on.campaigns[0], over.nextCheck ?? false]);
  const id = rows[0]!.id as string;
  const { data } = await fake.runAutomation(key, { idempotencyKey: `run_${id}`, automationId: 'auto_1', eventName: 'campaign.stopped', variables: {}, data: {} });
  await q('UPDATE agency_action_runs SET external_id = $2 WHERE id = $1', [id, data.id]);
  return { id, mvRun: data.id };
}

async function runRow(id: string) {
  const { rows } = await q('SELECT status, reason, detail, external_id, next_check_at, sent_at, checks, finished_at FROM agency_action_runs WHERE id = $1', [id]);
  return rows[0] as Record<string, unknown>;
}

async function linkRow(id: string) {
  const { rows } = await q('SELECT events_cursor, events_claimed_at, events_polled_at, events_poll_error FROM agency_integration_links WHERE id = $1', [id]);
  return rows[0] as { events_cursor: string | null; events_claimed_at: Date | null; events_polled_at: Date | null; events_poll_error: string | null };
}

async function eventRows(linkId: string) {
  const { rows } = await q('SELECT event_id, result FROM agency_integration_events WHERE link_id = $1 ORDER BY received_at, event_id', [linkId]);
  return rows as Array<{ event_id: string; result: string }>;
}

function deliver(linkId: string, event: IntegrationEvent) {
  const d = signedDelivery(FakeIntegrationTransport.wireOf(event), SECRET);
  return loaded.app.inject({ method: 'POST', url: `${RECEIVER_PATH}/${linkId}`, headers: d.headers, payload: d.rawBody });
}

const deps = () => ({
  transport: fake,
  resolveApiKey: (tenantId: string, accountId: string) => getIntegrationLinkService().openKey({ tenantId, accountId }),
  isEnabled: automationsEnabled,
});
const sweeper = (o: { pageSize?: number; maxPages?: number } = {}) => new IntegrationEventSweep(deps(), { pageSize: o.pageSize ?? 2, ...(o.maxPages ? { maxPages: o.maxPages } : {}) });
/** Every link due for a pass again (the claim takes a link at most once an interval). */
const due = () => q('UPDATE agency_integration_links SET events_claimed_at = NULL, events_retry_at = NULL');
const reads = () => fake.calls.filter((c) => c.method === 'listEvents');

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  setIntegrationTransportForTests(fake);
  setIntegrationSealerForTests(sealer);
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = (await seedFloor({ tenants: 2, agentsPerTenant: 1, supervisorsPerTenant: 1, campaignsPerTenant: 1 })) as [TenantFloor, TenantFloor];
});

beforeEach(async () => {
  fake.reset();
  fake.setIdentity(KEY_A, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' } });
  fake.setIdentity(KEY_O, { integration: { id: 'int_2', name: 'Other link' }, account: { id: 'acc_2', name: 'Recoveries' } });
  setIntegrationSealerForTests(sealer);
  await q('DELETE FROM agency_action_runs');
  await q('DELETE FROM agency_integration_links');
  await setFlag(floor, true);
  await setFlag(other, true);
});

afterAll(async () => {
  setIntegrationTransportForTests(null);
  setIntegrationSealerForTests(undefined);
  await stopLoadApp(loaded);
});

describe('the events sweep applies what the receiver never had (MV120, MV123)', () => {
  it('a link with no signing secret: the finish is read, applied and recorded as the receiver would; the cursor and the pass written', async () => {
    const linkId = await connect(floor, KEY_A);
    const { id, mvRun } = await startedRun(floor);
    fake.finishRun(mvRun, 'succeeded');
    expect(await sweeper().tick()).toMatchObject({ claimed: 1, events: 1, caught_up: 1 });
    expect(await runRow(id)).toMatchObject({ status: 'delivered', next_check_at: null });
    expect(await eventRows(linkId)).toEqual([{ event_id: 'evt_fake_1', result: 'applied' }]);
    expect(await linkRow(linkId)).toMatchObject({ events_cursor: 'evt_fake_1', events_polled_at: expect.any(Date), events_poll_error: null });
    expect(await agencyIntegrationLinkRepository.eventsFlowing(FLOOR_LINK(), 180)).toBe(true);
  });

  it('a message\'s delivery missed by the receiver moves its run forward only, by the same rule', async () => {
    const linkId = await connect(floor, KEY_A);
    const { id, mvRun } = await startedRun(floor);
    fake.finishRun(mvRun, 'failed', { code: 'step_failed', message: 'MagickVoice text' });
    await sweeper().tick();
    expect(await runRow(id)).toMatchObject({ status: 'failed', reason: 'automation_failed', detail: 'The MagickVoice automation failed (step_failed)' });
    expect(await eventRows(linkId)).toHaveLength(1);
  });
});

describe('one path with the receiver: a pushed and a polled copy are one (MV123)', () => {
  it('pushed, then polled: the sweep finds it claimed (a duplicate) and moves nothing again', async () => {
    const linkId = await connect(floor, KEY_A, SECRET);
    const { id, mvRun } = await startedRun(floor);
    const event = fake.finishRun(mvRun, 'succeeded')!;
    expect((await deliver(linkId, event)).statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'delivered' });
    // Put the run back by hand: a second apply would move it again.
    await q(`UPDATE agency_action_runs SET status = 'sent', delivered_at = NULL WHERE id = $1`, [id]);
    expect(await sweeper().tick()).toMatchObject({ events: 1, caught_up: 1 });
    expect(await runRow(id)).toMatchObject({ status: 'sent' });
    expect(await eventRows(linkId)).toEqual([{ event_id: event.id, result: 'applied' }]);
    // The cursor still moves past it: a duplicate is judged.
    expect((await linkRow(linkId)).events_cursor).toBe(event.id);
  });

  it('polled, then pushed: the receiver answers 200 and moves nothing again', async () => {
    const linkId = await connect(floor, KEY_A, SECRET);
    const { id, mvRun } = await startedRun(floor);
    const event = fake.finishRun(mvRun, 'succeeded')!;
    await sweeper().tick();
    expect(await runRow(id)).toMatchObject({ status: 'delivered' });
    await q(`UPDATE agency_action_runs SET status = 'sent', delivered_at = NULL WHERE id = $1`, [id]);
    const res = await deliver(linkId, event);
    expect(res.statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'sent' });
    expect(await eventRows(linkId)).toHaveLength(1);
  });
});

describe('what is claimed (MV123 amended)', () => {
  it('an event that cannot name a run of Agency\'s is judged without a de-dup row; one naming a run of another account is claimed per link', async () => {
    // Keys of one MagickVoice integration on two Agency accounts: MagickVoice serves an integration's
    // own feed (MV155), so only keys of the same integration read the same events.
    fake.setIdentity(KEY_O, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' } });
    const mine = await connect(floor, KEY_A);
    const theirs = await connect(other, KEY_O);
    // MagickVoice's other traffic on the account: an automation started without one of Agency's keys.
    const { data } = await fake.runAutomation(KEY_A, { idempotencyKey: 'mv_console_42', automationId: 'auto_1', eventName: 'x', variables: {}, data: {} });
    fake.finishRun(data.id, 'succeeded');
    const run = await startedRun(floor);
    fake.finishRun(run.mvRun, 'succeeded');
    expect(await sweeper().tick()).toMatchObject({ caught_up: 2, events: 4 });
    expect(await eventRows(mine)).toEqual([{ event_id: 'evt_fake_2', result: 'applied' }]);
    expect(await eventRows(theirs)).toEqual([{ event_id: 'evt_fake_2', result: 'unknown_run' }]);
    expect(await runRow(run.id)).toMatchObject({ status: 'delivered' });
  });
});

describe('the cursor (MV121)', () => {
  it('moves page by page, survives the sweep (a new one reads after it), and only past applied events', async () => {
    const linkId = await connect(floor, KEY_A);
    const runs = [await startedRun(floor), await startedRun(floor), await startedRun(floor)];
    for (const r of runs) fake.finishRun(r.mvRun, 'succeeded');
    expect(await sweeper().tick()).toMatchObject({ events: 3, caught_up: 1 });
    expect((await linkRow(linkId)).events_cursor).toBe('evt_fake_3');
    // A restart: a new sweep, the cursor from the row.
    const later = await startedRun(floor);
    fake.finishRun(later.mvRun, 'succeeded');
    await due();
    const before = reads().length;
    expect(await sweeper().tick()).toMatchObject({ events: 1, caught_up: 1 });
    expect(reads().slice(before).map((c) => c.query)).toEqual([{ after: 'evt_fake_3', limit: 2 }]);
    expect(await runRow(later.id)).toMatchObject({ status: 'delivered' });
  });

  it('an event about a send in flight is not lost: the cursor stays before its page until it is applied', async () => {
    const linkId = await connect(floor, KEY_A);
    const done = await startedRun(floor);
    const flying = await startedRun(floor);
    // The worker's send is in flight: `sending` inside its lease, not yet recorded sent.
    await q(`UPDATE agency_action_runs SET status = 'sending', sent_at = NULL, finished_at = NULL, external_id = NULL, claimed_at = now() WHERE id = $1`, [flying.id]);
    fake.finishRun(done.mvRun, 'succeeded');
    fake.finishRun(flying.mvRun, 'succeeded');
    expect(await sweeper().tick()).toMatchObject({ events: 2, stalled: 1 });
    expect(await runRow(done.id)).toMatchObject({ status: 'delivered' });
    expect(await runRow(flying.id)).toMatchObject({ status: 'sending' });
    expect((await linkRow(linkId)).events_cursor).toBeNull();
    expect(await eventRows(linkId)).toEqual([{ event_id: 'evt_fake_1', result: 'applied' }]);
    // Its worker died: the lease lapses, and the event proves the start landed (MV113 amended).
    await q(`UPDATE agency_action_runs SET claimed_at = now() - interval '10 minutes' WHERE id = $1`, [flying.id]);
    await due();
    expect(await sweeper().tick()).toMatchObject({ events: 2, caught_up: 1 });
    expect(await runRow(flying.id)).toMatchObject({ status: 'delivered', external_id: flying.mvRun });
    expect((await linkRow(linkId)).events_cursor).toBe('evt_fake_2');
    expect((await eventRows(linkId)).map((e) => e.result)).toEqual(['applied', 'applied']);
  });

  it('a cursor MagickVoice no longer has is dropped and counted; the next pass reads from the oldest it keeps', async () => {
    const linkId = await connect(floor, KEY_A);
    const first = await startedRun(floor);
    fake.finishRun(first.mvRun, 'succeeded');
    await sweeper().tick();
    fake.expireEvents();
    const second = await startedRun(floor);
    fake.finishRun(second.mvRun, 'succeeded');
    await due();
    // MagickVoice answers an aged-out cursor with the events after it (MV152); a refusal is MV122's
    // defence, scripted here, twice.
    fake.failNext('invalid_request', 'listEvents');
    fake.failNext('invalid_request', 'listEvents');
    // One refusal is not enough (MV122 amended): the cursor is kept, the link not flowing.
    expect(await sweeper().tick()).toMatchObject({ error: 1 });
    expect(await linkRow(linkId)).toMatchObject({ events_cursor: 'evt_fake_1', events_poll_error: 'cursor_refused' });
    await due();
    expect(await sweeper().tick()).toMatchObject({ cursor_expired: 1 });
    expect(await linkRow(linkId)).toMatchObject({ events_cursor: null, events_poll_error: 'cursor_expired' });
    expect(await agencyIntegrationLinkRepository.eventsFlowing(FLOOR_LINK(), 180)).toBe(false);
    await due();
    expect(await sweeper().tick()).toMatchObject({ caught_up: 1, events: 1 });
    expect(await runRow(second.id)).toMatchObject({ status: 'delivered' });
    expect(await linkRow(linkId)).toMatchObject({ events_cursor: 'evt_fake_2', events_poll_error: null });
  });

  it('a cursor write under another pass\'s claim, or from a cursor another pass moved, writes nothing', async () => {
    const linkId = await connect(floor, KEY_A);
    const [claim] = await agencyIntegrationLinkRepository.claimEventSweeps(10, 60_000);
    expect(claim).toMatchObject({ id: linkId, events_cursor: null });
    // Claimed: a second claimer inside the interval takes nothing.
    expect(await agencyIntegrationLinkRepository.claimEventSweeps(10, 60_000)).toEqual([]);
    expect(await agencyIntegrationLinkRepository.moveEventsCursor(linkId, new Date(claim!.events_claimed_at.getTime() - 1), null, 'evt_x')).toBe(false);
    expect(await agencyIntegrationLinkRepository.moveEventsCursor(linkId, claim!.events_claimed_at, 'evt_other', 'evt_x')).toBe(false);
    expect(await agencyIntegrationLinkRepository.moveEventsCursor(linkId, claim!.events_claimed_at, null, 'evt_x')).toBe(true);
    expect((await linkRow(linkId)).events_cursor).toBe('evt_x');
  });
});

describe('isolation and holds (MV120)', () => {
  it('two links on two MagickVoice accounts: each reads its own events and moves only its own runs', async () => {
    await connect(floor, KEY_A);
    await connect(other, KEY_O);
    const mine = await startedRun(floor, KEY_A);
    const theirs = await startedRun(other, KEY_O);
    fake.finishRun(mine.mvRun, 'succeeded');
    fake.finishRun(theirs.mvRun, 'cancelled');
    expect(await sweeper().tick()).toMatchObject({ claimed: 2, events: 2, caught_up: 2 });
    expect(await runRow(mine.id)).toMatchObject({ status: 'delivered' });
    expect(await runRow(theirs.id)).toMatchObject({ status: 'cancelled', reason: 'automation_cancelled' });
  });

  it('two links on one MagickVoice integration: the other account\'s link reads the event and cannot move this account\'s run (MV155)', async () => {
    // Keys of one MagickVoice integration on two Agency accounts: MagickVoice serves an integration's
    // own feed (MV155), so only keys of the same integration read the same events.
    fake.setIdentity(KEY_O, { integration: { id: 'int_1', name: 'Agency link' }, account: { id: 'acc_1', name: 'Collections' } });
    const mineLink = await connect(floor, KEY_A);
    const theirLink = await connect(other, KEY_O);
    await setFlag(floor, false);
    const mine = await startedRun(floor, KEY_A);
    fake.finishRun(mine.mvRun, 'succeeded');
    expect(await sweeper().tick()).toMatchObject({ held: 1, caught_up: 1 });
    expect(await runRow(mine.id)).toMatchObject({ status: 'sent' });
    expect(await eventRows(theirLink)).toEqual([{ event_id: 'evt_fake_1', result: 'unknown_run' }]);
    expect(await eventRows(mineLink)).toEqual([]);
    await setFlag(floor, true);
    await due();
    await sweeper().tick();
    expect(await runRow(mine.id)).toMatchObject({ status: 'delivered' });
  });

  it('the flag off holds the link: nothing read, the cursor kept, not flowing; a failed link is not taken; a key that will not open is held', async () => {
    const linkId = await connect(floor, KEY_A);
    const { mvRun } = await startedRun(floor);
    fake.finishRun(mvRun, 'succeeded');
    await setFlag(floor, false);
    expect(await sweeper().tick()).toMatchObject({ held: 1 });
    expect(reads()).toEqual([]);
    expect(await linkRow(linkId)).toMatchObject({ events_cursor: null, events_poll_error: 'automations_disabled' });
    expect(await agencyIntegrationLinkRepository.eventsFlowing(FLOOR_LINK(), 180)).toBe(false);
    await setFlag(floor, true);
    await q(`UPDATE agency_integration_links SET status = 'failed', events_claimed_at = NULL WHERE id = $1`, [linkId]);
    // (the failed link is not taken at all)
    expect(await sweeper().tick()).toMatchObject({ claimed: 0 });
    await q(`UPDATE agency_integration_links SET status = 'connected' WHERE id = $1`, [linkId]);
    setIntegrationSealerForTests(null);
    expect(await sweeper().tick()).toMatchObject({ held: 1 });
    expect(reads()).toEqual([]);
    expect((await linkRow(linkId)).events_poll_error).toBe('key_unreadable');
  });

  it('MagickVoice refusing the read is written on the link and the next pass reads again', async () => {
    const linkId = await connect(floor, KEY_A);
    fake.failNext('service_unavailable', 'listEvents');
    expect(await sweeper().tick()).toMatchObject({ error: 1 });
    expect(await linkRow(linkId)).toMatchObject({ events_poll_error: 'service_unavailable', events_polled_at: null });
    await due();
    expect(await sweeper().tick()).toMatchObject({ caught_up: 1 });
    expect(await linkRow(linkId)).toMatchObject({ events_poll_error: null, events_polled_at: expect.any(Date) });
  });

  it('a 429 keeps the link untaken until its Retry-After, and a rate limit inside the freshness window leaves the events flowing (MV124, MV125 amended)', async () => {
    const linkId = await connect(floor, KEY_A);
    await sweeper().tick();
    expect(await agencyIntegrationLinkRepository.eventsFlowing(FLOOR_LINK(), 180)).toBe(true);
    await q('UPDATE agency_integration_links SET events_claimed_at = NULL');
    fake.failNext('rate_limited', 'listEvents');
    expect(await sweeper().tick()).toMatchObject({ error: 1 });
    const row = await q('SELECT events_poll_error, events_retry_at - now() AS wait FROM agency_integration_links WHERE id = $1', [linkId]);
    expect(row.rows[0]).toMatchObject({ events_poll_error: 'rate_limited' });
    expect(await agencyIntegrationLinkRepository.eventsFlowing(FLOOR_LINK(), 180)).toBe(true);
    // Not taken before the wait, even with its interval gone by.
    await q('UPDATE agency_integration_links SET events_claimed_at = NULL');
    expect(await sweeper().tick()).toMatchObject({ claimed: 0 });
    await q('UPDATE agency_integration_links SET events_retry_at = now() - interval \'1 second\'');
    expect(await sweeper().tick()).toMatchObject({ claimed: 1, caught_up: 1 });
    // Past the freshness window a rate limit is not flowing.
    await q(`UPDATE agency_integration_links SET events_poll_error = 'rate_limited', events_polled_at = now() - interval '10 minutes'`);
    expect(await agencyIntegrationLinkRepository.eventsFlowing(FLOOR_LINK(), 180)).toBe(false);
  });

  it('a pass stopped at its page bound is behind, and not flowing, until a pass catches up (MV125 amended)', async () => {
    const linkId = await connect(floor, KEY_A);
    for (let n = 0; n < 3; n++) fake.finishRun((await startedRun(floor)).mvRun, 'succeeded');
    expect(await sweeper({ pageSize: 1, maxPages: 2 }).tick()).toMatchObject({ bounded: 1 });
    expect(await linkRow(linkId)).toMatchObject({ events_cursor: 'evt_fake_2', events_poll_error: 'behind', events_polled_at: null });
    expect(await agencyIntegrationLinkRepository.eventsFlowing(FLOOR_LINK(), 180)).toBe(false);
    await due();
    expect(await sweeper({ pageSize: 1, maxPages: 2 }).tick()).toMatchObject({ caught_up: 1 });
    expect(await agencyIntegrationLinkRepository.eventsFlowing(FLOOR_LINK(), 180)).toBe(true);
  });

  it('an apply that threw is counted on the link as its event\'s, under the pass\'s claim; the cursor moving starts the count again (MV121 amended, MV157)', async () => {
    const linkId = await connect(floor, KEY_A);
    const [claim] = await agencyIntegrationLinkRepository.claimEventSweeps(10, 60_000);
    expect(claim).toMatchObject({ events_apply_failures: 0, events_poll_error: null, events_apply_failed_event_id: null, events_apply_passed_event_ids: [] });
    await agencyIntegrationLinkRepository.finishEventSweep(linkId, claim!.events_claimed_at, 'apply_failed', { failedEventId: 'evt_3' });
    await due();
    const [again] = await agencyIntegrationLinkRepository.claimEventSweeps(10, 60_000);
    expect(again).toMatchObject({ events_apply_failures: 1, events_poll_error: 'apply_failed', events_apply_failed_event_id: 'evt_3' });
    // Another pass's claim cannot count.
    expect(await agencyIntegrationLinkRepository.finishEventSweep(linkId, claim!.events_claimed_at, 'apply_failed', { failedEventId: 'evt_3' })).toBe(false);
    // The same event again: one more; another event: 1, for it; the events gone past written as given.
    expect(await agencyIntegrationLinkRepository.finishEventSweep(linkId, again!.events_claimed_at, 'apply_failed', { failedEventId: 'evt_3' })).toBe(true);
    const state = async () => (await q(
      'SELECT events_apply_failures, events_apply_failed_event_id, events_apply_passed_event_ids FROM agency_integration_links WHERE id = $1', [linkId])).rows[0];
    expect(await state()).toEqual({ events_apply_failures: 2, events_apply_failed_event_id: 'evt_3', events_apply_passed_event_ids: [] });
    await agencyIntegrationLinkRepository.finishEventSweep(linkId, again!.events_claimed_at, 'apply_failed', { failedEventId: 'evt_4', passedEventIds: ['evt_3'] });
    expect(await state()).toEqual({ events_apply_failures: 1, events_apply_failed_event_id: 'evt_4', events_apply_passed_event_ids: ['evt_3'] });
    expect(await agencyIntegrationLinkRepository.moveEventsCursor(linkId, again!.events_claimed_at, null, 'evt_9')).toBe(true);
    expect(await state()).toEqual({ events_apply_failures: 0, events_apply_failed_event_id: null, events_apply_passed_event_ids: [] });
  });

  it('the failures in a row are one event\'s: an event that stalls after another\'s failures is never gone past for them (MV121 amended)', async () => {
    const linkId = await connect(floor, KEY_A);
    const e = await startedRun(floor);
    const f = await startedRun(floor);
    fake.finishRun(e.mvRun, 'succeeded');
    fake.finishRun(f.mvRun, 'succeeded');
    // The apply throws for the runs named here, as a fault in the database would.
    const throwing = new Set<string>();
    const real = defaultLinkEventDeps();
    const events = {
      ...real,
      applyAutomationRunEvent: (client: Parameters<typeof real.applyAutomationRunEvent>[0], input: Parameters<typeof real.applyAutomationRunEvent>[1]) =>
        throwing.has(input.runId) ? Promise.reject(new Error('apply fault')) : real.applyAutomationRunEvent(client, input),
    };
    const pass = async () => { await due(); return new IntegrationEventSweep({ ...deps(), events }, { pageSize: 2 }).tick(); };
    const failures = async () => (await q('SELECT events_apply_failures FROM agency_integration_links WHERE id = $1', [linkId])).rows[0]!['events_apply_failures'];

    // E throws on four passes in a row: one short of going past it.
    throwing.add(e.id);
    for (let n = 1; n <= 4; n++) expect(await pass()).toMatchObject({ error: 1 });
    expect(await failures()).toBe(4);
    // E applies; F's send is in flight, so the page stalls: nothing threw, the count starts again.
    throwing.delete(e.id);
    await q(`UPDATE agency_action_runs SET status = 'sending', sent_at = NULL, finished_at = NULL, external_id = NULL, claimed_at = now() WHERE id = $1`, [f.id]);
    expect(await pass()).toMatchObject({ stalled: 1 });
    expect(await runRow(e.id)).toMatchObject({ status: 'delivered' });
    expect(await failures()).toBe(0);
    // F's lease lapses, and its apply throws twice: F is not gone past, the cursor kept before the page.
    await q(`UPDATE agency_action_runs SET claimed_at = now() - interval '10 minutes' WHERE id = $1`, [f.id]);
    throwing.add(f.id);
    for (let n = 1; n <= 2; n++) expect(await pass()).toMatchObject({ error: 1 });
    expect(await failures()).toBe(2);
    expect((await linkRow(linkId)).events_cursor).toBeNull();
    expect(await runRow(f.id)).toMatchObject({ status: 'sending' });
    // Once it applies, F's run takes its outcome and the cursor moves past the page.
    throwing.delete(f.id);
    expect(await pass()).toMatchObject({ caught_up: 1 });
    expect(await runRow(f.id)).toMatchObject({ status: 'delivered', external_id: f.mvRun });
    expect(await linkRow(linkId)).toMatchObject({ events_cursor: 'evt_fake_2', events_poll_error: null });
    expect(await failures()).toBe(0);
  });
});

describe('only the event that built up the count is gone past (MV121 amended, MV157)', () => {
  /** Runs started and finished on the fake, one event each; the apply throws for the runs in `throwing`. */
  async function setupThrowing(count: number) {
    const linkId = await connect(floor, KEY_A);
    const runs = [];
    for (let n = 0; n < count; n++) runs.push(await startedRun(floor));
    for (const r of runs) fake.finishRun(r.mvRun, 'succeeded');
    const throwing = new Set<string>();
    const real = defaultLinkEventDeps();
    const events = {
      ...real,
      applyAutomationRunEvent: (client: Parameters<typeof real.applyAutomationRunEvent>[0], input: Parameters<typeof real.applyAutomationRunEvent>[1]) =>
        throwing.has(input.runId) ? Promise.reject(new Error('apply fault')) : real.applyAutomationRunEvent(client, input),
    };
    const pass = async () => { await due(); return new IntegrationEventSweep({ ...deps(), events }, { pageSize: 10 }).tick(); };
    const state = async () => (await q(
      'SELECT events_cursor, events_apply_failures, events_apply_failed_event_id, events_apply_passed_event_ids FROM agency_integration_links WHERE id = $1',
      [linkId])).rows[0] as { events_cursor: string | null; events_apply_failures: number; events_apply_failed_event_id: string | null; events_apply_passed_event_ids: string[] };
    return { linkId, runs, throwing, pass, state };
  }

  it('one stuck event goes past; others that throw on the same pass stop it, the cursor kept before them, and apply later', async () => {
    const t = await setupThrowing(4);
    const [e1, stuck, e3, e4] = t.runs as [typeof t.runs[0], typeof t.runs[0], typeof t.runs[0], typeof t.runs[0]];
    t.throwing.add(stuck.id);
    for (let n = 1; n <= 5; n++) expect(await t.pass(), `pass ${n}`).toMatchObject({ error: 1 });
    expect(await t.state()).toMatchObject({ events_cursor: null, events_apply_failures: 5, events_apply_failed_event_id: 'evt_fake_2' });
    expect(await runRow(e1.id)).toMatchObject({ status: 'delivered' });
    // Pass 6: the database still times out, and the events after the stuck one throw too.
    t.throwing.add(e3.id);
    t.throwing.add(e4.id);
    expect(await t.pass()).toMatchObject({ error: 1 });
    // The stuck one is gone past; E3 stopped the pass, its count its own; the cursor kept before them.
    expect(await t.state()).toEqual({
      events_cursor: null, events_apply_failures: 1, events_apply_failed_event_id: 'evt_fake_3', events_apply_passed_event_ids: ['evt_fake_2'],
    });
    expect(await runRow(e3.id)).toMatchObject({ status: 'sent' });
    expect(await runRow(e4.id)).toMatchObject({ status: 'sent' });
    // The fault clears for E3 and E4: the stuck one stays gone past (never counted again), they apply,
    // and the cursor moves past the page.
    t.throwing.delete(e3.id);
    t.throwing.delete(e4.id);
    expect(await t.pass()).toMatchObject({ caught_up: 1 });
    expect(await runRow(e3.id)).toMatchObject({ status: 'delivered' });
    expect(await runRow(e4.id)).toMatchObject({ status: 'delivered' });
    expect(await runRow(stuck.id)).toMatchObject({ status: 'sent' });
    expect(await t.state()).toEqual({
      events_cursor: 'evt_fake_4', events_apply_failures: 0, events_apply_failed_event_id: null, events_apply_passed_event_ids: [],
    });
  });

  it('two stuck events on one page: each builds up its own count and is gone past in turn; the link goes on', async () => {
    const t = await setupThrowing(3);
    const [, a, b] = t.runs as [typeof t.runs[0], typeof t.runs[0], typeof t.runs[0]];
    t.throwing.add(a.id);
    t.throwing.add(b.id);
    for (let n = 1; n <= 5; n++) expect(await t.pass(), `A, pass ${n}`).toMatchObject({ error: 1 });
    // A gone past; B stops the pass, then builds up its own five while A stays gone past.
    for (let n = 1; n <= 5; n++) expect(await t.pass(), `B, pass ${n}`).toMatchObject({ error: 1 });
    expect(await t.state()).toMatchObject({ events_cursor: null, events_apply_failures: 5, events_apply_failed_event_id: 'evt_fake_3', events_apply_passed_event_ids: ['evt_fake_2'] });
    expect(await t.pass()).toMatchObject({ caught_up: 1 });
    expect(await t.state()).toMatchObject({ events_cursor: 'evt_fake_3', events_apply_failures: 0, events_apply_passed_event_ids: [] });
  });
});

describe('the status check as the fallback (MV125–MV127)', () => {
  const check = () => new ActionRunStatusCheck({
    ...deps(),
    eventsFlowing: (t, a) => agencyIntegrationLinkRepository.eventsFlowing({ tenantId: t, accountId: a, provider: MAGICKVOICE_PROVIDER }, eventsFreshSeconds(60)),
  });

  /** A WhatsApp run MagickVoice accepted, due for a look, its message on the fake (`queued`). */
  async function message(on: TenantFloor, checks = 0): Promise<string> {
    const { rows } = await q(
      `INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind, transition_at, payload,
                                       status, external_id, sent_at, finished_at, key_ref, tries, next_check_at, checks)
       VALUES ($1, $2, $3, 'r1', '{}'::jsonb, 'campaign.stopped', 'campaign', 'whatsapp_template', clock_timestamp(), '{}'::jsonb, 'sent', 'msg_unknown',
               now() - interval '2 minutes', now(), 'link:1', 1, now() - interval '1 second', $4)
       RETURNING id::text AS id`, [on.tenant, on.account, on.campaigns[0], checks]);
    return rows[0]!.id as string;
  }

  it('while the sweep works for the account a message still sent is next looked at about 15 minutes after its send; without it, 5 minutes after it', async () => {
    await connect(floor, KEY_A);
    const quiet = await message(floor);
    fake.failNext('rate_limited', 'getMessage');
    await check().tick();
    const full = await runRow(quiet);
    // The full schedule's next mark, timed from the send (MV73 amended).
    expect((full.next_check_at as Date).getTime() - (full.sent_at as Date).getTime()).toBe(5 * 60_000);
    await sweeper().tick();
    const thinned = await message(floor);
    fake.failNext('rate_limited', 'getMessage');
    await check().tick();
    const row = await runRow(thinned);
    const after = (row.next_check_at as Date).getTime() - (row.sent_at as Date).getTime();
    expect(after).toBe(15 * 60_000);
  });

  it('the bound: the look that reaches it asks and stops; a claim past it stops without asking', async () => {
    await connect(floor, KEY_A);
    const last = await message(floor, STATUS_CHECK_MAX_LOOKS - 1);
    fake.failNext('service_unavailable', 'getMessage');
    expect(await check().tick()).toMatchObject({ error: 1 });
    expect(await runRow(last)).toMatchObject({ status: 'sent', next_check_at: null, checks: STATUS_CHECK_MAX_LOOKS });
    await q('DELETE FROM agency_action_runs');
    const past = await message(floor, STATUS_CHECK_MAX_LOOKS);
    const before = fake.calls.filter((c) => c.method === 'getMessage').length;
    expect(await check().tick()).toMatchObject({ stopped: 1 });
    expect(fake.calls.filter((c) => c.method === 'getMessage')).toHaveLength(before);
    expect(await runRow(past)).toMatchObject({ status: 'sent', reason: 'delivery_status_unchecked', next_check_at: null });
  });

  it('a started automation whose finish never came is read by its fallback look and takes its outcome', async () => {
    await connect(floor, KEY_A);
    const { id, mvRun } = await startedRun(floor, KEY_A, { nextCheck: true });
    // Finished at MagickVoice, its event lost: the look finds it.
    fake.finishRun(mvRun, 'failed', { code: 'step_failed', message: 'x' });
    expect(await check().tick()).toMatchObject({ moved: 1 });
    expect(await runRow(id)).toMatchObject({ status: 'failed', reason: 'automation_failed', next_check_at: null, finished_at: expect.any(Date) });
    expect(fake.calls.filter((c) => c.method === 'getAutomationRun')).toHaveLength(1);
  });

  it('a fallback look racing its automation_run.finished: the event lands while the look reads, and the look\'s write is fenced off', async () => {
    const linkId = await connect(floor, KEY_A, SECRET);
    const { id, mvRun } = await startedRun(floor, KEY_A, { nextCheck: true });
    const read = fake.getAutomationRun.bind(fake);
    // MagickVoice finishes the run as the look reads it (still running); its event arrives before the look writes.
    fake.getAutomationRun = async (key, runId) => {
      const answer = await read(key, runId);
      const event = fake.finishRun(mvRun, 'succeeded')!;
      expect((await deliver(linkId, event)).statusCode).toBe(200);
      return answer;
    };
    try {
      expect(await check().tick()).toMatchObject({ fenced: 1, unchanged: 0 });
    } finally {
      fake.getAutomationRun = read;
    }
    expect(await runRow(id)).toMatchObject({ status: 'delivered', next_check_at: null });
    expect(await eventRows(linkId)).toEqual([{ event_id: 'evt_fake_1', result: 'applied' }]);
  });

  it('the other way round: the look takes the outcome first, and the event then moves nothing', async () => {
    const linkId = await connect(floor, KEY_A, SECRET);
    const { id, mvRun } = await startedRun(floor, KEY_A, { nextCheck: true });
    const event = fake.finishRun(mvRun, 'failed', { code: 'step_failed', message: 'x' })!;
    expect(await check().tick()).toMatchObject({ moved: 1 });
    expect(await runRow(id)).toMatchObject({ status: 'failed', reason: 'automation_failed' });
    expect((await deliver(linkId, event)).statusCode).toBe(200);
    expect(await runRow(id)).toMatchObject({ status: 'failed', reason: 'automation_failed', next_check_at: null });
    expect(await eventRows(linkId)).toEqual([{ event_id: event.id, result: 'unchanged' }]);
  });

  it('a started automation still running is looked at again on the thinned schedule', async () => {
    await connect(floor, KEY_A);
    const { id } = await startedRun(floor, KEY_A, { nextCheck: true });
    expect(await check().tick()).toMatchObject({ unchanged: 1 });
    const row = await runRow(id);
    expect(row).toMatchObject({ status: 'sent', reason: null, checks: 1 });
    expect((row.next_check_at as Date).getTime() - (row.sent_at as Date).getTime()).toBe(15 * 60_000);
  });
});
