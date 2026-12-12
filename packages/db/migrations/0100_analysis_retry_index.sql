-- 0100_analysis_retry_index.sql — the partial index a supervisor's summary retry reads
-- (docs/call-log.md §11; `failedRetryWhere` in dialer-analysis-job.repository.ts), built out of
-- 0099's ACCESS EXCLUSIVE (0054 / 0055's split):
--   idx_dialer_analysis_jobs_retryable (account_id, updated_at)
--     WHERE status IN ('failed', 'expired'), spelled as the read spells it
-- The count the Call log and All calls show a supervisor, and the bulk press's pick, then read an
-- account's failed and expired jobs of the last 30 days, not every job the account ever had.
--
-- Locking: plain CREATE INDEX (a SQL file's Up runs in a transaction, where CONCURRENTLY is
-- refused) holds SHARE on dialer_analysis_jobs until commit: reads proceed, writes wait. The Up
-- starts with a lock timeout (db-hygiene.md). `IF NOT EXISTS`, so a large database can build it
-- CONCURRENTLY first; the check at the end of Up refuses an invalid index such a failed build
-- leaves under its name (db-hygiene.md §2).
--
-- Down: drops it; the retry's reads still work without it (slower).
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

-- Fail fast if a straggler connection holds a lock on dialer_analysis_jobs (db-hygiene.md).
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_dialer_analysis_jobs_retryable
  ON dialer_analysis_jobs (account_id, updated_at)
  WHERE status IN ('failed', 'expired');

COMMENT ON INDEX idx_dialer_analysis_jobs_retryable IS
  'An account''s failed and expired analysis jobs by when they ended: a supervisor''s summary retry, its count and its pick (failedRetryWhere, docs/call-log.md §11).';

-- An index built beforehand with CONCURRENTLY that failed is left invalid under its name, and
-- IF NOT EXISTS would accept it. Fail instead; drop it and build it again (db-hygiene.md §2).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'idx_dialer_analysis_jobs_retryable'
       AND NOT (i.indisvalid AND i.indisready)
  ) THEN
    RAISE EXCEPTION 'invalid index from an earlier CREATE INDEX CONCURRENTLY: idx_dialer_analysis_jobs_retryable; DROP INDEX CONCURRENTLY and build again';
  END IF;
END
$$;

-- Down Migration

DROP INDEX IF EXISTS idx_dialer_analysis_jobs_retryable;
