-- 0125_dnc_entry_removals.sql — a removed DNC entry is kept, not deleted (docs/security.md §6,
-- SEC101). 0124 and the numbers before it belong to other changes and are not edited.
--
-- ── dnc_entry_removals (new table) ────────────────────────────────────────────
-- A DNC entry's removal moves its row here, in the transaction that takes it out of `dnc_entries`
-- (and writes its audit row): the soft delete of a DNC entry. Every read of the block list keeps
-- reading `dnc_entries` alone, so a removed entry is absent from the dial-time check, the lists,
-- the exports, the counts and customer history with no read path changed, `uq_dnc_scope` keeps
-- one live row per scope and number, and adding a removed number back is an ordinary insert.
--   id                   the removed entry's own id (its `dnc_entries.id`): one removal per entry
--   tenant_id … created_at  the entry as it stood, copied whole
--   deleted_at           when it was removed
--   deleted_by_user_id   who removed it (a platform user; no FK: the record outlives the user)
--   deleted_via          how: `dnc_page` (DELETE /dnc/:id) or `erasure` (an "erase this number"
--                        superseded it); a CHECK of the two
-- The retention purge deletes a removal `AGENCY_RETENTION_DAYS` (or the tenant's own period) after
-- `deleted_at` (SEC106); an erasure of the number deletes its removals at once (SEC108).
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- A new, empty table; its FKs take SHARE ROW EXCLUSIVE on `tenants` and `accounts` until commit (a
-- short transaction). Nothing the server writes to now is touched.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the table: the removed entries kept so far are gone (the audit rows of their removals,
-- which carry a keyed hash of the number, stay).
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE dnc_entry_removals (
  id                  UUID PRIMARY KEY,
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id          UUID REFERENCES accounts(id) ON DELETE CASCADE,
  campaign_id         UUID,
  phone_e164          VARCHAR(20) NOT NULL,
  source              VARCHAR(30) NOT NULL,
  reason              TEXT,
  added_by            VARCHAR(100),
  created_at          TIMESTAMPTZ NOT NULL,
  deleted_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_by_user_id  UUID,
  deleted_via         VARCHAR(16) NOT NULL,
  CONSTRAINT ck_dnc_entry_removals_via CHECK (deleted_via IN ('dnc_page', 'erasure'))
);

-- The retention purge's walk, oldest removal first.
CREATE INDEX idx_dnc_entry_removals_deleted ON dnc_entry_removals (tenant_id, deleted_at);
-- An erasure's find of one number's removals.
CREATE INDEX idx_dnc_entry_removals_phone ON dnc_entry_removals (tenant_id, phone_e164);

COMMENT ON TABLE dnc_entry_removals IS
  'DNC entries removed from dnc_entries (docs/security.md SEC101): the soft delete. Never read as a block; purged by the retention period after deleted_at, and at once by an erasure of the number.';

-- Down Migration

DROP TABLE IF EXISTS dnc_entry_removals;
