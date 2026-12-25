-- 0125_automation_turns.sql — whether an automation rule already ran for a contact
-- (docs/integrations.md §7, MV162, MV163).
--
-- ── agency_automation_turns ───────────────────────────────────────────────────
-- A rule may start its automation once per contact, or once in so many hours for one contact. This
-- holds the turn: at most one row per contact and rule, naming the run that took it. Written only
-- for a rule that says so; a rule that runs after every call never has a row.
--
--  - The key (contact_id, rule_id): a contact belongs to one campaign and a rule id is unique in
--    its campaign, so this is campaign, rule and contact. Two calls of one contact that end together
--    both insert it: the second waits for the first to commit, finds the turn held and is written
--    `skipped` (`already_ran_for_contact`). The database decides, never a read before a write.
--  - `run_id`: the run that holds it (`agency_action_runs.id`). No foreign key: a finished run is
--    purged (MV39) and the turn outlives it. Whether the run gave its turn back (skipped here, failed
--    before MagickVoice accepted it, or ended there because the automation chose to do nothing) is
--    read off the run itself by one definition, `turnGivenBackSql`
--    (apps/server/src/db/repositories/agency/automation-turn-sql.ts); a run that is gone kept its turn,
--    since the purge deletes the turn of one that gave it back along with it.
--  - `used_at`: when it was taken; the purge moves it on to when the run was sent, so "once in N
--    hours" still counts from the start after the run is gone.
--  - No customer data: ids only.
--
-- ── Foreign keys ──────────────────────────────────────────────────────────────
-- `contact_id` ON DELETE CASCADE, served by the primary key: "Erase this number" and the retention
-- purge delete the contact, and its turns go with it. The campaign's rows go with its contacts, so
-- `campaign_id` carries no key of its own.
-- `idx_agency_automation_turns_run` (run_id): the purge's look-up, per run it deletes.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- A new, empty table. Its FK takes SHARE ROW EXCLUSIVE on agency_contacts until commit (a short
-- transaction): the dialler's writes to the roster wait for the moment it takes, reads go on. The Up
-- starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the table: which contacts a rule already ran for is forgotten, and the older server runs
-- such a rule after every call.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE agency_automation_turns (
  contact_id   UUID NOT NULL REFERENCES agency_contacts(id) ON DELETE CASCADE,
  rule_id      VARCHAR(40) NOT NULL,
  campaign_id  UUID NOT NULL,
  tenant_id    UUID NOT NULL,
  account_id   UUID NOT NULL,
  run_id       UUID NOT NULL,
  used_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pk_agency_automation_turns PRIMARY KEY (contact_id, rule_id)
);

CREATE INDEX idx_agency_automation_turns_run ON agency_automation_turns (run_id);

COMMENT ON TABLE agency_automation_turns IS
  'MV162: the run that holds a contact''s turn of an automation rule that runs once per contact, or once in so many hours. Outlives the run''s purge; goes with the contact.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS agency_automation_turns;
