-- 0080_agency_action_runs.sql — the run log and outbox of the automation rules (docs/integrations.md
-- §7–§8, rulings MV30–MV39).
--
-- ── agency_action_runs ────────────────────────────────────────────────────────
-- One row per time a campaign's rule fired: for one call (`attempt_id`) or one transition of the
-- campaign (`transition_at`). Written by `enqueueRunsForAttempt` / `enqueueRunsForTransition`
-- (apps/server/src/agency/integrations/action-run-enqueue.ts), sent by the outbox worker
-- (`action-run-worker.ts`) through the IntegrationTransport port; every write is one statement of
-- `apps/server/src/db/repositories/agency/action-run.repository.ts`.
--
--  - `rule_id`, `rule`: the rule's id and a copy of the rule as it fired, so a run still says what
--    it did after the rule is changed or removed. `trigger`, `call_type`, `action_kind`: the rule's,
--    copied so the reads and the metrics need no JSON.
--  - `payload`: the action with every variable filled in, exactly what the worker sends (the
--    port's `IntegrationSendRequest['action']`). Never re-rendered: a retry sends the same bytes.
--  - Lifecycle (`status`): pending → sending (claimed) → sent | pending (a retryable failure, with
--    `next_attempt_at` moved on) | failed; `skipped` is written at the insert (a variable had no
--    value: nothing to send), `cancelled` when the automations were switched off before a send.
--    `delivered` and `read` are phase 3's (MagickVoice's delivery events). `reason` is a short code
--    for the last failure or skip, `detail` a line for people (never a key, never a body).
--  - `tries`: sends begun, bumped at the claim, so a crash in the middle of a send still counts and
--    the bound holds. Also the claim's fence: every write after a claim names the `tries` it claimed.
--  - `claimed_at`: the lease. A `sending` row whose claim is older than the lease (the worker died
--    mid-send) is claimed again; MagickVoice drops the second send by its idempotency key.
--  - `idempotency_key`: `run_<id>`, generated from the id, so it is the same on every try by
--    construction (MV32). Unique.
--  - `external_id`: MagickVoice's id for what it did (a message or an automation run).
--  - No FK to `agency_call_attempts` (the largest table; the run log outlives the retention
--    purge of a call, as `report_runs` outlives its subject). The campaign is a FK, ON DELETE
--    CASCADE: a campaign row is never deleted by the server, and a test's clean-up is.
--
-- ── De-dup keys (MV31) ────────────────────────────────────────────────────────
-- `uq_agency_action_runs_attempt`: one run per rule per call; `uq_agency_action_runs_transition`:
-- one per rule per transition of the campaign. Partial on the subject column being set. The enqueue
-- inserts `ON CONFLICT DO NOTHING`, so a save site that calls it twice, or two that race, write once.
-- A rule id is unique only within its campaign's list, and an attempt belongs to one campaign, so
-- (rule_id, attempt_id) is the call's key; a transition's names its campaign.
--
-- ── The claim (MV36) ──────────────────────────────────────────────────────────
-- `idx_agency_action_runs_due` (next_attempt_at, id) WHERE status = 'pending' and
-- `idx_agency_action_runs_lease` (claimed_at) WHERE status = 'sending': the two halves of the claim's
-- OR, each a partial index holding only the rows it can pick. `idx_agency_action_runs_campaign`
-- (campaign_id, created_at): a campaign's runs, newest last, and the FK's cascade.
-- `idx_agency_action_runs_finished` (finished_at) WHERE finished: the retention purge's walk (MV39).
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- A new, empty table. Its FK takes SHARE ROW EXCLUSIVE on agency_campaigns until commit (a short
-- transaction): campaign writes wait for the moment it takes, reads go on. The Up starts with a lock
-- timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the table: every run record goes, sends still pending are never made.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE agency_action_runs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  account_id       UUID NOT NULL,
  campaign_id      UUID NOT NULL REFERENCES agency_campaigns(id) ON DELETE CASCADE,
  rule_id          VARCHAR(40) NOT NULL,
  rule             JSONB NOT NULL,
  trigger          VARCHAR(32) NOT NULL,
  call_type        VARCHAR(16) NOT NULL,
  action_kind      VARCHAR(32) NOT NULL,
  attempt_id       UUID,
  transition_at    TIMESTAMPTZ,
  payload          JSONB NOT NULL,
  status           VARCHAR(16) NOT NULL DEFAULT 'pending',
  reason           VARCHAR(64),
  detail           VARCHAR(500),
  tries            SMALLINT NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at       TIMESTAMPTZ,
  external_id      VARCHAR(128),
  idempotency_key  TEXT GENERATED ALWAYS AS ('run_' || id::text) STORED,
  sent_at          TIMESTAMPTZ,
  finished_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_agency_action_runs_idempotency_key UNIQUE (idempotency_key),
  CONSTRAINT ck_agency_action_runs_status CHECK (status IN ('pending', 'sending', 'sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled')),
  CONSTRAINT ck_agency_action_runs_trigger CHECK (trigger IN ('call.dispositioned', 'call.unanswered', 'campaign.paused', 'campaign.stopped', 'campaign.completed')),
  CONSTRAINT ck_agency_action_runs_call_type CHECK (call_type IN ('campaign')),
  CONSTRAINT ck_agency_action_runs_action_kind CHECK (action_kind IN ('whatsapp_template', 'run_automation')),
  -- A call's run names its attempt and no transition; a campaign's, its transition and no attempt.
  CONSTRAINT ck_agency_action_runs_subject CHECK (
    (trigger LIKE 'call.%' AND attempt_id IS NOT NULL AND transition_at IS NULL)
    OR (trigger LIKE 'campaign.%' AND attempt_id IS NULL AND transition_at IS NOT NULL)),
  CONSTRAINT ck_agency_action_runs_tries CHECK (tries >= 0 AND tries <= 100),
  CONSTRAINT ck_agency_action_runs_claimed CHECK (status <> 'sending' OR claimed_at IS NOT NULL),
  CONSTRAINT ck_agency_action_runs_payload CHECK (jsonb_typeof(payload) = 'object' AND jsonb_typeof(rule) = 'object')
);

CREATE UNIQUE INDEX uq_agency_action_runs_attempt
  ON agency_action_runs (rule_id, attempt_id) WHERE attempt_id IS NOT NULL;
CREATE UNIQUE INDEX uq_agency_action_runs_transition
  ON agency_action_runs (campaign_id, rule_id, transition_at) WHERE transition_at IS NOT NULL;
CREATE INDEX idx_agency_action_runs_due
  ON agency_action_runs (next_attempt_at, id) WHERE status = 'pending';
CREATE INDEX idx_agency_action_runs_lease
  ON agency_action_runs (claimed_at) WHERE status = 'sending';
CREATE INDEX idx_agency_action_runs_campaign
  ON agency_action_runs (campaign_id, created_at);
CREATE INDEX idx_agency_action_runs_finished
  ON agency_action_runs (finished_at)
  WHERE status IN ('sent', 'delivered', 'read', 'failed', 'skipped', 'cancelled');

COMMENT ON TABLE agency_action_runs IS
  'MV30-MV39: one row per firing of a campaign automation rule (one call or one transition): the rendered action, its sends (tries, lease, backoff) and MagickVoice''s id. The outbox the automation worker claims FOR UPDATE SKIP LOCKED.';
COMMENT ON COLUMN agency_action_runs.idempotency_key IS
  'run_<id>: sent as the Idempotency-Key of every try, so MagickVoice acts once however many times the worker sends.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS agency_action_runs;
