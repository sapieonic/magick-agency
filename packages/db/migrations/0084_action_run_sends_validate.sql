-- 0084_action_run_sends_validate.sql — validates the three CHECKs 0083 added NOT VALID on
-- agency_action_runs (docs/integrations.md §8; db-hygiene.md's pattern, as 0076 validates 0075's).
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- VALIDATE CONSTRAINT scans the table once under SHARE UPDATE EXCLUSIVE: the worker's reads and
-- writes go on. Every row 0083 found holds NULL (or 0) in the columns the CHECKs read, and every
-- write since was checked by the constraints' definitions, so the scan finds nothing to refuse.
-- The Up starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Nothing (`SELECT 1`), as 0076's.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_action_runs VALIDATE CONSTRAINT ck_agency_action_runs_external_status;
ALTER TABLE agency_action_runs VALIDATE CONSTRAINT ck_agency_action_runs_checks;
ALTER TABLE agency_action_runs VALIDATE CONSTRAINT ck_agency_action_runs_next_check;

-- Down Migration

-- A validated CHECK cannot be marked NOT VALID again, and need not be: 0083's Down drops them.
SELECT 1;
