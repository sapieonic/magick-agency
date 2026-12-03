-- 0095_twilio_active.sql — Twilio's dial path ships (docs/twilio.md TW2, §4 TW-D).
--
-- Activates the `twilio` provider row 0094 seeded inactive, as 0019 activated Plivo's: numbers,
-- concurrency allocations and campaigns may now name it. Written with the package whose
-- end-to-end test proves the dial path on both account modes (TW-D).
--
-- No lock worth a timeout: one row updated in the small provider table.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down
-- marker comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

UPDATE telephony_providers SET status = 'active' WHERE name = 'twilio';

-- Down Migration

UPDATE telephony_providers SET status = 'inactive' WHERE name = 'twilio';
