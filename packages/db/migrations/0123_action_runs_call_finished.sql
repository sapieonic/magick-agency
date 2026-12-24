-- 0123_action_runs_call_finished.sql — the run log takes the "any call finishes" trigger
-- (docs/integrations.md §7, MV160).
--
-- ── agency_action_runs ────────────────────────────────────────────────────────
-- `ck_agency_action_runs_trigger` (0080) lists the triggers a run may carry; `call.finished` joins
-- them. `ck_agency_action_runs_subject` reads `trigger LIKE 'call.%'`, so such a run names its call
-- as every call trigger's does, and `uq_agency_action_runs_attempt` still holds one run per rule per
-- call.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- The CHECK is replaced NOT VALID: a catalogue change under ACCESS EXCLUSIVE for a moment, no scan.
-- Widening cannot make a stored row invalid; every write from here is checked. 0124 validates it.
-- `SET LOCAL lock_timeout = '10s'` first (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Puts 0080's list back, NOT VALID. A `call.finished` run is first rewritten to
-- `call.dispositioned`, the nearest trigger the older server knows: a NOT VALID CHECK still refuses
-- every later UPDATE of a row it does not hold for, and a waiting run is updated when it is sent.
-- Its payload is left as rendered. The UPDATE scans the run log; Down is not run on a live server.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_action_runs
  DROP CONSTRAINT IF EXISTS ck_agency_action_runs_trigger,
  ADD CONSTRAINT ck_agency_action_runs_trigger CHECK (
    trigger IN ('call.dispositioned', 'call.unanswered', 'call.finished', 'campaign.paused', 'campaign.stopped', 'campaign.completed')
  ) NOT VALID;

-- Down Migration

SET LOCAL lock_timeout = '10s';

UPDATE agency_action_runs SET trigger = 'call.dispositioned' WHERE trigger = 'call.finished';

ALTER TABLE agency_action_runs
  DROP CONSTRAINT IF EXISTS ck_agency_action_runs_trigger,
  ADD CONSTRAINT ck_agency_action_runs_trigger CHECK (
    trigger IN ('call.dispositioned', 'call.unanswered', 'campaign.paused', 'campaign.stopped', 'campaign.completed')
  ) NOT VALID;
