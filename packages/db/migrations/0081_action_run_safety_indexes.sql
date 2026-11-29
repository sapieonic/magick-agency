-- 0081_action_run_safety_indexes.sql — the two reads the automation runs' safety checks make on
-- agency_action_runs (docs/integrations.md §8, rulings MV53, MV54).
--
-- ── idx_agency_action_runs_contact_cap ───────────────────────────────────────
-- (tenant_id, account_id, payload->>'to', payload->>'templateName') WHERE action_kind =
-- 'whatsapp_template': the per-contact cap (MV53). Before a WhatsApp run is written, and again
-- just before it is sent, the enqueue and the worker count the account's runs of the same
-- template to the same number in the window (`AGENCY_AUTOMATION_CONTACT_CAP_HOURS`). The rendered
-- payload is the only place the number and the template are (MV32: rendered once), so the index is
-- on those two expressions; the window and the status are filtered on the handful of rows one
-- number has. Partial on the action, as only a WhatsApp run carries a template.
--
-- ── idx_agency_action_runs_pace ──────────────────────────────────────────────
-- (tenant_id, account_id, sent_at) WHERE sent_at IS NOT NULL: the steady pace per linked account
-- (MV54). Before each send the worker counts the account's sends in the last minute and reads the
-- oldest of them (when the next slot opens). Only a sent run has `sent_at`.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- agency_action_runs is new (0080) and small; a plain CREATE INDEX holds SHARE on it for the
-- moment the build takes, so the worker's writes wait for that moment. The Up starts with a lock
-- timeout (db-hygiene.md), and both are IF NOT EXISTS, so a deployment may build them
-- CONCURRENTLY first.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops both indexes; the checks still answer, by a scan of the account's runs.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS idx_agency_action_runs_contact_cap
  ON agency_action_runs (tenant_id, account_id, (payload->>'to'), (payload->>'templateName'))
  WHERE action_kind = 'whatsapp_template';

CREATE INDEX IF NOT EXISTS idx_agency_action_runs_pace
  ON agency_action_runs (tenant_id, account_id, sent_at)
  WHERE sent_at IS NOT NULL;

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP INDEX IF EXISTS idx_agency_action_runs_pace;
DROP INDEX IF EXISTS idx_agency_action_runs_contact_cap;
