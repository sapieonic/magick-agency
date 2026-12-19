-- 0115_dnc_source_erasure.sql — a Do Not Call entry written by an erasure says so (docs/security.md
-- §6, SEC113). An erasure of a number's data ("Erase this number") keeps the number from being
-- called again by writing a DNC entry for it; its source is `erasure`, so the Do Not Call page and
-- customer history show why the number is listed. Nothing else changes.
--
-- ── ck_dnc_entries_source (replaced) ─────────────────────────────────────────
-- Was `source IN ('agent', 'import', 'api', 'regulator')` (0001); now also `erasure`. Added NOT
-- VALID: every existing row holds one of the four older values, which the wider CHECK allows, and
-- 0116 validates it in its own transaction (0041 / 0044's split).
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- DROP and ADD CONSTRAINT take ACCESS EXCLUSIVE on dnc_entries for an instant (no scan: NOT
-- VALID). `lock_timeout` 10 s, so a migration queued behind a long read fails fast (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Puts 0001's CHECK back, NOT VALID: a row an erasure wrote would fail a validated one. An
-- `erasure` entry stays on the list (it still suppresses the number); delete or relabel it before
-- validating by hand.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE dnc_entries DROP CONSTRAINT ck_dnc_entries_source;
ALTER TABLE dnc_entries ADD CONSTRAINT ck_dnc_entries_source
  CHECK (source IN ('agent', 'import', 'api', 'regulator', 'erasure')) NOT VALID;

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE dnc_entries DROP CONSTRAINT ck_dnc_entries_source;
ALTER TABLE dnc_entries ADD CONSTRAINT ck_dnc_entries_source
  CHECK (source IN ('agent', 'import', 'api', 'regulator')) NOT VALID;
