-- 0138_tenant_dialling_nanp_areas.sql — a tenant's allow-list may name a NANP area outside the US
-- and Canada (docs/security.md SEC14a).
--
-- `1` is the whole North American Numbering Plan. The server now reads `1` as the US and Canada
-- only: a number in another NANP country or territory (Jamaica, the Bahamas, the Dominican
-- Republic…) is its own destination, `1-` and its area code (`1-876`), which the allow-list must
-- name and which the first-call record (SEC16) holds. 0109's two CHECKs took only one to three
-- digits per element; each now also takes `1-` and three digits. Which area codes count is the
-- server's rule (the contract's `NANP_SEPARATE_AREA_CODES`), not the CHECK's.
--
-- ── Locking ───────────────────────────────────────────────────────────────────
-- Dropping and adding a CHECK takes ACCESS EXCLUSIVE on tenant_dialling_policy, and the add scans
-- it: one row per tenant at most, read on a 30 s cache, written by a super admin and on a tenant's
-- first call to a new destination. `SET LOCAL lock_timeout = '10s'` first.
--
-- ── Down ──────────────────────────────────────────────────────────────────────
-- Puts back 0109's two CHECKs NOT VALID: a row that names an area keeps it (the code before this
-- matches no number to `1-876`, so such an entry only narrows), and every later write is checked
-- as before.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE tenant_dialling_policy
  DROP CONSTRAINT ck_tenant_dialling_policy_codes,
  DROP CONSTRAINT ck_tenant_dialling_policy_dialled;

ALTER TABLE tenant_dialling_policy
  ADD CONSTRAINT ck_tenant_dialling_policy_codes CHECK (
    allowed_calling_codes IS NULL
    OR (cardinality(allowed_calling_codes) BETWEEN 1 AND 50
        AND array_to_string(allowed_calling_codes, ',')
          ~ '^([1-9][0-9]{0,2}|1-[2-9][0-9]{2})(,([1-9][0-9]{0,2}|1-[2-9][0-9]{2}))*$')),
  ADD CONSTRAINT ck_tenant_dialling_policy_dialled CHECK (
    cardinality(dialled_calling_codes) <= 300
    AND (cardinality(dialled_calling_codes) = 0
         OR array_to_string(dialled_calling_codes, ',')
           ~ '^([1-9][0-9]{0,2}|1-[2-9][0-9]{2})(,([1-9][0-9]{0,2}|1-[2-9][0-9]{2}))*$'));

COMMENT ON COLUMN tenant_dialling_policy.allowed_calling_codes IS
  'SEC14: country calling codes calls may go to; `1` is the US and Canada, another NANP area is named itself (`1-876`, SEC14a). NULL = the platform''s home code only. The SEC15 block applies regardless.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE tenant_dialling_policy
  DROP CONSTRAINT ck_tenant_dialling_policy_codes,
  DROP CONSTRAINT ck_tenant_dialling_policy_dialled;

ALTER TABLE tenant_dialling_policy
  ADD CONSTRAINT ck_tenant_dialling_policy_codes CHECK (
    allowed_calling_codes IS NULL
    OR (cardinality(allowed_calling_codes) BETWEEN 1 AND 50
        AND array_to_string(allowed_calling_codes, ',') ~ '^[1-9][0-9]{0,2}(,[1-9][0-9]{0,2})*$')) NOT VALID,
  ADD CONSTRAINT ck_tenant_dialling_policy_dialled CHECK (
    cardinality(dialled_calling_codes) <= 300
    AND (cardinality(dialled_calling_codes) = 0
         OR array_to_string(dialled_calling_codes, ',') ~ '^[1-9][0-9]{0,2}(,[1-9][0-9]{0,2})*$')) NOT VALID;

COMMENT ON COLUMN tenant_dialling_policy.allowed_calling_codes IS
  'SEC14: country calling codes calls may go to. NULL = the platform''s home code only. The SEC15 block applies regardless.';
