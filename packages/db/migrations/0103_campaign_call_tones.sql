-- 0103_campaign_call_tones.sql — a campaign's call tones, on or off (docs/agent-station.md AS24).
-- 0102 is applied and is not edited.
--
-- ── agency_campaigns (new column) ─────────────────────────────────────────────
-- call_tones BOOLEAN NOT NULL          true (the default, today's behaviour): each agent's own
--   DEFAULT true                       sound setting decides whether the campaign's call tones
--                                      play (the console's get-ready, connect and hang-up cues;
--                                      the app's get-ready tone). false: none plays for any agent
--                                      on the campaign, whatever their own setting. Not the
--                                      inbound chime. Written by the create and the PATCH at any
--                                      status; served on the session bootstrap (`call_tones`), so
--                                      an edit reaches an agent on their next join.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with a constant default is catalog-only on Postgres 11+, no rewrite and no scan,
-- under ACCESS EXCLUSIVE on agency_campaigns, which the live server writes, for the moment it
-- takes: the table is small (a row per campaign). The Up starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the column: a campaign's choice goes with it, and its agents' tones follow their own
-- setting again (a release before this one has no such choice).
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_campaigns
  ADD COLUMN IF NOT EXISTS call_tones BOOLEAN NOT NULL DEFAULT true;

COMMENT ON COLUMN agency_campaigns.call_tones IS
  'Agent station (AS24): whether the campaign''s call tones play. true: each agent''s own sound setting decides; false: silent for every agent on the campaign. Served on the session bootstrap.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_campaigns
  DROP COLUMN IF EXISTS call_tones;
