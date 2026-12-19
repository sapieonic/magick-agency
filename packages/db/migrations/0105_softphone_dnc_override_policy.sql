-- 0105_softphone_dnc_override_policy.sql — who may call a do-not-call number from the soft phone
-- (docs/security.md §1.1, SEC1–SEC4). 0104 is the last migration before it and is not edited.
--
-- ── agency_softphone_settings (new column) ────────────────────────────────────
-- agents_may_override_dnc BOOLEAN       Whether an agent (a caller without agency.supervise) may
--   NOT NULL DEFAULT false              call a number on the DNC list with an override note (SP1).
--                                       Off: only a supervisor may (SEC1). Every account already
--                                       there reads false, which is the new rule, not today's.
--
-- ── agency_manual_calls (new partial index) ───────────────────────────────────
-- idx_agency_manual_calls_dnc_override  An account's soft-phone calls placed through a DNC entry,
--   (tenant_id, account_id,              newest first: the per-person cap counts the caller's in
--    created_at DESC)                    the last 24 hours inside the dial's transaction (SEC3),
--   WHERE dnc_override_entry_id          and the supervisors' alerts read the account's last 30
--         IS NOT NULL                    minutes (SEC4). Overrides are rare, so it stays small.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with a constant default is catalog-only on Postgres 11+ (agency_softphone_settings is
-- a row per account). The index is built here under SHARE on agency_manual_calls (writes wait for
-- the build; it reads the table once). `IF NOT EXISTS`, so a deployment with a large table builds
-- it CONCURRENTLY first and this is a no-op (db-hygiene.md). The Up starts with a lock timeout.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the index and the column: every account's choice goes, and a release before this one
-- lets any agent override with a note.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_softphone_settings
  ADD COLUMN IF NOT EXISTS agents_may_override_dnc BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN agency_softphone_settings.agents_may_override_dnc IS
  'SEC1 (docs/security.md): agents may call a DNC-listed number from the soft phone with a note. Off: supervisors only.';

CREATE INDEX IF NOT EXISTS idx_agency_manual_calls_dnc_override
  ON agency_manual_calls (tenant_id, account_id, created_at DESC)
  WHERE dnc_override_entry_id IS NOT NULL;

COMMENT ON INDEX idx_agency_manual_calls_dnc_override IS
  'SEC3/SEC4 (docs/security.md): the per-person DNC override cap and the supervisors'' dnc_override alerts.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP INDEX IF EXISTS idx_agency_manual_calls_dnc_override;

ALTER TABLE agency_softphone_settings
  DROP COLUMN IF EXISTS agents_may_override_dnc;
