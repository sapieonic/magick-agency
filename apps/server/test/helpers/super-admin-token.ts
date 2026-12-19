/**
 * A super-admin session token for tests that need one without the two-step sign-in
 * (docs/security.md SEC47): the claims the sign-in signs (`type`, `ver`, `auth_time`, the session
 * audience), HS256. `ver` defaults to 1, a new admin's `token_version`.
 *
 * `withSessionLookup` turns a `findById` mock into the `findSessionById` the middleware reads,
 * with `token_version` 1 unless the record carries one.
 */
import jwt from 'jsonwebtoken';
import { SESSION_AUD } from '../../src/auth/super-admin-session.js';

export function signTestSuperAdminToken(
  claims: { sub: string; email: string; ver?: number; auth_time?: number } & Record<string, unknown>,
  secret: string,
  opts: { expiresIn?: number | `${number}${'s' | 'm' | 'h' | 'd'}` } = {},
): string {
  return jwt.sign(
    { type: 'super_admin', ver: 1, auth_time: Math.floor(Date.now() / 1000), ...claims },
    secret,
    { algorithm: 'HS256', audience: SESSION_AUD, expiresIn: opts.expiresIn ?? '1h' },
  );
}

export function withSessionLookup<T extends object>(
  findById: (id: string) => Promise<T | null | undefined> | T | null | undefined,
): (id: string) => Promise<(T & { token_version: number }) | null> {
  return async (id: string) => {
    const admin = await findById(id);
    return admin ? { token_version: 1, ...admin } : null;
  };
}
