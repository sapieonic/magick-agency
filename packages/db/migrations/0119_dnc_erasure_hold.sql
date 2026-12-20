-- 0119_dnc_erasure_hold.sql — an erasure keeps the number blocked even where it was already
-- listed (docs/security.md §6, SEC9a, SEC113).
--
-- "Erase this number" puts the number on the Do Not Call list with `source: 'erasure'`, an entry
-- that cannot be removed (SEC9a). Where the number was already listed at exactly the scope the
-- erasure writes (an agent's mark on the account, an import across the organisation),
-- `uq_dnc_scope` allows no second row beside it, so the erasure kept that entry as it was: an
-- ordinary entry anyone who manages the list could remove, after which the erased customer was
-- callable again and their number sat in `dnc_entry_removals`, which the erasure had emptied.
-- Relabelling the entry `erasure` would lose who listed it, why and when. So the hold is its own
-- column, and the entry keeps its source, reason and author.
--
-- ── dnc_entries (new column) ──────────────────────────────────────────────────
-- erasure_held_at TIMESTAMPTZ NULL  When an erasure found this entry already blocking the number
--                                   at the scope it erases in and kept it. Set: the entry cannot
--                                   be removed, as an entry an erasure wrote cannot (SEC9a). NULL
--                                   on every other row. Never cleared.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- ADD COLUMN with no default is catalog-only; the ACCESS EXCLUSIVE lock is held for an instant.
-- The Up starts with a lock timeout (db-hygiene.md). No index: the removal reads the row by its
-- id, and an erasure reads the number's rows on `idx_dnc_entries_tenant_phone`.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Drops the column: an entry an erasure held becomes removable again. Development only.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE dnc_entries
  ADD COLUMN IF NOT EXISTS erasure_held_at TIMESTAMPTZ;

COMMENT ON COLUMN dnc_entries.erasure_held_at IS
  'SEC9a, SEC113 (docs/security.md): when an erasure found this entry already blocking the number where it erased, and kept it. Set: the entry cannot be removed. Never cleared.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE dnc_entries
  DROP COLUMN IF EXISTS erasure_held_at;
