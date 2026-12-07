-- 0097_pooled_attempt_markers.sql — mark the dials placed with no agent and the rings cancelled as
-- surplus (docs/predictive.md §13, phase 3).
--
--  - `pooled`: the dial was placed ring first, with no agent reserved (`createPooled`); its agent,
--    if any, was picked at the answer. Per-agent figures read it: a pooled call is a call the
--    agent took, never a dial placed for them, so it is not in their dials or their connect rate.
--  - `surplus_cancelled`: pacing hung the dial up while it rang, as surplus to the free agents
--    (`endCancelledRinging`, PR21). Campaign figures show these apart as "Rings cancelled", and
--    a `canceled` outcome no longer has to be told apart by guesswork from a dial superseded by
--    an inbound call.
--
-- Both false on every existing row: before phase 2 nothing was pooled, and a phase 2 pooled row
-- written before this migration is told by its campaign's mode at most (not backfilled: the
-- staging pilot had none, and a guess would be worse than false).
--
-- `agency_call_attempts` is large. ADD COLUMN with a constant default is a catalogue change, no
-- rewrite, but it takes ACCESS EXCLUSIVE, so the lock timeout applies.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down
-- marker comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_call_attempts
  ADD COLUMN pooled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN surplus_cancelled BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN agency_call_attempts.pooled IS
  'Placed ring first with no agent reserved (predictive, docs/predictive.md); reserved_agent_id, if set, was picked at the answer.';
COMMENT ON COLUMN agency_call_attempts.surplus_cancelled IS
  'Hung up by pacing while ringing, as surplus to the free agents (predictive, PR21); outcome canceled, uncharged.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_call_attempts
  DROP COLUMN IF EXISTS surplus_cancelled,
  DROP COLUMN IF EXISTS pooled;
