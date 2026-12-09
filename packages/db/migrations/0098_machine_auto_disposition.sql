-- 0098_machine_auto_disposition.sql — an automatic outcome may ride on a `machine` attempt
-- (docs/predictive.md stage 8; docs/decisions.md OD2, amended).
--
-- With answering-machine detection wired (Plivo and Twilio declare it, docs/carriers.md), a
-- dial a machine answered settles with the attempt outcome `machine`: a call nobody spoke to,
-- which a campaign may now map to an automatic outcome like the other unanswered outcomes
-- (`AGENCY_AUTO_DISPOSITION_OUTCOMES`). 0022's CHECK names the five it allowed then; this one
-- names the six.
--
-- The CHECK is replaced as 0022 added it: NOT VALID, so the attempts table (the largest) is not
-- scanned; it is enforced on every write from here. Widening a CHECK cannot make an existing row
-- invalid, and 0022's was never validated either. Dropping and adding a constraint takes ACCESS
-- EXCLUSIVE on the table for a moment (no scan), so the lock timeout applies.
--
-- `agency_campaigns.outcome_dispositions` has no CHECK on its keys (its validators hold them),
-- so only its column comment changes.
--
-- Down puts 0022's five back, also NOT VALID. A `machine` row stamped meanwhile keeps its code:
-- NOT VALID does not re-check existing rows, but any later UPDATE of such a row is checked and
-- refused until its code is cleared, which is what 0022's rule says.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_call_attempts
  DROP CONSTRAINT IF EXISTS ck_agency_attempt_auto_disposition,
  ADD CONSTRAINT ck_agency_attempt_auto_disposition CHECK (
    auto_disposition_code IS NULL
    -- `outcome IS NOT NULL` spelled out: `NULL IN (...)` is NULL, which a CHECK passes.
    OR (outcome IS NOT NULL AND outcome IN ('no_answer', 'busy', 'failed', 'invalid', 'abandoned', 'machine'))
  ) NOT VALID;

COMMENT ON COLUMN agency_campaigns.outcome_dispositions IS
  'Automatic outcomes for unanswered calls: outcome (no_answer|busy|failed|invalid|abandoned|machine) -> a disposition_catalog code stamped on the attempt as auto_disposition_code. A label only; retry_policy still routes the contact. {} maps nothing.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_call_attempts
  DROP CONSTRAINT IF EXISTS ck_agency_attempt_auto_disposition,
  ADD CONSTRAINT ck_agency_attempt_auto_disposition CHECK (
    auto_disposition_code IS NULL
    OR (outcome IS NOT NULL AND outcome IN ('no_answer', 'busy', 'failed', 'invalid', 'abandoned'))
  ) NOT VALID;

COMMENT ON COLUMN agency_campaigns.outcome_dispositions IS
  'Automatic outcomes for unanswered calls: outcome (no_answer|busy|failed|invalid|abandoned) -> a disposition_catalog code stamped on the attempt as auto_disposition_code. A label only; retry_policy still routes the contact. {} maps nothing.';
