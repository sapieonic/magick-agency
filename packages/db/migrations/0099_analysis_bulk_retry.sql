-- 0099_analysis_bulk_retry.sql — one nullable TIMESTAMPTZ column on dialer_analysis_jobs:
--   bulk_retry_at  when a supervisor's "Try them again" requeued the job
--                  (`requeueFailedForRetry`, docs/call-log.md §11, CL56)
-- The worker's claim (`claimRunnable`) takes jobs without it first, so a bulk retry runs only on
-- capacity live calls leave: a press that requeues 2,000 failed summaries must not hold back every
-- tenant's new ones for hours. A one-call retry (`requeueForManualRetry`) clears it.
-- No default, no backfill: every job already there reads NULL, as one never bulk-retried.
--
-- No index: the claim reads the queued rows through idx_dialer_analysis_jobs_runnable (status,
-- next_attempt_at) and sorts the due ones; the column only orders them.
--
-- Locking: ADD COLUMN with no default is catalog-only (no rewrite) but takes ACCESS EXCLUSIVE on
-- dialer_analysis_jobs, which the live server writes, so the Up starts with a lock timeout
-- (db-hygiene.md).
--
-- Down: drops the column. A job a bulk retry requeued is then claimed as any other.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE dialer_analysis_jobs ADD COLUMN IF NOT EXISTS bulk_retry_at TIMESTAMPTZ;

COMMENT ON COLUMN dialer_analysis_jobs.bulk_retry_at IS
  'When a supervisor''s bulk retry requeued this job (requeueFailedForRetry, CL56). The claim takes jobs without it first, so a bulk retry runs on the capacity live calls leave. Cleared by a one-call manual retry. NULL: never bulk-retried.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE dialer_analysis_jobs DROP COLUMN IF EXISTS bulk_retry_at;
