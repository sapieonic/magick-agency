-- 0116_dnc_source_erasure_validate.sql — validates 0115's CHECK (docs/security.md SEC113), the work
-- on existing rows kept out of 0115's ACCESS EXCLUSIVE (0041 / 0044's split).
--
-- Every row already holds one of the older four sources, which the wider CHECK allows, so
-- validation cannot fail. Afterwards pg_constraint.convalidated is true for ck_dnc_entries_source.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- Its own transaction: the image's runner commits each file on its own (apps/server/src/
-- migrate.ts), so 0115's ACCESS EXCLUSIVE is released before this starts. VALIDATE CONSTRAINT scans
-- dnc_entries once under SHARE UPDATE EXCLUSIVE: reads and writes proceed.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

ALTER TABLE dnc_entries VALIDATE CONSTRAINT ck_dnc_entries_source;

-- Down Migration

-- A validated CHECK cannot be marked NOT VALID again, and need not be: 0115's Down replaces it.
SELECT 1;
