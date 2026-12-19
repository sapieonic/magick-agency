import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  verifyIdToken: vi.fn(),
  findByFirebaseUid: vi.fn(),
  findById: vi.fn(),
  cacheGet: vi.fn(),
  cacheSet: vi.fn(),
  cacheDel: vi.fn(),
  cacheDelForRevocation: vi.fn(async () => true),
  authInc: vi.fn(),
}));

vi.mock('../../../src/auth/firebase.js', () => ({
  verifyIdToken: mocks.verifyIdToken,
}));
vi.mock('@magick-agency/db/repositories/user.repository', () => ({
  userRepository: {
    findByFirebaseUid: mocks.findByFirebaseUid,
    findById: mocks.findById,
  },
}));
vi.mock('../../../src/cache/redis-cache.js', () => ({
  redisCache: { get: mocks.cacheGet, set: mocks.cacheSet, del: mocks.cacheDel, delForRevocation: mocks.cacheDelForRevocation },
}));
vi.mock('@magick-agency/observability', () => ({
  createChildLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@magick-agency/observability/metrics/platform', () => ({
  authAttemptsTotal: { inc: mocks.authInc },
}));

import { sessionMiddleware, invalidateUserCache, invalidateUserCacheForRevocation } from '../../../src/auth/session.middleware.js';
import { configureSessionRules } from '../../../src/auth/session-rules.js';

const activeUser = {
  id: 'u-1', firebase_uid: 'fb-uid-1', email: 'a@b.com', phone_number: '0000000000',
  display_name: null, avatar_url: null, status: 'active' as const,
  created_at: new Date(), updated_at: new Date(),
};
const inactiveUser = { ...activeUser, status: 'inactive' as const };


function makeReply() {
  const reply: any = { code: vi.fn(), send: vi.fn() };
  reply.code.mockReturnValue(reply);
  return reply;
}

/** `server` is the Fastify instance a real request carries; `{}` has no per-user limiter. */
function makeRequest(overrides: Record<string, unknown> = {}): any {
  return { headers: {}, server: {}, ...overrides };
}

describe('sessionMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cacheGet.mockResolvedValue(null);
  });

  // ─── Firebase Bearer token path ─────────────────────────────
  describe('Firebase auth path', () => {
    it('should load user from DB on cache miss and cache the result', async () => {
      mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1' });
      mocks.findByFirebaseUid.mockResolvedValue(activeUser);

      const req = makeRequest({ headers: { authorization: 'Bearer valid-token' } });
      await sessionMiddleware(req, makeReply());

      expect(req.user).toEqual(activeUser);
      expect(mocks.findByFirebaseUid).toHaveBeenCalledWith('fb-uid-1');
      expect(mocks.cacheSet).toHaveBeenCalledWith(
        'cache:user:fb:fb-uid-1',
        activeUser,
        20 * 60,
      );
    });

    it('should return cached user without hitting DB or writing back to cache', async () => {
      mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1' });
      // First cacheGet call returns the cached user
      mocks.cacheGet.mockResolvedValueOnce(activeUser);

      const req = makeRequest({ headers: { authorization: 'Bearer valid-token' } });
      await sessionMiddleware(req, makeReply());

      expect(req.user).toEqual(activeUser);
      expect(mocks.findByFirebaseUid).not.toHaveBeenCalled();
      expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('should return 401 when user not found (even from cache miss)', async () => {
      mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1' });
      mocks.cacheGet.mockResolvedValue(null);
      mocks.findByFirebaseUid.mockResolvedValue(null);

      const reply = makeReply();
      await sessionMiddleware(
        makeRequest({ headers: { authorization: 'Bearer valid-token' } }),
        reply,
      );

      expect(reply.code).toHaveBeenCalledWith(401);
      expect(mocks.cacheSet).not.toHaveBeenCalled();
    });

    it('should return 403 when cached user is inactive', async () => {
      mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1' });
      mocks.cacheGet.mockResolvedValueOnce(inactiveUser);

      const reply = makeReply();
      await sessionMiddleware(
        makeRequest({ headers: { authorization: 'Bearer valid-token' } }),
        reply,
      );

      expect(reply.code).toHaveBeenCalledWith(403);
    });

    it('should return 401 on Firebase token verification failure', async () => {
      mocks.verifyIdToken.mockRejectedValue(new Error('expired'));

      const reply = makeReply();
      await sessionMiddleware(
        makeRequest({ headers: { authorization: 'Bearer bad-token' } }),
        reply,
      );

      expect(reply.code).toHaveBeenCalledWith(401);
    });
  });

  // ─── The per-user rate-limit bucket (Q9, amended 2026-11-01) ──
  describe('per-user rate limit', () => {
    it('charges the verified user once request.user is set, and only then', async () => {
      mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1' });
      mocks.findByFirebaseUid.mockResolvedValue(activeUser);
      const charge = vi.fn(async (request: { user?: unknown }) => {
        // The key is the verified id, so the user must already be on the request.
        expect(request.user).toEqual(activeUser);
      });
      const reply = makeReply();
      const req = makeRequest({ headers: { authorization: 'Bearer valid-token' }, server: { chargeUserRateLimit: charge } });
      await sessionMiddleware(req, reply);
      expect(charge).toHaveBeenCalledTimes(1);
      expect(charge).toHaveBeenCalledWith(req, reply);
    });

    it('propagates the 429 the bucket throws', async () => {
      mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1' });
      mocks.findByFirebaseUid.mockResolvedValue(activeUser);
      const tooMany = { statusCode: 429, error: 'Too Many Requests', retryAfter: 12 };
      const req = makeRequest({
        headers: { authorization: 'Bearer valid-token' },
        server: { chargeUserRateLimit: vi.fn().mockRejectedValue(tooMany) },
      });
      await expect(sessionMiddleware(req, makeReply())).rejects.toBe(tooMany);
    });

    it('charges nobody a refused request: a bad token, an inactive user, no bearer', async () => {
      const charge = vi.fn();
      const server = { chargeUserRateLimit: charge };
      mocks.verifyIdToken.mockRejectedValueOnce(new Error('expired'));
      await sessionMiddleware(makeRequest({ headers: { authorization: 'Bearer bad' }, server }), makeReply());
      mocks.verifyIdToken.mockResolvedValueOnce({ uid: 'fb-uid-1' });
      mocks.cacheGet.mockResolvedValueOnce(inactiveUser);
      await sessionMiddleware(makeRequest({ headers: { authorization: 'Bearer ok' }, server }), makeReply());
      await sessionMiddleware(makeRequest({ server }), makeReply());
      expect(charge).not.toHaveBeenCalled();
    });
  });

  // There is no `X-Platform-Key` branch: no platform API keys (decision #5).

  // ─── No credentials ─────────────────────────────────────────
  describe('no credentials', () => {
    it('should return 401 when no auth header or API key', async () => {
      const reply = makeReply();
      await sessionMiddleware(makeRequest(), reply);
      expect(reply.code).toHaveBeenCalledWith(401);
    });
  });
});

describe('invalidateUserCache', () => {
  beforeEach(() => vi.clearAllMocks());

  it('should clear both the id and firebase-uid namespaces', async () => {
    await invalidateUserCache('u-1', 'fb-uid-1');
    expect(mocks.cacheDel).toHaveBeenCalledWith('cache:user:id:u-1', 'cache:user:fb:fb-uid-1');
  });

  it('should clear only the id namespace when no firebase uid is given', async () => {
    await invalidateUserCache('u-1');
    expect(mocks.cacheDel).toHaveBeenCalledWith('cache:user:id:u-1');
  });
});

/** SEC21/SEC23/SEC24: the server's own rules on a sign-in, beyond the token's signature. */
describe('sessionMiddleware — a revoked or too-old sign-in', () => {
  const nowSecs = (): number => Math.floor(Date.now() / 1000);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cacheGet.mockResolvedValue(null);
    configureSessionRules({ maxAgeHours: 720 });
  });

  it('refuses 401 session_revoked a sign-in that began before the person was signed out everywhere', async () => {
    mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1', auth_time: nowSecs() - 3600 });
    mocks.findByFirebaseUid.mockResolvedValue({ ...activeUser, sessions_revoked_at: new Date(Date.now() - 60_000) });
    const req = makeRequest({ headers: { authorization: 'Bearer t' } });
    const reply = makeReply();

    await sessionMiddleware(req, reply);

    expect(reply.code).toHaveBeenCalledWith(401);
    expect(reply.send).toHaveBeenCalledWith({
      error: 'Unauthorized', code: 'session_revoked', message: 'You have been signed out. Please sign in again.',
    });
    expect(req.user).toBeUndefined();
    expect(mocks.authInc).toHaveBeenCalledWith({ method: 'firebase', status: 'session_revoked' });
  });

  it('applies the revocation to a CACHED user row too (the cache carries the column)', async () => {
    mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1', auth_time: nowSecs() - 3600 });
    mocks.cacheGet.mockResolvedValueOnce({ ...activeUser, sessions_revoked_at: new Date(Date.now() - 60_000).toISOString() });
    const reply = makeReply();

    await sessionMiddleware(makeRequest({ headers: { authorization: 'Bearer t' } }), reply);

    expect(reply.code).toHaveBeenCalledWith(401);
    expect(mocks.findByFirebaseUid).not.toHaveBeenCalled();
  });

  it('lets a sign-in made after the revocation through', async () => {
    mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1', auth_time: nowSecs() });
    const user = { ...activeUser, sessions_revoked_at: new Date(Date.now() - 60_000) };
    mocks.findByFirebaseUid.mockResolvedValue(user);
    const req = makeRequest({ headers: { authorization: 'Bearer t' } });
    const reply = makeReply();

    await sessionMiddleware(req, reply);

    expect(reply.code).not.toHaveBeenCalled();
    expect(req.user).toEqual(user);
  });

  it('refuses 401 session_too_old a sign-in older than the configured maximum', async () => {
    configureSessionRules({ maxAgeHours: 24 });
    mocks.verifyIdToken.mockResolvedValue({ uid: 'fb-uid-1', auth_time: nowSecs() - 25 * 3600 });
    mocks.findByFirebaseUid.mockResolvedValue(activeUser);
    const reply = makeReply();

    await sessionMiddleware(makeRequest({ headers: { authorization: 'Bearer t' } }), reply);

    expect(reply.code).toHaveBeenCalledWith(401);
    expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({ code: 'session_too_old' }));
  });
});

describe('invalidateUserCacheForRevocation (SEC21)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('drops both keys with retries and reports whether it could', async () => {
    mocks.cacheDelForRevocation.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(invalidateUserCacheForRevocation('u-1', 'fb-uid-1')).resolves.toBe(true);
    expect(mocks.cacheDelForRevocation).toHaveBeenCalledWith('cache:user:id:u-1', 'cache:user:fb:fb-uid-1');
    await expect(invalidateUserCacheForRevocation('u-1', 'fb-uid-1')).resolves.toBe(false);
  });
});
