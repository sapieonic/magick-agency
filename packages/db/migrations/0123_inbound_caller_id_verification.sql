-- 0123_inbound_caller_id_verification.sql — whether the carrier vouched for an inbound caller's
-- number (docs/security.md SEC93, SEC94). 0104 is the last migration of main before it; 0105–0120
-- and 0121–0122 belong to other security changes of the same audit, and none is edited.
--
-- ── agency_inbound_calls (new column) ─────────────────────────────────────────
-- caller_id_verification VARCHAR(16)  `verified`, `unverified` or `unknown` (the contract's
--   NOT NULL DEFAULT 'unknown'        `AGENCY_CALLER_ID_VERIFICATIONS`). Written once, by the
--   CHECK in those three (NOT VALID)  answer webhook's `insertArrival`, from the carrier's own
--                                     answer callback (Twilio's `StirVerstat`); `unknown` where the
--                                     carrier sends nothing (Plivo), and on every call already
--                                     there. Read into the agent's panel (`AgencyInboundCall`),
--                                     which says "Number not verified" unless `verified`. It never
--                                     decides routing: the sticky agent is still found by the number.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with a constant default is catalog-only on Postgres 11+, no rewrite. The CHECK is
-- added NOT VALID, so the ACCESS EXCLUSIVE lock is not held over a scan of the existing rows;
-- 0124 validates it in its own transaction (0024 / 0025's split). The Up starts with a lock
-- timeout (db-hygiene.md): the answer webhook writes this table on every arriving call.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the column (its CHECK with it): the panel then reads every call as `unknown`.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_inbound_calls
  ADD COLUMN IF NOT EXISTS caller_id_verification VARCHAR(16) NOT NULL DEFAULT 'unknown';

ALTER TABLE agency_inbound_calls
  ADD CONSTRAINT ck_agency_inbound_calls_caller_id_verification
    CHECK (caller_id_verification IN ('verified', 'unverified', 'unknown')) NOT VALID;

COMMENT ON COLUMN agency_inbound_calls.caller_id_verification IS
  'Whether the carrier vouched that the caller owns from_e164 (docs/security.md SEC93): verified (Twilio StirVerstat TN-Validation-Passed-A), unverified (failed, or partial or gateway attestation) or unknown (nothing sent). Shown to the agent; never used for routing.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_inbound_calls DROP COLUMN IF EXISTS caller_id_verification;
