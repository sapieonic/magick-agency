import type { FastifyRequest, FastifyReply } from 'fastify';
import { superAdminRepository } from '@magick-agency/db/repositories/super-admin.repository';
import { config } from '../config/index.js';
import type { SafeSuperAdminRecord } from '@magick-agency/db/models/super-admin.model';
import { verifySession, type SessionClaims } from './super-admin-session.js';

declare module 'fastify' {
  interface FastifyRequest {
    superAdmin?: SafeSuperAdminRecord;
    /** The verified session's claims (SEC47), for the sign-out and refresh routes. */
    superAdminSession?: SessionClaims;
  }
}

/**
 * Middleware that verifies the super admin's session token and attaches request.superAdmin.
 *
 * A session is the token both sign-in steps earn (`super-admin-session.ts`): HS256 pinned, its
 * own audience, so an MFA challenge token is no session. On every request the admin's row is read
 * and the token refused unless the admin is active and the token's `ver` is the row's
 * `token_version` (docs/security.md SEC47): a password change, an MFA reset, a deactivation or a
 * sign-out ends every session at once. A token signed before 0110 carries no `ver` and is refused.
 */
export async function superAdminMiddleware(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const secret = config.superAdmin?.jwtSecret;
  if (!secret) {
    return reply.code(503).send({ error: 'Service Unavailable', message: 'Super admin not configured' });
  }

  const authHeader = request.headers['authorization'];
  if (!authHeader?.startsWith('Bearer ')) {
    return reply.code(401).send({ error: 'Unauthorized', message: 'Missing Bearer token' });
  }

  const claims = verifySession(authHeader.slice(7), secret);
  if (!claims) {
    return reply.code(401).send({ error: 'Unauthorized', message: 'Invalid or expired token' });
  }

  const admin = await superAdminRepository.findSessionById(claims.sub);
  if (!admin || admin.status !== 'active' || admin.token_version !== claims.ver) {
    return reply.code(401).send({ error: 'Unauthorized', message: 'Invalid or expired token' });
  }

  const { token_version: _version, ...safe } = admin;
  request.superAdmin = safe;
  request.superAdminSession = claims;
}
