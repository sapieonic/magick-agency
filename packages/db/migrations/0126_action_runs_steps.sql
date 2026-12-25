-- 0126_action_runs_steps.sql — what a started MagickVoice automation did, step by step, and how a
-- run waiting inside it is followed (docs/integrations.md §7, MV169, MV170).
--
-- ── agency_action_runs ────────────────────────────────────────────────────────
--  - `steps`: the automation's send and webhook steps as MagickVoice last reported them, in walk
--    order (an array of objects: `index`, `kind`, `channel`, `status`, `error_code`, `blank`,
--    `connection_name`, `template_name`). Names of the account's own senders and templates, never a
--    customer's name, number, address or a message's text. NULL: MagickVoice reported none (an older
--    one, or no answer yet). The run log's line is built from it and it is never on the wire;
--  - `waiting_until`: when the wait the automation is at ends; NULL when it is at none;
--  - `wait_looks`: the status checks given to the run because it waited, beyond the seven of 0083's
--    schedule: at most 8.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with no default, and `wait_looks` with a constant one, is a catalogue change under
-- ACCESS EXCLUSIVE for a moment. The CHECKs are added NOT VALID (no scan under that lock,
-- db-hygiene.md); 0127 validates them. `SET LOCAL lock_timeout = '10s'` first.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the columns: what the automations did step by step is forgotten, the runs stay. An older
-- server follows a run on 0083's schedule, from the `next_check_at` it finds.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_action_runs
  ADD COLUMN steps         JSONB,
  ADD COLUMN waiting_until TIMESTAMPTZ,
  ADD COLUMN wait_looks    SMALLINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT ck_agency_action_runs_steps CHECK (steps IS NULL OR jsonb_typeof(steps) = 'array') NOT VALID,
  ADD CONSTRAINT ck_agency_action_runs_wait_looks CHECK (wait_looks BETWEEN 0 AND 8) NOT VALID;

COMMENT ON COLUMN agency_action_runs.steps IS
  'MV169: the automation''s send and webhook steps as MagickVoice last reported them; NULL when it reported none.';
COMMENT ON COLUMN agency_action_runs.waiting_until IS
  'MV170: when the wait the automation is at ends; NULL when it is at none.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_action_runs
  DROP CONSTRAINT IF EXISTS ck_agency_action_runs_wait_looks,
  DROP CONSTRAINT IF EXISTS ck_agency_action_runs_steps,
  DROP COLUMN IF EXISTS wait_looks,
  DROP COLUMN IF EXISTS waiting_until,
  DROP COLUMN IF EXISTS steps;
