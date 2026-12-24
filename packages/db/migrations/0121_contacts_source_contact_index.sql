-- 0121_contacts_source_contact_index.sql — deleting a contact finds the retries made from it
-- without reading the whole roster (docs/security.md §6, SEC112).
--
-- idx_agency_contacts_source_contact on agency_contacts (source_contact_id), partial
-- `source_contact_id` names the contact a retry campaign copied this one from. It is a foreign key
-- to the same table, ON DELETE SET NULL (0001), so for EVERY contact deleted Postgres runs
--   UPDATE agency_contacts SET source_contact_id = NULL WHERE source_contact_id = <the deleted id>
-- Postgres does not index a foreign key's own column, and nothing did here, so each of those was a
-- scan of every tenant's contacts. "Erase this number" deletes one contact per campaign the number
-- was in, and the retention purge deletes them in batches: their time was contacts deleted × the
-- size of the table, and an erasure ran into the statement timeout and was rolled back whole.
-- Partial: only a retry campaign's contacts have a source, and the foreign key's `=` never matches
-- NULL, so its statement is planned on this index.
--
-- ── Cost ──────────────────────────────────────────────────────────────────────
-- One small index, written only when a retry campaign copies its contacts, and when a source goes.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- Plain CREATE INDEX, not CONCURRENTLY (refused inside a transaction): it holds SHARE on
-- agency_contacts until commit, and the dialler writes that table on every claim. Where the table
-- holds more than about a million rows, build it CONCURRENTLY before the deploy (db-hygiene.md §2
-- has the statement); `IF NOT EXISTS` then finds it. The check at the end of Up refuses an invalid
-- index a failed concurrent build leaves under the name. `SET LOCAL lock_timeout = '10s'` first.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the index; each contact deleted then scans the table again (correct, slower).
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_agency_contacts_source_contact
  ON agency_contacts (source_contact_id)
  WHERE source_contact_id IS NOT NULL;

COMMENT ON INDEX idx_agency_contacts_source_contact IS
  'The retries made from a contact: read by the foreign key for each contact an erasure or the retention purge deletes (docs/security.md SEC112).';

DO $$
DECLARE
  bad TEXT;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO bad
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
   WHERE c.relname IN ('idx_agency_contacts_source_contact')
     AND NOT (i.indisvalid AND i.indisready);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'invalid index from an earlier CREATE INDEX CONCURRENTLY: %; DROP INDEX CONCURRENTLY and build again', bad;
  END IF;
END
$$;

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP INDEX IF EXISTS idx_agency_contacts_source_contact;
