import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';

vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));
vi.mock('@magick-agency/db/connection', () => ({ getPool: () => getTestPool() }));
const audit = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock('../../../src/audit/audit-logger.js', () => ({ auditLogger: audit }));
// The dialer flag is on for every account here: the reconciler is what is under test.
vi.mock('../../../src/feature-flags/index.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/feature-flags/index.js')>()),
  getFeatureFlagService: () => ({
    isEnabled: async () => true,
    snapshot: async () => ({ isEnabled: () => true }),
  }),
}));

const { insertAgencyCampaign, insertAgencyContact, insertAgentSession } = await import('./agency-factories.js');
const { PacingEngine } = await import('../../../src/agency/pacing-engine.js');
const { PacingHistoryAccumulator } = await import('../../../src/agency/pacing/pacing-history.js');
const { InProcessPacingInvalidationBus } = await import('../../../src/agency/pacing/invalidation-bus.js');
const { resetTenantAccessGate } = await import('../../../src/seams/tenant-access-gate.js');
const { holdTenants } = await import('../../helpers/tenant-access.js');

/**
 * The account-hold reconciler (docs/tenant-access.md TA6, TA8), on real Postgres: the real
 * pacing engine's supervise pass over the real campaign repository. A RUNNING campaign of a
 * tenant whose account is on hold (its `tenant_access` row stored, the seam stubbed to say so)
 * is paused with
 * `pause_reason = 'account_on_hold'` and relinquished in ONE pass, its agents are told, an
 * `agency_campaign.auto_paused` audit row is written, and no dial attempt is created. A
 * `stopping` campaign of the same tenant drains as normal (led, not paused), and an active
 * tenant's running campaign is led and dials (the test is not vacuous). A second pass writes
 * nothing again. Mutation-checked: without the reconciler block the held campaign stays
 * running and is led.
 */

const HELD = randomUUID();
const ACTIVE = randomUUID();

function engineFor(sessionIds: string[]) {
  const dispatch = vi.fn().mockResolvedValue(undefined);
  const agents = {
    getMany: vi.fn(async (ids: readonly string[]) => ids.map(() => ({ state: 'available', attemptId: null, since: 1 }))),
    get: vi.fn(async () => ({ state: 'available', attemptId: null, since: 1 })),
    reserve: vi.fn(async () => 'reserved'),
    set: vi.fn(async () => 'ok'),
  };
  const stations = {
    isLocallyOwned: (id: string) => sessionIds.includes(id),
    ownerOf: async (id: string) => (sessionIds.includes(id) ? 'r1' : null),
    get: () => undefined,
    broadcast: vi.fn(() => 1),
    send: () => true,
  };
  const engine = new PacingEngine(
    null, '', 'r1', stations as never, agents as never, { dispatch } as never,
    { check: vi.fn(async () => 'clear') } as never,
    { bus: new InProcessPacingInvalidationBus(), history: new PacingHistoryAccumulator({ sink: { upsertMinutes: async () => 0 } }) },
  );
  engine.setAutoRounds(false);
  return { engine, dispatch, stations };
}

async function campaignWithAgent(tenantId: string, status: string) {
  const accountId = randomUUID();
  const campaign = await insertAgencyCampaign({ tenant_id: tenantId, account_id: accountId, status });
  await insertAgencyContact(campaign.id, { tenant_id: tenantId, account_id: accountId });
  const session = await insertAgentSession(campaign.id, { tenant_id: tenantId, account_id: accountId });
  return { campaign, session };
}

async function row(id: string) {
  const { rows } = await getTestPool().query<{ status: string; pause_reason: string | null; last_transition_by_user_id: string | null }>(
    'SELECT status, pause_reason, last_transition_by_user_id FROM agency_campaigns WHERE id = $1', [id]);
  return rows[0]!;
}

async function attemptCount(campaignId: string): Promise<number> {
  const { rows } = await getTestPool().query<{ n: number }>('SELECT count(*)::int AS n FROM agency_call_attempts WHERE campaign_id = $1', [campaignId]);
  return rows[0]!.n;
}

beforeEach(async () => {
  await truncateAll();
  audit.log.mockClear();
  // The hold as the service's set leaves it: the row the pause's UPDATE requires (TA7), and the
  // gate (stubbed through its seam) that the reconciler reads.
  await getTestPool().query(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Held', $2)`, [HELD, `held-${HELD.slice(0, 8)}`]);
  await getTestPool().query(
    `INSERT INTO tenant_access (tenant_id, level, reason, message) VALUES ($1, 'read_only', 'payment_due', 'Payment is overdue.')`,
    [HELD],
  );
  holdTenants(HELD);
});
afterEach(() => resetTenantAccessGate());
afterAll(closeTestPool);

describe('the account-hold reconciler', () => {
  it('pauses and relinquishes a held tenant\'s running campaign in one pass; no dial; the agents are told', async () => {
    const held = await campaignWithAgent(HELD, 'running');
    const draining = await campaignWithAgent(HELD, 'stopping');
    const active = await campaignWithAgent(ACTIVE, 'running');
    const { engine, dispatch, stations } = engineFor([held.session.id, draining.session.id, active.session.id]);

    await (engine as never as { superviseOnce(): Promise<void> }).superviseOnce();

    expect(await row(held.campaign.id)).toEqual({ status: 'paused', pause_reason: 'account_on_hold', last_transition_by_user_id: null });
    expect(engine.leading()).not.toContain(held.campaign.id);
    // A stopping campaign drains as normal (TA7); an active tenant is untouched.
    expect(await row(draining.campaign.id)).toMatchObject({ status: 'stopping', pause_reason: null });
    expect(engine.leading()).toContain(draining.campaign.id);
    expect(await row(active.campaign.id)).toMatchObject({ status: 'running', pause_reason: null });
    expect(engine.leading()).toContain(active.campaign.id);

    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: HELD,
      eventType: 'agency_campaign.auto_paused',
      severity: 'warn',
      actor: 'system:tenant-access',
      eventData: { campaign_id: held.campaign.id, reason: 'account_on_hold', tenant_id: HELD },
    }));
    expect(stations.broadcast).toHaveBeenCalledWith(held.campaign.id, expect.objectContaining({
      event: 'campaign_state', status: 'paused', reason: 'auto_paused', dialing: false,
    }));

    // A tick of the held campaign (any leftover round) dials nothing: it is paused.
    await engine.tickOnce(held.campaign.id);
    expect(await attemptCount(held.campaign.id)).toBe(0);
    // The active one dials: the setup can dial, so the zero above means something.
    await engine.tickOnce(active.campaign.id);
    expect(await attemptCount(active.campaign.id)).toBe(1);
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Idempotent: a second pass pauses nothing again and writes no second audit row.
    await (engine as never as { superviseOnce(): Promise<void> }).superviseOnce();
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(await row(held.campaign.id)).toMatchObject({ status: 'paused', pause_reason: 'account_on_hold' });
    await engine.stop();
  });

  it('a campaign resumed while the hold stands is paused again on the next pass (TA8)', async () => {
    const held = await campaignWithAgent(HELD, 'running');
    const { engine } = engineFor([held.session.id]);
    await (engine as never as { superviseOnce(): Promise<void> }).superviseOnce();
    expect(await row(held.campaign.id)).toMatchObject({ status: 'paused', pause_reason: 'account_on_hold' });

    // Resumed anyway (another host inside the refresh window).
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'running', pause_reason = NULL WHERE id = $1`, [held.campaign.id]);
    await (engine as never as { superviseOnce(): Promise<void> }).superviseOnce();
    expect(await row(held.campaign.id)).toMatchObject({ status: 'paused', pause_reason: 'account_on_hold' });
    expect(engine.leading()).toEqual([]);
    expect(audit.log).toHaveBeenCalledTimes(2);
    await engine.stop();
  });

  it('once the hold is restored the campaign stays paused; resumed, it is led again', async () => {
    const held = await campaignWithAgent(HELD, 'running');
    const { engine } = engineFor([held.session.id]);
    await (engine as never as { superviseOnce(): Promise<void> }).superviseOnce();
    await getTestPool().query('DELETE FROM tenant_access WHERE tenant_id = $1', [HELD]);
    resetTenantAccessGate();
    await (engine as never as { superviseOnce(): Promise<void> }).superviseOnce();
    expect(await row(held.campaign.id)).toMatchObject({ status: 'paused', pause_reason: 'account_on_hold' });
    await getTestPool().query(`UPDATE agency_campaigns SET status = 'running', pause_reason = NULL WHERE id = $1`, [held.campaign.id]);
    await (engine as never as { superviseOnce(): Promise<void> }).superviseOnce();
    expect(engine.leading()).toContain(held.campaign.id);
    await engine.stop();
  });
});
