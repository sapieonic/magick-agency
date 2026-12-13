import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';

/**
 * The hold pause (docs/tenant-access.md TA7), on real Postgres, through the tenant access
 * service's real `set` and `restore` with the real hook (`pauseCampaignsForAccountHold`, which
 * `startAgency` registers):
 *  - set (active → on hold) pauses every RUNNING campaign of the tenant, every account, with
 *    `pause_reason = 'account_on_hold'` and no actor, answers their ids, and writes one
 *    `agency_campaign.auto_paused` audit row each;
 *  - a `stopping` campaign drains (untouched), a supervisor's pause keeps its reason, another
 *    tenant's running campaign is untouched;
 *  - a change of the hold's text is a set that pauses nothing (the hook runs only on
 *    active → on hold);
 *  - restore resumes nothing;
 *  - a pause re-reads the gate first: for a tenant that is active again (a restore that landed
 *    while the hook was still walking its list) nothing is paused;
 *  - the UPDATE itself requires the hold row (`pauseForAccountHold`): with none it changes
 *    nothing, so a restore committed elsewhere (this process's gate still reading "on hold") and
 *    a supervisor's resume after it are never overwritten. Mutation-checked: without the
 *    `EXISTS` on `tenant_access` both of those cases go red.
 * The seam's gate is the real service, as `bootstrap/platform.ts` sets it.
 * Mutation-checked: without `account_on_hold` in the migration's pause CHECK the pause fails
 * (the hook answers none, the campaigns stay running) and the first case goes red.
 */

import { closePool, getPool, initDbPool } from '@magick-agency/db';
import { TenantAccessRepository } from '@magick-agency/db/repositories/tenant-access.repository';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { closeTestPool, getTestPool, truncateAll } from '../../../../../packages/db/test/integration/setup/test-utils.js';
import { insertAccount, insertTenant } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { trackSuperAdminAuditWrites } from '../../helpers/drain-super-admin-audit.js';

const audit = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: audit }));

const { insertAgencyCampaign } = await import('./agency-factories.js');
const tenantAccess = await import('../../../src/tenant-access/index.js');
const { setTenantAccessGate } = await import('../../../src/seams/tenant-access-gate.js');
const { pauseCampaignForAccountHold, pauseCampaignsForAccountHold } = await import('../../../src/agency/account-hold-pause.js');
const { agencyCampaignRepository } = await import('../../../src/db/repositories/agency.repository.js');

const HOLD = { level: 'read_only' as const, reason: 'payment_due' as const, message: 'Payment is overdue.', agent_message: null, internal_note: 'ticket 12' };

describe('the hold pause (TA7)', () => {
  let svc: InstanceType<typeof tenantAccess.TenantAccessService>;
  let actor: { superAdminId: string; email: string; ip: null; userAgent: null };
  let tenant: string;
  let accountA: string;
  let accountB: string;
  let other: string;
  let otherAccount: string;

  beforeAll(() => {
    initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });
  });

  beforeEach(async () => {
    await truncateAll();
    audit.log.mockClear();
    const adminId = randomUUID();
    await getTestPool().query(
      `INSERT INTO super_admins (id, email, password_hash, name, status) VALUES ($1, 'ops@example.com', $2, 'Ops', 'active')`,
      [adminId, await bcrypt.hash('TestPassword123!', 4)],
    );
    actor = { superAdminId: adminId, email: 'ops@example.com', ip: null, userAgent: null };
    tenant = (await insertTenant()).id as string;
    accountA = (await insertAccount({ tenant_id: tenant })).id as string;
    accountB = (await insertAccount({ tenant_id: tenant })).id as string;
    other = (await insertTenant()).id as string;
    otherAccount = (await insertAccount({ tenant_id: other })).id as string;

    tenantAccess.resetTenantAccessServiceForTests();
    svc = tenantAccess.initTenantAccessService({
      repo: new TenantAccessRepository(getPool()), pool: getPool(), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    await svc.load();
    setTenantAccessGate(svc);
    tenantAccess.setTenantHoldHook(pauseCampaignsForAccountHold);
  });

  const auditWrites = trackSuperAdminAuditWrites();
  afterEach(async () => {
    tenantAccess.setTenantHoldHook(null);
    await auditWrites.drain();
  });

  afterAll(async () => {
    auditWrites.restore();
    tenantAccess.resetTenantAccessServiceForTests();
    await closePool();
    await closeTestPool();
  });

  const campaign = async (tenantId: string, accountId: string, status: string, extra: Record<string, unknown> = {}) =>
    (await insertAgencyCampaign({ tenant_id: tenantId, account_id: accountId, status, ...extra })).id as string;

  async function rowOf(id: string) {
    const { rows } = await getTestPool().query('SELECT status, pause_reason, last_transition_by_user_id FROM agency_campaigns WHERE id = $1', [id]);
    return rows[0] as { status: string; pause_reason: string | null; last_transition_by_user_id: string | null };
  }

  it('set pauses every running campaign of the tenant, every account; stopping, a supervisor pause and another tenant are untouched', async () => {
    const runA = await campaign(tenant, accountA, 'running');
    const runB = await campaign(tenant, accountB, 'running');
    const stopping = await campaign(tenant, accountA, 'stopping');
    const supervisorPaused = await campaign(tenant, accountB, 'paused', { pause_reason: 'supervisor', paused_at: new Date() });
    const otherRunning = await campaign(other, otherAccount, 'running');

    const result = await svc.set({ tenantId: tenant, ...HOLD }, actor);

    expect([...result.campaignsPaused].sort()).toEqual([runA, runB].sort());
    for (const id of [runA, runB]) {
      expect(await rowOf(id)).toEqual({ status: 'paused', pause_reason: 'account_on_hold', last_transition_by_user_id: null });
    }
    expect(await rowOf(stopping)).toMatchObject({ status: 'stopping', pause_reason: null });
    expect(await rowOf(supervisorPaused)).toMatchObject({ status: 'paused', pause_reason: 'supervisor' });
    expect(await rowOf(otherRunning)).toMatchObject({ status: 'running', pause_reason: null });

    expect(audit.log).toHaveBeenCalledTimes(2);
    for (const id of [runA, runB]) {
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: tenant, eventType: 'agency_campaign.auto_paused', severity: 'warn', actor: 'system:tenant-access',
        eventData: { campaign_id: id, reason: 'account_on_hold', tenant_id: tenant },
      }));
    }
  });

  it('a change of the text while on hold pauses nothing (the hook runs on active → on hold only)', async () => {
    await svc.set({ tenantId: tenant, ...HOLD }, actor);
    // Running anyway (another host resumed it inside the refresh window): the reconciler's.
    const resumed = await campaign(tenant, accountA, 'running');
    const changed = await svc.set({ tenantId: tenant, ...HOLD, message: 'Still overdue.' }, actor);
    expect(changed.campaignsPaused).toEqual([]);
    expect(await rowOf(resumed)).toMatchObject({ status: 'running' });
  });

  it('restore resumes nothing', async () => {
    const run = await campaign(tenant, accountA, 'running');
    await svc.set({ tenantId: tenant, ...HOLD }, actor);
    expect(await rowOf(run)).toMatchObject({ status: 'paused', pause_reason: 'account_on_hold' });
    await svc.restore(tenant, null, actor);
    expect(svc.level(tenant)).toBe('active');
    expect(await rowOf(run)).toMatchObject({ status: 'paused', pause_reason: 'account_on_hold' });
  });

  it('the pause of one campaign is idempotent: a campaign no longer running is not paused again', async () => {
    const run = await campaign(tenant, accountA, 'running');
    expect((await svc.set({ tenantId: tenant, ...HOLD }, actor)).campaignsPaused).toEqual([run]);
    expect(await pauseCampaignsForAccountHold(tenant)).toEqual([]);
    expect(audit.log).toHaveBeenCalledTimes(1);
  });

  it('the pause requires the hold in its own statement: no tenant_access row, nothing changes; with the row, paused', async () => {
    const run = await campaign(tenant, accountA, 'running');
    expect(await agencyCampaignRepository.pauseForAccountHold(run)).toBeNull();
    expect(await rowOf(run)).toEqual({ status: 'running', pause_reason: null, last_transition_by_user_id: null });
    await getTestPool().query(
      `INSERT INTO tenant_access (tenant_id, level, reason, message) VALUES ($1, 'read_only', 'payment_due', 'Payment is overdue.')`,
      [tenant],
    );
    expect(await agencyCampaignRepository.pauseForAccountHold(run)).toMatchObject({ id: run, status: 'paused', pause_reason: 'account_on_hold' });
    expect(await rowOf(run)).toEqual({ status: 'paused', pause_reason: 'account_on_hold', last_transition_by_user_id: null });
  });

  it('a restore committed but not yet applied here, then a supervisor\'s resume: a pause decided before it writes nothing', async () => {
    const run = await campaign(tenant, accountA, 'running');
    expect((await svc.set({ tenantId: tenant, ...HOLD }, actor)).campaignsPaused).toEqual([run]);
    // Restored on another host: the row is gone, but this process's gate still reads "on hold".
    await getTestPool().query('DELETE FROM tenant_access WHERE tenant_id = $1', [tenant]);
    expect(svc.refusesOutbound(tenant)).toBe(true);
    // The supervisor resumes straight after the restore.
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'running', pause_reason = NULL, paused_at = NULL WHERE id = $1`, [run]);
    audit.log.mockClear();
    // The walk (or a reconciler pass) reaches it with the stale gate: the UPDATE sees no hold.
    expect(await pauseCampaignForAccountHold(run, tenant)).toBe(false);
    expect(await pauseCampaignsForAccountHold(tenant)).toEqual([]);
    expect(await rowOf(run)).toMatchObject({ status: 'running', pause_reason: null });
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('a tenant active again (restored while the hook walked its list) has nothing paused', async () => {
    const run = await campaign(tenant, accountA, 'running');
    expect(svc.level(tenant)).toBe('active');
    expect(await pauseCampaignsForAccountHold(tenant)).toEqual([]);
    expect(await rowOf(run)).toMatchObject({ status: 'running', pause_reason: null });
    expect(audit.log).not.toHaveBeenCalled();
  });
});
