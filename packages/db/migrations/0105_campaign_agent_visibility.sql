-- 0105_campaign_agent_visibility.sql — what agents can see, per campaign (docs/decisions.md AV).
-- 0103 is the last migration applied on this branch and is not edited; 0104 is another branch's.
--
-- ── agency_campaigns (new column) ─────────────────────────────────────────────
-- agent_visibility JSONB NOT NULL      What the campaign's agents may see of its customers, one
--   DEFAULT '{}'                       object of optional keys (the contract's
--   CHECK object                       `AgencyAgentVisibility`): customer_details, call_history,
--                                      past_outcomes, recordings, outcome_filter,
--                                      outcome_filter_codes, number_search. A key the object does
--                                      not hold reads as its default, which is today's behaviour,
--                                      so '{}' (every campaign already there) changes nothing.
--                                      The customer's number stays `phone_display` (0056). Written
--                                      by the create and the PATCH at any status (the write checks
--                                      every key); read when an agent's frame or read is built.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with a constant default is catalog-only on Postgres 11+, no rewrite. The CHECK is
-- added with the column, so Postgres checks the existing rows once under the same ACCESS
-- EXCLUSIVE lock: agency_campaigns is small (a row per campaign) and every row holds the default.
-- The Up starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the column (and its CHECK with it): every campaign's choices go, and its agents see what
-- a release before this one sends them.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_campaigns
  ADD COLUMN IF NOT EXISTS agent_visibility JSONB NOT NULL DEFAULT '{}'::jsonb
    CONSTRAINT chk_agency_campaign_agent_visibility_object CHECK (jsonb_typeof(agent_visibility) = 'object');

COMMENT ON COLUMN agency_campaigns.agent_visibility IS
  'What agents can see (docs/decisions.md AV): an object of optional keys (customer_details, call_history, past_outcomes, recordings, outcome_filter, outcome_filter_codes, number_search); a missing key is its default, today''s behaviour. Enforced by the server when it builds an agent''s frames and reads.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_campaigns
  DROP COLUMN IF EXISTS agent_visibility;
