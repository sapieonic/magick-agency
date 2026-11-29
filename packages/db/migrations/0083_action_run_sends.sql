-- 0083_action_run_sends.sql — what a run's send and its status checks keep (docs/integrations.md
-- §8, rulings MV69–MV76, MV81, MV82).
--
-- ── The send's answer ────────────────────────────────────────────────────────
-- Phase 2 sends through MagickVoice's v1 messages API (`POST /integrations/v1/messages`). Each
-- try's answer is kept on the run so support can name it to MagickVoice, as follows.
--  - `request_id`: the answer's `X-Request-Id` (a success's, or a failure's), the last try's;
--  - `error_code`: the transport's code of the last failure (`validation_failed`, `rate_limited`,
--    `timeout`, ...), kept beside `reason`, which for a 422 is MagickVoice's `details.reason`
--    (MV68); cleared when a try is accepted;
--  - `retryable`: whether that failure may be cured by a later try, as the worker judged it (MV38).
--
-- ── The key a send went under (MV81) ─────────────────────────────────────────
-- MagickVoice scopes an Idempotency-Key to the API key: a retry under a replaced key is a fresh
-- send. So each try records the link and key version it is sent under, and whether its outcome is
-- still unclear:
--  - `key_ref`: `<link id>:<key version>` of the last send begun (never the key);
--  - `send_unclear`: set when a send begins, cleared when MagickVoice gave a definite answer (an
--    acceptance, or a refusal that sent nothing). A timeout, no connection, a 5xx, a 409
--    `conflict` or a crash mid-send leaves it set. The worker never sends again under another
--    `key_ref` while it is set.
--
-- ── The message's status (MV70–MV74, MV82) ───────────────────────────────────
-- A message MagickVoice accepted (`queued` or `sent` there) is the run's `sent`, and its status
-- is followed by a bounded poll of `GET /integrations/v1/messages/{id}` (the status check, in the
-- worker's process) until it is `read` or `failed`, or the ceiling:
--  - `external_status`: MagickVoice's word for the message as last read (CHECKed to v1's five);
--  - `delivered_at`, `read_at`: when MagickVoice says it was delivered and read;
--  - `next_check_at`: when the status check next reads it; NULL when it is not followed (never
--    sent, final, or past the ceiling). Also the check's lease: a claimed check moves it on;
--  - `checks`: the status reads made, bumped at the claim; the check's fence (MV74), as `tries`
--    is the send's.
-- `idx_agency_action_runs_check_due` (tenant_id, account_id, next_check_at, id) WHERE
-- next_check_at IS NOT NULL AND status IN ('sent', 'delivered'): the check's claim walks the
-- accounts with followed runs (a loose index scan) and takes each account's oldest due runs from
-- it, so one account's backlog never hides another's (MV82).
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with no default (and `checks`, `send_unclear` with a constant one) is a catalogue
-- change: ACCESS EXCLUSIVE on agency_action_runs for the moment it takes. The CHECKs are added
-- NOT VALID (no scan under that lock, db-hygiene.md); 0084 validates them under SHARE UPDATE
-- EXCLUSIVE. The index is on columns this migration adds, so it cannot be built beforehand
-- (CONCURRENTLY or otherwise); it is built here, reading the table once (small: phase 1 sent
-- nothing for real) and holding no row yet. The Up starts with a lock timeout (db-hygiene.md).
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the index and the columns: what the sends answered and the status checks' schedule go.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_action_runs
  ADD COLUMN request_id      VARCHAR(128),
  ADD COLUMN error_code      VARCHAR(64),
  ADD COLUMN retryable       BOOLEAN,
  ADD COLUMN key_ref         VARCHAR(80),
  ADD COLUMN send_unclear    BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN external_status VARCHAR(16),
  ADD COLUMN delivered_at    TIMESTAMPTZ,
  ADD COLUMN read_at         TIMESTAMPTZ,
  ADD COLUMN next_check_at   TIMESTAMPTZ,
  ADD COLUMN checks          SMALLINT NOT NULL DEFAULT 0,
  ADD CONSTRAINT ck_agency_action_runs_external_status
    CHECK (external_status IS NULL OR external_status IN ('queued', 'sent', 'delivered', 'read', 'failed')) NOT VALID,
  ADD CONSTRAINT ck_agency_action_runs_checks CHECK (checks >= 0 AND checks <= 1000) NOT VALID,
  -- Only a run MagickVoice accepted is followed.
  ADD CONSTRAINT ck_agency_action_runs_next_check
    CHECK (next_check_at IS NULL OR (status IN ('sent', 'delivered') AND external_id IS NOT NULL)) NOT VALID;

CREATE INDEX IF NOT EXISTS idx_agency_action_runs_check_due
  ON agency_action_runs (tenant_id, account_id, next_check_at, id)
  WHERE next_check_at IS NOT NULL AND status IN ('sent', 'delivered');

COMMENT ON COLUMN agency_action_runs.external_status IS
  'MV70: MagickVoice''s status for the message as last read (queued and sent there are the run''s sent).';
COMMENT ON COLUMN agency_action_runs.next_check_at IS
  'MV73: when the status check next reads the message; NULL when it is not followed (final, or 48 h after sent_at).';
COMMENT ON COLUMN agency_action_runs.key_ref IS
  'MV81: <link id>:<key version> of the last send begun; never sent again under another while send_unclear.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP INDEX IF EXISTS idx_agency_action_runs_check_due;

ALTER TABLE agency_action_runs
  DROP CONSTRAINT IF EXISTS ck_agency_action_runs_next_check,
  DROP CONSTRAINT IF EXISTS ck_agency_action_runs_checks,
  DROP CONSTRAINT IF EXISTS ck_agency_action_runs_external_status,
  DROP COLUMN IF EXISTS checks,
  DROP COLUMN IF EXISTS next_check_at,
  DROP COLUMN IF EXISTS read_at,
  DROP COLUMN IF EXISTS delivered_at,
  DROP COLUMN IF EXISTS external_status,
  DROP COLUMN IF EXISTS send_unclear,
  DROP COLUMN IF EXISTS key_ref,
  DROP COLUMN IF EXISTS retryable,
  DROP COLUMN IF EXISTS error_code,
  DROP COLUMN IF EXISTS request_id;
