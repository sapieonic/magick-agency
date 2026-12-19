/**
 * The user row as the session bodies send it (docs/security.md SEC33): the row without the columns
 * that stay on the server, `sessions_revoked_at` among them. The routes that send it are pinned in
 * `test/integration/api/auth.routes.test.ts` ("neither session body sends …").
 */
import { describe, it, expect } from 'vitest';
import { sessionUser } from '../../../src/auth/session-payload.js';

describe('sessionUser (SEC33)', () => {
  it('drops sessions_revoked_at and keeps every other column', () => {
    const row = {
      id: 'u1', firebase_uid: 'fb-1', email: 'a@example.com', phone_number: '+911234567890',
      display_name: 'A', avatar_url: null, status: 'active' as const, email_unverified: false,
      sessions_revoked_at: new Date('2026-12-01T10:00:00.000Z'),
      created_at: new Date('2026-01-01T00:00:00.000Z'), updated_at: new Date('2026-01-02T00:00:00.000Z'),
    };

    const sent = sessionUser(row);

    expect(sent).not.toHaveProperty('sessions_revoked_at');
    const { sessions_revoked_at: _dropped, ...rest } = row;
    expect(sent).toEqual(rest);
  });

  it('leaves the row it was given as it was (the middleware reads request.user again)', () => {
    const row = { id: 'u1', sessions_revoked_at: '2026-12-01T10:00:00.000Z' };

    sessionUser(row);

    expect(row.sessions_revoked_at).toBe('2026-12-01T10:00:00.000Z');
  });
});
