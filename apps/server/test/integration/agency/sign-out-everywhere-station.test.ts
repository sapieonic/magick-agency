import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { getTestPool, closeTestPool, truncateAll } from '../../../../../packages/db/test/integration/setup/test-utils.js';
import { TEST_DB_URL } from '../../../../../packages/db/test/helpers/test-db.js';
import { initDbPool, closePool } from '@magick-agency/db';
import {
  insertAccount,
  insertMembership,
  insertTenant,
  insertUser,
} from '../../../../../packages/db/test/integration/setup/platform-factories.js';
import { insertAgencyCampaign, insertAgentSession } from './agency-factories.js';

/**
 * SEC34 on real Postgres: "Sign out of all devices" (`POST /users/:id/sign-out-everywhere`) ends the
 * person's open station, as a removal does (SEC29): the revocation and its audit row commit together,
 * the subscribers are told for each organisation the person holds a seat in, the station guard reads
 * the session as `signed_out` (`findByIdWithSeat`, the same read the presence renewal makes) and,
 * once the live call is over, leaves the session and closes the socket 4404 `signed_out`. A session
 * joined after the sign-out is not touched; a failed audit row changes nothing.
 *
 * The route, the repositories, `membership-changed` and the guard are real; the station runtime (the
 * socket, the lease, what is in flight) is a double, as in the guard's unit suite.
 */

initDbPool({ url: TEST_DB_URL, poolMin: 0, poolMax: 4 });

vi.mock('../../../src/auth/session.middleware.js', () => ({
  sessionMiddleware: async (request: any) => {
    request.user = { id: request.headers['x-user-id'] };
  },
  invalidateUserCacheForRevocation: async () => true,
}));
vi.mock('../../../src/api/middleware/tenant-context.middleware.js', () => ({
  tenantContextMiddleware: async (request: any) => {
    request.tenantId = request.headers['x-tenant-id'];
    request.membership = { role: 'tenant_owner', account_id: null };
  },
}));
vi.mock('../../../src/rbac/rbac.middleware.js', () => ({
  requirePermission: () => async () => {},
}));
vi.mock('../../../src/cache/redis-cache.js', () => ({
  redisCache: {
    get: vi.fn(), set: vi.fn(), del: vi.fn(), delByPattern: vi.fn(),
    async delForRevocation() { return true; },
  },
}));
vi.mock('@magick-agency/observability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@magick-agency/observability')>()),
  createChildLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));

const { userRoutes } = await import('../../../src/api/routes/user.routes.js');
const { membershipNotificationsSettled, onMembershipChanged } = await import('../../../src/rbac/membership-changed.js');
const { StationSeatGuard } = await import('../../../src/agency/station-seat-guard.js');
const { platformAuditLogger } = await import('../../../src/audit/platform/audit-logger.js');
const { defaultListenAccessDeps } = await import('../../../src/agency/listen/listen-access.js');
const { agencyAgentSessionRepository } = await import('../../../src/db/repositories/agency.repository.js');

/** The station runtime the guard drives: one socket for the session, a call in flight while `live`. */
function stationRuntime() {
  const socket = { close: vi.fn() };
  const call = { live: false };
  const runtime = {
    stations: {
      socketFor: vi.fn(() => socket),
      stationPresence: vi.fn(async () => 'present' as const),
      detach: vi.fn(async () => undefined),
      sessionEnded: vi.fn(),
    },
    agents: {
      get: vi.fn(async () => ({ state: call.live ? 'on_call' : 'available' })),
      clear: vi.fn(async () => undefined),
      inboundCallOf: vi.fn(async () => null),
    },
    dialer: { hasLiveAttempt: vi.fn(() => call.live), hasRedialInFlight: vi.fn(() => false) },
    softphone: { hasLiveCall: vi.fn(() => false) },
    inbound: { findCallForSession: vi.fn(() => null) },
    awayRing: { sendRingOff: vi.fn() },
    floorAssist: { endWithSession: vi.fn(async () => undefined) },
  };
  return { runtime, socket, call };
}

describe('sign out of all devices ends the person\u2019s open station (SEC34)', () => {
  let app: ReturnType<typeof Fastify>;
  let tenant: { id: string };
  let account: { id: string };
  let owner: { id: string };
  let agent: { id: string };
  let campaignId: string;
  let station: ReturnType<typeof stationRuntime>;
  let guard: InstanceType<typeof StationSeatGuard>;
  let off: () => void;

  beforeEach(async () => {
    vi.restoreAllMocks();
    await truncateAll();
    tenant = await insertTenant();
    account = await insertAccount({ tenant_id: tenant.id });
    owner = await insertUser();
    await insertMembership({ user_id: owner.id, tenant_id: tenant.id, account_id: null, role: 'tenant_owner' });
    agent = await insertUser();
    await insertMembership({ user_id: agent.id, tenant_id: tenant.id, account_id: account.id, role: 'agent' });
    campaignId = (await insertAgencyCampaign({ status: 'running', tenant_id: tenant.id, account_id: account.id })).id;

    station = stationRuntime();
    guard = new StationSeatGuard(station.runtime as any, { endDetached: true, retryMs: 50 });
    // As the agency bootstrap subscribes it.
    off = onMembershipChanged((tenantId, userId, change) => (change === 'revoked' ? guard.recheckUser(tenantId, userId) : undefined));

    app = Fastify();
    await app.register(userRoutes, { prefix: '/users' });
    await app.ready();
  });

  afterAll(async () => {
    await closePool();
    await closeTestPool();
  });

  const signOut = () => app.inject({
    method: 'POST', url: `/users/${agent.id}/sign-out-everywhere`,
    headers: { 'x-user-id': owner.id, 'x-tenant-id': tenant.id },
  });

  async function openSession(joinedAt?: Date) {
    return insertAgentSession(campaignId, {
      tenant_id: tenant.id, account_id: account.id, agent_user_id: agent.id,
      ...(joinedAt ? { joined_at: joinedAt } : {}),
    }) as Promise<{ id: string }>;
  }

  const leftAt = async (id: string) =>
    (await getTestPool().query<{ left_at: Date | null }>('SELECT left_at FROM agency_agent_sessions WHERE id = $1', [id])).rows[0]!.left_at;

  async function finish() {
    await membershipNotificationsSettled();
    off();
    guard.stop();
    await app.close();
  }

  it('a live call finishes first; then the session is left and the station closed 4404 `signed_out`', async () => {
    const session = await openSession(new Date(Date.now() - 60_000));
    station.call.live = true;

    const res = await signOut();
    expect(res.statusCode, res.body).toBe(200);
    await membershipNotificationsSettled();

    // The row reads as signed out (the presence renewal's read), the seat still stands.
    expect(await agencyAgentSessionRepository.findByIdWithSeat(session.id))
      .toMatchObject({ seat_active: true, signed_out: true });
    // On the call: nothing ended yet.
    expect(await leftAt(session.id)).toBeNull();
    expect(station.socket.close).not.toHaveBeenCalled();

    station.call.live = false;
    // The row is left before the socket is closed: wait for the close, the end's last step.
    await vi.waitFor(() => expect(station.socket.close).toHaveBeenCalledWith(4404, 'signed_out'), { timeout: 2_000 });
    expect(await leftAt(session.id)).not.toBeNull();
    expect(station.runtime.agents.clear).toHaveBeenCalledWith(session.id);
    await finish();
  });

  it('with no call live the station ends at once, and the audit row is written with the revocation', async () => {
    const session = await openSession(new Date(Date.now() - 60_000));

    const res = await signOut();
    expect(res.statusCode, res.body).toBe(200);
    await membershipNotificationsSettled();

    expect(await leftAt(session.id)).not.toBeNull();
    expect(station.socket.close).toHaveBeenCalledWith(4404, 'signed_out');
    const { rows } = await getTestPool().query(
      `SELECT tenant_id, user_id, details FROM platform_audit_log WHERE action = 'user.signed_out_everywhere'`,
    );
    expect(rows).toEqual([{
      tenant_id: tenant.id,
      user_id: owner.id,
      details: {
        user_id: agent.id, signed_out_at: res.json().signed_out_at, actor_tenant_id: tenant.id, actor_account_id: null,
      },
    }]);
    await finish();
  });

  it('a session joined after the sign-out (signed in again) is not signed out', async () => {
    expect((await signOut()).statusCode).toBe(200);
    await membershipNotificationsSettled();
    const later = await openSession(new Date(Date.now() + 60_000));

    expect(await agencyAgentSessionRepository.findByIdWithSeat(later.id)).toMatchObject({ seat_active: true, signed_out: false });
    expect(await guard.recheckUser(tenant.id, agent.id)).toBe('kept');
    expect(await leftAt(later.id)).toBeNull();
    await finish();
  });

  it('a failed audit row fails the request and changes nothing: no revocation, the station goes on', async () => {
    const session = await openSession(new Date(Date.now() - 60_000));
    vi.spyOn(platformAuditLogger, 'logInTransaction').mockRejectedValueOnce(new Error('audit insert failed'));

    const res = await signOut();
    expect(res.statusCode).toBe(500);
    await membershipNotificationsSettled();

    const { rows } = await getTestPool().query('SELECT sessions_revoked_at FROM users WHERE id = $1', [agent.id]);
    expect(rows[0].sessions_revoked_at).toBeNull();
    expect(await leftAt(session.id)).toBeNull();
    expect(station.socket.close).not.toHaveBeenCalled();
    await finish();
  });

  it('the listens\u2019 access check reads the sign-out from the row (SEC34)', async () => {
    expect(await defaultListenAccessDeps.signedOutAt!(agent.id)).toBeNull();
    const res = await signOut();
    expect(res.statusCode).toBe(200);
    expect((await defaultListenAccessDeps.signedOutAt!(agent.id))?.toISOString()).toBe(res.json().signed_out_at);
    await finish();
  });
});
