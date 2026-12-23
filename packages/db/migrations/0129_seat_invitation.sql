-- 0129_seat_invitation.sql — a seat given with an invitation to a mobile number remembers which one
-- (docs/mobile-number-sign-in.md MN6).
--
-- One invitation may give seats in several accounts and is issued on the first of them (AX10), so
-- `membership_invites.membership_id` names one seat only. Without this column the others could only
-- be tied to it by organisation, and accepting a later invitation from the same organisation opened
-- the seats of an earlier one that had run out.
--
-- ── memberships ───────────────────────────────────────────────────────────────
-- phone_invite_id   UUID NULL   the invitation to a number the seat was given with. NULL: given
--                               without one, or to a person invited by email. SET NULL with the
--                               invitation, which is never deleted while its seat exists.
--
-- Invitations sent before this migration: a seat takes its own latest one, else the organisation's
-- latest to that person, which is how they were read until now. No rows where 0128 is new.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN without a default is catalog-only; its FK takes SHARE ROW EXCLUSIVE on
-- membership_invites for an instant (every value is NULL). No index: an invitation is not deleted
-- on its own. The Up starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the column.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE memberships
  ADD COLUMN IF NOT EXISTS phone_invite_id UUID REFERENCES membership_invites(id) ON DELETE SET NULL;

UPDATE memberships m
   SET phone_invite_id = latest.invite_id
  FROM (
    SELECT DISTINCT ON (seat.id) seat.id AS seat_id, i.id AS invite_id
      FROM membership_invites i
      JOIN memberships issued_on ON issued_on.id = i.membership_id
      JOIN memberships seat ON seat.user_id = issued_on.user_id AND seat.tenant_id = issued_on.tenant_id
     WHERE i.phone_e164 IS NOT NULL AND i.revoked_at IS NULL
     ORDER BY seat.id, (i.membership_id = seat.id) DESC, i.created_at DESC, i.id
  ) latest
 WHERE m.id = latest.seat_id;

COMMENT ON COLUMN memberships.phone_invite_id IS
  'The invitation to a mobile number this seat was given with (docs/mobile-number-sign-in.md MN6). It may be issued on another seat of the same person: one invitation can give several.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE memberships
  DROP COLUMN IF EXISTS phone_invite_id;
