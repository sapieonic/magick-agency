-- 0078_integration_links.sql — an account's link to MagickVoice (docs/integrations.md §2, rulings
-- MV4–MV12; wire shape AgencyIntegrationLink, packages/contracts/src/api/agency/integrations.ts).
-- 0077 is applied and is not edited.
--
-- ── agency_integration_links ────────────────────────────────────────────────
-- One row per link an account admin made: the MagickVoice integration key they pasted, sealed, and
-- what MagickVoice's `GET /integrations/v1/me` said about it at the last check. A row is never
-- deleted by the server: Disconnect ends it (`status = 'disconnected'`) and erases its sealed key,
-- so the account's history of links stays for the audit trail.
--
--  - `provider`: 'magickvoice' only (`ck_agency_integration_links_provider`); the column names it
--    so a later provider needs no new table.
--  - `account_id`: the request's context account, no FK, as `agency_campaigns.account_id`.
--  - `external_*`: MagickVoice's ids and names for the integration, account, tenant and key, as
--    `/me` returned them at the last successful check. Ids are MagickVoice's own strings (TEXT,
--    not UUID). A Replace key must name the same integration and account (MV11).
--  - `key_prefix`: the key's first characters (`mvk_live_3fa9c1`), the only part ever shown.
--  - `key_version`: 1 for the first key, one more on each Replace key. Part of the seal's
--    context (MV5), so a sealed key copied to another row or version fails to open.
--  - `key_ciphertext`, `key_wrapped_dek`, `key_kek_id`: the key sealed by the server's credential
--    sealer (AES-256-GCM under a fresh data key, the data key wrapped under the keyring's master
--    key; `apps/server/src/telephony/credentials/credential-sealer.ts`), bound to the tenant, this
--    row's id, the provider and `key_version`. All three are set while the link is live and all
--    three NULL once it is disconnected (`ck_agency_integration_links_sealed`).
--  - `status`: `connected`, `failed` (MagickVoice refused the key at the last check: MV10) or
--    `disconnected`. `disconnected_at` / `disconnected_by` are set exactly when disconnected
--    (`ck_agency_integration_links_disconnected`).
--  - `scopes` (JSONB array of strings) and `capabilities` (JSONB object of booleans): as `/me` said
--    at the last successful check; the shapes are checked here, the values by the server.
--  - `last_verified_at`: the last successful check; `last_checked_at`: the last check of either
--    outcome; `last_error_code`: why the last check failed (a transport code, or the server's
--    `integration_mismatch` / `key_unreadable`), NULL after a success.
--  - `created_by`, `updated_by`, `disconnected_by`: no FK, as the agency tables' actor columns:
--    the row outlives the user.
--  - `updated_at`: no trigger; every UPDATE of the repository sets it (as agency_compare_views).
--
-- One live link per account and provider: `uq_agency_integration_links_live` (tenant_id,
-- account_id, provider) WHERE status <> 'disconnected'. It is also the index every read and write
-- of the live link uses. A small table (one live row per account, a few ended ones).
--
-- ── Locking ─────────────────────────────────────────────────────────────────
-- A new, empty table. Its tenant FK takes SHARE ROW EXCLUSIVE on tenants until commit: a short
-- transaction, so `SET LOCAL lock_timeout = '10s'` first (db-hygiene.md).
--
-- ── Down ────────────────────────────────────────────────────────────────────
-- Drops the table: every link and its sealed key is lost; the accounts connect again after an Up.
-- The server code that reads it must be rolled back with it.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

CREATE TABLE agency_integration_links (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  account_id                 UUID NOT NULL,
  provider                   VARCHAR(32) NOT NULL,
  status                     VARCHAR(16) NOT NULL DEFAULT 'connected',
  external_integration_id    TEXT NOT NULL,
  external_integration_name  TEXT NOT NULL,
  external_account_id        TEXT NOT NULL,
  external_account_name      TEXT NOT NULL,
  external_tenant_id         TEXT NOT NULL,
  external_tenant_name       TEXT NOT NULL,
  external_key_id            TEXT NOT NULL,
  key_prefix                 VARCHAR(32) NOT NULL,
  key_version                INTEGER NOT NULL DEFAULT 1,
  key_ciphertext             BYTEA,
  key_wrapped_dek            BYTEA,
  key_kek_id                 VARCHAR(200),
  scopes                     JSONB NOT NULL DEFAULT '[]'::jsonb,
  capabilities               JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_verified_at           TIMESTAMPTZ,
  last_checked_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error_code            VARCHAR(64),
  created_by                 UUID NOT NULL,
  updated_by                 UUID NOT NULL,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  disconnected_at            TIMESTAMPTZ,
  disconnected_by            UUID,
  CONSTRAINT ck_agency_integration_links_provider CHECK (provider IN ('magickvoice')),
  CONSTRAINT ck_agency_integration_links_status CHECK (status IN ('connected', 'failed', 'disconnected')),
  CONSTRAINT ck_agency_integration_links_key_version CHECK (key_version >= 1),
  CONSTRAINT ck_agency_integration_links_sealed CHECK (
    CASE WHEN status = 'disconnected'
      THEN key_ciphertext IS NULL AND key_wrapped_dek IS NULL AND key_kek_id IS NULL
      ELSE key_ciphertext IS NOT NULL AND key_wrapped_dek IS NOT NULL AND key_kek_id IS NOT NULL
    END
  ),
  CONSTRAINT ck_agency_integration_links_disconnected CHECK (
    (status = 'disconnected') = (disconnected_at IS NOT NULL)
    AND (disconnected_by IS NULL OR disconnected_at IS NOT NULL)
  ),
  CONSTRAINT ck_agency_integration_links_scopes CHECK (jsonb_typeof(scopes) = 'array'),
  CONSTRAINT ck_agency_integration_links_capabilities CHECK (jsonb_typeof(capabilities) = 'object')
);

-- One live link per account and provider; every read and write of the live link uses it.
CREATE UNIQUE INDEX uq_agency_integration_links_live
  ON agency_integration_links (tenant_id, account_id, provider)
  WHERE status <> 'disconnected';

COMMENT ON TABLE agency_integration_links IS
  'An account''s link to MagickVoice, with the integration key sealed and what MagickVoice said about it at the last check (docs/integrations.md §2).';
COMMENT ON COLUMN agency_integration_links.key_ciphertext IS
  'The key sealed by the credential sealer, bound to tenant_id, id, provider and key_version. NULL once disconnected.';
COMMENT ON COLUMN agency_integration_links.key_prefix IS
  'The key''s first characters (mvk_live_ and six hex), the only part ever shown.';
COMMENT ON COLUMN agency_integration_links.last_error_code IS
  'Why the last check failed: a transport code or integration_mismatch / key_unreadable. NULL after a success.';

-- Down Migration

SET LOCAL lock_timeout = '10s';

DROP TABLE IF EXISTS agency_integration_links;
