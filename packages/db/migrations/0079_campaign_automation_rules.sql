-- 0079_campaign_automation_rules.sql — a campaign's automation rules (docs/integrations.md §6,
-- rulings MV20–MV39). 0078 belongs to the MagickVoice link (its own change) and is not edited here.
--
-- ── agency_campaigns (new column) ─────────────────────────────────────────────
-- automation_rules JSONB NOT NULL '[]'  what MagickVoice is asked to do when a call of the campaign
--                                       ends a certain way (an outcome code, an unanswered outcome)
--                                       or the campaign pauses, stops or completes: a list of
--                                       AgencyAutomationRule (trigger, conditions, action). '[]' asks
--                                       for nothing. The CHECK holds it to a list of at most 20
--                                       (AGENCY_AUTOMATION_LIMITS.rules_per_campaign); the campaign
--                                       write holds the rest (the rule model, the codes against the
--                                       outcome list, `campaign-config.ts`). Inherited by a retry
--                                       campaign, held by an account template's `automations` section.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with a constant default is catalog-only on Postgres 11+, no rewrite; the CHECK,
-- validated, reads the table once. Under ACCESS EXCLUSIVE on agency_campaigns, which the live server
-- writes, for the moment it takes: the table is small (a row per campaign). The Up starts with a lock
-- timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the column with its CHECK: every campaign's rules go with it (a release before this one has
-- none). 0080's run log keeps a copy of each rule it ran (`rule`), so 0080 goes down first.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_campaigns
  ADD COLUMN IF NOT EXISTS automation_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT ck_agency_campaign_automation_rules
    CHECK (jsonb_typeof(automation_rules) = 'array' AND jsonb_array_length(automation_rules) <= 20);

COMMENT ON COLUMN agency_campaigns.automation_rules IS
  'MV20-MV39: the campaign''s automation rules (AgencyAutomationRule[]): trigger, conditions, action (a WhatsApp template or a MagickVoice automation). [] asks for nothing. Checked by the campaign write; at most 20.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_campaigns
  DROP CONSTRAINT IF EXISTS ck_agency_campaign_automation_rules,
  DROP COLUMN IF EXISTS automation_rules;
