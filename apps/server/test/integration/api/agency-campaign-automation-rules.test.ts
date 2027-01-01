import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

/**
 * A campaign's automation rules (docs/integrations.md §6, MV20–MV35), through the REAL app
 * (`buildApp`) on real Postgres, the way an API caller sends them: the public
 * `/proxy/agency/campaigns` and `/campaign-templates` routes, session middleware (Firebase's token
 * check is the one stub), tenancy, RBAC, `callCore`, the internal handlers and the repositories.
 *
 * Pinned here:
 *  - a create stores the rules and serves them; none sent is `[]`;
 *  - the save refuses, naming the field and writing nothing: a code not in the outcome list, a call
 *    type other than `campaign` (MV21), a WhatsApp message on a campaign trigger (MV26), a shape
 *    outside the model; `no_disposition` is always accepted (decision 5);
 *  - MV29: a PATCH of the outcome list that takes away a code a rule fires on is refused, keyed on
 *    the rule, and nothing is written; the rule's own PATCH replaces the list and is audited;
 *  - MV33: a retry campaign inherits the rules;
 *  - the template round trip (MV34, MV35): an account template's `automations` section fills in a
 *    new campaign (effective config and create), an organisation template may not hold it, and a
 *    rule the filled-in outcomes cannot fire is left out with a note.
 */

const mocks = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(),
  verifyIdToken: mocks.verifyIdToken,
}));

import { closePool, initDbPool } from '@magick-agency/db';
import type { AgencyAutomationRule } from '@magick-agency/contracts/agency';
import { TEST_DB_URL, closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/helpers/test-db.js';
import {
  insertAccount,
  insertMembership,
  insertTenant,
  insertUser,
} from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { insertAgencyCampaign, insertAgencyContact } from '../agency/agency-factories.js';
import { buildApp } from '../../../src/app.js';
import { platformAuditLogger } from '../../../src/audit/platform/audit-logger.js';
import { getFeatureFlagService } from '../../../src/feature-flags/index.js';

initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });

const q = (sql: string, values: unknown[] = []) => getTestPool().query(sql, values);

let app: FastifyInstance;
let w: { tenant: string; account: string; uid: string; orgUid: string };

async function setFlag(flag: string, on: boolean): Promise<void> {
  await q(`DELETE FROM feature_flag_overrides WHERE flag_key = $1 AND tenant_id = $2`, [flag, w.tenant]);
  await q(`INSERT INTO feature_flag_overrides (flag_key, scope_type, tenant_id, value) VALUES ($1, 'tenant', $2, $3::jsonb)`,
    [flag, w.tenant, on ? 'true' : 'false']);
  await getFeatureFlagService().invalidate({ tenantId: w.tenant });
}

beforeAll(async () => {
  mocks.verifyIdToken.mockImplementation(async (token: string) => {
    if (token.startsWith('tok:')) return { uid: token.slice(4), email: `${token.slice(4)}@example.com`, email_verified: true };
    throw new Error('bad token');
  });
  app = await buildApp({ ctx: null });
  await app.ready();
});

beforeEach(async () => {
  await truncateAll();
  await q(`INSERT INTO telephony_providers (name, display_name) VALUES ('voicelink', 'VoiceLink') ON CONFLICT (name) DO NOTHING`);
  const tenant = await insertTenant();
  const account = await insertAccount({ tenant_id: tenant.id });
  const user = await insertUser({ display_name: 'Sam Supervisor' });
  await insertMembership({ user_id: user.id, tenant_id: tenant.id, account_id: account.id, role: 'account_admin' });
  const org = await insertUser({ display_name: 'Olga Admin' });
  await insertMembership({ user_id: org.id, tenant_id: tenant.id, account_id: null, role: 'tenant_admin' });
  w = { tenant: tenant.id, account: account.id, uid: user.firebase_uid, orgUid: org.firebase_uid };
  await setFlag('agency_dialer_enabled', true);
});

afterAll(async () => {
  await app?.close();
  await closePool();
  await closeTestPool();
});

const headers = (uid = w.uid, account: string | null = w.account) => ({
  authorization: `Bearer tok:${uid}`, 'x-tenant-id': w.tenant, ...(account ? { 'x-account-id': account } : {}),
});
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown, uid = w.uid, account: string | null = w.account) =>
  app.inject({ method, url: `/proxy/agency${url}`, headers: headers(uid, account), ...(payload !== undefined ? { payload: payload as object } : {}) });

const CATALOG = [{ code: 'will_pay', label: 'Will pay', is_success: true }, { code: 'refused', label: 'Refused' }];

function rule(over: Partial<AgencyAutomationRule> = {}): AgencyAutomationRule {
  return {
    id: 'thanks',
    name: 'Thank payers',
    enabled: true,
    call_types: ['campaign'],
    trigger: { kind: 'call.dispositioned', codes: ['will_pay'] },
    conditions: [{ fact: 'talk_seconds', op: 'gte', value: 30 }],
    action: {
      kind: 'whatsapp_template', connection_id: 'conn_1', template_name: 'payment_thanks', language: 'en',
      variables: { '1': { source: 'contact_field', field: 'name' }, '2': { source: 'fact', fact: 'agent_name' } },
    },
    ...over,
  };
}

function create(payload: Record<string, unknown>) {
  return call('POST', '/campaigns', { name: `Diwali dues ${randomUUID()}`, caller_ids: ['+919000000001'], disposition_catalog: CATALOG, ...payload });
}

async function stored(id: string): Promise<{ rules: unknown; catalog: unknown }> {
  const { rows } = await q('SELECT automation_rules AS rules, disposition_catalog AS catalog FROM agency_campaigns WHERE id = $1', [id]);
  return rows[0];
}

async function campaignCount(): Promise<number> {
  const { rows } = await q('SELECT count(*)::int AS n FROM agency_campaigns WHERE tenant_id = $1', [w.tenant]);
  return rows[0].n;
}

describe('POST /proxy/agency/campaigns — automation_rules', () => {
  it('stores and serves the rules; none sent is []', async () => {
    const rules = [rule(), rule({ id: 'lapsed', trigger: { kind: 'call.dispositioned', codes: ['no_disposition'] }, conditions: [] }),
      rule({
        id: 'stopped', trigger: { kind: 'campaign.stopped' }, conditions: [],
        action: { kind: 'run_automation', automation_id: 'auto_1', variables: { c: { source: 'fact', fact: 'campaign_name' } } },
      })];
    const res = await create({ automation_rules: rules });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().automation_rules).toEqual(rules);
    expect((await stored(res.json().id)).rules).toEqual(rules);

    const none = await create({});
    expect(none.statusCode, none.body).toBe(201);
    expect(none.json().automation_rules).toEqual([]);
  });

  it.each([
    ['a code not in the outcome list', [rule({ trigger: { kind: 'call.dispositioned', codes: ['paid'] } })], 'automation_rules[0].trigger.codes', /'paid' is not in this campaign's outcome list/],
    ['an inbound call type (phase 1: campaign calls only)', [{ ...rule(), call_types: ['inbound'] }], 'automation_rules[0].call_types[0]', /only campaign calls/],
    ['no call type', [rule({ call_types: [] })], 'automation_rules[0].call_types', /at least one call type/],
    ['a WhatsApp message on a campaign trigger', [rule({ trigger: { kind: 'campaign.paused' }, conditions: [] })], 'automation_rules[0].action.kind', /no customer/],
    ['an unanswered outcome that is not one', [rule({ trigger: { kind: 'call.unanswered', outcomes: ['connected' as 'busy'] } })], 'automation_rules[0].trigger.outcomes[0]', /unanswered outcome/],
    ['two rules with one id', [rule(), rule()], 'automation_rules[1].id', /another rule/],
    ['a rule with no enabled', [{ ...rule(), enabled: undefined }], 'automation_rules[0].enabled', /true or false/],
    ['a list that is not one', { thanks: rule() }, 'automation_rules', /list of automation rules/],
  ] as const)('refuses %s with a 400 naming the field, and creates nothing', async (_label, rules, field, message) => {
    const res = await create({ automation_rules: rules });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().details[field]).toMatch(message);
    expect(await campaignCount()).toBe(0);
  });
});

describe('PATCH /proxy/agency/campaigns/:id — automation_rules and the outcome list (MV29)', () => {
  async function campaign(rules: AgencyAutomationRule[] = [rule()]): Promise<string> {
    const row = await insertAgencyCampaign({
      tenant_id: w.tenant, account_id: w.account, status: 'running',
      disposition_catalog: JSON.stringify(CATALOG), automation_rules: JSON.stringify(rules),
    });
    return row.id as string;
  }

  it('refuses an outcome list that takes away a code a rule fires on, keyed on the rule, and writes nothing', async () => {
    const id = await campaign([rule(), { ...rule({ id: 'off', trigger: { kind: 'call.dispositioned', codes: ['refused'] } }), enabled: false }]);
    for (const [catalog, field, code] of [
      [[CATALOG[1]], 'automation_rules[0].trigger.codes', 'will_pay'],
      // A rule switched off still names the code: it cannot be left naming one that is gone.
      [[CATALOG[0]], 'automation_rules[1].trigger.codes', 'refused'],
    ] as const) {
      const res = await call('PATCH', `/campaigns/${id}`, { disposition_catalog: catalog });
      expect(res.statusCode, res.body).toBe(400);
      const ruleId = field.endsWith('[0].trigger.codes') ? 'thanks' : 'off';
      // MV29: the rule by its name and id, and where rules are changed in this release.
      expect(res.json().details[field]).toBe(`The outcome list no longer has '${code}', which automation rule “Thank payers” (${ruleId}) fires on. Remove the rule or change its outcomes first: on Purpose & buttons, a WhatsApp message is removed from its button, and other rules are listed under the buttons (with automations on for the account).`);
    }
    expect((await stored(id)).catalog).toEqual(CATALOG);
  });

  it('takes the outcome list and the rules together when they agree', async () => {
    const id = await campaign();
    const rules = [rule({ trigger: { kind: 'call.dispositioned', codes: ['paid'] } })];
    const catalog = [{ code: 'paid', label: 'Paid' }];
    const res = await call('PATCH', `/campaigns/${id}`, { disposition_catalog: catalog, automation_rules: rules });
    expect(res.statusCode, res.body).toBe(200);
    expect(await stored(id)).toEqual({ rules, catalog });
  });

  it('refuses rules naming a code the stored list lacks, and writes nothing', async () => {
    const id = await campaign();
    const res = await call('PATCH', `/campaigns/${id}`, { automation_rules: [rule({ trigger: { kind: 'call.dispositioned', codes: ['paid', 'will_pay'] } })] });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().details['automation_rules[0].trigger.codes']).toMatch(/'paid' is not in this campaign's outcome list/);
    expect((await stored(id)).rules).toEqual([rule()]);
  });

  it('replaces the rules on a running campaign and files the change by name', async () => {
    const id = await campaign();
    const res = await call('PATCH', `/campaigns/${id}`, { automation_rules: [] });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ automation_rules: [], status: 'running' });
    await platformAuditLogger.shutdown();
    const { rows } = await q(`SELECT details FROM platform_audit_log WHERE action = 'agency_campaign.config_changed' AND campaign_id = $1`, [id]);
    expect(rows.map((r) => r.details)).toEqual([{ campaign_id: id, fields: ['automation_rules'], changes: {} }]);
  });
});

describe('an automation\'s name on a rule (MV174)', () => {
  const starting = (automation_id: string, automation_name?: string, over: Partial<AgencyAutomationRule> = {}) => rule({
    id: 'after_call', trigger: { kind: 'call.finished' }, conditions: [],
    action: { kind: 'run_automation', automation_id, ...(automation_name === undefined ? {} : { automation_name }), variables: {} }, ...over,
  });
  const older = { trigger: { kind: 'call.dispositioned' as const, codes: ['will_pay'] } };
  const made = async (rules: AgencyAutomationRule[]): Promise<string> => {
    const res = await create({ automation_rules: rules });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id;
  };
  const patched = async (id: string, sent: AgencyAutomationRule[]) => {
    const res = await call('PATCH', `/campaigns/${id}`, { automation_rules: sent });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().automation_rules).toEqual((await stored(id)).rules);
    return res.json().automation_rules;
  };

  it('a create stores it tidied, and drops it from a rule an earlier server could still save', async () => {
    const id = await made([starting('auto_1', '  Send\ndetails '), starting('auto_1', 'Send details', { id: 'older', ...older })]);
    expect((await stored(id)).rules).toEqual([starting('auto_1', 'Send details'), starting('auto_1', undefined, { id: 'older', ...older })]);
  });

  it('a console open since before it, saving without the name: the same automation keeps it, another has none', async () => {
    const id = await made([starting('auto_1', 'Send details')]);
    expect(await patched(id, [starting('auto_1', undefined, { enabled: false })])).toEqual([starting('auto_1', 'Send details', { enabled: false })]);
    // Such a console carries what it does not know from one automation to the next.
    expect(await patched(id, [starting('auto_2', 'Send details')])).toEqual([starting('auto_2')]);
    expect(await patched(id, [starting('auto_2', 'Send policy')])).toEqual([starting('auto_2', 'Send policy')]);
    expect(await patched(id, [starting('auto_3')])).toEqual([starting('auto_3')]);
  });

  it('an emoji cut in half, or half of one as sent, is stored without it, not refused by Postgres', async () => {
    const id = await made([starting('auto_1', `${'x'.repeat(78)}😀 and more`)]);
    expect((await stored(id)).rules).toEqual([starting('auto_1', `${'x'.repeat(78)}…`)]);
  });

  it('too long is refused, naming the field, and nothing is written', async () => {
    const res = await create({ automation_rules: [starting('auto_1', 'x'.repeat(201))] });
    expect(res.statusCode).toBe(400);
    expect(Object.keys(res.json().details)).toEqual(['automation_rules[0].action.automation_name']);
    expect(await campaignCount()).toBe(0);
  });

  it('a template carries it to the campaign made from it, and the section still reads as the template\'s; a replace without it keeps it', async () => {
    await setFlag('agency_campaign_templates_enabled', true);
    const saved = await call('POST', '/campaign-templates', {
      scope: 'account', name: 'Collections', make_default: true,
      sections: { outcomes: { disposition_catalog: CATALOG }, automations: { automation_rules: [starting('auto_1', ' Send details')] } },
    });
    expect(saved.statusCode, saved.body).toBe(201);
    expect(saved.json().sections.automations.automation_rules).toEqual([starting('auto_1', 'Send details')]);

    // New campaign in a console that does not send the name, then in one that sends a newer one.
    for (const [sent, name] of [[undefined, 'Send details'], ['Send policy', 'Send policy']] as const) {
      const created = await call('POST', '/campaigns', { name: `From the template ${name}`, caller_ids: ['+919000000001'], automation_rules: [starting('auto_1', sent)] });
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json().automation_rules).toEqual([starting('auto_1', name)]);
      expect(created.json().template_source.sections.automations).toBe('account');
    }

    const replaced = await call('PUT', `/campaign-templates/${saved.json().id}`, {
      name: 'Collections', description: null, based_on_template_id: null, expected_version: saved.json().version,
      sections: { outcomes: { disposition_catalog: CATALOG }, automations: { automation_rules: [starting('auto_1', undefined, { enabled: false })] } },
    });
    expect(replaced.statusCode, replaced.body).toBe(200);
    expect(replaced.json().sections.automations.automation_rules).toEqual([starting('auto_1', 'Send details', { enabled: false })]);
  });
});

describe('retry campaigns inherit the rules (MV33)', () => {
  it('a retry of a campaign with rules has them', async () => {
    const rules = [rule()];
    const parent = (await insertAgencyCampaign({
      tenant_id: w.tenant, account_id: w.account, status: 'completed',
      disposition_catalog: JSON.stringify(CATALOG), automation_rules: JSON.stringify(rules),
    })).id as string;
    await insertAgencyContact(parent, {
      tenant_id: w.tenant, account_id: w.account, phone_e164: '+919000000002',
      state: 'completed', last_outcome: 'no_answer', attempt_count: 1,
    });
    const res = await call('POST', `/campaigns/${parent}/retry`, { selector: { last_outcome: ['no_answer'] } });
    expect(res.statusCode, res.body).toBe(201);
    const child = (res.json() as { campaign: { id: string } }).campaign.id;
    expect((await stored(child)).rules).toEqual(rules);
  });

  it('an automation\'s name is inherited with its rule, and an override\'s is stored as a save\'s (MV174)', async () => {
    const named = (automation_name?: string) => rule({
      trigger: { kind: 'call.finished' }, conditions: [],
      action: { kind: 'run_automation', automation_id: 'auto_1', ...(automation_name === undefined ? {} : { automation_name }), variables: {} },
    });
    const parent = (await insertAgencyCampaign({
      tenant_id: w.tenant, account_id: w.account, status: 'completed',
      disposition_catalog: JSON.stringify(CATALOG), automation_rules: JSON.stringify([named('Send details')]),
    })).id as string;
    await insertAgencyContact(parent, {
      tenant_id: w.tenant, account_id: w.account, phone_e164: '+919000000002', state: 'completed', last_outcome: 'no_answer', attempt_count: 1,
    });
    const child = async (config_overrides?: Record<string, unknown>) => {
      const res = await call('POST', `/campaigns/${parent}/retry`, { selector: { last_outcome: ['no_answer'] }, ...(config_overrides ? { config_overrides } : {}) });
      expect(res.statusCode, res.body).toBe(201);
      return (await stored(res.json().campaign.id)).rules;
    };
    expect(await child()).toEqual([named('Send details')]);
    expect(await child({ automation_rules: [named(' Send\npolicy ')] })).toEqual([named('Send policy')]);
    expect(await child({ automation_rules: [named()] })).toEqual([named('Send details')]);
  });
});

describe('campaign templates: the automations section (MV34, MV35)', () => {
  beforeEach(async () => { await setFlag('agency_campaign_templates_enabled', true); });

  it('an account template\'s rules fill in a new campaign: the effective config, then the create', async () => {
    const rules = [rule()];
    const saved = await call('POST', '/campaign-templates', {
      scope: 'account', name: 'Collections', make_default: true,
      sections: { outcomes: { disposition_catalog: CATALOG }, automations: { automation_rules: rules } },
    });
    expect(saved.statusCode, saved.body).toBe(201);
    expect(saved.json().sections.automations).toEqual({ automation_rules: rules });

    const effective = await call('GET', '/campaign-templates/effective');
    expect(effective.statusCode, effective.body).toBe(200);
    expect(effective.json().config.automation_rules).toEqual(rules);
    expect(effective.json().sources.automations).toBe('account');

    const created = await call('POST', '/campaigns', { name: 'From the template', caller_ids: ['+919000000001'] });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().automation_rules).toEqual(rules);
    expect(created.json().template_source.sections.automations).toBe('account');
  });

  it('a template whose rules name codes its own outcomes lack is refused, keyed by the field', async () => {
    const res = await call('POST', '/campaign-templates', {
      scope: 'account', name: 'Bad', sections: {
        outcomes: { disposition_catalog: CATALOG },
        automations: { automation_rules: [rule({ trigger: { kind: 'call.dispositioned', codes: ['paid'] } })] },
      },
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ code: 'campaign_template_section_invalid' });
    expect(JSON.stringify(res.json())).toContain('automation_rules[0].trigger.codes');
  });

  it('an organisation template may not hold automations (they name an account\'s MagickVoice)', async () => {
    const res = await call('POST', '/campaign-templates', {
      scope: 'organisation', name: 'Org', sections: { automations: { automation_rules: [] } },
    }, w.orgUid, null);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json()).toMatchObject({ code: 'campaign_template_scope_invalid' });
  });

  it('a create that sends its own outcomes but not the automations: rules its outcomes cannot fire are left out, never refused (MV35)', async () => {
    const saved = await call('POST', '/campaign-templates', {
      scope: 'account', name: 'Collections', make_default: true,
      sections: {
        outcomes: { disposition_catalog: CATALOG },
        automations: { automation_rules: [rule(), rule({ id: 'refusals', trigger: { kind: 'call.dispositioned', codes: ['refused'] }, conditions: [] })] },
      },
    });
    expect(saved.statusCode, saved.body).toBe(201);
    // The caller's own list has no will_pay: the template's `thanks` cannot fire on this campaign.
    const created = await call('POST', '/campaigns', {
      name: 'Own outcomes', caller_ids: ['+919000000001'], disposition_catalog: [{ code: 'refused', label: 'Refused' }],
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().automation_rules.map((r: AgencyAutomationRule) => r.id)).toEqual(['refusals']);
    expect(created.json().template_source.notes).toContainEqual({ code: 'automation_codes_missing', section: 'automations', rules: ['thanks'] });
    expect(created.json().template_source.sections.automations).toBe('account');

    // Rules the caller sends are its own: judged as sent, so a code its list lacks is refused.
    const own = await call('POST', '/campaigns', {
      name: 'Own rules', caller_ids: ['+919000000001'], disposition_catalog: [{ code: 'refused', label: 'Refused' }],
      automation_rules: [rule()],
    });
    expect(own.statusCode, own.body).toBe(400);
    expect(own.json().details['automation_rules[0].trigger.codes']).toMatch(/'will_pay' is not in this campaign's outcome list/);
  });

  it('rules the filled-in outcomes cannot fire are left out, with a note naming them', async () => {
    // The template leaves the outcomes to the chain (built-in), so its rule on `will_pay` is saved
    // (no catalog to judge it by) and left out at the fill-in.
    const saved = await call('POST', '/campaign-templates', {
      scope: 'account', name: 'Rules only', make_default: true,
      sections: { automations: { automation_rules: [rule(), rule({ id: 'lapsed', trigger: { kind: 'call.dispositioned', codes: ['no_disposition'] }, conditions: [] })] } },
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const effective = await call('GET', '/campaign-templates/effective');
    expect(effective.json().config.automation_rules.map((r: AgencyAutomationRule) => r.id)).toEqual(['lapsed']);
    expect(effective.json().notes).toContainEqual({ code: 'automation_codes_missing', section: 'automations', rules: ['thanks'] });

    const created = await call('POST', '/campaigns', { name: 'From the template', caller_ids: ['+919000000001'] });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().automation_rules.map((r: AgencyAutomationRule) => r.id)).toEqual(['lapsed']);
  });
});
