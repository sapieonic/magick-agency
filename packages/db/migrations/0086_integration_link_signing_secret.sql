-- 0086_integration_link_signing_secret.sql — the signing secret MagickVoice signs its events for a
-- link with (docs/integrations.md MV106–MV110; wire shape AgencyIntegrationWebhook,
-- packages/contracts/src/api/agency/integrations.ts). 0084 is applied and is not edited.
--
-- ── agency_integration_links: the signing secret ────────────────────────────
-- An account admin pastes the signing secret MagickVoice shows for the integration's webhook. It is
-- sealed by the server's credential sealer exactly as the key is (0078, MV5), under its OWN context
-- (the provider name with `.signing_secret` appended, the link's id, `webhook_secret_version`), so a sealed key
-- never opens as a secret, nor a secret as a key.
--
--  - `webhook_secret_ciphertext`, `_wrapped_dek`, `_kek_id`: the current secret, sealed; with
--    `webhook_secret_fingerprint` (the first 12 hex of its SHA-256, the only thing ever shown) and
--    `webhook_secret_set_at`, all five set or all five NULL (`ck_agency_integration_links_webhook_secret`).
--  - `webhook_secret_version`: 0 before any secret; one more on every save (Save and Replace secret).
--    Part of the seal's context, and the write's fence (MV110: two saves from one read, one wins).
--  - `webhook_previous_secret_*` and `webhook_previous_secret_version`: the secret a Replace secret
--    displaced, still accepted until `webhook_previous_secret_until` (24 hours, MV110), so the admin
--    may change MagickVoice before or after Agency. All five set or all five NULL
--    (`ck_agency_integration_links_webhook_previous`), and only beside a current secret.
--  - Remove secret and Disconnect erase both (`ck_agency_integration_links_webhook_disconnected`:
--    a disconnected link holds no secret).
--
-- ── Locking ─────────────────────────────────────────────────────────────────
-- ADD COLUMN with no default (or a constant one) is a catalogue change; the CHECKs are validated
-- in place, which reads the whole table under ACCESS EXCLUSIVE: a small table (one live row per
-- account, a few ended ones), so validated here rather than NOT VALID and a later migration.
-- `SET LOCAL lock_timeout = '10s'` first (db-hygiene.md).
--
-- ── Down ────────────────────────────────────────────────────────────────────
-- Drops the columns: every saved signing secret is lost, and MagickVoice's events are refused until
-- a secret is saved again after an Up. The server code that reads them must be rolled back with it.
--
-- Runs as one node-pg-migrate SQL migration in one transaction; split on the up/down marker
-- comments (see 0001_baseline.sql's header for the regex).

-- Up Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_integration_links
  ADD COLUMN webhook_secret_ciphertext            BYTEA,
  ADD COLUMN webhook_secret_wrapped_dek           BYTEA,
  ADD COLUMN webhook_secret_kek_id                VARCHAR(200),
  ADD COLUMN webhook_secret_fingerprint           VARCHAR(32),
  ADD COLUMN webhook_secret_set_at                TIMESTAMPTZ,
  ADD COLUMN webhook_secret_version               INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN webhook_previous_secret_ciphertext   BYTEA,
  ADD COLUMN webhook_previous_secret_wrapped_dek  BYTEA,
  ADD COLUMN webhook_previous_secret_kek_id       VARCHAR(200),
  ADD COLUMN webhook_previous_secret_version      INTEGER,
  ADD COLUMN webhook_previous_secret_until        TIMESTAMPTZ;

ALTER TABLE agency_integration_links
  ADD CONSTRAINT ck_agency_integration_links_webhook_version CHECK (
    webhook_secret_version >= 0
    AND (webhook_previous_secret_version IS NULL OR webhook_previous_secret_version < webhook_secret_version)
  ),
  ADD CONSTRAINT ck_agency_integration_links_webhook_secret CHECK (
    (webhook_secret_ciphertext IS NULL) = (webhook_secret_wrapped_dek IS NULL)
    AND (webhook_secret_ciphertext IS NULL) = (webhook_secret_kek_id IS NULL)
    AND (webhook_secret_ciphertext IS NULL) = (webhook_secret_fingerprint IS NULL)
    AND (webhook_secret_ciphertext IS NULL) = (webhook_secret_set_at IS NULL)
    AND (webhook_secret_ciphertext IS NULL OR webhook_secret_version >= 1)
  ),
  ADD CONSTRAINT ck_agency_integration_links_webhook_previous CHECK (
    (webhook_previous_secret_ciphertext IS NULL) = (webhook_previous_secret_wrapped_dek IS NULL)
    AND (webhook_previous_secret_ciphertext IS NULL) = (webhook_previous_secret_kek_id IS NULL)
    AND (webhook_previous_secret_ciphertext IS NULL) = (webhook_previous_secret_version IS NULL)
    AND (webhook_previous_secret_ciphertext IS NULL) = (webhook_previous_secret_until IS NULL)
    AND (webhook_previous_secret_ciphertext IS NULL OR webhook_secret_ciphertext IS NOT NULL)
  ),
  ADD CONSTRAINT ck_agency_integration_links_webhook_disconnected CHECK (
    status <> 'disconnected' OR (webhook_secret_ciphertext IS NULL AND webhook_previous_secret_ciphertext IS NULL)
  );

COMMENT ON COLUMN agency_integration_links.webhook_secret_ciphertext IS
  'The signing secret MagickVoice signs this link''s events with, sealed under its own provider context (`.signing_secret`), id and webhook_secret_version (MV108). NULL when none.';
COMMENT ON COLUMN agency_integration_links.webhook_secret_fingerprint IS
  'The first 12 hex characters of the secret''s SHA-256: the only part ever shown (MV108).';
COMMENT ON COLUMN agency_integration_links.webhook_previous_secret_until IS
  'Until when the secret a Replace secret displaced is still accepted (24 hours, MV110).';

-- Down Migration

SET LOCAL lock_timeout = '10s';

ALTER TABLE agency_integration_links
  DROP CONSTRAINT IF EXISTS ck_agency_integration_links_webhook_disconnected,
  DROP CONSTRAINT IF EXISTS ck_agency_integration_links_webhook_previous,
  DROP CONSTRAINT IF EXISTS ck_agency_integration_links_webhook_secret,
  DROP CONSTRAINT IF EXISTS ck_agency_integration_links_webhook_version,
  DROP COLUMN IF EXISTS webhook_previous_secret_until,
  DROP COLUMN IF EXISTS webhook_previous_secret_version,
  DROP COLUMN IF EXISTS webhook_previous_secret_kek_id,
  DROP COLUMN IF EXISTS webhook_previous_secret_wrapped_dek,
  DROP COLUMN IF EXISTS webhook_previous_secret_ciphertext,
  DROP COLUMN IF EXISTS webhook_secret_version,
  DROP COLUMN IF EXISTS webhook_secret_set_at,
  DROP COLUMN IF EXISTS webhook_secret_fingerprint,
  DROP COLUMN IF EXISTS webhook_secret_kek_id,
  DROP COLUMN IF EXISTS webhook_secret_wrapped_dek,
  DROP COLUMN IF EXISTS webhook_secret_ciphertext;
