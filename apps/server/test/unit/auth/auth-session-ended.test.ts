import { describe, it, expect, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

/**
 * SEC21–SEC24 on the auth routes: `POST /auth/session` cannot open a session from a sign-in the
 * server has ended, and `POST /auth/sign-out-everywhere` records the instant and drops the cached
 * user row, answering 503 rather than a 2xx while the cache would keep the old sign-ins working.
 */

const mocks = vi.hoisted(() => ({
  verifyIdToken: vi.fn(),
  findByFirebaseUid: vi.fn(),
  revokeSessions: vi.fn(),
  buildSessionPayload: vi.fn(),
  invalidateForRevocation: vi.fn(),
  sessionUser: { current: null as Record<string, unknown> | null },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../src/auth/firebase.js', () => ({ verifyIdToken: mocks.verifyIdToken }));
vi.mock('@magick-agency/db/repositories/user.repository', () => ({
  userRepository: {
    findByFirebaseUid: mocks.findByFirebaseUid,
    findByEmail: vi.fn(),
    update: vi.fn(),
    revokeSessions: mocks.revokeSessions,
  },
}));
vi.mock('../../../src/auth/session-payload.js', () => ({
  buildSessionPayload: mocks.buildSessionPayload,
  resolveSettingsSafe: vi.fn(),
  buildAccessMap: vi.fn(),
}));
vi.mock('@magick-agency/db', () => ({ getPool: () => ({ query: vi.fn(), connect: vi.fn() }) }));
vi.mock('@magick-agency/db/repositories/tenant.repository', () => ({ tenantRepository: { listByUserId: vi.fn() } }));
vi.mock('@magick-agency/db/repositories/membership.repository', () => ({ membershipRepository: { findAllByUserId: vi.fn() } }));
vi.mock('@magick-agency/observability', () => ({ createChildLogger: () => mocks.logger }));
vi.mock('../../../src/auth/session.middleware.js', () => ({
  sessionMiddleware: async (request: { user?: unknown }) => {
    if (mocks.sessionUser.current) request.user = mocks.sessionUser.current;
  },
  invalidateUserCache: vi.fn(),
  invalidateUserCacheForRevocation: mocks.invalidateForRevocation,
}));

const { authRoutes } = await import('../../../src/api/routes/auth.routes.js');

const USER = {
  id: 'user-1',
  firebase_uid: 'fb-1',
  email: 'priya@example.com',
  phone_number: '9876543210',
  status: 'active',
  sessions_revoked_at: null as Date | null,
};

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(authRoutes, { prefix: '/auth' });
  await app.ready();
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sessionUser.current = null;
  mocks.buildSessionPayload.mockImplementation(async (user: unknown) => ({
    user, tenants: [], memberships: [], settings: {}, is_new: false,
  }));
});

describe('POST /auth/session — a sign-in the server has ended (SEC21, SEC23)', () => {
  it('401s session_revoked for a sign-in from before the person was signed out everywhere', async () => {
    mocks.verifyIdToken.mockResolvedValue({
      uid: 'fb-1', email: USER.email, email_verified: true, auth_time: Math.floor(Date.now() / 1000) - 3600,
    });
    mocks.findByFirebaseUid.mockResolvedValue({ ...USER, sessions_revoked_at: new Date(Date.now() - 60_000) });

    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/session', payload: { id_token: 't' } });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({
      error: 'Unauthorized', code: 'session_revoked', message: 'You have been signed out. Please sign in again.',
    });
    expect(mocks.buildSessionPayload).not.toHaveBeenCalled();
    await app.close();
  });

  it('opens the session for a fresh sign-in after the revocation', async () => {
    mocks.verifyIdToken.mockResolvedValue({
      uid: 'fb-1', email: USER.email, email_verified: true, auth_time: Math.floor(Date.now() / 1000),
    });
    mocks.findByFirebaseUid.mockResolvedValue({ ...USER, sessions_revoked_at: new Date(Date.now() - 60_000) });

    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/session', payload: { id_token: 't' } });

    expect(res.statusCode).toBe(200);
    expect(mocks.buildSessionPayload).toHaveBeenCalled();
    await app.close();
  });
});

describe('POST /auth/sign-out-everywhere (SEC22)', () => {
  const AT = new Date('2026-12-01T10:00:00.000Z');

  it('records the instant, drops the cached user row and answers it', async () => {
    mocks.sessionUser.current = USER;
    mocks.revokeSessions.mockResolvedValue({ id: 'user-1', firebase_uid: 'fb-1', sessions_revoked_at: AT });
    mocks.invalidateForRevocation.mockResolvedValue(true);

    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/sign-out-everywhere' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ signed_out_at: AT.toISOString() });
    expect(mocks.revokeSessions).toHaveBeenCalledWith('user-1');
    expect(mocks.invalidateForRevocation).toHaveBeenCalledWith('user-1', 'fb-1');
    await app.close();
  });

  it('answers 503 when the cached user row could not be dropped', async () => {
    mocks.sessionUser.current = USER;
    mocks.revokeSessions.mockResolvedValue({ id: 'user-1', firebase_uid: 'fb-1', sessions_revoked_at: AT });
    mocks.invalidateForRevocation.mockResolvedValue(false);

    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/sign-out-everywhere' });

    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('cache_invalidation_failed');
    await app.close();
  });

  it('401s without a signed-in person, revoking nothing', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'POST', url: '/auth/sign-out-everywhere' });

    expect(res.statusCode).toBe(401);
    expect(mocks.revokeSessions).not.toHaveBeenCalled();
    await app.close();
  });
});
