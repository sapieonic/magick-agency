-- 0096_predictive_campaign_settings.sql — a campaign's dialling mode and its predictive settings
-- (docs/predictive.md §5, PD1, PD2, PD4, PD6, PD9; phase 2, stage 3).
--
-- Every existing campaign is `power`, the column default, and dials exactly as before. The other
-- columns are read only while `dialling_mode = 'predictive'`:
--
--  - `predictive_ceiling`: most calls in flight per free agent, the brake's ceiling (1.0–3.0, 2.0).
--  - `predictive_target_abandoned_pct`: what the brake aims for (default 2). Kept under the
--    campaign's own 24-hour pause limit (`abandonment_ceiling_pct`) so the brake acts before the
--    guardrail pauses; held by a CHECK only on a predictive campaign, so a power campaign whose
--    limit is under 2% keeps its row valid.
--  - `predictive_min_agents`: below this many agents on the campaign and not on a break, a
--    predictive campaign dials 1:1 (PD9, default 10).
--  - `no_agent_action`: what happens when a customer answers and no agent is free (PD2):
--    `static_audio` alone today, which plays the campaign's abandon clip
--    (`abandon_announcement_id`); the CHECK widens with each kind added.
--  - `machine_detection`: the answering-machine option (PD6), stored and off; read from stage 8.
--
-- PD4's backstop: a predictive campaign uses the shared list (`assignment_mode = 'pool'`). The
-- write paths refuse the conflict with their own codes first; the CHECK is the last line.
--
-- `agency_campaigns` is small (a row per campaign); ADD COLUMN with a constant default is a
-- catalogue change, but it still takes ACCESS EXCLUSIVE, so the lock timeout applies.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down
-- marker comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_campaigns
  ADD COLUMN dialling_mode VARCHAR(16) NOT NULL DEFAULT 'power',
  ADD COLUMN predictive_ceiling DOUBLE PRECISION NOT NULL DEFAULT 2,
  ADD COLUMN predictive_target_abandoned_pct DOUBLE PRECISION NOT NULL DEFAULT 2,
  ADD COLUMN predictive_min_agents INTEGER NOT NULL DEFAULT 10,
  ADD COLUMN no_agent_action VARCHAR(32) NOT NULL DEFAULT 'static_audio',
  ADD COLUMN machine_detection BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT ck_agency_campaign_dialling_mode
    CHECK (dialling_mode IN ('power', 'predictive')),
  ADD CONSTRAINT ck_agency_campaign_predictive_ceiling
    CHECK (predictive_ceiling >= 1 AND predictive_ceiling <= 3),
  ADD CONSTRAINT ck_agency_campaign_predictive_target
    CHECK (predictive_target_abandoned_pct > 0 AND predictive_target_abandoned_pct <= 100),
  ADD CONSTRAINT ck_agency_campaign_predictive_target_under_ceiling
    CHECK (dialling_mode <> 'predictive' OR predictive_target_abandoned_pct < abandonment_ceiling_pct),
  ADD CONSTRAINT ck_agency_campaign_predictive_min_agents
    CHECK (predictive_min_agents BETWEEN 1 AND 1000),
  ADD CONSTRAINT ck_agency_campaign_no_agent_action
    CHECK (no_agent_action IN ('static_audio')),
  ADD CONSTRAINT ck_agency_campaign_predictive_pool
    CHECK (dialling_mode <> 'predictive' OR assignment_mode = 'pool');

COMMENT ON COLUMN agency_campaigns.dialling_mode IS
  'power (one call per free agent, the agent reserved before the dial) or predictive (rings first, the agent picked at the answer); docs/predictive.md PD1.';
COMMENT ON COLUMN agency_campaigns.predictive_ceiling IS
  'Predictive only: most calls in flight per free agent, the brake''s ceiling (1.0-3.0).';
COMMENT ON COLUMN agency_campaigns.predictive_target_abandoned_pct IS
  'Predictive only: the abandoned rate the brake aims for, under abandonment_ceiling_pct.';
COMMENT ON COLUMN agency_campaigns.predictive_min_agents IS
  'Predictive only: fewer agents on the campaign and not on a break than this dials 1:1 (PD9).';
COMMENT ON COLUMN agency_campaigns.no_agent_action IS
  'Predictive only: what a customer who answers with no agent free gets (PD2); static_audio plays abandon_announcement_id.';
COMMENT ON COLUMN agency_campaigns.machine_detection IS
  'Answering-machine detection (PD6): stored, off; read from stage 8 where the carrier declares machineDetection.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_campaigns
  DROP CONSTRAINT IF EXISTS ck_agency_campaign_predictive_pool,
  DROP CONSTRAINT IF EXISTS ck_agency_campaign_no_agent_action,
  DROP CONSTRAINT IF EXISTS ck_agency_campaign_predictive_min_agents,
  DROP CONSTRAINT IF EXISTS ck_agency_campaign_predictive_target_under_ceiling,
  DROP CONSTRAINT IF EXISTS ck_agency_campaign_predictive_target,
  DROP CONSTRAINT IF EXISTS ck_agency_campaign_predictive_ceiling,
  DROP CONSTRAINT IF EXISTS ck_agency_campaign_dialling_mode,
  DROP COLUMN IF EXISTS machine_detection,
  DROP COLUMN IF EXISTS no_agent_action,
  DROP COLUMN IF EXISTS predictive_min_agents,
  DROP COLUMN IF EXISTS predictive_target_abandoned_pct,
  DROP COLUMN IF EXISTS predictive_ceiling,
  DROP COLUMN IF EXISTS dialling_mode;
