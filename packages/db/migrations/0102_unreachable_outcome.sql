-- 0102_unreachable_outcome.sql — switched off or not reachable, kept apart from busy and no answer
-- (docs/decisions.md SO1–SO3, docs/carriers.md "Outcome mapping").
--
-- Two changes.
--
-- 1. The carrier's own reason, kept on every terminal call. `agency_calls` gains
--    `carrier_hangup_cause` (the classifier's raw cause: status, hang-up cause and reason as the
--    carrier sent them) and `carrier_sip_code` (its SIP response code). Until now the cause was
--    written only to `error_message`, and only for an unanswered `failed` call, so nobody could see
--    what the carrier sent for a Busy or No answer call. Dedicated columns rather than
--    `error_message`: that column means "this call errored" to every reader (the call detail, the
--    Insights carrier-error buckets key on `error_code` beside it), and a Busy call is not an error.
--    Both are nullable with no default, so adding them rewrites nothing (a catalogue change only).
--    Causes only, never a phone number.
--
-- 2. `unreachable`, a new outcome for a phone the carrier said is switched off or not reachable
--    (Q.850 cause 20 and its kin). Widened, each by `unreachable`:
--     - `agency_calls.status` (`ck_webrtc_status`);
--     - `agency_call_attempts`' automatic-outcome CHECK (`ck_agency_attempt_auto_disposition`,
--       0098's six plus `unreachable`), so a campaign may map it as it maps `busy`;
--     - `agency_manual_calls.outcome` and `.end_reason` (the soft phone settles through the same
--       classifier).
--    `agency_call_attempts.outcome` has no CHECK on its values (its vocabulary is the contract's
--    `AgencyAttemptOutcome`), and `agency_campaigns.outcome_dispositions` none on its keys, so
--    only the latter's column comment changes.
--
-- Every CHECK is re-added NOT VALID, as 0098 and 0101 replaced theirs: widening cannot make an
-- existing row invalid, and NOT VALID spares the scan of `agency_calls` and the attempts table, the
-- largest. Enforced on every write from here. Dropping and adding a constraint takes ACCESS
-- EXCLUSIVE on each table for a moment (no scan), so the lock timeout applies.
--
-- Down drops the two columns and puts the old lists back, NOT VALID. A row written `unreachable`
-- meanwhile is first rewritten to `no_answer`, what the same call was classified as before this
-- migration (a bare 480 is no answer), and an attempt's automatic outcome on it is kept, since
-- `no_answer` may carry one. Without the rewrite a NOT VALID CHECK would still refuse every later
-- UPDATE of such a row. A contact's `last_outcome` (no CHECK) is rewritten the same way, so the
-- older code's default retry selection (no answer, busy) still picks it up. Those UPDATEs scan the
-- tables; Down is not run on a live server.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_calls
  ADD COLUMN IF NOT EXISTS carrier_hangup_cause TEXT,
  ADD COLUMN IF NOT EXISTS carrier_sip_code VARCHAR(10),
  DROP CONSTRAINT IF EXISTS ck_webrtc_status,
  ADD CONSTRAINT ck_webrtc_status CHECK (
    status IN ('initiating','ringing','in_progress','completed','failed','no_answer','busy','unreachable','canceled')
  ) NOT VALID;

COMMENT ON COLUMN agency_calls.carrier_hangup_cause IS
  'The carrier''s own reason for a terminal call (status, hang-up cause and reason as sent, lower-cased; the classifier''s rawCause). Every carrier-reported terminal, answered or not. Causes only, never a number. 0102.';
COMMENT ON COLUMN agency_calls.carrier_sip_code IS
  'The carrier''s SIP response code on the terminal (480, 486, ...), when it sent one. 0102.';

ALTER TABLE agency_call_attempts
  DROP CONSTRAINT IF EXISTS ck_agency_attempt_auto_disposition,
  ADD CONSTRAINT ck_agency_attempt_auto_disposition CHECK (
    auto_disposition_code IS NULL
    -- `outcome IS NOT NULL` spelled out: `NULL IN (...)` is NULL, which a CHECK passes.
    OR (outcome IS NOT NULL AND outcome IN ('no_answer', 'busy', 'unreachable', 'failed', 'invalid', 'abandoned', 'machine'))
  ) NOT VALID;

COMMENT ON COLUMN agency_campaigns.outcome_dispositions IS
  'Automatic outcomes for unanswered calls: outcome (no_answer|busy|unreachable|failed|invalid|abandoned|machine) -> a disposition_catalog code stamped on the attempt as auto_disposition_code. A label only; retry_policy still routes the contact. {} maps nothing.';

ALTER TABLE agency_manual_calls
  DROP CONSTRAINT IF EXISTS ck_agency_manual_call_outcome,
  ADD CONSTRAINT ck_agency_manual_call_outcome CHECK (outcome IS NULL OR outcome IN
    ('connected','no_answer','busy','unreachable','failed','machine','invalid','abandoned',
     'agent_disconnected','orphaned','canceled')) NOT VALID,
  DROP CONSTRAINT IF EXISTS ck_agency_manual_call_end_reason,
  ADD CONSTRAINT ck_agency_manual_call_end_reason CHECK (end_reason IS NULL OR end_reason IN
    ('completed','no_answer','busy','unreachable','failed','invalid','agent_disconnected',
     'agent_hangup','remote_hangup','supervisor_released','orphaned')) NOT VALID;

-- Down Migration

SET LOCAL lock_timeout = '10s';

UPDATE agency_calls SET status = 'no_answer' WHERE status = 'unreachable';
UPDATE agency_call_attempts SET outcome = 'no_answer' WHERE outcome = 'unreachable';
UPDATE agency_manual_calls SET outcome = 'no_answer' WHERE outcome = 'unreachable';
UPDATE agency_manual_calls SET end_reason = 'no_answer' WHERE end_reason = 'unreachable';
UPDATE agency_contacts SET last_outcome = 'no_answer' WHERE last_outcome = 'unreachable';

ALTER TABLE agency_manual_calls
  DROP CONSTRAINT IF EXISTS ck_agency_manual_call_outcome,
  ADD CONSTRAINT ck_agency_manual_call_outcome CHECK (outcome IS NULL OR outcome IN
    ('connected','no_answer','busy','failed','machine','invalid','abandoned',
     'agent_disconnected','orphaned','canceled')) NOT VALID,
  DROP CONSTRAINT IF EXISTS ck_agency_manual_call_end_reason,
  ADD CONSTRAINT ck_agency_manual_call_end_reason CHECK (end_reason IS NULL OR end_reason IN
    ('completed','no_answer','busy','failed','invalid','agent_disconnected',
     'agent_hangup','remote_hangup','supervisor_released','orphaned')) NOT VALID;

ALTER TABLE agency_call_attempts
  DROP CONSTRAINT IF EXISTS ck_agency_attempt_auto_disposition,
  ADD CONSTRAINT ck_agency_attempt_auto_disposition CHECK (
    auto_disposition_code IS NULL
    OR (outcome IS NOT NULL AND outcome IN ('no_answer', 'busy', 'failed', 'invalid', 'abandoned', 'machine'))
  ) NOT VALID;

COMMENT ON COLUMN agency_campaigns.outcome_dispositions IS
  'Automatic outcomes for unanswered calls: outcome (no_answer|busy|failed|invalid|abandoned|machine) -> a disposition_catalog code stamped on the attempt as auto_disposition_code. A label only; retry_policy still routes the contact. {} maps nothing.';

ALTER TABLE agency_calls
  DROP CONSTRAINT IF EXISTS ck_webrtc_status,
  ADD CONSTRAINT ck_webrtc_status CHECK (
    status IN ('initiating','ringing','in_progress','completed','failed','no_answer','busy','canceled')
  ) NOT VALID,
  DROP COLUMN IF EXISTS carrier_sip_code,
  DROP COLUMN IF EXISTS carrier_hangup_cause;
