/*
 * A tenant's dialling policy (docs/security.md §1.2) read from a real `tenant_dialling_policy` row
 * through the process's `DiallingPolicyService`, on the paths that are not a live call:
 *  - SEC17: a campaign's pause limit above the tenant's maximum is refused at PATCH (10% unless a
 *    super admin raised it; the stored value may be sent back unchanged);
 *  - SEC18: the 24-hour guardrail pauses a campaign at the tenant's maximum, not at a wider
 *    pause limit the campaign was given before SEC17, and leaves a raised tenant's alone;
 *  - SEC14, SEC15: roster ingest refuses a number in a country the tenant may not call, or in a
 *    blocked range, as `destination_not_allowed`, names it in the rejected-rows CSV and audits
 *    the count per calling code.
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

const TENANT = DEFAULTS.tenantId;
const ACCOUNT = DEFAULTS.accountId;
const unwired = getDiallingPolicyReader();

async function setPolicy(tenantId: string, cols: { max?: number; codes?: string[] }) {
  await getTestPool().query(
    `INSERT INTO tenant_dialling_policy (tenant_id, max_abandonment_ceiling_pct, allowed_calling_codes)
     VALUES ($1, $2, $3)`,
    [tenantId, cols.max ?? null, cols.codes ?? null],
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
