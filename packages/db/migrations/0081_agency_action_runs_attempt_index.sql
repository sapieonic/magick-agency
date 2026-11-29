-- 0081_agency_action_runs_attempt_index.sql — one call's automation runs (docs/integrations.md §7,
-- "Routes and wire", ruling MV-RL6; apps/server/src/db/repositories/agency/action-run-log.repository.ts).
--
-- The attempt's Call page lists the runs its call fired (`GET /proxy/agency/campaigns/:id/automation-runs
-- ?attempt_id=`). 0080's indexes do not serve one call: `uq_agency_action_runs_attempt` leads with
-- `rule_id` (the de-dup key), and `idx_agency_action_runs_campaign` would walk every run the
-- campaign ever wrote to find the few of one call (a run per call per firing rule: as many rows as
-- the campaign has calls, times its rules).
--
-- ── Index ─────────────────────────────────────────────────────────────────────
-- idx_agency_action_runs_attempt_created (attempt_id, created_at DESC, id DESC)
--   WHERE attempt_id IS NOT NULL: a call's runs in the log's own order (newest first), so the read
--   is one index range of at most the campaign's 20 rules, with no sort. A campaign trigger's runs
--   name no attempt and are not in it.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- A plain CREATE INDEX (node-pg-migrate runs a SQL file's Up inside a transaction, where
-- CONCURRENTLY is refused): SHARE on agency_action_runs until commit, reads proceed, the enqueue's
-- inserts and the worker's updates wait while it reads the table once. The table is young (0080) and
-- migrations run at container start, before the server listens. A deployment that wants it built
-- first can CREATE INDEX CONCURRENTLY under the same name (db-hygiene.md, "2. Building an index
-- before a deploy"); IF NOT EXISTS then finds it. A CONCURRENTLY build that failed leaves an invalid
-- index under the name; the check at the end of Up fails the migration on one. `SET LOCAL
-- lock_timeout = '10s'` first (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the index; a call's runs are then read off the campaign's index (correct, slower).
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_agency_action_runs_attempt_created
  ON agency_action_runs (attempt_id, created_at DESC, id DESC)
  WHERE attempt_id IS NOT NULL;

COMMENT ON INDEX idx_agency_action_runs_attempt_created IS
  'One call''s automation runs, newest first: the attempt''s Call page (MV-RL6).';

-- An index built beforehand with CONCURRENTLY that failed is left invalid under its name, and
-- IF NOT EXISTS would accept it. Fail instead; drop it and build it again (db-hygiene.md §2).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'idx_agency_action_runs_attempt_created' AND NOT (i.indisvalid AND i.indisready)
  ) THEN
    RAISE EXCEPTION 'invalid index from an earlier CREATE INDEX CONCURRENTLY: idx_agency_action_runs_attempt_created; DROP INDEX CONCURRENTLY and build again';
  END IF;
END
$$;

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP INDEX IF EXISTS idx_agency_action_runs_attempt_created;
