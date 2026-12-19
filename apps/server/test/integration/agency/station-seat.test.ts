import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeTestPool, getTestPool, truncateAll } from '../setup/test-utils.js';
import { insertAccount, insertTenant, insertUser } from '../setup/factories.js';
import { insertMembership } from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { insertAgencyCampaign, insertAgentSession } from './agency-factories.js';

vi.mock('@magick-agency/db', async (orig) => ({
  ...(await orig<typeof import('@magick-agency/db')>()),
  getPool: () => getTestPool(),
}));

const { agencyAgentSessionRepository } = await import('../../../src/db/repositories/agency.repository.js');

/**
 * SEC29, SEC30 on real Postgres: `seat_active` on the pacing tick's read (`findLiveForCampaign`)
 * and the station renewal's (`findByIdWithSeat`). A session's agent holds a seat when an active
 * membership in the session's tenant reaches its account (the account's own seat or an
 * organisation-wide one); one whose rows in the tenant are all revoked, or reach only other
 * accounts, does not.
 */
describe('a live session\u2019s seat (SEC29, SEC30)', () => {
  let tenant: { id: string };
  let north: { id: string };
  let south: { id: string };
  let campaign: { id: string };

  beforeEach(async () => {
    await truncateAll();
    tenant = await insertTenant();
    north = await insertAccount({ tenant_id: tenant.id });
    south = await insertAccount({ tenant_id: tenant.id });
    campaign = await insertAgencyCampaign({ status: 'running', tenant_id: tenant.id, account_id: north.id });
  });

  afterAll(closeTestPool);

  async function sessionFor(seats: Array<{ account_id: string | null; status: string }>) {
    const agent = await insertUser();
    for (const seat of seats) {
      await insertMembership({ user_id: agent.id, tenant_id: tenant.id, role: 'agent', ...seat });
    }
    return insertAgentSession(campaign.id, { tenant_id: tenant.id, account_id: north.id, agent_user_id: agent.id });
  }

  async function seatOf(sessionId: string): Promise<{ live: boolean | undefined; byId: boolean | undefined }> {
    const live = await agencyAgentSessionRepository.findLiveForCampaign(campaign.id);
    const byId = await agencyAgentSessionRepository.findByIdWithSeat(sessionId);
    return { live: live.find((s) => s.id === sessionId)?.seat_active, byId: byId?.seat_active };
  }

  it('an active seat on the session\u2019s account reaches it', async () => {
    const s = await sessionFor([{ account_id: north.id, status: 'active' }]);
    expect(await seatOf(s.id)).toEqual({ live: true, byId: true });
  });

  it('an active organisation-wide seat reaches it', async () => {
    const s = await sessionFor([{ account_id: null, status: 'active' }]);
    expect(await seatOf(s.id)).toEqual({ live: true, byId: true });
  });

  it('a revoked seat does not: the agent was removed', async () => {
    const s = await sessionFor([{ account_id: north.id, status: 'revoked' }]);
    expect(await seatOf(s.id)).toEqual({ live: false, byId: false });
  });

  it('a seat in another account only does not reach this account\u2019s session', async () => {
    const s = await sessionFor([
      { account_id: north.id, status: 'revoked' },
      { account_id: south.id, status: 'active' },
    ]);
    expect(await seatOf(s.id)).toEqual({ live: false, byId: false });
  });

  it('a seat in another organisation does not count', async () => {
    const other = await insertTenant();
    const s = await sessionFor([{ account_id: north.id, status: 'revoked' }]);
    const { rows } = await getTestPool().query<{ agent_user_id: string }>(
      'SELECT agent_user_id FROM agency_agent_sessions WHERE id = $1', [s.id],
    );
    await insertMembership({ user_id: rows[0]!.agent_user_id, tenant_id: other.id, role: 'tenant_admin', account_id: null });
    expect(await seatOf(s.id)).toEqual({ live: false, byId: false });
  });

  it('an agent with no membership row in the organisation at all is not judged (cannot have joined)', async () => {
    const s = await sessionFor([]);
    expect(await seatOf(s.id)).toEqual({ live: true, byId: true });
  });

  it('findByIdWithSeat answers null for no such session, and a left session still reads (left_at set)', async () => {
    expect(await agencyAgentSessionRepository.findByIdWithSeat('00000000-0000-4000-8000-000000000999')).toBeNull();
    const s = await sessionFor([{ account_id: north.id, status: 'active' }]);
    await agencyAgentSessionRepository.leave(s.id);
    const row = await agencyAgentSessionRepository.findByIdWithSeat(s.id);
    expect(row?.left_at).not.toBeNull();
    // Left sessions are not on the pacing read at all.
    expect((await agencyAgentSessionRepository.findLiveForCampaign(campaign.id)).map((x) => x.id)).not.toContain(s.id);
  });
});
