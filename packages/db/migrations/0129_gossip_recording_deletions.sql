-- 0129_gossip_recording_deletions.sql — the recordings to delete from GosSIP's bucket
-- (docs/gossip.md GS11, docs/security.md SEC116).
--
-- A GosSIP call's recording is one file in the SIP edge's bucket, and `agency_calls.recording_url` is
-- its address. When the call goes, the file must go: a call deleted by the retention purge, by a
-- customer's erasure or with its tenant, and one an operator erases in place (analysis_status
-- 'deleted', as 0093). Two triggers write the address down in the same transaction, so no path can
-- miss it and a crash cannot lose it; the server deletes the file and then the row
-- (`telephony/gossip/gossip-recording-sweep.ts`). A recording that arrives for a call already gone is
-- added by the server.
--
-- The address holds the edge's own call id and a date, and nothing of the customer.
--
-- ── Locking ─────────────────────────────────────────────────────────────────────────────────────
-- CREATE TRIGGER takes SHARE ROW EXCLUSIVE on agency_calls, as in 0093: it waits at most 2 s and
-- then fails. Retry the deploy (db-hygiene.md §6). Other carriers' calls never enter the function.

-- Up Migration

SET LOCAL lock_timeout = '2s';

CREATE TABLE gossip_recording_deletions (
  recording_url   TEXT PRIMARY KEY CHECK (length(recording_url) <= 1200),
  requested_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_gossip_recording_deletions_due ON gossip_recording_deletions ((attempts > 0), next_attempt_at);

COMMENT ON TABLE gossip_recording_deletions IS
  'Recordings in GosSIP''s bucket whose call is gone: each file is deleted, then its row (docs/gossip.md GS11).';

CREATE FUNCTION gossip_recording_deletion_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO gossip_recording_deletions (recording_url) VALUES (OLD.recording_url)
  ON CONFLICT (recording_url) DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_agency_calls_gossip_recording_gone
  AFTER DELETE ON agency_calls
  FOR EACH ROW
  WHEN (OLD.provider = 'gossip' AND OLD.recording_url IS NOT NULL)
  EXECUTE FUNCTION gossip_recording_deletion_enqueue();

CREATE TRIGGER trg_agency_calls_gossip_recording_erased
  AFTER UPDATE OF analysis_status, recording_url ON agency_calls
  FOR EACH ROW
  WHEN (OLD.provider = 'gossip' AND OLD.recording_url IS NOT NULL
        AND ((NEW.analysis_status = 'deleted' AND OLD.analysis_status IS DISTINCT FROM 'deleted')
             OR NEW.recording_url IS DISTINCT FROM OLD.recording_url))
  EXECUTE FUNCTION gossip_recording_deletion_enqueue();

-- Down Migration

-- What is still waiting here is forgotten: delete those files by hand first.

SET LOCAL lock_timeout = '2s';

DROP TRIGGER IF EXISTS trg_agency_calls_gossip_recording_erased ON agency_calls;
DROP TRIGGER IF EXISTS trg_agency_calls_gossip_recording_gone ON agency_calls;
DROP FUNCTION IF EXISTS gossip_recording_deletion_enqueue();
DROP TABLE IF EXISTS gossip_recording_deletions;
