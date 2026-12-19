-- 0117_super_admin_mfa.sql — super-admin two-step sign-in and session revocation
-- (docs/security.md §3, SEC40–SEC59). 0104 is the last migration on main before it and is not edited.
--
-- ── super_admins (new columns) ────────────────────────────────────────────────
-- token_version INTEGER NOT NULL      Carried in every super-admin session token (`ver`) and
--   DEFAULT 1, CHECK >= 1             compared on every request (SEC47). Bumped on a password
--                                     change or reset, an MFA enrolment or reset, a deactivation
--                                     and a sign-out, which ends every session the admin holds.
--                                     Tokens signed before this migration carry no `ver` and are
--                                     refused, so every admin signs in again after the deploy.
-- mfa_kek_id TEXT NULL                The admin's TOTP secret, sealed with the server's credential
-- mfa_wrapped_dek BYTEA NULL          sealer (TELEPHONY_CREDENTIAL_KEYS; envelope AES-256-GCM, the
-- mfa_secret_ciphertext BYTEA NULL    AAD binding the admin's id, the purpose and
--                                     mfa_secret_version; SEC42). All three or none
--                                     (chk_super_admins_mfa_sealed_together).
-- mfa_secret_version INTEGER NOT NULL Bumped each time a new secret is sealed, so a sealed secret
--   DEFAULT 0, CHECK >= 0             copied from an earlier enrolment does not open.
-- mfa_enabled_at TIMESTAMPTZ NULL     When enrolment was confirmed. NULL with a sealed secret is an
--                                     enrolment started and not yet confirmed; NULL without one is
--                                     not enrolled. Enabled needs the secret
--                                     (chk_super_admins_mfa_enabled_has_secret).
-- mfa_last_used_step BIGINT NULL      The last TOTP time step accepted (unix seconds / 30): a code
--                                     of that step or an earlier one is refused as a replay (SEC41).
--
-- ── super_admin_recovery_codes (new table) ────────────────────────────────────
-- Ten one-time recovery codes per enrolment, stored as the SHA-256 of the normalised code (each
-- code carries 80 random bits, so a fast hash cannot be brute-forced; SEC43). used_at is set once,
-- by an UPDATE that only matches an unused row. Deleted with the admin; replaced on re-enrolment.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with a constant default is catalog-only on Postgres 11+, no rewrite. The CHECKs read
-- super_admins once under the same ACCESS EXCLUSIVE lock: a handful of rows. The Up and Down
-- start with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the table and the columns: every enrolment and recovery code goes, and sessions stop
-- being revocable. A release before this one signs tokens without `ver`, which it accepts.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE super_admins
  ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1
    CONSTRAINT chk_super_admins_token_version CHECK (token_version >= 1),
  ADD COLUMN IF NOT EXISTS mfa_kek_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS mfa_wrapped_dek BYTEA NULL,
  ADD COLUMN IF NOT EXISTS mfa_secret_ciphertext BYTEA NULL,
  ADD COLUMN IF NOT EXISTS mfa_secret_version INTEGER NOT NULL DEFAULT 0
    CONSTRAINT chk_super_admins_mfa_secret_version CHECK (mfa_secret_version >= 0),
  ADD COLUMN IF NOT EXISTS mfa_enabled_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS mfa_last_used_step BIGINT NULL;

ALTER TABLE super_admins
  ADD CONSTRAINT chk_super_admins_mfa_sealed_together CHECK (
    (mfa_kek_id IS NULL AND mfa_wrapped_dek IS NULL AND mfa_secret_ciphertext IS NULL)
    OR (mfa_kek_id IS NOT NULL AND mfa_wrapped_dek IS NOT NULL AND mfa_secret_ciphertext IS NOT NULL)
  ),
  ADD CONSTRAINT chk_super_admins_mfa_enabled_has_secret CHECK (
    mfa_enabled_at IS NULL OR mfa_secret_ciphertext IS NOT NULL
  );

COMMENT ON COLUMN super_admins.token_version IS
  'Session token version (docs/security.md SEC47): every session token carries it and is refused once it moves. Bumped on password change or reset, MFA enrolment or reset, deactivation and sign-out.';
COMMENT ON COLUMN super_admins.mfa_secret_ciphertext IS
  'The TOTP secret, sealed with the credential sealer (SEC42); with mfa_kek_id and mfa_wrapped_dek. NULL = no secret.';
COMMENT ON COLUMN super_admins.mfa_enabled_at IS
  'When two-step sign-in was confirmed (SEC40). NULL = not enrolled: the admin must enrol at the next sign-in.';
COMMENT ON COLUMN super_admins.mfa_last_used_step IS
  'The last TOTP time step accepted (unix seconds / 30). A code of this step or earlier is refused as a replay (SEC41).';

CREATE TABLE IF NOT EXISTS super_admin_recovery_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id UUID NOT NULL REFERENCES super_admins(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL CONSTRAINT chk_sa_recovery_code_hash CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  used_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_sa_recovery_code UNIQUE (admin_id, code_hash)
);

COMMENT ON TABLE super_admin_recovery_codes IS
  'One-time recovery codes for super-admin two-step sign-in (docs/security.md SEC43): SHA-256 of the normalised code; used_at set once.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS super_admin_recovery_codes;

ALTER TABLE super_admins
  DROP CONSTRAINT IF EXISTS chk_super_admins_mfa_enabled_has_secret,
  DROP CONSTRAINT IF EXISTS chk_super_admins_mfa_sealed_together,
  DROP COLUMN IF EXISTS mfa_last_used_step,
  DROP COLUMN IF EXISTS mfa_enabled_at,
  DROP COLUMN IF EXISTS mfa_secret_version,
  DROP COLUMN IF EXISTS mfa_secret_ciphertext,
  DROP COLUMN IF EXISTS mfa_wrapped_dek,
  DROP COLUMN IF EXISTS mfa_kek_id,
  DROP COLUMN IF EXISTS token_version;
