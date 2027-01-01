-- 0128_gossip_trunks.sql — the SIP trunks of the `gossip` carrier (docs/gossip.md GS1–GS7).
--
-- ── telephony_providers ─────────────────────────────────────────────────────
-- The `gossip` row, active. The carrier is off until its account is configured in the server's
-- env (GS1): until then the super-admin provider list leaves it out and nothing is dialled on it.
--
-- ── gossip_trunks ───────────────────────────────────────────────────────────
-- One row per trunk a super admin entered. The edge forgets its trunks when it restarts, so this
-- table is the truth the server pushes (GS8).
--
--  - `id`: also the trunk's id at the edge.
--  - `tenant_id`: NULL = a shared trunk; set = reserved for that tenant, never changed (GS3, the
--    trigger below). RESTRICT, as telephony_credentials: a tenant with a trunk is not deleted
--    under it.
--  - `enabled`: a disabled trunk is taken off the edge and nothing is dialled on it.
--  - `config` (JSONB object): the trunk's settings as the edge names them, without the password;
--    the values are checked by the server (`src/telephony/gossip/`), then by the edge.
--  - `password_ciphertext`, `password_wrapped_dek`, `password_kek_id`: the SIP password sealed by
--    the credential sealer, bound to the reserved tenant (or `shared`), this id, the provider and
--    `password_version` (GS6). All three set or all three NULL (a trunk without a password).
--    `password_version` counts every password the trunk has had, so an old seal never opens.
--  - `created_by`, `updated_by`: super-admin ids, no FK: the row outlives the admin.
--  - `updated_at`: every UPDATE of the repository sets it.
--
-- ── phone_numbers.gossip_trunk_id ───────────────────────────────────────────
-- The trunk a `gossip` number goes out on (GS2); NULL on every other carrier. SET NULL: the server
-- refuses to delete a trunk while a number that is not deleted is on it (GS7); a deleted number,
-- whose row stays, lets go of it.
--
-- ── Locking ─────────────────────────────────────────────────────────────────
-- ADD COLUMN with an FK takes ACCESS EXCLUSIVE on phone_numbers (a small table, every value NULL,
-- so nothing to check) and SHARE ROW EXCLUSIVE on tenants: `SET LOCAL lock_timeout` first.
--
-- ── Down ────────────────────────────────────────────────────────────────────
-- Drops the column and the table: every trunk and its sealed password is lost. The provider row is
-- kept while a phone number still references it. The code that reads them is rolled back with it.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

INSERT INTO telephony_providers (name, display_name, status)
  VALUES ('gossip', 'GosSIP', 'active')
  ON CONFLICT (name) DO NOTHING;

CREATE TABLE gossip_trunks (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID REFERENCES tenants(id) ON DELETE RESTRICT,
  label                 VARCHAR(120) NOT NULL,
  enabled               BOOLEAN NOT NULL DEFAULT TRUE,
  config                JSONB NOT NULL,
  password_ciphertext   BYTEA,
  password_wrapped_dek  BYTEA,
  password_kek_id       VARCHAR(200),
  password_version      INTEGER NOT NULL DEFAULT 0,
  created_by            UUID NOT NULL,
  updated_by            UUID NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_gossip_trunks_label CHECK (btrim(label) <> ''),
  CONSTRAINT ck_gossip_trunks_config CHECK (jsonb_typeof(config) = 'object' AND NOT COALESCE((config -> 'auth') ? 'password', FALSE)),
  CONSTRAINT ck_gossip_trunks_sealed CHECK (
    (password_ciphertext IS NULL) = (password_wrapped_dek IS NULL)
    AND (password_ciphertext IS NULL) = (password_kek_id IS NULL)
    AND (password_ciphertext IS NULL OR password_version >= 1)
  )
);

CREATE UNIQUE INDEX uq_gossip_trunks_label ON gossip_trunks (lower(label));

CREATE FUNCTION gossip_trunks_tenant_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'gossip_trunks.tenant_id never changes' USING ERRCODE = 'check_violation', CONSTRAINT = 'ck_gossip_trunks_tenant_immutable';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_gossip_trunks_tenant_immutable
  BEFORE UPDATE ON gossip_trunks
  FOR EACH ROW EXECUTE FUNCTION gossip_trunks_tenant_immutable();

ALTER TABLE phone_numbers
  ADD COLUMN gossip_trunk_id UUID REFERENCES gossip_trunks(id) ON DELETE SET NULL;

CREATE INDEX idx_phone_numbers_gossip_trunk
  ON phone_numbers (gossip_trunk_id) WHERE gossip_trunk_id IS NOT NULL;

COMMENT ON TABLE gossip_trunks IS
  'The SIP trunks of the gossip carrier, entered by a super admin (docs/gossip.md).';
COMMENT ON COLUMN gossip_trunks.tenant_id IS
  'NULL: shared. Set: reserved for that tenant, never changed.';
COMMENT ON COLUMN gossip_trunks.password_ciphertext IS
  'The SIP password sealed by the credential sealer, bound to the tenant (or shared), id, provider and password_version.';
COMMENT ON COLUMN phone_numbers.gossip_trunk_id IS
  'The trunk a gossip number goes out on; NULL on every other carrier.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE phone_numbers DROP COLUMN IF EXISTS gossip_trunk_id;
DROP TABLE IF EXISTS gossip_trunks;
DROP FUNCTION IF EXISTS gossip_trunks_tenant_immutable();

DELETE FROM telephony_providers t
 WHERE t.name = 'gossip'
   AND NOT EXISTS (SELECT 1 FROM phone_numbers p WHERE p.provider_id = t.id)
   AND NOT EXISTS (SELECT 1 FROM telephony_credentials c WHERE c.provider = t.name);
