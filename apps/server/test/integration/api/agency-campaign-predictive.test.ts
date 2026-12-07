import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

// A tenant-account carrier dials from this server only with its webhook base set (PL12); set
// before the config loads, as `campaign-carrier-pinning.test.ts` does.
vi.hoisted(() => { process.env['PLIVO_WEBHOOK_BASE_URL'] = 'https://agency.test/api/v1/webhooks/plivo'; });

/**
 * Predictive campaign settings (docs/predictive.md §3, §5, PD1–PD12; phase 2, stage 3), through the
 * REAL app (`buildApp`) on real Postgres, the way the console sends them: the public
 * `/proxy/agency/...` routes, session middleware (Firebase's token check is the one stub), tenancy,
 * RBAC, real feature flag overrides, `callCore`, the internal handlers and the repositories.
 *
 * Pinned here:
 *  - a predictive create (flag on, shared list, a Plivo account, a clip) is stored and read back
 *    with its six settings; a power create is as before (the column defaults);
 *  - each refusal of the conditions check (`agency/predictive/conditions.ts`), both directions of
 *    PD4, and nothing written on any of them;
 *  - the settings' bounds are 400s naming the field, the target under the pause limit included;
 *  - the mode changes while paused (and not while running), and the change, like a change of a
 *    setting, is in `agency_campaign.config_changed`;
 *  - a retry of a predictive campaign is predictive with the same settings (PD12), with the flag
 *    off as well (PD10);
 *  - a template's dialling section is checked as a campaign is (CT4), and fills in as Power where
 *    the account cannot use predictive (§3, `section_flag_off`).
 */

const mocks = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));

vi.mock('../../../src/auth/firebase.js', () => ({
  initFirebase: vi.fn(),
  verifyIdToken: mocks.verifyIdToken,
}));

import { randomUUID } from 'node:crypto';
import { closePool, initDbPool } from '@magick-agency/db';
import { phoneNumberRepository } from '@magick-agency/db/repositories/phone-number.repository';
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

const MINE = ['+14155550001', '+14155550002'];

let app: FastifyInstance;
let w: { tenant: string; account: string; uid: string; cred: string; clip: string };

async function setFlag(flag: string, on: boolean): Promise<void> {
  await q('DELETE FROM feature_flag_overrides WHERE flag_key = $1 AND tenant_id = $2', [flag, w.tenant]);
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
  await q(`INSERT INTO telephony_providers (name, display_name, status)
           VALUES ('voicelink', 'VoiceLink', 'active'), ('plivo', 'Plivo', 'active')
           ON CONFLICT (name) DO UPDATE SET status = 'active'`);
  const tenant = (await insertTenant()).id as string;
  const account = (await insertAccount({ tenant_id: tenant })).id as string;
  const user = await insertUser({ display_name: 'Sam Supervisor' });
  await insertMembership({ user_id: user.id, tenant_id: tenant, account_id: account, role: 'account_admin' });
  const cred = (await q(
    `INSERT INTO telephony_credentials (tenant_id, provider, label, account_ref) VALUES ($1, 'plivo', 'Main', $2) RETURNING id`,
    [tenant, `MA${randomUUID().replace(/-/g, '').slice(0, 18).toUpperCase()}`])).rows[0].id as string;
  await phoneNumberRepository.syncForCredential(cred, MINE.map((n) => ({ phone_number: n, label: null })), null);
  const file = (await q(
    `INSERT INTO audio_files (tenant_id, account_id, name, slug, original_filename, content_type, size_bytes, s3_key)
     VALUES ($1, $2, 'Sorry', 'sorry', 'sorry.wav', 'audio/wav', 100, 'k/sorry.wav') RETURNING id`,
    [tenant, account])).rows[0].id as string;
  const clip = (await q(
    `INSERT INTO announcements (tenant_id, account_id, name, type, audio_file_id, is_active) VALUES ($1, $2, 'Sorry', 'audio', $3, true) RETURNING id`,
    [tenant, account, file])).rows[0].id as string;
  w = { tenant, account, uid: user.firebase_uid as string, cred, clip };
  await setFlag('agency_dialer_enabled', true);
  await setFlag('agency_contact_assignment_enabled', true);
  await setFlag('agency_predictive_enabled', true);
});

afterAll(async () => {
  await app?.close();
  await closePool();
  await closeTestPool();
});

function headers(): Record<string, string> {
  return { authorization: `Bearer tok:${w.uid}`, 'x-tenant-id': w.tenant, 'x-account-id': w.account };
}

/** A predictive create on the tenant's Plivo account, its clip and a shared list: everything it needs. */
function predictiveBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Collections', telephony_provider: 'plivo', telephony_credential_id: w.cred, caller_ids: MINE,
    dialling_mode: 'predictive', abandon_announcement_id: w.clip, ...over,
  };
}

const create = (payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/proxy/agency/campaigns', headers: headers(), payload });
const patch = (id: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/proxy/agency/campaigns/${id}`, headers: headers(), payload });

const SIX = 'dialling_mode, predictive_ceiling, predictive_target_abandoned_pct, predictive_min_agents, no_agent_action, machine_detection';

async function stored(id: string): Promise<Record<string, unknown>> {
  return (await q(`SELECT ${SIX}, assignment_mode, abandon_announcement_id, telephony_provider FROM agency_campaigns WHERE id = $1`, [id])).rows[0];
}

async function campaignCount(): Promise<number> {
  return (await q('SELECT count(*)::int AS n FROM agency_campaigns WHERE tenant_id = $1', [w.tenant])).rows[0].n;
}

/** A campaign row at `status`, predictive on Plivo with the clip unless `o` says otherwise. */
async function campaignAt(status: string, o: Record<string, unknown> = {}): Promise<string> {
  const row = await insertAgencyCampaign({
    tenant_id: w.tenant, account_id: w.account, status,
    telephony_provider: 'plivo', telephony_credential_id: w.cred, caller_ids: MINE,
    abandon_announcement_id: w.clip, dialling_mode: 'predictive', ...o,
  });
  return row.id as string;
}

async function configChanged(id: string): Promise<Array<Record<string, unknown>>> {
  await platformAuditLogger.shutdown();
  const { rows } = await q(
    `SELECT details FROM platform_audit_log WHERE action = 'agency_campaign.config_changed' AND campaign_id = $1 ORDER BY created_at`, [id]);
  return rows.map((r) => r.details as Record<string, unknown>);
}

describe('create', () => {
  it('a predictive campaign with what it needs is stored and read back with its settings', async () => {
    const res = await create(predictiveBody({
      predictive_ceiling: 2.5, predictive_target_abandoned_pct: 1.5, predictive_min_agents: 12, no_agent_action: 'static_audio',
    }));
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json().id as string;
    const six = {
      dialling_mode: 'predictive', predictive_ceiling: 2.5, predictive_target_abandoned_pct: 1.5,
      predictive_min_agents: 12, no_agent_action: 'static_audio', machine_detection: false,
    };
    expect(res.json()).toMatchObject(six);
    expect(await stored(id)).toMatchObject({ ...six, assignment_mode: 'pool', abandon_announcement_id: w.clip });
    const read = await app.inject({ method: 'GET', url: `/proxy/agency/campaigns/${id}`, headers: headers() });
    expect(read.json()).toMatchObject(six);
  });

  it('a power create stores the column defaults, as before', async () => {
    const res = await create({ name: 'Plain', caller_ids: ['+919000000001'] });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({
      dialling_mode: 'power', predictive_ceiling: 2, predictive_target_abandoned_pct: 2,
      predictive_min_agents: 10, no_agent_action: 'static_audio', machine_detection: false,
    });
  });

  it.each<[string, Record<string, unknown>, () => Promise<void>, number, string]>([
    ['the flag off', {}, () => setFlag('agency_predictive_enabled', false), 409, 'predictive_not_enabled'],
    ['contacts assigned to agents (strict)', { assignment_mode: 'strict' }, async () => {}, 409, 'predictive_needs_shared_list'],
    ['contacts assigned to agents (preferred)', { assignment_mode: 'preferred' }, async () => {}, 409, 'predictive_needs_shared_list'],
    ['a carrier that cannot cancel ringing (VoiceLink)', { telephony_provider: 'voicelink', telephony_credential_id: null, caller_ids: ['+919000000001'] }, async () => {}, 409, 'predictive_carrier_not_capable'],
    ['no clip', { abandon_announcement_id: undefined }, async () => {}, 400, 'predictive_needs_clip'],
  ])('is refused with %s, and nothing is created', async (_label, over, arrange, status, code) => {
    await arrange();
    const res = await create(predictiveBody(over));
    expect(res.statusCode, res.body).toBe(status);
    expect(res.json()).toMatchObject({ code });
    expect(typeof res.json().message).toBe('string');
    expect(await campaignCount()).toBe(0);
  });

  it('machine detection is refused where the carrier does not declare it, on a power campaign too (VoiceLink; PD6, PR27)', async () => {
    const res = await create({ name: 'Plain', caller_ids: ['+919000000001'], machine_detection: true });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ code: 'machine_detection_not_supported' });
  });

  it('machine detection is taken where the carrier declares it (Plivo, stage 8), predictive or power', async () => {
    const predictive = await create(predictiveBody({ machine_detection: true }));
    expect(predictive.statusCode, predictive.body).toBe(201);
    expect(await stored(predictive.json().id as string)).toMatchObject({ machine_detection: true });
    const power = await create(predictiveBody({ name: 'Plain on Plivo', dialling_mode: 'power', machine_detection: true }));
    expect(power.statusCode, power.body).toBe(201);
    expect(await stored(power.json().id as string)).toMatchObject({ dialling_mode: 'power', machine_detection: true });
  });
});

describe('the settings\' bounds: 400 naming the field, nothing written', () => {
  it.each<[string, Record<string, unknown>, string]>([
    ['an unknown mode', { dialling_mode: 'turbo' }, 'dialling_mode'],
    ['a ceiling under 1', { predictive_ceiling: 0.5 }, 'predictive_ceiling'],
    ['a ceiling over 3', { predictive_ceiling: 3.5 }, 'predictive_ceiling'],
    ['a ceiling as a string', { predictive_ceiling: '2' }, 'predictive_ceiling'],
    ['a target of 0', { predictive_target_abandoned_pct: 0 }, 'predictive_target_abandoned_pct'],
    ['a null target', { predictive_target_abandoned_pct: null }, 'predictive_target_abandoned_pct'],
    ['a target at the pause limit', { predictive_target_abandoned_pct: 3 }, 'predictive_target_abandoned_pct'],
    ['a target over the pause limit sent with it', { predictive_target_abandoned_pct: 2, abandonment_ceiling_pct: 1.5 }, 'predictive_target_abandoned_pct'],
    ['a minimum of 0', { predictive_min_agents: 0 }, 'predictive_min_agents'],
    ['a minimum of 1.5', { predictive_min_agents: 1.5 }, 'predictive_min_agents'],
    ['a minimum over 1,000', { predictive_min_agents: 1001 }, 'predictive_min_agents'],
    ['an unknown no-agent action', { no_agent_action: 'ai_agent' }, 'no_agent_action'],
    ['machine detection as a string', { machine_detection: 'yes' }, 'machine_detection'],
  ])('a create with %s', async (_label, over, field) => {
    const res = await create(predictiveBody(over));
    expect(res.statusCode, res.body).toBe(400);
    expect(Object.keys(res.json().details)).toContain(field);
    expect(await campaignCount()).toBe(0);
  });

  it('a PATCH lowering the pause limit to the stored target of a predictive campaign names the limit', async () => {
    const id = await campaignAt('paused');
    const res = await patch(id, { abandonment_ceiling_pct: 2 });
    expect(res.statusCode, res.body).toBe(400);
    expect(Object.keys(res.json().details)).toEqual(['abandonment_ceiling_pct']);
    expect(await stored(id)).toMatchObject({ predictive_target_abandoned_pct: 2 });
  });

  it('a power campaign is not held to the target (its target is not read)', async () => {
    const id = await campaignAt('running', { dialling_mode: 'power', telephony_provider: 'voicelink', telephony_credential_id: null, caller_ids: ['+919000000001'] });
    const res = await patch(id, { abandonment_ceiling_pct: 1.5 });
    expect(res.statusCode, res.body).toBe(200);
  });
});

describe('PATCH', () => {
  it('changes the mode while paused, and files the change with the settings changed beside it', async () => {
    const id = await campaignAt('paused', { dialling_mode: 'power' });
    const res = await patch(id, { dialling_mode: 'predictive', predictive_ceiling: 1.5 });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ dialling_mode: 'predictive', predictive_ceiling: 1.5, status: 'paused' });
    expect(await configChanged(id)).toEqual([{
      campaign_id: id,
      fields: ['dialling_mode', 'predictive_ceiling'],
      changes: { dialling_mode: { from: 'power', to: 'predictive' }, predictive_ceiling: { from: 2, to: 1.5 } },
    }]);
  });

  it('two PATCHes at once, one clearing the clip and one making it predictive, never store a predictive campaign with no clip (PR33)', async () => {
    for (let round = 0; round < 5; round++) {
      const id = await campaignAt('paused', { dialling_mode: 'power' });
      const [a, b] = await Promise.all([
        patch(id, { abandon_announcement_id: null }),
        patch(id, { dialling_mode: 'predictive' }),
      ]);
      // Whichever commits second is judged on the first's row, under its lock: one of the two refused.
      expect([a.statusCode, b.statusCode].sort(), `${a.body} ${b.body}`).toEqual([200, 400]);
      const { rows: [row] } = await q('SELECT dialling_mode, abandon_announcement_id FROM agency_campaigns WHERE id = $1', [id]);
      expect(row.dialling_mode === 'predictive' && row.abandon_announcement_id === null, JSON.stringify(row)).toBe(false);
    }
  });

  it('two PATCHes at once, one asking strict and one making it predictive: one refused with its code, never a 500 (PR33)', async () => {
    for (let round = 0; round < 5; round++) {
      const id = await campaignAt('paused', { dialling_mode: 'power' });
      const [a, b] = await Promise.all([
        patch(id, { assignment_mode: 'strict' }),
        patch(id, { dialling_mode: 'predictive' }),
      ]);
      const codes = [a, b].map((r) => (r.statusCode === 200 ? 200 : r.json().code));
      expect(codes, `${a.body} ${b.body}`).toContain(200);
      expect(codes.filter((c) => c !== 200), `${a.body} ${b.body}`)
        .toEqual([expect.stringMatching(/^(predictive_needs_shared_list|shared_list_needed_by_predictive)$/)]);
    }
  });

  it('two PATCHes at once, one raising the target and one lowering the pause limit: one refused 400, never a 500', async () => {
    for (let round = 0; round < 6; round++) {
      const id = await campaignAt('paused');
      const [a, b] = await Promise.all([
        patch(id, { predictive_target_abandoned_pct: 2.5 }),
        patch(id, { abandonment_ceiling_pct: 2.2 }),
      ]);
      expect([a.statusCode, b.statusCode].sort(), `${a.body} ${b.body}`).toEqual([200, 400]);
    }
  });

  it('two PATCHes at once, one making a power campaign predictive and one lowering its pause limit: never a 500', async () => {
    for (let round = 0; round < 6; round++) {
      const id = await campaignAt('paused', { dialling_mode: 'power' });
      const [a, b] = await Promise.all([
        patch(id, { dialling_mode: 'predictive' }),
        patch(id, { abandonment_ceiling_pct: 1.5 }),
      ]);
      expect([a.statusCode, b.statusCode].sort(), `${a.body} ${b.body}`).toEqual([200, 400]);
    }
  });

  it('a PATCH that makes the campaign predictive only on the row as locked has the flag read there (PD1)', async () => {
    await setFlag('agency_predictive_enabled', false);
    try {
      for (let round = 0; round < 8; round++) {
        const id = await campaignAt('paused');
        const [a, b] = await Promise.all([
          patch(id, { dialling_mode: 'power' }),
          patch(id, { dialling_mode: 'predictive' }),
        ]);
        const { rows: [row] } = await q('SELECT dialling_mode FROM agency_campaigns WHERE id = $1', [id]);
        // Whichever order: never left predictive by a PATCH that made it so with the flag off.
        if (row.dialling_mode === 'predictive') {
          expect(a.statusCode === 200 && b.statusCode === 200, `${a.body} ${b.body}`).toBe(false);
        }
      }
    } finally {
      await setFlag('agency_predictive_enabled', true);
    }
  });

  it('changes a setting of a RUNNING predictive campaign, audited', async () => {
    const id = await campaignAt('running');
    const res = await patch(id, { predictive_min_agents: 4, predictive_target_abandoned_pct: 1 });
    expect(res.statusCode, res.body).toBe(200);
    expect(await configChanged(id)).toEqual([{
      campaign_id: id,
      fields: ['predictive_min_agents', 'predictive_target_abandoned_pct'],
      changes: { predictive_min_agents: { from: 10, to: 4 }, predictive_target_abandoned_pct: { from: 2, to: 1 } },
    }]);
  });

  it('a predictive campaign\'s settings are still editable after the flag is turned off (PD10)', async () => {
    const id = await campaignAt('running');
    await setFlag('agency_predictive_enabled', false);
    const res = await patch(id, { predictive_ceiling: 1.2, name: 'Renamed' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await stored(id)).toMatchObject({ dialling_mode: 'predictive', predictive_ceiling: 1.2 });
  });

  it.each<[string, string, Record<string, unknown>, Record<string, unknown>, () => Promise<void>, number, string]>([
    ['to predictive with the flag off', 'paused', { dialling_mode: 'power' }, { dialling_mode: 'predictive' },
      () => setFlag('agency_predictive_enabled', false), 409, 'predictive_not_enabled'],
    ['the mode while running (to predictive)', 'running', { dialling_mode: 'power' }, { dialling_mode: 'predictive' }, async () => {}, 409, 'dialling_mode_locked'],
    ['the mode while running (to power)', 'running', {}, { dialling_mode: 'power' }, async () => {}, 409, 'dialling_mode_locked'],
    ['strict → predictive', 'paused', { dialling_mode: 'power', assignment_mode: 'strict' }, { dialling_mode: 'predictive' }, async () => {}, 409, 'predictive_needs_shared_list'],
    ['preferred → predictive', 'draft', { dialling_mode: 'power', assignment_mode: 'preferred' }, { dialling_mode: 'predictive' }, async () => {}, 409, 'predictive_needs_shared_list'],
    ['predictive → strict', 'paused', {}, { assignment_mode: 'strict' }, async () => {}, 409, 'shared_list_needed_by_predictive'],
    ['predictive → preferred', 'draft', {}, { assignment_mode: 'preferred' }, async () => {}, 409, 'shared_list_needed_by_predictive'],
    ['to predictive on VoiceLink', 'paused', { dialling_mode: 'power', telephony_provider: 'voicelink', telephony_credential_id: null, caller_ids: ['+919000000001'] },
      { dialling_mode: 'predictive' }, async () => {}, 409, 'predictive_carrier_not_capable'],
    ['a predictive campaign moved to VoiceLink', 'paused', {}, { telephony_provider: 'voicelink', telephony_credential_id: null, caller_ids: ['+919000000001'] },
      async () => {}, 409, 'predictive_carrier_not_capable'],
    ['to predictive with no clip', 'paused', { dialling_mode: 'power', abandon_announcement_id: null }, { dialling_mode: 'predictive' }, async () => {}, 400, 'predictive_needs_clip'],
    ['clearing the clip of a predictive campaign', 'running', {}, { abandon_announcement_id: null }, async () => {}, 400, 'predictive_needs_clip'],
    ['machine detection on VoiceLink', 'paused', { dialling_mode: 'power', telephony_provider: 'voicelink', telephony_credential_id: null, caller_ids: ['+919000000001'] },
      { machine_detection: true }, async () => {}, 409, 'machine_detection_not_supported'],
  ])('refuses %s, and writes nothing', async (_label, status, row, body, arrange, code, refusal) => {
    const id = await campaignAt(status, row);
    const before = await stored(id);
    await arrange();
    const res = await patch(id, body);
    expect(res.statusCode, res.body).toBe(code);
    expect(res.json()).toMatchObject({ code: refusal });
    expect(await stored(id)).toEqual(before);
    expect(await configChanged(id)).toEqual([]);
  });

  it('predictive and a shared list together, from strict, is fine (PD4 never changes either alone)', async () => {
    const id = await campaignAt('paused', { dialling_mode: 'power', assignment_mode: 'strict' });
    const res = await patch(id, { dialling_mode: 'predictive', assignment_mode: 'pool' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await stored(id)).toMatchObject({ dialling_mode: 'predictive', assignment_mode: 'pool' });
  });

  it('back to power and assigned to agents together is fine', async () => {
    const id = await campaignAt('paused');
    const res = await patch(id, { dialling_mode: 'power', assignment_mode: 'strict' });
    expect(res.statusCode, res.body).toBe(200);
    expect(await stored(id)).toMatchObject({ dialling_mode: 'power', assignment_mode: 'strict' });
  });
});

describe('retry campaigns (PD12)', () => {
  async function retryOf(parent: string, overrides?: Record<string, unknown>) {
    await insertAgencyContact(parent, {
      tenant_id: w.tenant, account_id: w.account, phone_e164: '+919000000002',
      state: 'completed', last_outcome: 'no_answer', attempt_count: 1,
    });
    return app.inject({
      method: 'POST', url: `/proxy/agency/campaigns/${parent}/retry`, headers: headers(),
      payload: { selector: { last_outcome: ['no_answer'] }, ...(overrides ? { config_overrides: overrides } : {}) },
    });
  }
  const SETTINGS = {
    predictive_ceiling: 2.7, predictive_target_abandoned_pct: 1.25, predictive_min_agents: 6,
  };

  it('a retry of a predictive campaign is predictive with the same settings', async () => {
    const parent = await campaignAt('completed', SETTINGS);
    const res = await retryOf(parent);
    expect(res.statusCode, res.body).toBe(201);
    const child = (res.json() as { campaign: { id: string } }).campaign.id;
    expect(await stored(child)).toMatchObject({ dialling_mode: 'predictive', ...SETTINGS, no_agent_action: 'static_audio', machine_detection: false });
  });

  it('inherits as is with the flag turned off since (PD10: it dials 1:1 and keeps its mode)', async () => {
    const parent = await campaignAt('completed', SETTINGS);
    await setFlag('agency_predictive_enabled', false);
    const res = await retryOf(parent);
    expect(res.statusCode, res.body).toBe(201);
    expect(await stored((res.json() as { campaign: { id: string } }).campaign.id)).toMatchObject({ dialling_mode: 'predictive' });
  });

  it('an override that makes a power parent\'s child predictive is judged as a PATCH would be', async () => {
    const parent = await campaignAt('completed', { dialling_mode: 'power' });
    await setFlag('agency_predictive_enabled', false);
    const refused = await retryOf(parent, { dialling_mode: 'predictive' });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'predictive_not_enabled' });
    await setFlag('agency_predictive_enabled', true);
    const res = await retryOf(parent, { dialling_mode: 'predictive' });
    expect(res.statusCode, res.body).toBe(201);
    expect(await stored((res.json() as { campaign: { id: string } }).campaign.id)).toMatchObject({ dialling_mode: 'predictive' });
  });
});

describe('templates: the dialling section (CT4, §3)', () => {
  const template = (sections: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/proxy/agency/campaign-templates', headers: headers(), payload: { scope: 'account', name: `T ${randomUUID().slice(0, 6)}`, sections } });

  beforeEach(async () => {
    await setFlag('agency_campaign_templates_enabled', true);
  });

  it('is checked as a campaign is: bounds, the target under the pause limit, PD4 with the assignment section', async () => {
    const bounds = await template({ dialling: { dialling_mode: 'predictive', predictive_ceiling: 4 } });
    expect(bounds.statusCode, bounds.body).toBe(400);
    expect(bounds.json()).toMatchObject({ code: 'campaign_template_section_invalid', sections: ['dialling'] });
    expect(bounds.json().details).toHaveProperty('predictive_ceiling');

    const target = await template({ dialling: { dialling_mode: 'predictive', predictive_target_abandoned_pct: 2 }, safety: { abandonment_ceiling_pct: 2 } });
    expect(target.statusCode, target.body).toBe(400);
    expect(target.json().details).toHaveProperty('predictive_target_abandoned_pct');

    const pd4 = await template({ dialling: { dialling_mode: 'predictive' }, assignment: { assignment_mode: 'strict' } });
    expect(pd4.statusCode, pd4.body).toBe(400);
    expect(pd4.json()).toMatchObject({ code: 'campaign_template_section_invalid', sections: ['dialling'] });
    expect(pd4.json().details).toHaveProperty('dialling_mode');

    const carrier = await template({ dialling: { dialling_mode: 'predictive' }, numbers: { caller_ids: ['+919000000001'], telephony_provider: 'voicelink' } });
    expect(carrier.statusCode, carrier.body).toBe(400);
    expect(carrier.json().details).toHaveProperty('telephony_provider');

    const ok = await template({ dialling: { dialling_mode: 'predictive', predictive_ceiling: 1.5 }, assignment: { assignment_mode: 'pool' } });
    expect(ok.statusCode, ok.body).toBe(201);
  });

  it('fills in as set where the account has predictive, and as Power (saying so) where it has not', async () => {
    const saved = await template({ dialling: { dialling_mode: 'predictive', predictive_ceiling: 1.5 } });
    expect(saved.statusCode, saved.body).toBe(201);
    const id = saved.json().id as string;
    const effective = () => app.inject({ method: 'GET', url: `/proxy/agency/campaign-templates/effective?template_id=${id}`, headers: headers() });

    const on = (await effective()).json();
    expect(on.config).toMatchObject({ dialling_mode: 'predictive', predictive_ceiling: 1.5 });
    expect(on.notes).toEqual([]);

    await setFlag('agency_predictive_enabled', false);
    const off = (await effective()).json();
    expect(off.config).toMatchObject({ dialling_mode: 'power', predictive_ceiling: 2 });
    expect(off.notes).toEqual([{ code: 'section_flag_off', section: 'dialling' }]);
    expect(off.sources).toMatchObject({ dialling: 'builtin' });
  });
});
