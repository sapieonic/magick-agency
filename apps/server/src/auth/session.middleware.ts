import type { FastifyRequest, FastifyReply } from 'fastify';
import { verifyIdToken, type DecodedFirebaseToken } from './firebase.js';
import { userRepository } from '@magick-agency/db/repositories/user.repository';
import { redisCache } from '../cache/redis-cache.js';
import { createChildLogger } from '@magick-agency/observability';
import { authAttemptsTotal } from '@magick-agency/observability/metrics/platform';
import type { UserRecord } from '@magick-agency/db/models/user.model';
import { sessionRefusal } from './session-rules.js';

const log = createChildLogger({ component: 'session-middleware' });

const USER_CACHE_TTL = 20 * 60; // 20 minutes

/**
 * Invalidate the cached user record after any write to the users table.
 * The same user is cached under TWO namespaces — `cache:user:fb:{uid}`
 * (Firebase path) and `cache:user:id:{id}` (API-key path) — so both must be
 * cleared. Most important field is `status`: without this, a deactivated user
 * keeps authenticating until the 20-minute TTL expires.
 */
export async function invalidateUserCache(userId: string, firebaseUid?: string | null): Promise<void> {
  const keys = [`cache:user:id:${userId}`];
  if (firebaseUid) keys.push(`cache:user:fb:${firebaseUid}`);
  await redisCache.del(...keys);
}

function userCacheKeys(userId: string, firebaseUid?: string | null): string[] {
  const keys = [`cache:user:id:${userId}`];
  if (firebaseUid) keys.push(`cache:user:fb:${firebaseUid}`);
  return keys;
}

/**
 * {@link invalidateUserCache} for a change that REDUCES access (SEC21: a sign-out everywhere, a
 * removal from the last seat): the delete is retried (`delForRevocation`, Q5) and its outcome
 * returned, so the caller can answer 503 rather than a 2xx while the cached row, which does not
 * carry the revocation, keeps the old sign-ins working for up to 20 minutes.
 */
export async function invalidateUserCacheForRevocation(userId: string, firebaseUid?: string | null): Promise<boolean> {
  return redisCache.delForRevocation(...userCacheKeys(userId, firebaseUid));
}

declare module 'fastify' {
  interface FastifyRequest {
    firebaseToken?: DecodedFirebaseToken;
    user?: UserRecord;
    /*
     * There are no platform API keys in v1, so `request.user` is always the
     * Firebase-verified person; nothing on this request can be a credential's
     * creator.
     */
  }
}

/**
 * Session middleware: extract Bearer token → verify Firebase → load user → attach request.user.
 */
export async function sessionMiddleware(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const authHeader = request.headers['authorization'];
  const platformKey = request.headers['x-platform-key'] as string | undefined;

  // Try Firebase Bearer token first
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    // ONLY the token check answers 401. The console treats a 401 as an expired session:
    // it signs the agent out of Firebase and bounces them to the login page. So a failure
    // of the user lookup below (a pool timeout, a database or Redis outage) must not be
    // spelled as one — it propagates to the error handler as the masked 5xx, which the
    // console retries. Caught together, one database stall signed out the whole floor
    // (`test/integration/load/resource-exhaustion.test.ts`).
    let decoded: DecodedFirebaseToken;
    try {
      decoded = await verifyIdToken(token);
    } catch (err) {
      log.warn({ err }, 'Firebase token verification failed');
      authAttemptsTotal.inc({ method: 'firebase', status: 'invalid_token' });
      return reply.code(401).send({ error: 'Unauthorized', message: 'Invalid or expired token' });
    }
    request.firebaseToken = decoded;

    // Load user — try Redis cache first, fall through to DB
    const userCacheKey = `cache:user:fb:${decoded.uid}`;
    let user = await redisCache.get<UserRecord>(userCacheKey);
    if (!user) {
      user = await userRepository.findByFirebaseUid(decoded.uid);
      if (user) await redisCache.set(userCacheKey, user, USER_CACHE_TTL);
    }
    if (!user) {
      authAttemptsTotal.inc({ method: 'firebase', status: 'user_not_found' });
      return reply.code(401).send({ error: 'Unauthorized', message: 'User not found. Complete sign-up first.' });
    }

    if (user.status !== 'active') {
      authAttemptsTotal.inc({ method: 'firebase', status: 'inactive' });
      return reply.code(403).send({ error: 'Forbidden', message: 'User account is inactive' });
    }

    // The server's own session rules (docs/security.md SEC21–SEC24): a sign-in from before the
    // person was signed out everywhere, or older than the maximum session age, is over. A 401 with
    // its own code, which both clients already read as "sign in again".
    const refusal = sessionRefusal(decoded, user);
    if (refusal) {
      authAttemptsTotal.inc({ method: 'firebase', status: refusal.code });
      return reply.code(401).send({ error: 'Unauthorized', code: refusal.code, message: refusal.message });
    }

    request.user = user;
    authAttemptsTotal.inc({ method: 'firebase', status: 'success' });
    // The per-user rate-limit bucket (decision Q9, amended 2026-11-01), charged HERE because
    // this is the one place every authenticated route passes once the caller is known: the
    // key is this verified id, never a header. Throws the 429. Absent on an app built
    // without `registerUserRateLimit` (route-plugin unit tests).
    await request.server.chargeUserRateLimit?.(request as FastifyRequest & { user: UserRecord }, reply);
    return;
  }

  /*
   * A Bearer token is the only credential: there are no platform API keys, so the
   * 401 below does not offer a key header that would not be read.
   */
  authAttemptsTotal.inc({ method: 'none', status: 'missing' });
  return reply.code(401).send({ error: 'Unauthorized', message: 'Missing authentication. Provide a Bearer token.' });
}
