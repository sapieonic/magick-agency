-- 0128_mobile_number_sign_in.sql — agents invited by, and signing in with, a mobile number
-- (docs/mobile-number-sign-in.md).
--
-- ── users ─────────────────────────────────────────────────────────────────────
-- email              now NULL for a person who signs in with a mobile number only (MN2). Never a
--                    made-up address.
-- phone_e164         TEXT NULL         The mobile number the person was invited by or signs in with,
--                                      E.164. Unique: one number is one person (MN1). Not the older
--                                      `phone_number`, which is typed by anybody and never proved.
-- phone_verified_at  TIMESTAMPTZ NULL  When the person last proved the number with a code. NULL: never
--                                      yet (invited only). The pause counts from it (MN12).
-- phone_released_at  TIMESTAMPTZ NULL  When the number was taken off this person because it was invited
--                                      again long after they stopped using it, so it may belong to
--                                      somebody else (MN14). `phone_e164` is NULL then.
-- users_identity_chk                   an email address, a number, or a released number.
--
-- ── membership_invites ────────────────────────────────────────────────────────
-- email              now NULL on an invitation to a mobile number.
-- phone_e164         TEXT NULL         the invited number. Exactly one of the two (MN4).
-- membership_invites_phone_agent_chk   an invitation to a number is for an agent (MN3).
--
-- ── memberships ───────────────────────────────────────────────────────────────
-- paused_at          TIMESTAMPTZ NULL  With `status = 'inactive'`: the seat is paused (MN12). It means
--                                      nothing on any other status.
-- resumed_at         TIMESTAMPTZ NULL  When a supervisor turned the seat back on (MN13); the pause
--                                      counts from the later of this and `users.phone_verified_at`.
-- phone_invite_id    UUID NULL         The invitation to a number the seat was given with (MN6); NULL
--                                      when given without one. One invitation may give seats in several
--                                      accounts and is issued on the first of them (AX10), so
--                                      `membership_invites.membership_id` names one only. No index: an
--                                      invitation is not deleted on its own.
-- invited_name       TEXT NULL         What the organisation called the person when it invited their
--                                      number and somebody already had it. Set until they accept: the
--                                      organisation sees this and never the stored name (MN19). The
--                                      same on every seat of theirs in the organisation.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- DROP NOT NULL and ADD COLUMN without a default are catalog-only. The CHECKs and the two indexes
-- read the three tables once; they hold one row per person or invitation, so that is short. The Up
-- starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Development only. The older schema cannot hold a person without an email address, so the Down
-- deletes invitations to numbers and gives each phone-only person an address that cannot receive
-- mail (`<id>@phone-only.invalid`); they cannot sign in until the Up is run and they are invited
-- again. Paused seats stay `inactive`.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE users
  ALTER COLUMN email DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS phone_e164 TEXT,
  ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS phone_released_at TIMESTAMPTZ,
  ADD CONSTRAINT users_phone_e164_chk CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  ADD CONSTRAINT users_identity_chk
    CHECK (email IS NOT NULL OR phone_e164 IS NOT NULL OR phone_released_at IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_phone_e164
  ON users (phone_e164)
  WHERE phone_e164 IS NOT NULL;

ALTER TABLE membership_invites
  ALTER COLUMN email DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS phone_e164 TEXT,
  ADD CONSTRAINT membership_invites_phone_e164_chk CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  ADD CONSTRAINT membership_invites_address_chk CHECK (num_nonnulls(email, phone_e164) = 1),
  ADD CONSTRAINT membership_invites_phone_agent_chk CHECK (phone_e164 IS NULL OR role = 'agent');

-- The daily limit counts one organisation's invitations to numbers in the last 24 hours (MN10).
CREATE INDEX IF NOT EXISTS idx_membership_invites_phone_tenant_created
  ON membership_invites (tenant_id, created_at)
  WHERE phone_e164 IS NOT NULL;

ALTER TABLE memberships
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resumed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS phone_invite_id UUID REFERENCES membership_invites(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS invited_name TEXT;

COMMENT ON COLUMN users.email IS
  'NULL for a person who signs in with a mobile number only (docs/mobile-number-sign-in.md MN2). Never a made-up address.';
COMMENT ON COLUMN users.phone_e164 IS
  'The mobile number the person was invited by or signs in with, E.164, unique (docs/mobile-number-sign-in.md MN1). Proved only once phone_verified_at is set. Not phone_number, which nobody ever proved.';
COMMENT ON COLUMN users.phone_verified_at IS
  'When the person last proved phone_e164 with a code (docs/mobile-number-sign-in.md MN12). NULL: never yet.';
COMMENT ON COLUMN users.phone_released_at IS
  'When phone_e164 was taken off this person because it was invited again long after they stopped using it (docs/mobile-number-sign-in.md MN14).';
COMMENT ON COLUMN membership_invites.phone_e164 IS
  'The invited mobile number; exactly one of email and phone_e164 is set (docs/mobile-number-sign-in.md MN4).';
COMMENT ON COLUMN memberships.paused_at IS
  'With status inactive: the seat was paused because the person''s mobile number went unused (docs/mobile-number-sign-in.md MN12). Means nothing on any other status.';
COMMENT ON COLUMN memberships.resumed_at IS
  'When a supervisor turned a paused seat back on (docs/mobile-number-sign-in.md MN13).';
COMMENT ON COLUMN memberships.phone_invite_id IS
  'The invitation to a mobile number this seat was given with (docs/mobile-number-sign-in.md MN6). It may be issued on another seat of the same person: one invitation can give several.';
COMMENT ON COLUMN memberships.invited_name IS
  'What this organisation calls the person until they accept its invitation, when their mobile number was already somebody''s (docs/mobile-number-sign-in.md MN19). NULL: users.display_name is theirs to see.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE memberships
  DROP COLUMN IF EXISTS paused_at,
  DROP COLUMN IF EXISTS resumed_at,
  DROP COLUMN IF EXISTS phone_invite_id,
  DROP COLUMN IF EXISTS invited_name;

DROP INDEX IF EXISTS idx_membership_invites_phone_tenant_created;

DELETE FROM membership_invites WHERE email IS NULL;

ALTER TABLE membership_invites
  DROP CONSTRAINT IF EXISTS membership_invites_phone_agent_chk,
  DROP CONSTRAINT IF EXISTS membership_invites_address_chk,
  DROP CONSTRAINT IF EXISTS membership_invites_phone_e164_chk,
  DROP COLUMN IF EXISTS phone_e164,
  ALTER COLUMN email SET NOT NULL;

DROP INDEX IF EXISTS uq_users_phone_e164;

UPDATE users SET email = id || '@phone-only.invalid' WHERE email IS NULL;

ALTER TABLE users
  DROP CONSTRAINT IF EXISTS users_identity_chk,
  DROP CONSTRAINT IF EXISTS users_phone_e164_chk,
  DROP COLUMN IF EXISTS phone_released_at,
  DROP COLUMN IF EXISTS phone_verified_at,
  DROP COLUMN IF EXISTS phone_e164,
  ALTER COLUMN email SET NOT NULL;
