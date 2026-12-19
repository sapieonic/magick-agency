-- 0107_tenant_dialling_policy.sql — a tenant's dialling policy, set by a super admin
-- (docs/security.md §1.2, SEC10–SEC19; Manas's rulings SEC-B and SEC-D).
--
-- `tenant_dialling_policy`: one optional row per tenant. Every policy column is NULLABLE and NULL
-- means "the platform's default", so no row (and a row the server inserts only to remember a
-- dialled country) changes nothing. The server resolves the defaults (`dialling-policy/`):
--
--  - `calling_ceiling_start` / `calling_ceiling_end` (SEC10, SEC11): the hours of the customer's
--    day no call may be placed outside, every day. Default 08:00–19:00 (SEC-B). A same-day
--    stretch only: `start < end` (`ck_tenant_dialling_policy_ceiling`), both set or both NULL.
--    `24:00` is a lawful end, as on a campaign's `calling_window_end`.
--  - `allowed_calling_codes` (SEC14): the country calling codes this tenant's calls may go to,
--    digits only (`91`, `1`, `44`). Default: the platform's home code (`DEFAULT_PHONE_COUNTRY_CODE`,
--    India's 91). Non-empty when set. The built-in block of international-network and premium
--    ranges (SEC15) applies whatever is listed here; the server refuses to list one.
--  - `max_abandonment_ceiling_pct` (SEC17): the highest abandonment ceiling an account admin may
--    set on a campaign of this tenant, and the most any campaign's guardrail runs at. Default 10
--    (SEC-D). (0, 100], as the campaign column's own CHECK.
--  - `dialled_calling_codes` (SEC16): the codes other than the home code this tenant has placed a
--    call to, so the first call to a new country is audited once. Written by the dial path, never
--    by a super admin.
--
-- No CHECK on `agency_campaigns` is added or changed (SEC-D): campaigns already above a tenant's
-- maximum keep their rows and are clipped at run time (SEC18).
--
-- Locks: a new table; the FK takes SHARE ROW EXCLUSIVE on tenants and super_admins for the
-- commit. `SET LOCAL lock_timeout = '10s'` first (db-hygiene.md).
--
-- Down drops the table: every tenant reads as the platform's defaults again.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE tenant_dialling_policy (
  tenant_id                    UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  calling_ceiling_start        TIME NULL,
  calling_ceiling_end          TIME NULL,
  allowed_calling_codes        TEXT[] NULL,
  max_abandonment_ceiling_pct  DOUBLE PRECISION NULL,
  dialled_calling_codes        TEXT[] NOT NULL DEFAULT '{}',
  updated_by                   UUID NULL REFERENCES super_admins(id) ON DELETE SET NULL,
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT ck_tenant_dialling_policy_ceiling CHECK (
    (calling_ceiling_start IS NULL AND calling_ceiling_end IS NULL)
    OR (calling_ceiling_start IS NOT NULL AND calling_ceiling_end IS NOT NULL
        AND calling_ceiling_start < calling_ceiling_end)),
  CONSTRAINT ck_tenant_dialling_policy_codes CHECK (
    allowed_calling_codes IS NULL
    OR (cardinality(allowed_calling_codes) BETWEEN 1 AND 50
        AND array_to_string(allowed_calling_codes, ',') ~ '^[1-9][0-9]{0,2}(,[1-9][0-9]{0,2})*$')),
  CONSTRAINT ck_tenant_dialling_policy_dialled CHECK (
    cardinality(dialled_calling_codes) <= 300
    AND (cardinality(dialled_calling_codes) = 0
         OR array_to_string(dialled_calling_codes, ',') ~ '^[1-9][0-9]{0,2}(,[1-9][0-9]{0,2})*$')),
  CONSTRAINT ck_tenant_dialling_policy_abandonment CHECK (
    max_abandonment_ceiling_pct IS NULL
    OR (max_abandonment_ceiling_pct > 0 AND max_abandonment_ceiling_pct <= 100))
);

CREATE TRIGGER trg_tenant_dialling_policy_updated_at
  BEFORE UPDATE ON tenant_dialling_policy
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

COMMENT ON TABLE tenant_dialling_policy IS
  'A tenant''s dialling policy (docs/security.md §1.2). No row, or a NULL column, = the platform''s default. Set by a super admin; history in super_admin_audit_log.';
COMMENT ON COLUMN tenant_dialling_policy.calling_ceiling_start IS
  'SEC10: no call before this, customer''s local time, every day. NULL = platform default (08:00). Nothing widens it.';
COMMENT ON COLUMN tenant_dialling_policy.calling_ceiling_end IS
  'SEC10: no call at or after this, customer''s local time. NULL = platform default (19:00).';
COMMENT ON COLUMN tenant_dialling_policy.allowed_calling_codes IS
  'SEC14: country calling codes calls may go to. NULL = the platform''s home code only. The SEC15 block applies regardless.';
COMMENT ON COLUMN tenant_dialling_policy.max_abandonment_ceiling_pct IS
  'SEC17: the highest abandonment ceiling a campaign may have and runs at. NULL = 10 (SEC-D).';
COMMENT ON COLUMN tenant_dialling_policy.dialled_calling_codes IS
  'SEC16: non-home codes this tenant has placed a call to, so the first call to each is audited once. Written by the dial path.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS tenant_dialling_policy;
