-- 0129_calls_destination_index.sql — an erasure finds every call record to the number it erases
-- (docs/security.md §6, SEC112).
--
-- idx_agency_calls_destination on agency_calls (tenant_id, destination_phone)
-- "Erase this number" deletes the call records (recording link, transcript, analysis) of every
-- call to the number. Most are reached from the attempt, soft-phone call or inbound call that
-- names them, but a call record is written before its attempt or soft-phone call is stamped with
-- it, so a process that stopped between the two leaves a record nothing names. Its
-- `destination_phone` is the customer's number on every outbound call, so an erasure also reads
-- the tenant's records to the number on this index; without it that read is a scan of the
-- tenant's whole call history. Not partial: every record has a destination.
--
-- ── Cost ──────────────────────────────────────────────────────────────────────
-- One more index written on every call record (a uuid and a short varchar).
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- Plain CREATE INDEX, not CONCURRENTLY (refused inside a transaction): it holds SHARE on
-- agency_calls until commit, and the bridge writes that table on every dial. Where the table holds
-- more than about a million rows, build it CONCURRENTLY before the deploy (db-hygiene.md §2 has
-- the statement); `IF NOT EXISTS` then finds it. The check at the end of Up refuses an invalid
-- index a failed concurrent build leaves under the name. `SET LOCAL lock_timeout = '10s'` first.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the index; an erasure then scans the tenant's call records (correct, slower).
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_agency_calls_destination
  ON agency_calls (tenant_id, destination_phone);

COMMENT ON INDEX idx_agency_calls_destination IS
  'A tenant''s call records to one number: an erasure (docs/security.md SEC112).';

DO $$
DECLARE
  bad TEXT;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO bad
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
   WHERE c.relname IN ('idx_agency_calls_destination')
     AND NOT (i.indisvalid AND i.indisready);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'invalid index from an earlier CREATE INDEX CONCURRENTLY: %; DROP INDEX CONCURRENTLY and build again', bad;
  END IF;
END
$$;

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP INDEX IF EXISTS idx_agency_calls_destination;
