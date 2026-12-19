-- 0113_user_sessions_revoked_at.sql — the server's per-person sign-out (docs/security.md SEC21).
-- 0104 is the last migration on main before it and is not edited.
--
-- ── users (new column) ────────────────────────────────────────────────────────
-- sessions_revoked_at TIMESTAMPTZ NULL   Every sign-in that began at or before this instant is
--                                        refused (the ID token's `auth_time`, read by the session
--                                        middleware), so the person must sign in again. Set by
--                                        "Sign out everywhere" (the person, or an admin who
--                                        manages them), when they are removed from their last
--                                        seat, and when their user row is deactivated. NULL:
--                                        never revoked, every row already there.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with no default is catalog-only, no rewrite. `users` is read on every request (behind
-- a cache), so the Up starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the column: revocations recorded are forgotten, and sign-ins they refused work again until
-- they expire on their own.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS sessions_revoked_at TIMESTAMPTZ;

COMMENT ON COLUMN users.sessions_revoked_at IS
  'Sign-ins that began at or before this instant are refused by the server (docs/security.md SEC21): set by Sign out everywhere, removal from the last seat and deactivation. NULL: never revoked.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE users
  DROP COLUMN IF EXISTS sessions_revoked_at;
