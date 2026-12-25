import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A campaign's automation run log (docs/integrations.md §7, "Routes and wire", MV56–MV63)
 * through the whole stack: the session and tenant context, RBAC, the account scope, the dialer's
 * flag, the campaign's scope, the read on real Postgres.
 *
 * What it pins:
 *  1. the gates: `agency.supervise` (an agent and an operator are refused), the account scope, the
 *     dialer's flag; NOT the automations flag (MV57);
 *  2. isolation: another tenant's or account's campaign is the 404 of one that does not exist, and a
 *     run row stamped with another tenant or account is never served, even under this campaign;
 *  3. paging on the call log's keyset, ties included; every filter, and a bad value a 400;
 *  4. each row's fields: the rule's name from its copy, the WhatsApp names from the payload (else the
 *     rule, on a skipped run), the automation's id, the contact named and its number in full as the
 *     Call log shows it to a supervisor, even on a campaign that hides numbers from agents (MV60);
 *  5. never the payload's variables, the rule's conditions or variable map, or the idempotency key
 *     (MV59);
 *  6. the plans: a campaign's page on `idx_agency_action_runs_campaign`, one call's on 0081's index.
 */

const mocks = vi.hoisted(() => {
  process.env['SUPER_ADMIN_JWT_SECRET'] = 'automation-runs-routes-secret-0123456789';
  return { verifyIdToken: vi.fn() };
});
vi.mock('../../../src/auth/firebase.js', () => ({ initFirebase: vi.fn(), verifyIdToken: mocks.verifyIdToken }));

import { getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  headersFor, seedFloor, startLoadApp, stopLoadApp, verifyTestToken,
  type Actor, type LoadApp, type TenantFloor,
} from '../load/load-harness.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';
import { actionRunLogStatement } from '../../../src/db/repositories/agency.repository.js';
import {
  AGENCY_AUTOMATION_RUN_STATUS_FILTERS, type AgencyAutomationRunRow, type AgencyAutomationRunsPage,
} from '@magick-agency/contracts/api/agency/automation-runs';

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

let loaded: LoadApp;
let floor: TenantFloor;
let other: TenantFloor;
let operator: Actor;
/** A second account of the floor's tenant, with a campaign of its own. */
let otherAccountCampaign: string;
const admin = () => floor.supervisors[0]!;
const agent = () => floor.agents[0]!;
const campaign = () => floor.campaigns[0]!;

/** The roster values a run's payload holds and the wire must never carry. */
const SECRET_NAME = 'Ravi Secretname';
const SECRET_LITERAL = 'loyalty-code-77812';
const SECRET_FIELD = 'pan_number_column';

function get(url: string, actor: Actor = admin(), on: TenantFloor = floor, extraHeaders: Record<string, string> = {}) {
  return loaded.app.inject({ method: 'GET', url: `/proxy/agency${url}`, headers: headersFor(actor, on, extraHeaders) });
}
const runsUrl = (campaignId: string, qs = '') => `/campaigns/${campaignId}/automation-runs${qs ? `?${qs}` : ''}`;

async function setFlag(key: string, on: TenantFloor, value: boolean) {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = $1 AND tenant_id = $2`, [key, on.tenant]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, account_id, value) VALUES ($1, 'tenant', $2, NULL, $3::jsonb)`,
    [key, on.tenant, JSON.stringify(value)]);
  await getFeatureFlagService().invalidate({ tenantId: on.tenant });
}

function whatsappRule(id: string, name?: string) {
  return {
    id, ...(name ? { name } : {}), enabled: true, call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    conditions: [{ fact: 'contact_field', field: SECRET_FIELD, op: 'exists' }],
    action: {
      kind: 'whatsapp_template', connection_id: 'conn_rule', template_name: 'rule_template', language: 'hi',
      variables: { '1': { source: 'contact_field', field: SECRET_FIELD }, '2': { source: 'literal', value: SECRET_LITERAL } },
    },
  };
}

const automationRule = {
  id: 'start_flow', name: 'Start the flow', enabled: true, call_types: ['campaign'],
  trigger: { kind: 'campaign.completed' },
  action: { kind: 'run_automation', automation_id: 'auto_rule', variables: { who: { source: 'literal', value: SECRET_LITERAL } } },
};

interface RunSeed {
  campaignId?: string;
  tenantId?: string;
  accountId?: string;
  rule?: Record<string, unknown>;
  trigger?: string;
  actionKind?: 'whatsapp_template' | 'run_automation';
  attemptId?: string | null;
  transitionAt?: string | null;
  payload?: Record<string, unknown>;
  status?: string;
  reason?: string | null;
  detail?: string | null;
  createdAt?: string;
}

async function insertRun(s: RunSeed = {}): Promise<string> {
  const rule = s.rule ?? whatsappRule('thanks', 'Thank payers');
  const trigger = s.trigger ?? 'call.dispositioned';
  const callRun = trigger.startsWith('call.');
  const id = randomUUID();
  await q(
    `INSERT INTO agency_action_runs (id, tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind,
                                     attempt_id, transition_at, payload, status, reason, detail, tries, claimed_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'campaign', $8, $9, $10, $11::jsonb, $12::text, $13, $14, 1,
             CASE WHEN $12::text = 'sending' THEN now() END, COALESCE($15::timestamptz, now()))`,
    [id, s.tenantId ?? floor.tenant, s.accountId ?? floor.account, s.campaignId ?? campaign(), rule['id'], JSON.stringify(rule), trigger,
      s.actionKind ?? (rule['action'] as { kind: string }).kind,
      callRun ? (s.attemptId ?? randomUUID()) : null, callRun ? null : (s.transitionAt ?? new Date().toISOString()),
      JSON.stringify(s.payload ?? {
        kind: 'whatsapp_template', connectionId: 'conn_sent', to: '+919800000001', templateName: 'sent_template', language: 'en',
        variables: { '1': SECRET_NAME, '2': SECRET_LITERAL },
      }),
      s.status ?? 'sent', s.reason ?? null, s.detail ?? null, s.createdAt ?? null],
  );
  return id;
}

/** A contact of the floor's campaign and one call to it. */
async function insertCall(context: Record<string, unknown>, phone = '+919811122233', campaignId = campaign(), on: TenantFloor = floor) {
  const contactId = randomUUID();
  const attemptId = randomUUID();
  await q(`INSERT INTO agency_contacts (id, campaign_id, tenant_id, account_id, phone_e164, context, state)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending')`, [contactId, campaignId, on.tenant, on.account, phone, JSON.stringify(context)]);
  await q(`INSERT INTO agency_call_attempts (id, campaign_id, contact_id, tenant_id, account_id, attempt_number, caller_id, state)
           VALUES ($1, $2, $3, $4, $5, 1, '+919000000001', 'ended')`, [attemptId, campaignId, contactId, on.tenant, on.account]);
  return { contactId, attemptId };
}

async function page(qs = '', actor: Actor = admin()): Promise<AgencyAutomationRunsPage> {
  const res = await get(runsUrl(campaign(), qs), actor);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as AgencyAutomationRunsPage;
}

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(verifyTestToken);
  loaded = await startLoadApp();
  await truncateAll();
  [floor, other] = (await seedFloor({ tenants: 2, agentsPerTenant: 1, supervisorsPerTenant: 1, campaignsPerTenant: 1 })) as [TenantFloor, TenantFloor];
  const id = randomUUID();
  const uid = `load-operator-${id.slice(0, 8)}`;
  await q(`INSERT INTO users (id, firebase_uid, email, display_name, status) VALUES ($1, $2, $3, 'Operator', 'active')`, [id, uid, `${uid}@load.example.com`]);
  await q(`INSERT INTO memberships (id, user_id, tenant_id, account_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')`,
    [randomUUID(), id, floor.tenant, floor.account]);
  operator = { id, uid, tok: `tok:${uid}`, role: 'agent', ip: '10.9.9.9' };
  // A second account of the same tenant, with its own campaign.
  const account = randomUUID();
  await q(`INSERT INTO accounts (id, tenant_id, name, slug, settings, status) VALUES ($1, $2, 'Second account', $3, '{}', 'active')`,
    [account, floor.tenant, `second-${account.slice(0, 8)}`]);
  otherAccountCampaign = randomUUID();
  await q(`INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids, telephony_provider, status)
           VALUES ($1, $2, $3, 'Second account campaign', ARRAY['+919000000001'], 'voicelink', 'draft')`, [otherAccountCampaign, floor.tenant, account]);
  // Numbers hidden from agents on the floor's campaign: a supervisor still sees them (MV60).
  await q(`UPDATE agency_campaigns SET phone_display = 'masked', context_display = '{"roles":{"name":"customer"}}'::jsonb WHERE id = $1`, [campaign()]);
});

beforeEach(async () => {
  await q('DELETE FROM agency_action_runs');
  await setFlag('agency_automations_enabled', floor, true);
  await setFlag('agency_dialer_enabled', floor, true);
});

afterAll(async () => {
  await stopLoadApp(loaded);
});

describe('the gates (MV56, MV57)', () => {
  it('refuses an agent and an operator (RBAC 403)', async () => {
    await insertRun();
    for (const actor of [agent(), operator]) {
      const res = await get(runsUrl(campaign()), actor);
      expect(res.statusCode, actor.uid).toBe(403);
      expect(res.body).not.toContain('Thank payers');
    }
  });

  it('asks for the account scope', async () => {
    const res = await loaded.app.inject({
      method: 'GET', url: `/proxy/agency${runsUrl(campaign())}`,
      headers: { authorization: `Bearer ${admin().tok}`, 'x-tenant-id': floor.tenant, 'x-forwarded-for': admin().ip },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('account_scope_required');
  });

  it('is behind the dialer flag', async () => {
    await setFlag('agency_dialer_enabled', floor, false);
    const res = await get(runsUrl(campaign()));
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('feature_disabled');
  });

  it('stays readable with the automations switched off: what was sent is still shown', async () => {
    await insertRun();
    await setFlag('agency_automations_enabled', floor, false);
    expect((await page()).rows).toHaveLength(1);
  });

  it('is never cached', async () => {
    const res = await get(runsUrl(campaign()));
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('isolation', () => {
  it("another tenant's campaign is a 404, both ways, as one that does not exist", async () => {
    await insertRun();
    const theirs = await get(runsUrl(campaign()), other.supervisors[0]!, other);
    const missing = await get(runsUrl(randomUUID()));
    const mine = await get(runsUrl(other.campaigns[0]!));
    for (const res of [theirs, missing, mine]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe('campaign_not_found');
    }
    expect(theirs.body).toBe(missing.body);
  });

  it("another account's campaign of the same tenant is a 404", async () => {
    await insertRun({ campaignId: otherAccountCampaign, accountId: (await q('SELECT account_id::text FROM agency_campaigns WHERE id = $1', [otherAccountCampaign])).rows[0].account_id });
    const res = await get(runsUrl(otherAccountCampaign));
    expect(res.statusCode).toBe(404);
  });

  it('a malformed campaign id is the same 404', async () => {
    const res = await get(runsUrl('not-a-uuid'));
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('campaign_not_found');
  });

  it('a run stamped with another tenant or account is never served, even under this campaign', async () => {
    const mine = await insertRun();
    await insertRun({ tenantId: other.tenant });
    await insertRun({ accountId: other.account });
    expect((await page()).rows.map((r) => r.id)).toEqual([mine]);
  });
});

describe('paging', () => {
  it('walks every run once, newest first, across pages and ties', async () => {
    const ids: string[] = [];
    const tie = '2026-11-20T09:30:00.123456Z';
    for (let i = 0; i < 4; i++) ids.push(await insertRun({ createdAt: tie }));
    ids.push(await insertRun({ createdAt: '2026-11-20T10:00:00Z' }));
    ids.push(await insertRun({ createdAt: '2026-11-19T10:00:00Z' }));
    ids.push(await insertRun({ createdAt: '2026-11-21T10:00:00Z' }));

    const seen: AgencyAutomationRunRow[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const p: AgencyAutomationRunsPage = await page(`limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(p.limit).toBe(3);
      seen.push(...p.rows);
      cursor = p.next_cursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen.map((r) => r.id).sort()).toEqual([...ids].sort());
    expect(new Set(seen.map((r) => r.id)).size).toBe(7);
    const order = seen.map((r) => [r.created_at, r.id] as const);
    const sorted = [...order].sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? 1 : -1) : a[0] < b[0] ? 1 : -1));
    expect(order).toEqual(sorted);
  });

  it('refuses a malformed cursor and clamps the limit', async () => {
    expect((await get(runsUrl(campaign(), 'cursor=nonsense'))).statusCode).toBe(400);
    expect((await page('limit=100000')).limit).toBe(500);
  });
});

describe('filters', () => {
  it('status (one or more, repeated or comma-separated), rule_id, the dates and one call', async () => {
    const { attemptId } = await insertCall({ customer: 'Meera' });
    const failed = await insertRun({ status: 'failed', reason: 'integration_not_linked', createdAt: '2026-11-18T08:00:00Z' });
    const skipped = await insertRun({ status: 'skipped', reason: 'variable_unavailable', payload: {}, createdAt: '2026-11-19T08:00:00Z' });
    const pending = await insertRun({ status: 'pending', rule: whatsappRule('remind'), attemptId, createdAt: '2026-11-20T08:00:00Z' });
    const sent = await insertRun({ status: 'sent', attemptId, createdAt: '2026-11-21T08:00:00Z' });

    const ids = async (qs: string) => (await page(qs)).rows.map((r) => r.id);
    expect(await ids('status=failed')).toEqual([failed]);
    expect(await ids('status=failed,skipped')).toEqual([skipped, failed]);
    expect(await ids('status=failed&status=pending')).toEqual([pending, failed]);
    expect(await ids('rule_id=remind')).toEqual([pending]);
    expect(await ids('from=2026-11-19T00:00:00Z&to=2026-11-20T23:59:59Z')).toEqual([pending, skipped]);
    expect(await ids(`attempt_id=${attemptId}`)).toEqual([sent, pending]);
    expect(await ids(`attempt_id=${attemptId}&status=sent`)).toEqual([sent]);
    expect(await ids(`attempt_id=${randomUUID()}`)).toEqual([]);
  });

  it.each([
    ['status=delivered_now', 'status'],
    ['rule_id=Not%20A%20Rule', 'rule_id'],
    ['attempt_id=42', 'attempt_id'],
    ['from=2026-02-30', 'from'],
    ['from=2026-11-21&to=2026-11-20', 'from'],
  ])('refuses %s, naming %s', async (qs, param) => {
    const res = await get(runsUrl(campaign(), qs));
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json().details)).toContain(param);
  });

  it('refuses a key it does not know', async () => {
    const res = await get(runsUrl(campaign(), 'payload=1'));
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('unknown_query_params');
  });
});

describe('the row (MV58, MV60)', () => {
  it('a sent WhatsApp run: the rule as it fired, the template as sent, the contact named and in full', async () => {
    const { attemptId, contactId } = await insertCall({ customer: '  Meera Iyer ', [SECRET_FIELD]: 'ABCDE1234F' });
    const id = await insertRun({ attemptId, status: 'sent', createdAt: '2026-11-20T09:30:00Z' });
    await q(`UPDATE agency_action_runs SET external_id = 'msg_123', sent_at = '2026-11-20T09:30:05Z', finished_at = '2026-11-20T09:30:05Z' WHERE id = $1`, [id]);
    const [row] = (await page()).rows;
    expect(row).toEqual({
      id, rule_id: 'thanks', rule_name: 'Thank payers', trigger: 'call.dispositioned', action_kind: 'whatsapp_template',
      call_type: 'campaign', status: 'sent', reason: null, detail: null, tries: 1,
      next_attempt_at: expect.any(String), sent_at: '2026-11-20T09:30:05.000Z', finished_at: '2026-11-20T09:30:05.000Z',
      created_at: '2026-11-20T09:30:00.000Z', external_id: 'msg_123', attempt_id: attemptId, transition_at: null, pause_reason: null,
      // The campaign hides numbers from agents; the Call log shows a supervisor the number in full.
      contact: { contact_id: contactId, name: 'Meera Iyer', phone_e164: '+919811122233' },
      whatsapp: { template_name: 'sent_template', language: 'en', connection_id: 'conn_sent' },
      automation: null,
    });
  });

  it('a skipped run (nothing rendered) names the template from its rule; a run with no name has none', async () => {
    await insertRun({ rule: whatsappRule('unnamed'), status: 'skipped', reason: 'variable_unavailable', detail: "variable '1' has no value for this call", payload: {} });
    const [row] = (await page()).rows;
    expect(row).toMatchObject({
      rule_name: null, status: 'skipped', reason: 'variable_unavailable', detail: "variable '1' has no value for this call",
      whatsapp: { template_name: 'rule_template', language: 'hi', connection_id: 'conn_rule' }, automation: null,
    });
  });

  it("a campaign trigger's run has no call and no contact; a run_automation names its automation", async () => {
    await insertRun({
      rule: automationRule, trigger: 'campaign.completed', transitionAt: '2026-11-20T12:00:00.000Z', status: 'pending',
      payload: { kind: 'run_automation', automationId: 'auto_sent', eventName: 'campaign.completed', variables: { who: SECRET_LITERAL } },
    });
    const [row] = (await page()).rows;
    expect(row).toMatchObject({
      rule_name: 'Start the flow', trigger: 'campaign.completed', attempt_id: null, transition_at: '2026-11-20T12:00:00.000Z',
      contact: null, whatsapp: null, automation: { automation_id: 'auto_sent', automation_name: null },
    });
  });

  it('a started automation says what it did, in the zone of the contact, never its steps (MV169, MV170)', async () => {
    const { contactId, attemptId } = await insertCall({ name: 'Meera' });
    await q(`UPDATE agency_contacts SET timezone = 'Asia/Dubai' WHERE id = $1`, [contactId]);
    const rule = {
      ...automationRule, id: 'after_call', trigger: { kind: 'call.finished' },
      action: { ...automationRule.action, automation_name: 'Send details' },
    };
    const id = await insertRun({ rule, trigger: 'call.finished', attemptId, payload: { kind: 'run_automation', automationId: 'auto_sent' } });
    const steps = [
      { index: 0, kind: 'send', channel: 'whatsapp_personal', status: 'sent', error_code: null, blank: null, connection_name: 'Sales phone', template_name: null },
      { index: 2, kind: 'send', channel: 'email', status: 'waiting', error_code: null, blank: null, connection_name: 'Acme mail', template_name: null },
    ];
    await q(`UPDATE agency_action_runs SET steps = $2::jsonb, waiting_until = '2099-12-26T09:30:00Z' WHERE id = $1`, [id, JSON.stringify(steps)]);
    const row = (await page(`attempt_id=${attemptId}`)).rows[0]!;
    expect(row.automation).toEqual({
      automation_id: 'auto_sent', automation_name: 'Send details', result: 'waiting', line: 'WhatsApp sent. Waiting until 26 Dec, 1:30 PM to send the email.', waiting_until: '2099-12-26T09:30:00.000Z',
    });
    expect(JSON.stringify(row)).not.toContain('Sales phone');
  });

  it('what it came to for the customer: the badge, the line and the one Status filter it is listed under agree (MV184)', async () => {
    const step = (status: string, error_code: string | null = null, kind = 'send', channel: string | null = 'email') =>
      ({ index: 0, kind, channel: kind === 'webhook' ? null : channel, status, error_code, blank: null, connection_name: 'Acme mail', template_name: null });
    const web = (status: string) => step(status, status === 'failed' ? 'step_failed' : null, 'webhook');
    const SENT = step('sent', null, 'send', 'whatsapp');
    const NO_EMAIL = step('failed', 'recipient_missing');
    const SKIP = step('skipped');
    type Case = [name: string, status: string, steps: unknown[] | null, result: string | null, line: RegExp | null, over?: string];
    const cases: Case[] = [
      ['every message sent', 'delivered', [SENT, step('sent')], 'sent', /^WhatsApp and email sent\.$/],
      ['one sent, the other branch not taken', 'delivered', [SENT, SKIP], 'sent', /^WhatsApp sent\.$/],
      ['one of two', 'delivered', [SENT, NO_EMAIL], 'partly_sent', /^1 of 2 sent\. Email not sent/],
      ['one sent, the other undelivered later', 'delivered', [SENT, step('failed', 'delivery_failed')], 'partly_sent', /Email not delivered/],
      ['none', 'delivered', [NO_EMAIL], 'not_sent', /^Email not sent: no email address/],
      ['one nobody can confirm', 'delivered', [step('failed', 'step_failed')], 'not_confirmed', /^Email: we could not confirm whether it was sent\.$/],
      ['one under a code not known', 'delivered', [step('failed', 'a_new_code')], 'not_confirmed', /^Email: we could not confirm/],
      ['one failed with no code', 'delivered', [step('failed')], 'not_confirmed', /^Email: we could not confirm/],
      ['one not sent, one nobody can confirm', 'delivered', [NO_EMAIL, step('failed', 'step_failed', 'send', 'whatsapp')], 'not_confirmed', /WhatsApp: we could not confirm/],
      ['one sent, one nobody can confirm', 'delivered', [SENT, step('failed', 'step_failed')], 'partly_sent', /^WhatsApp sent\. Email: we could not confirm/],
      ['broke with one nobody can confirm', 'failed', [step('failed', 'step_failed')], 'failed', /^Email: we could not confirm/],
      ['one undelivered, one nobody can confirm', 'delivered', [step('failed', 'delivery_failed'), step('failed', 'step_failed', 'send', 'whatsapp')], 'not_confirmed', /WhatsApp: we could not confirm/],
      ['one nobody can confirm, the other branch not taken', 'delivered', [step('failed', 'step_failed'), SKIP], 'not_confirmed', /^Email: we could not confirm/],
      ['cancelled after one nobody can confirm', 'cancelled', [step('failed', 'step_failed'), SKIP], null, /^Email: we could not confirm/],
      ['a web address nobody can confirm, no message', 'delivered', [web('failed')], 'not_confirmed', /^Web address: we could not confirm the call\.$/],
      ['one web address called, one nobody can confirm', 'delivered', [web('sent'), web('failed')], 'not_confirmed', /^Web address called\. Web address: we could not confirm/],
      ['the message did not apply, a web address nobody can confirm', 'delivered', [SKIP, web('failed')], 'not_confirmed', /^Web address: we could not confirm/],
      ['the message failed, a web address nobody can confirm', 'delivered', [NO_EMAIL, web('failed')], 'not_confirmed', /^Email not sent.*Web address: we could not confirm/],
      ['the message sent, a web address nobody can confirm', 'delivered', [SENT, web('failed')], 'sent', /^WhatsApp sent\. Web address: we could not confirm/],
      ['one of two messages, a web address nobody can confirm', 'delivered', [SENT, NO_EMAIL, web('failed')], 'partly_sent', /^1 of 2 sent/],
      ['broke at a web address nobody can confirm', 'failed', [web('failed')], 'failed', /^Web address: we could not confirm/],
      ['handed over, not delivered', 'delivered', [step('failed', 'delivery_failed')], 'not_sent', /^Email not delivered/],
      ['no step applied', 'delivered', [SKIP, web('skipped')], 'not_sent', /^Nothing was sent/],
      ['the message failed, a web address called', 'delivered', [NO_EMAIL, web('sent')], 'not_sent', /^Email not sent.*Web address called\.$/],
      ['the message did not apply, a web address called', 'delivered', [SKIP, web('sent')], null, /^Web address called\.$/],
      ['no message at all', 'delivered', [web('sent')], null, /^Web address called\.$/],
      ['no message, none applied', 'delivered', [web('skipped')], null, /^Nothing was sent: no step applied to this call\.$/],
      ['a list with no step in it', 'delivered', [], null, /^Nothing was sent: no step applied to this call\.$/],
      ['nothing said (an older MagickVoice)', 'delivered', null, null, /did not say what was sent/],
      ['a message left, then it broke', 'failed', [SENT, SKIP], 'partly_sent', /^WhatsApp sent\.$/],
      ['every message left, then a web address failed', 'failed', [SENT, web('failed')], 'sent', /^WhatsApp sent\. Web address: we could not confirm the call\.$/],
      ['broke before any message', 'failed', [SKIP], 'failed', null],
      ['never started', 'failed', null, 'failed', null],
      ['a message left, then cancelled', 'cancelled', [SENT, SKIP], 'partly_sent', /^WhatsApp sent\.$/],
      ['cancelled before any message', 'cancelled', [SKIP], null, null],
      ['at a wait', 'sent', [SENT, step('waiting')], 'waiting', /Waiting until/, `waiting_until = '2099-01-01T00:00:00Z'`],
      ['its wait over', 'sent', [SENT, step('waiting')], null, /^WhatsApp sent\.$/, `waiting_until = now() - interval '1 minute'`],
      ['started', 'sent', null, null, /^Started\. No result yet\.$/],
      ['to start', 'pending', null, null, null],
      ['skipped here', 'skipped', null, null, null],
    ];
    const rule = { ...automationRule, id: 'after_call', trigger: { kind: 'call.finished' } };
    const listedUnder = new Map<string, string>();
    for (const [name, status, steps, result, line, over] of cases) {
      const id = await insertRun({ rule, trigger: 'call.finished', status, payload: { kind: 'run_automation', automationId: 'auto_sent' } });
      await q(`UPDATE agency_action_runs SET steps = $2::jsonb${over ? `, ${over}` : ''} WHERE id = $1`, [id, steps && JSON.stringify(steps)]);
      const row = (await page('limit=500')).rows.find((r) => r.id === id)!;
      expect({ name, result: row.automation!.result, status: row.status }).toEqual({ name, result, status });
      if (line) expect(row.automation!.line, name).toMatch(line);
      else expect(row.automation!.line, name).toBeNull();
      listedUnder.set(id, result !== null && ['partly_sent', 'not_sent', 'not_confirmed', 'waiting'].includes(result) ? result : status);
    }
    // A WhatsApp rule's run has no result: its own status lists it.
    listedUnder.set(await insertRun({ status: 'delivered' }), 'delivered');
    // Each value lists its own runs and no other's, so each run is under exactly one.
    for (const value of AGENCY_AUTOMATION_RUN_STATUS_FILTERS) {
      const wanted = [...listedUnder].filter(([, v]) => v === value).map(([id]) => id).sort();
      expect((await page(`limit=500&status=${value}`)).rows.map((r) => r.id).sort(), value).toEqual(wanted);
    }
    expect((await page('limit=500&status=not_sent,failed')).rows.map((r) => r.id).sort())
      .toEqual([...listedUnder].filter(([, v]) => v === 'not_sent' || v === 'failed').map(([id]) => id).sort());
  });

  it("a pause's run carries the pause's reason from its data, picked by key; a skipped one and a stop's none (MV144)", async () => {
    await insertRun({
      rule: { ...automationRule, id: 'on_pause', trigger: { kind: 'campaign.paused' } }, trigger: 'campaign.paused',
      transitionAt: '2026-11-20T12:00:00.000Z', status: 'sent', createdAt: '2026-11-20T12:00:01Z',
      payload: { kind: 'run_automation', automationId: 'auto_sent', eventName: 'campaign.paused', variables: { who: SECRET_LITERAL },
        data: { campaign_id: campaign(), trigger: 'campaign.paused', transition: 'paused', pause_reason: 'carrier_auth' } },
    });
    await insertRun({
      rule: { ...automationRule, id: 'on_pause_skipped', trigger: { kind: 'campaign.paused' } }, trigger: 'campaign.paused',
      transitionAt: '2026-11-20T11:00:00.000Z', status: 'skipped', reason: 'variable_unavailable', payload: {}, createdAt: '2026-11-20T11:00:01Z',
    });
    await insertRun({
      rule: automationRule, trigger: 'campaign.completed', transitionAt: '2026-11-20T10:00:00.000Z', createdAt: '2026-11-20T10:00:01Z',
      payload: { kind: 'run_automation', automationId: 'auto_sent', eventName: 'campaign.completed', variables: {}, data: { pause_reason: 'supervisor' } },
    });
    const rows = (await page()).rows;
    expect(rows.map((r) => [r.rule_id, r.pause_reason])).toEqual([['on_pause', 'carrier_auth'], ['on_pause_skipped', null], ['start_flow', null]]);
  });

  it('a call that is gone (the run log outlives its purge) has no contact', async () => {
    await insertRun({ attemptId: randomUUID() });
    expect((await page()).rows[0]!.contact).toBeNull();
  });
});

describe('what never leaves (MV59)', () => {
  it('no variable value, no condition, no variable map, no idempotency key, no payload', async () => {
    const { attemptId } = await insertCall({ customer: 'Meera', [SECRET_FIELD]: 'ABCDE1234F' });
    await insertRun({ attemptId });
    await insertRun({ status: 'skipped', payload: {} });
    await insertRun({
      rule: automationRule, trigger: 'campaign.completed',
      payload: { kind: 'run_automation', automationId: 'auto_sent', eventName: 'campaign.completed', variables: { who: SECRET_LITERAL } },
    });
    const res = await get(runsUrl(campaign()));
    expect(res.statusCode).toBe(200);
    expect(res.json().rows).toHaveLength(3);
    const keys = (res.json().rows as AgencyAutomationRunRow[]).map((r) => `run_${r.id}`);
    for (const banned of [SECRET_NAME, SECRET_LITERAL, SECRET_FIELD, 'ABCDE1234F', '+919800000001', 'idempotency', 'payload', 'variables', 'conditions', ...keys]) {
      expect(res.body, banned).not.toContain(banned);
    }
  });
});

describe('the detail line (MV59, MV62)', () => {
  it("a thrown error's message never reaches the wire; the server's own line does, capped", async () => {
    await insertRun({ status: 'pending', reason: 'internal_error', detail: 'duplicate key value violates unique constraint "agency_action_runs_pkey"', createdAt: '2026-11-20T08:00:00Z' });
    await insertRun({ status: 'failed', reason: 'unexpected_error', detail: 'connect ECONNREFUSED 10.0.0.5:5432', createdAt: '2026-11-20T08:01:00Z' });
    await insertRun({ status: 'failed', reason: 'validation_failed', detail: 'MagickVoice said: template param 1 is invalid', createdAt: '2026-11-20T08:02:00Z' });
    await insertRun({ status: 'failed', reason: 'integration_not_linked', detail: 'this account is not connected to MagickVoice', createdAt: '2026-11-20T08:03:00Z' });
    await insertRun({ status: 'skipped', reason: 'variable_unavailable', detail: 'v'.repeat(450), payload: {}, createdAt: '2026-11-20T08:04:00Z' });
    const res = await get(runsUrl(campaign()));
    const rows = (res.json() as AgencyAutomationRunsPage).rows;
    expect(rows.map((r) => [r.reason, r.detail === null ? null : r.detail.length])).toEqual([
      ['variable_unavailable', 300],
      ['integration_not_linked', 'this account is not connected to MagickVoice'.length],
      ['validation_failed', null],
      ['unexpected_error', null],
      ['internal_error', null],
    ]);
    for (const leaked of ['duplicate key', 'ECONNREFUSED', 'MagickVoice said']) expect(res.body).not.toContain(leaked);
  });
});

describe('the plans (MV61)', () => {
  /** The index names an EXPLAIN of the route's own statement uses. */
  async function indexesOf(input: Parameters<typeof actionRunLogStatement>[0]): Promise<string[]> {
    const { text, values } = actionRunLogStatement(input);
    const { rows } = await q(`EXPLAIN (FORMAT JSON) ${text}`, values);
    const found: string[] = [];
    const walk = (node: Record<string, unknown>) => {
      if (typeof node['Index Name'] === 'string') found.push(node['Index Name']);
      for (const child of (node['Plans'] as Array<Record<string, unknown>> | undefined) ?? []) walk(child);
    };
    walk((rows[0]['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan);
    return found;
  }

  it('a campaign walks its index; one call walks 0081', async () => {
    // Enough runs over enough campaigns that a scan of the table is not the cheaper read.
    const extra = Array.from({ length: 40 }, () => randomUUID());
    await q(`INSERT INTO agency_campaigns (id, tenant_id, account_id, name, caller_ids, telephony_provider, status)
             SELECT id, $2, $3, 'Plan ' || id, ARRAY['+919000000001'], 'voicelink', 'draft' FROM unnest($1::uuid[]) AS id`,
      [extra, floor.tenant, floor.account]);
    await q(`INSERT INTO agency_action_runs (tenant_id, account_id, campaign_id, rule_id, rule, trigger, call_type, action_kind, attempt_id, payload, status, created_at)
             SELECT $2, $3, c, 'r' || (g % 5), '{}'::jsonb, 'call.dispositioned', 'campaign', 'whatsapp_template', gen_random_uuid(), '{}'::jsonb, 'sent',
                    now() - (g || ' seconds')::interval
               FROM unnest($1::uuid[]) AS c, generate_series(1, 500) AS g`,
      [[...extra, campaign()], floor.tenant, floor.account]);
    await q('ANALYZE agency_action_runs');
    const { rows: [one] } = await q(`SELECT attempt_id::text FROM agency_action_runs WHERE campaign_id = $1 LIMIT 1`, [campaign()]);
    const base = { tenantId: floor.tenant, accountId: floor.account, campaignId: campaign(), limit: 50 };
    expect(await indexesOf({ ...base, filters: {} })).toContain('idx_agency_action_runs_campaign');
    expect(await indexesOf({ ...base, filters: { statuses: ['failed', 'skipped'] } })).toContain('idx_agency_action_runs_campaign');
    expect(await indexesOf({ ...base, filters: { statuses: ['not_sent', 'waiting'] } })).toContain('idx_agency_action_runs_campaign');
    expect(await indexesOf({ ...base, filters: { attemptId: one.attempt_id } })).toContain('idx_agency_action_runs_attempt_created');
  });
});
