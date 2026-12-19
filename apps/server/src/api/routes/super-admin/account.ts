/*
 * The signed-in super admin's own account: `/me`, `/change-password`, `/logout` and
 * `/session/refresh` (docs/security.md SEC47, SEC48), and the bcrypt cost the admin routes share.
 * Part of `super-admin.routes.ts`.
 */
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import bcrypt from 'bcryptjs';
import { superAdminRepository } from '@magick-agency/db/repositories/super-admin.repository';
import { writeSuperAdminAudit } from '../../../audit/super-admin-audit.js';
import { createChildLogger } from '@magick-agency/observability';
import { changePasswordSchema } from '../../validators/super-admin.validator.js';
import { parseOr400 } from '../helpers/parse-or-400.js';
import { config } from '../../../config/index.js';
import { SESSION_MAX_AGE_SECONDS, signSession } from '../../../auth/super-admin-session.js';

const log = createChildLogger({ component: 'super-admin-routes' });

export const BCRYPT_ROUNDS = 10;

/**
 * Registered by `superAdminRoutes` inside its authenticated scope (`authApp`, the one
 * carrying `superAdminMiddleware`), so every route here runs behind it.
 */
export async function registerSuperAdminAccountRoutes(authApp: FastifyInstance): Promise<void> {
  /**
   * GET /super-admin/me
   */
  authApp.get('/me', async (request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ admin: request.superAdmin });
  });

  /**
   * PUT /super-admin/change-password
   * Change own password (requires current password).
   */
  authApp.put('/change-password', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = parseOr400(changePasswordSchema, request.body, reply, 'platform');
    if (!parsed) return reply;

    const { current_password, new_password } = parsed.data;
    const adminId = request.superAdmin!.id;

    const admin = await superAdminRepository.findByIdWithHash(adminId);
    if (!admin) {
      return reply.code(404).send({ error: 'Not Found', message: 'Admin not found' });
    }

    const valid = await bcrypt.compare(current_password, admin.password_hash);
    if (!valid) {
      // 422, not 401 (docs/security.md SEC54): the super-admin console reads every 401 as "the
      // session has ended" and signs the admin out, so a mistyped current password must not be
      // one. The session is fine; only this form's answer is wrong. As the re-auth password of
      // the admins' routes (`admins.ts`).
      return reply.code(422).send({
        error: 'Unprocessable Entity', code: 'current_password_wrong', message: 'Your current password is wrong.',
      });
    }

    const newHash = await bcrypt.hash(new_password, BCRYPT_ROUNDS);
    // Bumps the token version (SEC47): every session ends, this one included.
    const version = await superAdminRepository.updatePasswordHash(adminId, newHash);
    if (version === null) {
      return reply.code(404).send({ error: 'Not Found', message: 'Admin not found' });
    }

    log.info({ adminId }, 'Super admin changed own password');
    await writeSuperAdminAudit({
      admin_id: adminId, admin_email: request.superAdmin!.email,
      action: 'change_password', resource_type: 'super_admin', resource_id: adminId,
      details: {},
    });

    // The admin who changed it stays signed in here: a new session on the new version, from the
    // same sign-in (`auth_time` kept). Every other session of theirs has ended.
    const session = signSession(config.superAdmin!.jwtSecret, { id: adminId, email: admin.email, token_version: version },
      request.superAdminSession!.auth_time);
    return reply.header('cache-control', 'no-store').send({ success: true, token: session.token, expires_in: session.expires_in });
  });

  /**
   * POST /super-admin/logout
   * Signs the admin out everywhere (SEC47): the token version moves, so this session and every
   * other one the admin holds is refused from the next request. A token already revoked moves
   * nothing (the middleware refused it before this).
   */
  authApp.post('/logout', async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = request.superAdmin!;
    const moved = await superAdminRepository.bumpTokenVersion(admin.id, request.superAdminSession!.ver);
    if (moved) {
      log.info({ adminId: admin.id }, 'Super admin signed out');
      // Awaited (SEC105). The sessions have already ended: a failed write is kept in its ERROR log
      // line by the writer and does not turn a completed sign-out into an error.
      await writeSuperAdminAudit({
        admin_id: admin.id, admin_email: admin.email,
        action: 'sign_out', resource_type: 'super_admin', resource_id: admin.id, details: {},
      }).catch(() => undefined);
    }
    return reply.send({ success: true });
  });

  /**
   * POST /super-admin/session/refresh
   * A fresh one-hour session for a signed-in admin (SEC48), on the same token version and sign-in
   * time. Refused, as an ended session, once the sign-in is {@link SESSION_MAX_AGE_SECONDS} old:
   * both steps again.
   */
  authApp.post('/session/refresh', async (request: FastifyRequest, reply: FastifyReply) => {
    const admin = request.superAdmin!;
    const claims = request.superAdminSession!;
    const nowSeconds = Math.floor(Date.now() / 1000);
    if (nowSeconds - claims.auth_time >= SESSION_MAX_AGE_SECONDS) {
      return reply.code(401).send({ error: 'Unauthorized', message: 'Your session has ended. Sign in again.' });
    }
    const session = signSession(config.superAdmin!.jwtSecret, { id: admin.id, email: admin.email, token_version: claims.ver }, claims.auth_time);
    return reply.header('cache-control', 'no-store').send({ token: session.token, expires_in: session.expires_in });
  });
}
