-- 0127_action_runs_steps_validate.sql — validates the two CHECKs 0126 added NOT VALID on
-- agency_action_runs (docs/integrations.md §7; db-hygiene.md's pattern, as 0124 validates 0123's).
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- VALIDATE CONSTRAINT scans the table once under SHARE UPDATE EXCLUSIVE: the worker's reads and
-- writes go on. Every row 0126 found holds NULL or 0 in the columns they read, so the scan finds nothing to
-- refuse. The Up starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Nothing (`SELECT 1`), as 0124's.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_action_runs VALIDATE CONSTRAINT ck_agency_action_runs_steps;
ALTER TABLE agency_action_runs VALIDATE CONSTRAINT ck_agency_action_runs_wait_looks;

-- Down Migration

-- A validated CHECK cannot be marked NOT VALID again, and need not be: 0126's Down drops them.
SELECT 1;
