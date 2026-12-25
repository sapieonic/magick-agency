-- 0124_action_runs_call_finished_validate.sql — validates the CHECK 0123 replaced NOT VALID on
-- agency_action_runs (docs/integrations.md §7; db-hygiene.md's pattern, as 0084 validates 0083's).
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- VALIDATE CONSTRAINT scans the table once under SHARE UPDATE EXCLUSIVE: the worker's reads and
-- writes go on. Every row was written under 0080's narrower list, so the scan finds nothing to
-- refuse. The Up starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Nothing (`SELECT 1`), as 0084's.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_action_runs VALIDATE CONSTRAINT ck_agency_action_runs_trigger;

-- Down Migration

-- A validated CHECK cannot be marked NOT VALID again, and need not be: 0123's Down replaces it.
SELECT 1;
