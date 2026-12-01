-- 0085_action_run_unclear_index.sql — the runs whose last send is unclear, for the automation
-- worker's sweep after a campaign's Stop (docs/integrations.md MV98).
--
-- ── idx_agency_action_runs_unclear ───────────────────────────────────────────
-- (campaign_id) WHERE send_unclear AND status IN ('pending', 'sending'). A run whose last send is
-- unclear (`send_unclear`, 0083, MV81) passes a campaign's Stop and is sent again under its key
-- (MV48 amended), but only until `AGENCY_AUTOMATION_UNCLEAR_AFTER_STOP_HOURS` have gone by since the
-- Stop; past that the worker's sweep cancels it while it waits (a backoff, a deferral, a lapsed
-- lease). The sweep runs every pass (5 s), so it must not walk the outbox: this index holds only
-- the runs whose send is unclear and not finished (a send in flight, or one whose answer was not
-- definite), a handful at any moment, keyed by campaign for the join to the campaign's status and
-- Stop time. Every finished status clears the row from it.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- As 0082: agency_action_runs is young and small; a plain CREATE INDEX holds SHARE on it for the
-- moment the build takes. The Up starts with a lock timeout (db-hygiene.md), and the index is
-- IF NOT EXISTS, so a deployment may build it CONCURRENTLY first; an invalid one left by a failed
-- CONCURRENTLY build fails the Up (as 0081) rather than being accepted.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the index; the sweep still answers, by a scan of the pending and sending runs.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_agency_action_runs_unclear
  ON agency_action_runs (campaign_id)
  WHERE send_unclear AND status IN ('pending', 'sending');

-- An index built beforehand with CONCURRENTLY that failed is left invalid under its name, and
-- IF NOT EXISTS would accept it. Fail instead; drop it and build it again (db-hygiene.md §2).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'idx_agency_action_runs_unclear' AND NOT (i.indisvalid AND i.indisready)
  ) THEN
    RAISE EXCEPTION 'invalid index from an earlier CREATE INDEX CONCURRENTLY: idx_agency_action_runs_unclear; DROP INDEX CONCURRENTLY and build again';
  END IF;
END
$$;

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP INDEX IF EXISTS idx_agency_action_runs_unclear;
