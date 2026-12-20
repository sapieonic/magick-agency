import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What agents can see (docs/decisions.md AV) through the REAL app (`buildApp` with a real context:
 * Postgres, Redis, the agency runtime; Firebase's token check is the one stub, and the recording
 * proxy's carrier fetch, which this file does not test):
 *
 *  - the setting: PATCH, GET, the write's refusals (nothing written), an agent refused;
 *  - My customers: the masked number, "Name only", the outcome filter (only the allowed codes, a
 *    refused code, a campaign without the filter) and its counts on the summary;
 *  - customer history: each call by its own campaign's policy ("Search a number" off, this
 *    campaign's customers only, past outcomes off), a supervisor unaffected;
 *  - the agent's recording route: every gate, each on its own, and the audit row of a play.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'agent-visibility-secret-0123456789ab';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));
// The carrier fetch is the proxy's own (tested in its suites): here a call that passed every gate
// answers 200 with a marker.
vi.mock('../../../src/utils/recording-proxy.js', () => ({
  proxyCallRecording: vi.fn(async (_call: unknown, _req: unknown, reply: { code: (n: number) => { send: (b: string) => unknown } }) =>
    reply.code(200).send('RECORDING-BYTES')),
}));

import { randomUUID } from 'node:crypto';
import { proxyCallRecording } from '../../../src/utils/recording-proxy.js';
import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  call, drainAudits, seedFloor, startLoadApp, stopLoadApp, verifyTestToken,
  type Actor, type LoadApp, type TenantFloor,
} from '../load/load-harness.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { accountSettingsRepository } from '@magick-agency/db/repositories/account-settings.repository';

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
const app = () => loaded.app;
const pool = () => getTestPool();

const SUP = () => floor.supervisors[0]!;
const A = () => floor.agents[0]!;
const B = () => floor.agents[1]!;
const C = () => floor.agents[2]!; // staffed on nothing
const ONE = () => floor.campaigns[0]!;
const TWO = () => floor.campaigns[1]!;

const NUMBER = '+919876543210';

async function setVisibility(campaignId: string, v: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<void> {
  const sets = Object.keys(extra).map((k, i) => `${k} = $${i + 3}`);
  await pool().query(
    `UPDATE agency_campaigns SET agent_visibility = $2::jsonb${sets.length ? `, ${sets.join(', ')}` : ''} WHERE id = $1`,
    [campaignId, JSON.stringify(v), ...Object.values(extra)],
  );
  // The campaign row is read fresh by every reader under test; nothing to invalidate.
}

async function insert(table: string, cols: Record<string, unknown>): Promise<string> {
  const id = (cols['id'] as string | undefined) ?? randomUUID();
  const row = { id, ...cols };
  const keys = Object.keys(row);
  await pool().query(
    `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  );
  return id;
}

const contact = (campaignId: string, o: Record<string, unknown> = {}) => insert('agency_contacts', {
  campaign_id: campaignId, tenant_id: floor.tenant, account_id: floor.account,
  phone_e164: `+9198${Math.floor(Math.random() * 1e8).toString().padStart(8, '0')}`,
  context: JSON.stringify({ name: 'Asha Rao', city: 'Pune', loan_no: 'LN-42' }), state: 'exhausted', attempt_count: 1, ...o,
});

const session = (campaignId: string, agent: Actor) => insert('agency_agent_sessions', {
  tenant_id: floor.tenant, account_id: floor.account, campaign_id: campaignId, agent_user_id: agent.id, state: 'offline',
  left_at: new Date(),
});

const attempt = (campaignId: string, contactId: string, sessionId: string, o: Record<string, unknown> = {}) => insert('agency_call_attempts', {
  campaign_id: campaignId, contact_id: contactId, tenant_id: floor.tenant, account_id: floor.account,
  attempt_number: 1, caller_id: '+919000000001', reserved_agent_id: sessionId, state: 'ended', outcome: 'connected',
  dialed_at: new Date(Date.now() - 3_600_000), ended_at: new Date(Date.now() - 3_500_000), ...o,
});

const mediaLeg = (campaignId: string | null, o: Record<string, unknown> = {}) => insert('agency_calls', {
  tenant_id: floor.tenant, account_id: floor.account, caller_id: '+919000000001', destination_phone: NUMBER,
  campaign_id: campaignId, recording_requested: true, recording_url: 'https://recordings.example.com/r.mp3', ...o,
});

async function allowRecording(on: boolean): Promise<void> {
  await pool().query(
    `INSERT INTO account_settings (tenant_id, account_id, allow_recording) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, account_id) DO UPDATE SET allow_recording = EXCLUDED.allow_recording`,
    [floor.tenant, floor.account, on],
  );
  // The settings row is cached per process (read-through, TTL): drop it, as the settings route does.
  accountSettingsRepository.invalidate(floor.tenant, floor.account);
}

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = (await seedFloor({ tenants: 2, agentsPerTenant: 3, supervisorsPerTenant: 1, campaignsPerTenant: 2, campaignStatus: 'running' })) as [TenantFloor, TenantFloor];
  await pool().query(
    `INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value)
     VALUES ('agency_contact_assignment_enabled', 'tenant', $1, 'true'::jsonb)`, [floor.tenant]);
  await getFeatureFlagService().invalidate({ tenantId: floor.tenant });
  // A and B are on campaign ONE; B also on TWO; C on nothing.
  for (const [campaign, agent] of [[ONE(), A()], [ONE(), B()], [TWO(), B()]] as const) {
    await pool().query(
      'INSERT INTO agency_campaign_agents (tenant_id, account_id, campaign_id, user_id) VALUES ($1, $2, $3, $4)',
      [floor.tenant, floor.account, campaign, agent.id]);
  }
});

afterAll(async () => {
  await stopLoadApp(loaded);
});

beforeEach(async () => {
  for (const id of [ONE(), TWO()]) await setVisibility(id, {}, { phone_display: 'full', record_calls: true, context_display: '{}' });
  await pool().query('DELETE FROM agency_call_attempts WHERE tenant_id = $1', [floor.tenant]);
  await pool().query('DELETE FROM agency_contacts WHERE tenant_id = $1', [floor.tenant]);
  await allowRecording(true);
});

describe('the setting (PATCH, GET)', () => {
  it('a supervisor saves it, reads it back, and replaces it whole; {} is every default', async () => {
    const value = { customer_details: 'card_facts', call_history: 'last_3', past_outcomes: false, recordings: 'own', outcome_filter: true, outcome_filter_codes: ['interested'], number_search: 'campaign' };
    const patched = await call(app(), 'PATCH', `/proxy/agency/campaigns/${ONE()}`, SUP(), floor, { agent_visibility: value });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().agent_visibility).toEqual(value);
    const read = await call(app(), 'GET', `/proxy/agency/campaigns/${ONE()}`, SUP(), floor);
    expect(read.json().agent_visibility).toEqual(value);
    const reset = await call(app(), 'PATCH', `/proxy/agency/campaigns/${ONE()}`, SUP(), floor, { agent_visibility: { recordings: 'all' } });
    expect(reset.json().agent_visibility).toEqual({ recordings: 'all' });
  });

  it('refuses a bad value naming its field, and writes nothing', async () => {
    await setVisibility(ONE(), { recordings: 'own' });
    for (const bad of [{ recordings: 'mine' }, { colour: 'red' }, [], null, { outcome_filter_codes: ['a', 'a'] }]) {
      const res = await call(app(), 'PATCH', `/proxy/agency/campaigns/${ONE()}`, SUP(), floor, { agent_visibility: bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.body).toMatch(/agent_visibility/);
    }
    const { rows } = await pool().query('SELECT agent_visibility FROM agency_campaigns WHERE id = $1', [ONE()]);
    expect(rows[0].agent_visibility).toEqual({ recordings: 'own' });
  });

  it('an agent cannot change it', async () => {
    const res = await call(app(), 'PATCH', `/proxy/agency/campaigns/${ONE()}`, A(), floor, { agent_visibility: { recordings: 'all' } });
    expect(res.statusCode).toBe(403);
  });
});

describe('My customers', () => {
  async function seedOwn(): Promise<void> {
    for (const code of ['interested', 'interested', 'voicemail', 'callback']) {
      await contact(ONE(), { assigned_user_id: A().id, assigned_at: new Date(), last_disposition: code });
    }
    await contact(ONE(), { assigned_user_id: B().id, assigned_at: new Date(), last_disposition: 'interested' });
  }

  it('the default: no outcome filter, the number in full, every hero column', async () => {
    await seedOwn();
    const summary = await call(app(), 'GET', `/proxy/agency/my-contacts/summary?campaign_id=${ONE()}`, A(), floor);
    expect(summary.statusCode, summary.body).toBe(200);
    expect(summary.json().outcome_filter).toBeNull();
    const list = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}`, A(), floor);
    expect(list.json().rows).toHaveLength(4);
    expect(list.json().rows[0].phone_e164).toMatch(/^\+9198\d{8}$/);
    const refused = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&last_disposition=interested`, A(), floor);
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toMatch(/not turned on the outcome filter/);
  });

  it('the outcome filter: only the allowed outcomes, their counts, and the filtered list', async () => {
    await seedOwn();
    await setVisibility(ONE(), { outcome_filter: true, outcome_filter_codes: ['voicemail', 'interested', 'gone'] });
    const summary = await call(app(), 'GET', `/proxy/agency/my-contacts/summary?campaign_id=${ONE()}`, A(), floor);
    // The catalog's order; a code the catalog no longer has is not offered; only A's contacts counted.
    expect(summary.json().outcome_filter).toEqual({
      outcomes: [{ code: 'interested', label: 'Interested', count: 2 }, { code: 'voicemail', label: 'Voicemail', count: 1 }],
    });
    const filtered = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&last_disposition=interested`, A(), floor);
    expect(filtered.statusCode, filtered.body).toBe(200);
    expect(filtered.json().rows.map((r: { last_disposition: string }) => r.last_disposition)).toEqual(['interested', 'interested']);
    const both = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&last_disposition=interested&last_disposition=voicemail`, A(), floor);
    expect(both.json().rows).toHaveLength(3);
    const notAllowed = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&last_disposition=callback`, A(), floor);
    expect(notAllowed.statusCode).toBe(400);
    expect(notAllowed.body).toMatch(/only by the outcomes your supervisor has chosen/);
  });

  it('a masked campaign sends the number masked; "Name only" sends the name alone', async () => {
    await contact(ONE(), { assigned_user_id: A().id, assigned_at: new Date(), phone_e164: NUMBER });
    // A card that chose its facts: the hero is the name, then the facts (AS19).
    await setVisibility(ONE(), { customer_details: 'name_only' }, {
      phone_display: 'masked',
      context_display: JSON.stringify({ roles: { name: 'name' }, facts: [{ column: 'loan_no', label: 'Loan', key: 'loan_no' }] }),
    });
    const list = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}`, A(), floor);
    const row = list.json().rows[0];
    expect(row.phone_e164).toBe('98••• ••210');
    expect(list.body).not.toContain('9876543210');
    expect(row.hero).toEqual([{ name: 'name', value: 'Asha Rao' }]);
  });
});

describe('customer history: each call by its own campaign', () => {
  async function seedHistory() {
    const c1 = await contact(ONE(), { phone_e164: NUMBER });
    const c2 = await contact(TWO(), { phone_e164: NUMBER });
    const sa = await session(ONE(), A());
    const sb = await session(ONE(), B());
    const sb2 = await session(TWO(), B());
    const mine = await attempt(ONE(), c1, sa, { disposition_code: 'interested', notes: 'mine' });
    const theirs = await attempt(ONE(), c1, sb, { disposition_code: 'voicemail', notes: 'theirs', attempt_number: 2 });
    const onTwo = await attempt(TWO(), c2, sb2, { disposition_code: 'interested', notes: 'two' });
    return { mine, theirs, onTwo };
  }
  const search = async (actor: Actor) => {
    const res = await call(app(), 'POST', '/proxy/agency/customers/search', actor, floor, { by: 'phone', value: NUMBER, country: 'IN' });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };
  const calls = (body: { timeline: { entries: Array<Record<string, unknown>> } }) =>
    body.timeline.entries.filter((e) => e['kind'] === 'campaign_call');

  it('the defaults: an agent finds every campaign\'s calls (today\'s reach)', async () => {
    const ids = await seedHistory();
    const body = await search(A());
    expect(calls(body).map((e) => e['attempt_id']).sort()).toEqual([ids.mine, ids.theirs, ids.onTwo].sort());
  });

  it('"Search a number" off hides that campaign from an agent, not from a supervisor', async () => {
    const ids = await seedHistory();
    await setVisibility(TWO(), { number_search: 'off' });
    const agent = await search(A());
    expect(calls(agent).map((e) => e['attempt_id'])).not.toContain(ids.onTwo);
    expect(JSON.stringify(agent)).not.toContain(TWO());
    const sup = await search(SUP());
    expect(calls(sup).map((e) => e['attempt_id'])).toContain(ids.onTwo);
  });

  it('"This campaign\'s customers": only an agent staffed on it finds them', async () => {
    const ids = await seedHistory();
    await setVisibility(TWO(), { number_search: 'campaign' });
    expect(calls(await search(A())).map((e) => e['attempt_id'])).not.toContain(ids.onTwo);
    expect(calls(await search(B())).map((e) => e['attempt_id'])).toContain(ids.onTwo);
  });

  it('past outcomes off: another agent\'s outcome and notes are not sent; the agent\'s own are', async () => {
    const ids = await seedHistory();
    await setVisibility(ONE(), { past_outcomes: false });
    const entries = calls(await search(A()));
    const theirs = entries.find((e) => e['attempt_id'] === ids.theirs)!;
    const mine = entries.find((e) => e['attempt_id'] === ids.mine)!;
    expect(theirs).toMatchObject({ disposition_code: null, notes: null });
    expect(mine).toMatchObject({ disposition_code: 'interested', notes: 'mine' });
    // A supervisor reads them all.
    const sup = calls(await search(SUP())).find((e) => e['attempt_id'] === ids.theirs)!;
    expect(sup).toMatchObject({ disposition_code: 'voicemail', notes: 'theirs' });
    expect(sup).not.toHaveProperty('agent_play');
  });
});

describe('customer history: no outcome leaks through filters, options or callbacks (AV5, AV14)', () => {
  const search = async (actor: Actor) => {
    const res = await call(app(), 'POST', '/proxy/agency/customers/search', actor, floor, { by: 'phone', value: NUMBER, country: 'IN' });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  };

  it('past outcomes off: no outcome options, a code filter that skips calls whose outcome is hidden, and no other agent\'s call-later', async () => {
    const c1 = await contact(ONE(), { phone_e164: NUMBER });
    const sa = await session(ONE(), A());
    const sb = await session(ONE(), B());
    const mine = await attempt(ONE(), c1, sa, { disposition_code: 'voicemail', notes: 'mine' });
    const theirs = await attempt(ONE(), c1, sb, {
      disposition_code: 'voicemail', notes: 'theirs', attempt_number: 2, callback_at: new Date(Date.now() + 86_400_000),
    });
    await setVisibility(ONE(), { past_outcomes: false });

    const agent = await search(A());
    expect(agent.summary.filter_options).toMatchObject({ disposition_codes: [], outcomes: [], agents: [] });
    expect(agent.timeline.entries.filter((e: { kind: string }) => e.kind === 'callback')).toEqual([]);
    const sup = await search(SUP());
    expect(sup.summary.filter_options.disposition_codes).toEqual(['voicemail']);
    expect(sup.timeline.entries.filter((e: { kind: string }) => e.kind === 'callback')).toHaveLength(1);

    const page = await call(app(), 'POST', '/proxy/agency/customers/timeline', A(), floor, {
      search_id: agent.search_id, filters: { disposition_codes: ['voicemail'] }, limit: 50,
    });
    expect(page.statusCode, page.body).toBe(200);
    const ids = page.json().entries.map((e: { attempt_id?: string }) => e.attempt_id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(theirs);
  });

  /** Every page of the timeline at `limit` 1: the entries' keys and every cursor's decoded key. */
  async function walk(actor: Actor, searchId: string, filters: Record<string, unknown>) {
    const keys: string[] = [];
    const cursorKeys: string[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < 50; n++) {
      const res = await call(app(), 'POST', '/proxy/agency/customers/timeline', actor, floor, {
        search_id: searchId, filters, limit: 1, ...(cursor ? { cursor } : {}),
      });
      expect(res.statusCode, res.body).toBe(200);
      const page = res.json() as { entries: Array<{ key: string }>; next_cursor: string | null };
      keys.push(...page.entries.map((e) => e.key));
      if (!page.next_cursor) break;
      cursorKeys.push(JSON.parse(Buffer.from(page.next_cursor, 'base64url').toString('utf8')).key as string);
      // Every page that offers a next one carries an entry: none is cut at a hidden row alone.
      expect(page.entries).toHaveLength(1);
      cursor = page.next_cursor;
    }
    return { keys, cursorKeys };
  }

  it('the cursor never names a call the agent is not shown (an outcome filter, limit 1)', async () => {
    const c1 = await contact(ONE(), { phone_e164: NUMBER });
    const sa = await session(ONE(), A());
    const sb = await session(ONE(), B());
    const hour = 3_600_000;
    const older = await attempt(ONE(), c1, sa, { disposition_code: 'voicemail', created_at: new Date(Date.now() - 5 * hour), dialed_at: new Date(Date.now() - 5 * hour), ended_at: new Date(Date.now() - 5 * hour) });
    const theirs = await attempt(ONE(), c1, sb, { disposition_code: 'voicemail', attempt_number: 2, created_at: new Date(Date.now() - 2 * hour), dialed_at: new Date(Date.now() - 2 * hour), ended_at: new Date(Date.now() - 2 * hour) });
    const mine = await attempt(ONE(), c1, sa, { disposition_code: 'voicemail', attempt_number: 3, created_at: new Date(Date.now() - 3 * hour), dialed_at: new Date(Date.now() - 3 * hour), ended_at: new Date(Date.now() - 3 * hour) });
    await setVisibility(ONE(), { past_outcomes: false });
    const agent = await search(A());
    const walked = await walk(A(), agent.search_id, { disposition_codes: ['voicemail'] });
    expect(walked.keys).toEqual([`campaign_call:${mine}`, `campaign_call:${older}`]);
    expect(walked.cursorKeys).toEqual([`campaign_call:${mine}`]);
    expect(JSON.stringify(walked)).not.toContain(theirs);
    // A supervisor pages through all three.
    const sup = await walk(SUP(), (await search(SUP())).search_id, { disposition_codes: ['voicemail'] });
    expect(sup.keys).toEqual([`campaign_call:${theirs}`, `campaign_call:${mine}`, `campaign_call:${older}`]);
  });

  it('the cursor never names a call of a campaign "Search a number" hides (limit 1)', async () => {
    const c1 = await contact(ONE(), { phone_e164: NUMBER });
    const c2 = await contact(TWO(), { phone_e164: NUMBER });
    const hour = 3_600_000;
    const sa = await session(ONE(), A());
    const sb2 = await session(TWO(), B());
    const hidden: string[] = [];
    for (let n = 1; n <= 4; n++) {
      hidden.push(await attempt(TWO(), c2, sb2, { attempt_number: n, created_at: new Date(Date.now() - n * hour), dialed_at: new Date(Date.now() - n * hour), ended_at: new Date(Date.now() - n * hour) }));
    }
    const mine = await attempt(ONE(), c1, sa, { created_at: new Date(Date.now() - 9 * hour), dialed_at: new Date(Date.now() - 9 * hour), ended_at: new Date(Date.now() - 9 * hour) });
    await setVisibility(TWO(), { number_search: 'off' });
    const agent = await search(A());
    const walked = await walk(A(), agent.search_id, { channel: 'campaign' });
    expect(walked.keys).toEqual([`campaign_call:${mine}`]);
    expect(walked.cursorKeys).toEqual([]);
    for (const id of hidden) expect(JSON.stringify(walked)).not.toContain(id);
  });

  it('contact fields follow the campaign\'s policy: a masked campaign masks a number among them', async () => {
    await contact(ONE(), { phone_e164: NUMBER, context: JSON.stringify({ name: 'Asha Rao', alt_mobile: '9811122233' }) });
    await setVisibility(ONE(), {}, {
      phone_display: 'masked',
      context_display: JSON.stringify({ roles: { name: 'name' }, facts: [{ column: 'alt_mobile', label: 'Alt mobile', key: 'alt_mobile' }] }),
    });
    const agent = await search(A());
    expect(JSON.stringify(agent.summary.contacts)).not.toContain('9811122233');
    expect(JSON.stringify((await search(SUP())).summary.contacts)).toContain('9811122233');
  });
});

describe('My customers and my-attempts: no probing a hidden value (AV14, AV5)', () => {
  it('a masked campaign searches only a whole number; "Name only" searches only the name', async () => {
    await contact(ONE(), { assigned_user_id: A().id, assigned_at: new Date(), phone_e164: NUMBER });
    // The card's columns are the hero `q` searches: the name, then the loan number.
    await setVisibility(ONE(), { customer_details: 'name_only' }, {
      phone_display: 'masked',
      context_display: JSON.stringify({ roles: { name: 'name' }, facts: [{ column: 'loan_no', label: 'Loan', key: 'loan_no' }] }),
    });
    const part = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&phone=43210`, A(), floor);
    expect(part.statusCode).toBe(400);
    expect(part.body).toMatch(/whole number/);
    const whole = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&phone=${encodeURIComponent(NUMBER)}`, A(), floor);
    expect(whole.json().rows).toHaveLength(1);
    // A word search with a digit in it is refused where numbers are masked: a text column may hold a number.
    const digits = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&q=LN-42`, A(), floor);
    expect(digits.statusCode).toBe(400);
    expect(digits.json().details.fieldErrors.q[0]).toMatch(/without digits/);
    expect((await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&q=LN`, A(), floor)).json().rows).toEqual([]);
    expect((await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&q=Asha`, A(), floor)).json().rows).toHaveLength(1);
    // my-attempts: a part of a number is refused while a campaign the agent has worked masks.
    await session(ONE(), A());
    const attempts = await call(app(), 'GET', '/proxy/agency/my-attempts?phone=43210', A(), floor);
    expect(attempts.statusCode).toBe(400);
    await pool().query(`UPDATE agency_campaigns SET agent_visibility = '{}'::jsonb, phone_display = 'full' WHERE id = $1`, [ONE()]);
    expect((await call(app(), 'GET', '/proxy/agency/my-attempts?phone=43210', A(), floor)).statusCode).toBe(200);
    // A masking campaign the agent never worked (no session of theirs on it) lists none of their calls: not refused.
    await pool().query('DELETE FROM agency_agent_sessions WHERE campaign_id = $1', [TWO()]);
    await pool().query(`UPDATE agency_campaigns SET phone_display = 'masked' WHERE id = $1`, [TWO()]);
    expect((await call(app(), 'GET', '/proxy/agency/my-attempts?phone=43210', A(), floor)).statusCode).toBe(200);
    expect((await call(app(), 'GET', '/proxy/agency/my-attempts?phone=43210', B(), floor)).statusCode).toBe(200);
    await session(TWO(), B());
    expect((await call(app(), 'GET', '/proxy/agency/my-attempts?phone=43210', B(), floor)).statusCode).toBe(400);
    expect((await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&q=LN-42`, A(), floor)).json().rows).toHaveLength(1);
  });

  it('"card facts only": the hero and q keep to the card\'s columns; a text number is not found by its digits', async () => {
    await contact(ONE(), {
      assigned_user_id: A().id, assigned_at: new Date(), phone_e164: NUMBER,
      context: JSON.stringify({ name: 'Asha Rao', city: 'Pune', loan_no: 'LN-42', remark: 'Prefers evenings', alt: '9811122233' }),
    });
    await setVisibility(ONE(), { customer_details: 'card_facts' }, {
      context_display: JSON.stringify({
        roles: { name: 'name', place: 'city' }, hero: ['name', 'city', 'loan_no', 'remark', 'alt'],
        facts: [{ column: 'loan_no', label: 'Loan', key: 'loan_no' }],
      }),
    });
    const list = (await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}`, A(), floor)).json();
    // With chosen facts the hero is the name and the facts' columns (the card's), never More details.
    expect(list.rows[0].hero.map((h: { name: string }) => h.name)).toEqual(['name', 'loan_no']);
    expect(JSON.stringify(list)).not.toContain('Prefers evenings');
    expect((await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&q=evenings`, A(), floor)).json().rows).toEqual([]);
    expect((await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&q=Asha`, A(), floor)).json().rows).toHaveLength(1);
    // Masked: an untyped column holding a number (the rows mask it) cannot be probed by its digits.
    await pool().query(`UPDATE agency_campaigns SET phone_display = 'masked', agent_visibility = '{}'::jsonb WHERE id = $1`, [ONE()]);
    const masked = await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}&q=98111`, A(), floor);
    expect(masked.statusCode).toBe(400);
    // The summary says so, whatever rows the list holds (the console asks before it sends).
    expect((await call(app(), 'GET', `/proxy/agency/my-contacts/summary?campaign_id=${ONE()}`, A(), floor)).json().phone_display).toBe('masked');
    expect(JSON.stringify((await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}`, A(), floor)).json())).not.toContain('9811122233');
  });

  it('past outcomes off: another agent\'s latest outcome is not sent, the agent\'s own is; the outcome filter is not offered', async () => {
    const theirs = await contact(ONE(), { assigned_user_id: A().id, assigned_at: new Date(), last_disposition: 'interested' });
    await attempt(ONE(), theirs, await session(ONE(), B()), { disposition_code: 'interested', dispositioned_at: new Date() });
    const own = await contact(ONE(), { assigned_user_id: A().id, assigned_at: new Date(), last_disposition: 'voicemail' });
    await attempt(ONE(), own, await session(ONE(), A()), { disposition_code: 'voicemail', dispositioned_at: new Date() });
    await setVisibility(ONE(), { past_outcomes: false, outcome_filter: true, outcome_filter_codes: ['interested'] });
    const rows = (await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}`, A(), floor)).json().rows as Array<Record<string, unknown>>;
    expect(rows.find((r) => r['id'] === theirs)).toMatchObject({ last_disposition: null, last_by_me: false });
    expect(rows.find((r) => r['id'] === own)).toMatchObject({ last_disposition: 'voicemail', last_by_me: true });
    const summary = await call(app(), 'GET', `/proxy/agency/my-contacts/summary?campaign_id=${ONE()}`, A(), floor);
    expect(summary.json().outcome_filter).toBeNull();
    expect(summary.json().phone_display).toBe('full');
  });
});

describe('Mark DNC from the station (AV3)', () => {
  it('an agent marks only their own call, and on a masking campaign is answered with the number masked; a supervisor whole', async () => {
    await setVisibility(ONE(), {}, { phone_display: 'masked' });
    const c1 = await contact(ONE(), { phone_e164: NUMBER, state: 'connected' });
    const mine = await attempt(ONE(), c1, await session(ONE(), A()));
    // Another agent's attempt: refused (403 not_your_attempt, as a disposition on it is), and nothing is marked.
    const c2 = await contact(ONE(), { phone_e164: '+919811122233', state: 'connected' });
    const theirs = await attempt(ONE(), c2, await session(ONE(), B()));
    const refused = await call(app(), 'POST', `/proxy/agency/attempts/${theirs}/dnc`, A(), floor, { scope: 'campaign' });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().code).toBe('not_your_attempt');
    expect(refused.body).not.toContain('9811122233');
    const after = await pool().query('SELECT state FROM agency_contacts WHERE id = $1', [c2]);
    expect(after.rows[0].state).toBe('connected');
    // A malformed id is unknown too.
    expect((await call(app(), 'POST', '/proxy/agency/attempts/not-a-uuid/dnc', A(), floor, { scope: 'campaign' })).statusCode).toBe(404);

    const own = await call(app(), 'POST', `/proxy/agency/attempts/${mine}/dnc`, A(), floor, { scope: 'campaign' });
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json()).toMatchObject({ attempt_id: mine, contact_state: 'suppressed' });
    expect(own.json().phone_e164).not.toBe(NUMBER);
    expect(own.body).not.toContain('9876543210');

    // A supervisor marks any attempt of the account and is answered whole.
    const sup = await call(app(), 'POST', `/proxy/agency/attempts/${theirs}/dnc`, SUP(), floor, { scope: 'campaign' });
    expect(sup.statusCode, sup.body).toBe(200);
    expect(sup.json().phone_e164).toBe('+919811122233');
  });

  it('a campaign that shows numbers answers the agent whole', async () => {
    const c1 = await contact(ONE(), { phone_e164: NUMBER, state: 'connected' });
    const mine = await attempt(ONE(), c1, await session(ONE(), A()));
    const own = await call(app(), 'POST', `/proxy/agency/attempts/${mine}/dnc`, A(), floor, { scope: 'campaign' });
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json().phone_e164).toBe(NUMBER);
  });
});

describe('My customers: whose is the latest outcome (AV5, last_by_me)', () => {
  const softphoneOutcome = async (agent: Actor, contactId: string, code: string, at: Date) => {
    const s = await insert('agency_agent_sessions', {
      tenant_id: floor.tenant, account_id: floor.account, kind: 'softphone', campaign_id: null, agent_user_id: agent.id, state: 'offline', left_at: new Date(),
    });
    return insert('agency_manual_calls', {
      tenant_id: floor.tenant, account_id: floor.account, session_id: s, agent_user_id: agent.id, destination_e164: NUMBER,
      caller_id: '+919000000001', campaign_id: ONE(), contact_id: contactId, state: 'ended', outcome: 'connected',
      dialed_at: at, ended_at: at, disposition_code: code, dispositioned_at: at, dispositioned_by_user_id: agent.id,
    });
  };
  const rowsOf = async () => (await call(app(), 'GET', `/proxy/agency/my-contacts?campaign_id=${ONE()}`, A(), floor)).json().rows as Array<Record<string, unknown>>;

  it('another agent\'s soft-phone outcome after the agent\'s own dialler call is not "mine"; the agent\'s own soft-phone outcome is', async () => {
    const hour = 3_600_000;
    const theirs = await contact(ONE(), { assigned_user_id: A().id, assigned_at: new Date(), phone_e164: NUMBER, last_disposition: 'interested' });
    await attempt(ONE(), theirs, await session(ONE(), A()), { disposition_code: 'voicemail', dispositioned_at: new Date(Date.now() - 2 * hour) });
    await softphoneOutcome(B(), theirs, 'interested', new Date(Date.now() - hour));
    const own = await contact(ONE(), { assigned_user_id: A().id, assigned_at: new Date(), last_disposition: 'interested' });
    await attempt(ONE(), own, await session(ONE(), B()), { disposition_code: 'voicemail', dispositioned_at: new Date(Date.now() - 2 * hour) });
    await softphoneOutcome(A(), own, 'interested', new Date(Date.now() - hour));
    await setVisibility(ONE(), { past_outcomes: false });
    const rows = await rowsOf();
    expect(rows.find((r) => r['id'] === theirs)).toMatchObject({ last_by_me: false, last_disposition: null });
    expect(rows.find((r) => r['id'] === own)).toMatchObject({ last_by_me: true, last_disposition: 'interested' });
  });

  it('an outcome whose call is not found is nobody\'s (fail closed)', async () => {
    const c = await contact(ONE(), { assigned_user_id: A().id, assigned_at: new Date(), last_disposition: 'interested' });
    await attempt(ONE(), c, await session(ONE(), A()), { disposition_code: 'voicemail', dispositioned_at: new Date() });
    await setVisibility(ONE(), { past_outcomes: false });
    expect((await rowsOf()).find((r) => r['id'] === c)).toMatchObject({ last_by_me: false, last_disposition: null });
  });
});

describe('fail closed: a call whose campaign is gone (AV1)', () => {
  it('the soft phone\'s detail sends no context and no history; customer history hides the call from an agent, not a supervisor', async () => {
    const c = await contact(ONE(), { phone_e164: NUMBER });
    await attempt(ONE(), c, await session(ONE(), B()), { disposition_code: 'voicemail', notes: 'theirs' });
    const s = await insert('agency_agent_sessions', {
      tenant_id: floor.tenant, account_id: floor.account, kind: 'softphone', campaign_id: null, agent_user_id: A().id, state: 'offline', left_at: new Date(),
    });
    // Tagged with a campaign that no longer exists (the manual call keeps no foreign key to it).
    const gone = randomUUID();
    const id = await insert('agency_manual_calls', {
      tenant_id: floor.tenant, account_id: floor.account, session_id: s, agent_user_id: A().id, destination_e164: NUMBER,
      caller_id: '+919000000001', campaign_id: gone, contact_id: c,
    });
    const detail = await call(app(), 'GET', `/proxy/agency/softphone/calls/${id}`, A(), floor);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().call.contact).toMatchObject({ context: {}, prior_attempts: [] });
    expect(detail.body).not.toContain('Asha Rao');

    const search = async (actor: Actor) => {
      const res = await call(app(), 'POST', '/proxy/agency/customers/search', actor, floor, { by: 'phone', value: NUMBER, country: 'IN' });
      expect(res.statusCode, res.body).toBe(200);
      return res.json();
    };
    const softphoneKeys = (body: { timeline: { entries: Array<{ kind: string; key: string }> } }) =>
      body.timeline.entries.filter((e) => e.kind === 'softphone_call').map((e) => e.key);
    const agent = await search(B());
    expect(softphoneKeys(agent)).not.toContain(`softphone_call:${id}`);
    expect(JSON.stringify(agent)).not.toContain(id);
    expect(softphoneKeys(await search(SUP()))).toContain(`softphone_call:${id}`);
  });
});

describe('the soft phone\'s call detail', () => {
  it('the agent\'s own call shows the contact as the tagged campaign lets agents see it; a supervisor sees it whole', async () => {
    const c = await contact(ONE(), { phone_e164: NUMBER });
    const sb = await session(ONE(), B());
    await attempt(ONE(), c, sb, { disposition_code: 'voicemail', notes: 'theirs' });
    const s = await insert('agency_agent_sessions', {
      tenant_id: floor.tenant, account_id: floor.account, kind: 'softphone', campaign_id: null, agent_user_id: A().id, state: 'offline', left_at: new Date(),
    });
    const id = await insert('agency_manual_calls', {
      tenant_id: floor.tenant, account_id: floor.account, session_id: s, agent_user_id: A().id, destination_e164: NUMBER,
      caller_id: '+919000000001', campaign_id: ONE(), contact_id: c,
    });
    await setVisibility(ONE(), { customer_details: 'name_only', past_outcomes: false, call_history: 'last_3' });
    const agent = await call(app(), 'GET', `/proxy/agency/softphone/calls/${id}`, A(), floor);
    expect(agent.statusCode, agent.body).toBe(200);
    const contactSeen = agent.json().call.contact;
    expect(contactSeen.context).toEqual({ name: 'Asha Rao' });
    expect(contactSeen.prior_attempts).toHaveLength(1);
    expect(contactSeen.prior_attempts[0]).toMatchObject({ disposition_code: null, notes: null, by_me: false, call_type: 'dialler' });
    expect(agent.body).not.toContain('LN-42');
    const sup = await call(app(), 'GET', `/proxy/agency/softphone/calls/${id}`, SUP(), floor);
    expect(sup.statusCode, sup.body).toBe(200);
    expect(sup.json().call.contact.context).toMatchObject({ loan_no: 'LN-42' });
    expect(sup.json().call.contact.prior_attempts[0]).toMatchObject({ disposition_code: 'voicemail', notes: 'theirs' });
    // Call history off: none, the key still sent.
    await setVisibility(ONE(), { call_history: 'off' });
    const off = await call(app(), 'GET', `/proxy/agency/softphone/calls/${id}`, A(), floor);
    expect(off.json().call.contact.prior_attempts).toEqual([]);
  });
});

describe('GET /proxy/agency/my-recordings/:callType/:callId (every gate)', () => {
  async function recorded(by: Actor, campaignId = ONE()) {
    const c = await contact(campaignId, { phone_e164: NUMBER });
    const s = await session(campaignId, by);
    const leg = await mediaLeg(campaignId);
    const id = await attempt(campaignId, c, s, { webrtc_call_id: leg });
    return { id, leg };
  }
  const play = (actor: Actor, id: string, type = 'dialler', f = floor) =>
    call(app(), 'GET', `/proxy/agency/my-recordings/${type}/${id}`, actor, f);

  it('off (the default): refused, the agent\'s own call included', async () => {
    const { id } = await recorded(A());
    const res = await play(A(), id);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('recording_not_allowed');
  });

  it('"Their own calls": the agent who took it plays it, and the play is audited; another agent is refused', async () => {
    const { id, leg } = await recorded(A());
    await setVisibility(ONE(), { recordings: 'own' });
    const ok = await play(A(), id);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.body).toBe('RECORDING-BYTES');
    await drainAudits();
    const { rows } = await pool().query(
      `SELECT action, resource_type, resource_id, campaign_id, details FROM platform_audit_log
        WHERE tenant_id = $1 AND action = 'agency_call.recording_played_by_agent'`, [floor.tenant]);
    expect(rows).toEqual([expect.objectContaining({
      resource_type: 'agency_call', resource_id: leg, campaign_id: ONE(),
      details: { call_type: 'dialler', call_id: id, recordings: 'own', own_call: true },
    })]);
    expect((await play(B(), id)).json().code).toBe('recording_not_allowed');
  });

  it('"All calls with this customer": an agent on the call\'s campaign plays it; one not on it is refused', async () => {
    const { id } = await recorded(A());
    await setVisibility(ONE(), { recordings: 'all' });
    expect((await play(B(), id)).statusCode).toBe(200);
    const res = await play(C(), id);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('recording_not_allowed');
  });

  it('a campaign that does not record its calls allows nothing', async () => {
    const { id } = await recorded(A());
    await setVisibility(ONE(), { recordings: 'all' }, { record_calls: false });
    expect((await play(A(), id)).json().code).toBe('recording_not_allowed');
  });

  it('an account that does not allow recording: 403 capability_disabled', async () => {
    const { id } = await recorded(A());
    await setVisibility(ONE(), { recordings: 'own' });
    await allowRecording(false);
    const res = await play(A(), id);
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('capability_disabled');
  });

  // docs/security.md SEC81: a call on a tenant's own VoiceLink login was refused here (404
  // recording_unavailable) while the supervisor's route redirected to the carrier's file (CR12).
  // Every recording is now streamed by the proxy, so it plays here like any other.
  it('a call on a tenant\'s own VoiceLink login is streamed like any other (SEC81), never a redirect', async () => {
    // The file's truncate empties the provider list; the credential's foreign key needs the row.
    await pool().query(`INSERT INTO telephony_providers (name, display_name, status) VALUES ('voicelink', 'VoiceLink', 'active') ON CONFLICT (name) DO NOTHING`);
    const { rows: [cred] } = await pool().query(
      `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'voicelink', 'Own line', $2) RETURNING id`,
      [floor.tenant, `vl-av-${randomUUID()}`],
    );
    const c = await contact(ONE(), { phone_e164: NUMBER });
    const leg = await mediaLeg(ONE(), { provider: 'voicelink', telephony_credential_id: cred.id });
    const id = await attempt(ONE(), c, await session(ONE(), A()), { webrtc_call_id: leg });
    await setVisibility(ONE(), { recordings: 'own' });
    const res = await play(A(), id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toBe('RECORDING-BYTES');
    expect(res.headers['location']).toBeUndefined();
    expect(res.body).not.toContain('recordings.example.com');
    // The proxy is handed the media row, credential and all, to resolve before it fetches.
    expect(vi.mocked(proxyCallRecording).mock.calls.at(-1)![0]).toMatchObject({ provider: 'voicelink', telephony_credential_id: cred.id });
    // The service's own line (no credential) is streamed too.
    const own = await recorded(A());
    expect((await play(A(), own.id)).statusCode).toBe(200);
  });

  it('a purged media leg: 404 call_purged; none placed: 404 call_never_placed', async () => {
    const { id, leg } = await recorded(A());
    await setVisibility(ONE(), { recordings: 'own' });
    await pool().query('DELETE FROM agency_calls WHERE id = $1', [leg]);
    expect((await play(A(), id)).json().code).toBe('call_purged');
    const c = await contact(ONE());
    const unplaced = await attempt(ONE(), c, await session(ONE(), A()));
    expect((await play(A(), unplaced)).json().code).toBe('call_never_placed');
  });

  it('a soft-phone call that asked for no recording: 404 no_recording', async () => {
    await setVisibility(ONE(), { recordings: 'own' });
    const s = await insert('agency_agent_sessions', {
      tenant_id: floor.tenant, account_id: floor.account, kind: 'softphone', campaign_id: null, agent_user_id: A().id, state: 'offline', left_at: new Date(),
    });
    const id = await insert('agency_manual_calls', {
      tenant_id: floor.tenant, account_id: floor.account, session_id: s, agent_user_id: A().id, destination_e164: NUMBER,
      caller_id: '+919000000001', campaign_id: ONE(), recording_requested: false,
    });
    // A soft-phone media leg names its call and no campaign (0005's CHECK).
    const leg = await mediaLeg(null, { origin: 'manual', manual_call_id: id });
    await pool().query('UPDATE agency_manual_calls SET webrtc_call_id = $2 WHERE id = $1', [id, leg]);
    const res = await play(A(), id, 'soft_phone');
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json().code).toBe('no_recording');
    await pool().query('UPDATE agency_manual_calls SET recording_requested = true WHERE id = $1', [id]);
    expect((await play(A(), id, 'soft_phone')).statusCode).toBe(200);
  });

  it('another tenant\'s call, an unknown type and a malformed id are all unknown (404)', async () => {
    const { id } = await recorded(A());
    await setVisibility(ONE(), { recordings: 'all' });
    expect((await play(other.agents[0]!, id, 'dialler', other)).json().code).toBe('call_not_found');
    expect((await play(A(), id, 'voicemail')).json().code).toBe('call_not_found');
    expect((await play(A(), 'not-a-uuid')).json().code).toBe('call_not_found');
    expect((await play(A(), id, 'inbound')).json().code).toBe('call_not_found');
  });
});

/*
 * docs/security.md SEC83: a supervisor hearing or saving a call's recording through the
 * campaign call log is audited, as an agent's own play is above: one platform audit row per
 * request for the bytes, ids only. Real catalog, real table.
 */
describe('a supervisor playing a recording is audited (SEC83)', () => {
  it('the attempt\'s recording: one row naming the supervisor, the attempt and its campaign; no number, no URL', async () => {
    const c = await contact(ONE(), { phone_e164: NUMBER });
    const leg = await mediaLeg(ONE());
    const id = await attempt(ONE(), c, await session(ONE(), A()), { webrtc_call_id: leg });
    const res = await call(app(), 'GET', `/proxy/agency/campaigns/${ONE()}/attempts/${id}/recording`, SUP(), floor);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).toBe('RECORDING-BYTES');
    await drainAudits();
    const { rows } = await pool().query(
      `SELECT actor_type, user_id, resource_type, resource_id, campaign_id, details FROM platform_audit_log
        WHERE tenant_id = $1 AND action = 'agency_call.recording_played'`, [floor.tenant]);
    expect(rows).toEqual([{
      actor_type: 'human', user_id: SUP().id, resource_type: 'agency_attempt', resource_id: id, campaign_id: ONE(),
      details: { call_type: 'dialler', partial: false },
    }]);
    expect(JSON.stringify(rows)).not.toContain(NUMBER);
    expect(JSON.stringify(rows)).not.toContain('recordings.example.com');
  });

  it('a refused read (the account does not allow recording) writes no row', async () => {
    const c = await contact(ONE(), { phone_e164: NUMBER });
    const leg = await mediaLeg(ONE());
    const id = await attempt(ONE(), c, await session(ONE(), A()), { webrtc_call_id: leg });
    await allowRecording(false);
    const res = await call(app(), 'GET', `/proxy/agency/campaigns/${ONE()}/attempts/${id}/recording`, SUP(), floor);
    expect(res.statusCode).toBe(403);
    await drainAudits();
    const { rows } = await pool().query(
      `SELECT 1 FROM platform_audit_log WHERE tenant_id = $1 AND action = 'agency_call.recording_played' AND resource_id = $2`,
      [floor.tenant, id]);
    expect(rows).toEqual([]);
  });
});
