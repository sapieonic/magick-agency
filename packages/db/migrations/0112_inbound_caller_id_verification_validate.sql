-- 0112_inbound_caller_id_verification_validate.sql — the scan 0111 kept out of its ACCESS
-- EXCLUSIVE (0024 / 0025's split; docs/security.md SEC93).
--
-- 0111 adds ck_agency_inbound_calls_caller_id_verification NOT VALID. Every row written since was
-- checked, and every older row holds the column's default `unknown`, so validation cannot fail.
-- Afterwards pg_constraint.convalidated is true.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- Its own transaction: the image's runner commits each file on its own (apps/server/src/
-- migrate.ts), so 0111's ACCESS EXCLUSIVE is released before this starts. VALIDATE CONSTRAINT
-- scans the table once under SHARE UPDATE EXCLUSIVE: reads and writes proceed.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

ALTER TABLE agency_inbound_calls VALIDATE CONSTRAINT ck_agency_inbound_calls_caller_id_verification;

-- Down Migration

-- A validated CHECK cannot be marked NOT VALID again, and need not be: 0111's Down drops it.
SELECT 1;
