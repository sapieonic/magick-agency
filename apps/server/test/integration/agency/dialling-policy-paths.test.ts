/*
 * A tenant's dialling policy (docs/security.md §1.2) read from a real `tenant_dialling_policy` row
 * through the process's `DiallingPolicyService`, on the paths that are not a live call:
 *  - SEC17: a campaign's pause limit above the tenant's maximum is refused at PATCH (10% unless a
 *    super admin raised it; the stored value may be sent back unchanged);
 *  - SEC18: the 24-hour guardrail pauses a campaign at the tenant's maximum, not at a wider
 *    pause limit the campaign was given before SEC17, and leaves a raised tenant's alone;
 *  - SEC14, SEC15: roster ingest refuses a number in a country the tenant may not call, or in a
 *    blocked range, as `destination_not_allowed`, names it in the rejected-rows CSV and audits
 *    the count per calling code;
 *  - SEC19a: a tenant whose super admin set 9 AM–9 PM is dialled at 8:30 PM customer time on every
 *    live path (pacing's gates, the soft phone's pre-dial, the bridge's leg guard), each reading the
 *    row through the seam's reader, and refused at 9:05 PM; a tenant with no row keeps 8 AM–7 PM.
 * The live dial paths are the unit suites' (`pre-dial-gates-policy`, `calling-ceiling`,
 * `bridge-dialling-policy-guard`).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { DEFAULTS, insertAccount, insertTenant } from '../setup/factories.js';
import { insertAgencyAttempt, insertAgencyCampaign, insertAgencyContact } from './agency-factories.js';

const s3 = vi.hoisted(() => ({ files: new Map<string, string>(), uploads: new Map<string, string>() }));

vi.mock('@magick-agency/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));
vi.mock('@magick-agency/db/connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/db/connection')>()),
  getPool: () => getTestPool(),
}));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: { log: vi.fn() } }));
const { flags } = vi.hoisted(() => ({ flags: { isEnabled: vi.fn().mockResolvedValue(true) } }));
vi.mock('../../../src/feature-flags/index.js', () => ({
  getFeatureFlagService: () => flags,
  FLAGS: { agency_dialer_enabled: { key: 'agency_dialer_enabled', type: 'boolean' } },
}));
vi.mock('../../../src/storage/s3.js', () => ({
  headFile: async (key: string) => ({ contentLength: Buffer.byteLength(s3.files.get(key) ?? '') }),
  getFileStream: async (key: string) => {
    const text = s3.files.get(key);
    if (text === undefined) throw new Error('NoSuchKey');
    return { body: Readable.from([Buffer.from(text, 'utf8')]), contentLength: Buffer.byteLength(text) };
  },
  uploadFile: async (key: string, body: Buffer) => { s3.uploads.set(key, body.toString('utf8')); },
}));

const { DiallingPolicyService } = await import('../../../src/dialling-policy/dialling-policy.service.js');
const { setDiallingPolicyReader, getDiallingPolicyReader } = await import('../../../src/seams/dialling-policy.js');
const { agencyCampaignRoutes } = await import('../../../src/api/routes/agency-campaigns.routes.js');
type AgencyCampaignRouteDeps = import('../../../src/api/routes/agency-campaigns.routes.js').AgencyCampaignRouteDeps;
const { refreshAbandonmentWindow } = await import('../../../src/agency/abandonment-metrics.js');
const { resetAbandonmentClipLog } = await import('../../../src/agency/abandonment-guardrail.js');
const { agencyIngestService } = await import('../../../src/agency/agency-ingest.service.js');
const { agencyIngestJobRepository } = await import('../../../src/agency/agency-ingest-job.repository.js');
const { rejectedExportKey } = await import('../../../src/agency/agency-ingest-keys.js');
const { platformAuditLogger } = await import('../../../src/audit/platform/audit-logger.js');
const { evaluatePreDialGates } = await import('../../../src/agency/pre-dial-gates.js');
const { runManualPredial } = await import('../../../src/agency/softphone/manual-predial.js');
const { admitOutboundLeg } = await import('../../../src/seams/dialling-policy.js');
const policyModule = await import('../../../src/dialling-policy/policy.js');
const { SOFTPHONE_SETTINGS_DEFAULTS } = await import('../../../src/db/repositories/agency.repository.js');
const { ACCOUNT_CALLING_WINDOW_DEFAULTS } = await import('../../../src/db/repositories/agency/call-settings.repository.js');

const TENANT = DEFAULTS.tenantId;
const ACCOUNT = DEFAULTS.accountId;
const unwired = getDiallingPolicyReader();

async function setPolicy(tenantId: string, cols: { max?: number; codes?: string[]; ceiling?: { start: string; end: string } }) {
  await getTestPool().query(
    `INSERT INTO tenant_dialling_policy
            (tenant_id, max_abandonment_ceiling_pct, allowed_calling_codes, calling_ceiling_start, calling_ceiling_end)
     VALUES ($1, $2, $3, $4::time, $5::time)`,
    [tenantId, cols.max ?? null, cols.codes ?? null, cols.ceiling?.start ?? null, cols.ceiling?.end ?? null],
  );
}

beforeEach(async () => {
  await truncateAll();
  await insertTenant({ id: TENANT });
  await insertAccount({ id: ACCOUNT, tenant_id: TENANT });
  // A fresh service per test: nothing cached from the last one's rows.
  setDiallingPolicyReader(new DiallingPolicyService());
  resetAbandonmentClipLog();
});

afterAll(async () => {
  setDiallingPolicyReader(unwired);
  await closeTestPool();
});

describe('SEC17: the pause limit an account sets is capped at the tenant maximum (PATCH)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    flags.isEnabled.mockResolvedValue(true);
    app = Fastify({ logger: false });
    await app.register(async (scope) => agencyCampaignRoutes(scope, {} as AgencyCampaignRouteDeps), {
      prefix: '/api/v1/agency-campaigns',
    });
    await app.ready();
  });
  afterEach(async () => { await app?.close(); });

  const patch = (campaignId: string, tenantId: string, accountId: string, payload: object) => app.inject({
    method: 'PATCH',
    url: `/api/v1/agency-campaigns/${campaignId}`,
    headers: { 'x-mgkvc-tenant': tenantId, 'x-mgkvc-account': accountId },
    payload,
  });
  const storedPct = async (id: string) =>
    (await getTestPool().query('SELECT abandonment_ceiling_pct FROM agency_campaigns WHERE id = $1', [id])).rows[0]!.abandonment_ceiling_pct;

  it('refuses above 10% for a tenant with no policy of its own, and takes 10%', async () => {
    const campaign = await insertAgencyCampaign();
    const over = await patch(campaign.id, TENANT, ACCOUNT, { abandonment_ceiling_pct: 12 });
    expect(over.statusCode).toBe(400);
    expect(JSON.stringify(over.json())).toContain('The pause limit can be at most 10% for your organisation.');
    expect(await storedPct(campaign.id)).toBe(3);

    expect((await patch(campaign.id, TENANT, ACCOUNT, { abandonment_ceiling_pct: 10 })).statusCode).toBe(200);
    expect(await storedPct(campaign.id)).toBe(10);
  });

  it("takes up to a raised tenant's maximum, and no further; another tenant stays at 10%", async () => {
    const raised = (await insertTenant()).id;
    const raisedAccount = (await insertAccount({ tenant_id: raised })).id;
    await setPolicy(raised, { max: 20 });
    const theirs = await insertAgencyCampaign({ tenant_id: raised, account_id: raisedAccount });
    const ours = await insertAgencyCampaign();

    expect((await patch(theirs.id, raised, raisedAccount, { abandonment_ceiling_pct: 18 })).statusCode).toBe(200);
    expect(await storedPct(theirs.id)).toBe(18);
    expect((await patch(theirs.id, raised, raisedAccount, { abandonment_ceiling_pct: 21 })).statusCode).toBe(400);
    expect((await patch(ours.id, TENANT, ACCOUNT, { abandonment_ceiling_pct: 18 })).statusCode).toBe(400);
  });

  it('lets a campaign set wider before the cap send its own value back unchanged', async () => {
    const campaign = await insertAgencyCampaign({ abandonment_ceiling_pct: 25 });
    expect((await patch(campaign.id, TENANT, ACCOUNT, { abandonment_ceiling_pct: 25, name: 'Renamed' })).statusCode).toBe(200);
    expect(await storedPct(campaign.id)).toBe(25);
    expect((await patch(campaign.id, TENANT, ACCOUNT, { abandonment_ceiling_pct: 24 })).statusCode).toBe(400);
  });
});

describe('SEC18: the 24-hour guardrail pauses at the tenant maximum', () => {
  /** A running campaign set to 25%, with 10 answered calls in the last hour, `abandoned` of them dropped. */
  async function runningCampaign(tenantId: string, accountId: string, abandoned: number) {
    const campaign = await insertAgencyCampaign({
      tenant_id: tenantId, account_id: accountId, status: 'running', abandonment_ceiling_pct: 25,
    });
    for (let i = 0; i < 10; i++) {
      const contact = await insertAgencyContact(campaign.id, { tenant_id: tenantId, account_id: accountId });
      const answeredAt = new Date(Date.now() - 60 * 60_000 + i * 1000);
      await insertAgencyAttempt(campaign.id, contact.id, {
        tenant_id: tenantId,
        account_id: accountId,
        state: 'ended',
        answered_at: answeredAt,
        ...(i < abandoned
          ? { outcome: 'abandoned', bridged_at: null }
          : { outcome: 'answered', bridged_at: new Date(answeredAt.getTime() + 200) }),
      });
    }
    return campaign.id as string;
  }
  const statusOf = async (id: string) =>
    (await getTestPool().query('SELECT status FROM agency_campaigns WHERE id = $1', [id])).rows[0]!.status;

  it("pauses a 25% campaign at 20% measured on a 10% tenant; spares the same on a tenant raised to 30%; spares 0%", async () => {
    const raised = (await insertTenant()).id;
    const raisedAccount = (await insertAccount({ tenant_id: raised })).id;
    await setPolicy(raised, { max: 30 });

    const clipped = await runningCampaign(TENANT, ACCOUNT, 2);
    const spared = await runningCampaign(raised, raisedAccount, 2);
    const clean = await runningCampaign(TENANT, ACCOUNT, 0);

    await refreshAbandonmentWindow();

    expect(await statusOf(clipped)).toBe('paused');
    expect(await statusOf(spared)).toBe('running');
    expect(await statusOf(clean)).toBe('running');
  });
});

describe('SEC14, SEC15: roster ingest refuses a destination the tenant may not call', () => {
  const KEY = `agency-ingest/${TENANT}/u1/roster.csv`;

  it('accepts the allowed countries, refuses another country and a blocked range, and audits the counts', async () => {
    await setPolicy(TENANT, { codes: ['91', '971'] });
    s3.files.set(KEY, [
      'Name,Mobile',
      'Asha,9876543001',        // 2  India: accepted
      'Bilal,+971501234567',    // 3  UAE, allowed: accepted
      'Carol,+447911123456',    // 4  UK, not allowed
      'Dan,+447911123457',      // 5  UK, not allowed
      'Eve,+881612345678',      // 6  a blocked international-network range
      '',
    ].join('\n'));
    const campaignId = (await insertAgencyCampaign()).id as string;
    const job = await agencyIngestJobRepository.create({
      tenant_id: TENANT, account_id: ACCOUNT, campaign_id: campaignId, s3_key: KEY, file_name: 'roster.csv',
      phone_column: 'Mobile', default_country_code: '91',
    });

    await agencyIngestService.run({ job, campaignId });

    const done = (await agencyIngestJobRepository.findById(job.id, TENANT))!;
    expect(done.status).toBe('completed');
    expect(Number(done.accepted)).toBe(2);
    expect(done.rejected_by_reason).toMatchObject({ destination_not_allowed: 3 });
    const phones = (await getTestPool().query<{ phone_e164: string }>(
      'SELECT phone_e164 FROM agency_contacts WHERE campaign_id = $1', [campaignId],
    )).rows.map((r) => r.phone_e164).sort();
    expect(phones).toEqual(['+919876543001', '+971501234567']);

    const csv = s3.uploads.get(rejectedExportKey(TENANT, job.id))!;
    expect(csv.match(/Your organisation may not call numbers in this country \(country code 44\)/g)).toHaveLength(2);
    expect(csv).toContain('This number is in a premium or international network range that cannot be called');

    await platformAuditLogger.flush();
    const { rows } = await getTestPool().query(
      `SELECT tenant_id, details FROM platform_audit_log WHERE action = 'dialling.destination_refused'
        ORDER BY details->>'rows' DESC`,
    );
    expect(rows).toEqual([
      { tenant_id: TENANT, details: { calling_code: '44', reason: 'country_not_allowed', path: 'roster_ingest', rows: 2 } },
      { tenant_id: TENANT, details: { calling_code: expect.any(String), reason: 'blocked_range', path: 'roster_ingest', rows: 1 } },
    ]);
  });
});

describe('SEC14a: `1` lets the US and Canada in, not a NANP area of its own', () => {
  const KEY = `agency-ingest/${TENANT}/u1/nanp.csv`;

  it('accepts New York and Toronto under `1`, refuses Jamaica, and takes Jamaica once `1-876` is listed', async () => {
    await setPolicy(TENANT, { codes: ['91', '1'] });
    s3.files.set(KEY, [
      'Name,Mobile',
      'Asha,+12125550101',      // 2  New York: accepted
      'Bilal,+14165550102',     // 3  Toronto: accepted
      'Carol,+18765550103',     // 4  Jamaica: not allowed by `1`
      '',
    ].join('\n'));
    const campaignId = (await insertAgencyCampaign()).id as string;
    const job = await agencyIngestJobRepository.create({
      tenant_id: TENANT, account_id: ACCOUNT, campaign_id: campaignId, s3_key: KEY, file_name: 'nanp.csv',
      phone_column: 'Mobile', default_country_code: '91',
    });
    await agencyIngestService.run({ job, campaignId });
    const done = (await agencyIngestJobRepository.findById(job.id, TENANT))!;
    expect(Number(done.accepted)).toBe(2);
    expect(done.rejected_by_reason).toMatchObject({ destination_not_allowed: 1 });
    const csv = s3.uploads.get(rejectedExportKey(TENANT, job.id))!;
    expect(csv).toContain('Your organisation may not call numbers in this country (country code 1-876)');
    await platformAuditLogger.flush();
    const { rows } = await getTestPool().query(
      `SELECT details FROM platform_audit_log WHERE action = 'dialling.destination_refused'`,
    );
    expect(rows).toEqual([{ details: { calling_code: '1-876', reason: 'country_not_allowed', path: 'roster_ingest', rows: 1 } }]);

    await getTestPool().query(
      `UPDATE tenant_dialling_policy SET allowed_calling_codes = $2 WHERE tenant_id = $1`, [TENANT, ['91', '1', '1-876']],
    );
    setDiallingPolicyReader(new DiallingPolicyService()); // a fresh reader: the old one cached the list
    const again = await agencyIngestJobRepository.create({
      tenant_id: TENANT, account_id: ACCOUNT, campaign_id: (await insertAgencyCampaign()).id as string, s3_key: KEY,
      file_name: 'nanp.csv', phone_column: 'Mobile', default_country_code: '91',
    });
    await agencyIngestService.run({ job: again, campaignId: again.campaign_id! });
    expect(Number((await agencyIngestJobRepository.findById(again.id, TENANT))!.accepted)).toBe(3);
  });
});

describe('SEC19a: a ceiling a super admin widened holds on every live dial path', () => {
  /** Tue 2026-08-11, 8:30 PM in Kolkata: inside 9 AM–9 PM, outside the platform's 8 AM–7 PM. */
  const EVENING = new Date('2026-08-11T15:00:00Z');
  /** The same day, 9:05 PM in Kolkata: outside both. */
  const LATE = new Date('2026-08-11T15:35:00Z');
  const PHONE = '+919812345678';
  /** A campaign that runs all day: the ceiling alone decides. */
  const allDay = {
    calling_window_start: '00:00:00', calling_window_end: '24:00:00', calling_days: [1, 2, 3, 4, 5, 6, 7],
    default_timezone: 'Asia/Kolkata',
  };

  beforeEach(() => {
    // The production platform default, 8 AM–7 PM (the test env opens it to the whole day).
    const { platformDiallingPolicy } = policyModule;
    setDiallingPolicyReader(new DiallingPolicyService(undefined, undefined, () => ({
      ...platformDiallingPolicy(), callingCeiling: { start: '08:00', end: '19:00' },
    })));
  });

  /** Pacing's gates (as the tick calls them, with the policy the seam reads): dial or not. */
  async function pacingDials(tenantId: string, now: Date): Promise<boolean> {
    const policy = await getDiallingPolicyReader().forTenant(tenantId);
    const decision = await evaluatePreDialGates(
      {
        campaign: { id: 'c1', tenant_id: tenantId, account_id: ACCOUNT, ...allDay },
        contact: { id: 'k1', phone_e164: PHONE, timezone: null },
        now,
        policy,
      },
      { dnc: { check: async () => 'clear' } as never },
    );
    return decision.action === 'dial';
  }

  /** The soft phone's pre-dial, untagged, under the account's all-day window: allowed, or the refusal's code. */
  async function softphoneDials(tenantId: string, now: Date): Promise<true | string> {
    const policy = await getDiallingPolicyReader().forTenant(tenantId);
    const result = await runManualPredial(
      {
        tenantId, accountId: ACCOUNT, to: PHONE, defaultCountryCode: '91', tag: null,
        accountNumbers: ['+919000000001'], settings: { ...SOFTPHONE_SETTINGS_DEFAULTS }, allowRecording: false, now,
        actor: { userId: 'u1', supervise: true }, policy,
        accountWindow: { ...ACCOUNT_CALLING_WINDOW_DEFAULTS, calling_days: [1, 2, 3, 4, 5, 6, 7] },
      },
      {
        dnc: { checkEntry: async () => ({ result: 'clear' }) } as never,
        findRosterMatches: async () => [],
        findInFlightInAccount: async () => null,
        findBusyInboundInAccount: async () => null,
        findDedicatedCallerIds: async () => new Map(),
      },
    );
    return result.ok ? true : result.refusal.code;
  }

  /** The bridge's guard on every outbound leg. */
  async function bridgeAdmits(tenantId: string, now: Date): Promise<true | string> {
    const admission = await admitOutboundLeg({
      tenantId, accountId: ACCOUNT, destinationE164: PHONE, customerTimezone: 'Asia/Kolkata', now,
    });
    return admission.ok ? true : admission.code;
  }

  it('dials a 9 AM–9 PM tenant at 8:30 PM and refuses it at 9:05 PM, on pacing, the soft phone and the bridge', async () => {
    await setPolicy(TENANT, { ceiling: { start: '09:00', end: '21:00' } });

    expect(await pacingDials(TENANT, EVENING)).toBe(true);
    expect(await softphoneDials(TENANT, EVENING)).toBe(true);
    expect(await bridgeAdmits(TENANT, EVENING)).toBe(true);

    expect(await pacingDials(TENANT, LATE)).toBe(false);
    expect(await softphoneDials(TENANT, LATE)).toBe('outside_calling_hours');
    expect(await bridgeAdmits(TENANT, LATE)).toBe('outside_calling_ceiling');
  });

  it('keeps a tenant with no row of its own on 8 AM–7 PM: refused at 8:30 PM on every path', async () => {
    const other = (await insertTenant()).id;
    await setPolicy(TENANT, { ceiling: { start: '09:00', end: '21:00' } });

    expect(await pacingDials(other, EVENING)).toBe(false);
    expect(await softphoneDials(other, EVENING)).toBe('outside_calling_hours');
    expect(await bridgeAdmits(other, EVENING)).toBe('outside_calling_ceiling');
    // 6:30 PM is inside the platform's ceiling.
    const sixThirty = new Date('2026-08-11T13:00:00Z');
    expect(await pacingDials(other, sixThirty)).toBe(true);
    expect(await softphoneDials(other, sixThirty)).toBe(true);
    expect(await bridgeAdmits(other, sixThirty)).toBe(true);
  });
});
